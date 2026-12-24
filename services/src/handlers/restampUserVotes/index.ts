import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  UpdateItemCommand,
  type AttributeValue,
  type Update,
} from "@aws-sdk/client-dynamodb";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import {
  ACCOUNT_INTEGRITY_METRIC_NAMESPACE,
  ADDRESS_CLAIM_PII_ATTRIBUTES,
  heldAddressClaimFromPii,
  parseRestampMessage,
  sameVerificationStamp,
  verificationStampFromPii,
  writeReleasingClaim,
  type RestampMessage,
  type VerificationStamp,
} from "../../shared/addressClaims";
import { isMarkedNotCounted } from "../../models/feedback";
import { normalizeAdultStatus, normalizeDeletionStatus } from "../../shared/adultEligibility";
import { mapWithConcurrency } from "../../shared/concurrency";
import { logger, type LambdaContextLike } from "../../shared/logger";
import { emitEmbeddedMetric } from "../../shared/metrics";
import { processSqsRecords } from "../../shared/sqsBatch";

/**
 * RestampUserVotes corrects what an account already holds after the account changed. Each
 * `{"userId": "<sub>"}` message from RestampUserVotesQueue names one account (AdultAttestation sends it
 * with an under-18 answer, and DistrictVerification when an account's verification changes; it can also be
 * sent by hand with `aws sqs send-message`). It makes two corrections, each from the account's UserPII row
 * as it is now. A message with `"onlyIfUnder18": true` makes neither unless the account is under 18: the answer
 * it was sent for may have been changed back, or never saved, and past votes can keep an older district on
 * purpose (REL-46).
 *
 * 1. Ages (project decision, 2026-12-23). For any account that is not under 18 this does nothing. While the
 * account is under 18 (ages 13 to 17 included):
 * - every vote it holds is marked not counted (`adultEligible` false), so none stays in a result other people
 *   see: takeVotesOutOfResults. It never marks a vote as counted;
 * - nothing from a home address stays on it: removeAddress. Its place at the address is given back, and the
 *   district stays as one the person picked.
 * The votes come first, so a failure with the address never keeps them in a result. This runs whatever
 * VOTE_RESTAMP_MODE says, which is a switch for districts, and also while a deletion is in progress: one that
 * fails leaves votes and address behind, and no other message would come.
 *
 * 2. Districts (INT-03, C2 3.3.4 with X8). Rewrites the verification stamp of the stored votes so it
 * matches the UserPII row: `constituentVerified`, `verificationStatus`,
 * and `resolvedState`/`resolvedDistrict` when verified (removed when not), with
 * `effectiveWeight = 1`. The feedback stream then recomputes the touched bills' stats through
 * BillStatsAggregator.
 *
 * VOTE_RESTAMP_MODE (X8): `apply` writes; anything else (unset included) is `plan`, which reads the
 * same rows, logs the ones it would change and emits `VotesRestampPlanned`, and writes nothing.
 *
 * Legacy unstamped rows (neither `constituentVerified` nor `verificationStatus`: the 343 votes
 * written before SetFeedback stamped votes, C2 section 2) are never planned or rewritten; they are
 * only counted in `legacyUnstamped`. The stats count them as unverified with no state, as they
 * always have, so a message for an account whose stamped votes already match writes nothing, and
 * stamping them would change published numbers outside any verification change (project decision).
 *
 * Idempotent: a rerun or a redrive converges on the current UserPII row. An account with no
 * UserPII row, or whose deletion is in progress or completed, is skipped here (deletion removes the
 * votes). A vote deleted meanwhile is not recreated (`attribute_exists` condition). A record fails
 * (and is retried, then lands in RestampUserVotesDLQ) only on an unreadable message, missing
 * configuration or a DynamoDB error.
 *
 * No line it logs has the user ID, only the message's ID. After a run that sends a message for every under-18
 * account, the lines would otherwise be a list of those accounts.
 *
 * Env: PII_TABLE_NAME, PII_PARTITION_KEY (default userId), FEEDBACK_TABLE_NAME,
 * FEEDBACK_PARTITION_KEY (default userId), FEEDBACK_SORT_KEY (default billId), ADDRESS_CLAIMS_TABLE_NAME,
 * VOTE_RESTAMP_MODE.
 * IAM: GetItem and UpdateItem on UserPII; Query and UpdateItem on UserFeedback; UpdateItem and DeleteItem on
 * VerifiedAddressClaims.
 */

export type VoteRestampMode = "plan" | "apply";

/** VOTE_RESTAMP_MODE: `apply`, or `plan` for anything else. */
export const voteRestampMode = (value: string | undefined = process.env.VOTE_RESTAMP_MODE): VoteRestampMode =>
  value === "apply" ? "apply" : "plan";

/** Conditional vote updates in flight at once, for either correction. */
export const RESTAMP_UPDATE_CONCURRENCY = 8;
/** Planned rows per log line in plan mode. */
const PLANNED_ROWS_PER_LOG_LINE = 100;

const METRIC_VOTES_RESTAMPED = "VotesRestamped";
const METRIC_VOTES_RESTAMP_PLANNED = "VotesRestampPlanned";

type Item = Record<string, AttributeValue>;
type Db = Pick<DynamoDBClient, "send">;

export interface RestampConfig {
  pii: { tableName: string; partitionKey: string };
  feedback: { tableName: string; partitionKey: string; sortKey: string };
  addressClaims: { tableName: string };
  mode: VoteRestampMode;
}

type Env = Record<string, string | undefined>;

/** The tables and mode from the environment; throws when a table name is missing. */
export function restampConfigFromEnv(env: Env = process.env): RestampConfig {
  const piiTable = env.PII_TABLE_NAME?.trim();
  const feedbackTable = env.FEEDBACK_TABLE_NAME?.trim();
  const claimsTable = env.ADDRESS_CLAIMS_TABLE_NAME?.trim();
  if (!piiTable || !feedbackTable || !claimsTable) {
    throw new Error(
      "PII_TABLE_NAME, FEEDBACK_TABLE_NAME and ADDRESS_CLAIMS_TABLE_NAME must be configured for restampUserVotes.",
    );
  }
  return {
    pii: { tableName: piiTable, partitionKey: env.PII_PARTITION_KEY?.trim() || "userId" },
    feedback: {
      tableName: feedbackTable,
      partitionKey: env.FEEDBACK_PARTITION_KEY?.trim() || "userId",
      sortKey: env.FEEDBACK_SORT_KEY?.trim() || "billId",
    },
    addressClaims: { tableName: claimsTable },
    mode: voteRestampMode(env.VOTE_RESTAMP_MODE),
  };
}

export type RestampOutcome = "skipped_no_profile" | "skipped_deletion" | "skipped_not_needed" | "planned" | "applied";

export interface RestampResult {
  outcome: RestampOutcome;
  /** Vote rows read. */
  votes: number;
  /** Rows whose stamp differs from the target (planned in plan mode). */
  differing: number;
  /** Rows rewritten (apply mode). */
  updated: number;
  /** Rows deleted between the read and the update, so left alone (apply mode). */
  vanished: number;
  /** Legacy rows with no stamp at all, never planned or rewritten (see the module comment). */
  legacyUnstamped: number;
  /** Whether the target stamp is verified (unset when skipped). The district is never logged. */
  targetVerified?: boolean;
}

const STAMP_FIELDS = ["constituentVerified", "verificationStatus", "resolvedState", "resolvedDistrict"] as const;

/** A vote written before SetFeedback stamped votes: it carries no stamp field at all. */
const isLegacyUnstampedRow = (row: Item): boolean =>
  row.constituentVerified === undefined && row.verificationStatus === undefined;

/** The stamp a vote row carries, as stored (no defaults, so a missing field reads as different). */
function stampOfVoteRow(row: Item): VerificationStamp {
  const stamp: VerificationStamp = {
    constituentVerified: row.constituentVerified?.BOOL === true,
    verificationStatus: row.verificationStatus?.S ?? "",
  };
  if (row.resolvedState?.S) stamp.resolvedState = row.resolvedState.S;
  if (row.resolvedDistrict?.S) stamp.resolvedDistrict = row.resolvedDistrict.S;
  return stamp;
}

/** The stamp fields that differ between a row and the target (names only; no values are logged). */
function changedFields(from: VerificationStamp, to: VerificationStamp): string[] {
  return STAMP_FIELDS.filter((field) => (from[field] ?? null) !== (to[field] ?? null));
}

async function updateVoteRow(
  db: Db,
  config: RestampConfig,
  userId: string,
  billId: string,
  target: VerificationStamp,
): Promise<"updated" | "vanished"> {
  const set = [
    "constituentVerified = :constituentVerified",
    "verificationStatus = :verificationStatus",
    "effectiveWeight = :one",
  ];
  const remove: string[] = [];
  const values: Item = {
    ":constituentVerified": { BOOL: target.constituentVerified },
    ":verificationStatus": { S: target.verificationStatus },
    ":one": { N: "1" },
  };
  for (const field of ["resolvedState", "resolvedDistrict"] as const) {
    const value = target[field];
    if (value) {
      set.push(`${field} = :${field}`);
      values[`:${field}`] = { S: value };
    } else {
      remove.push(field);
    }
  }

  try {
    await db.send(
      new UpdateItemCommand({
        TableName: config.feedback.tableName,
        Key: {
          [config.feedback.partitionKey]: { S: userId },
          [config.feedback.sortKey]: { S: billId },
        },
        UpdateExpression: `SET ${set.join(", ")}${remove.length ? ` REMOVE ${remove.join(", ")}` : ""}`,
        ConditionExpression: "attribute_exists(#pk)",
        ExpressionAttributeNames: { "#pk": config.feedback.partitionKey },
        ExpressionAttributeValues: values,
      }),
    );
    return "updated";
  } catch (error) {
    if ((error as { name?: string })?.name === "ConditionalCheckFailedException") return "vanished";
    throw error;
  }
}

/**
 * What a home address, and the network a request came from, leaves on an account. Not `addressChangeLog`: the dates of
 * address changes stay, so changing the age answer back and forth cannot reset the limit on them.
 */
const ADDRESS_TRACES = [
  "resolvedState",
  "resolvedDistrict",
  "districtClaimMatch",
  "verificationLimitReason",
  "ipHash",
  "ipStateObserved",
  ...ADDRESS_CLAIM_PII_ATTRIBUTES.filter((attribute) => attribute !== "addressChangeLog"),
];
/** DistrictVerification sets the time with every change of address or district, and the key with every place it takes. */
const VERIFICATION_VERSION = ["verifiedAt", "verifiedAddressKey"];

const ACCOUNT_PROJECTION = [
  ...new Set([
    ...["constituentVerified", "verificationStatus", "selfAttestedState", "selfAttestedDistrict"],
    ...["deletionStatus", "adultStatus"],
    ...ADDRESS_TRACES,
    ...VERIFICATION_VERSION,
  ]),
].join(", ");

/** The account's UserPII row now (strongly consistent), with what both corrections read of it. */
async function readAccount(db: Db, config: RestampConfig, userId: string): Promise<Item | undefined> {
  const profile = await db.send(
    new GetItemCommand({
      TableName: config.pii.tableName,
      Key: { [config.pii.partitionKey]: { S: userId } },
      ConsistentRead: true,
      ProjectionExpression: ACCOUNT_PROJECTION,
    }),
  );
  return profile.Item;
}

/** Whether the account's age answer is under 18. The status is the same for ages 13 to 17. */
const isUnder18 = (account: Item | undefined): boolean =>
  normalizeAdultStatus(account?.adultStatus?.S) === "self_reported_under18";

/**
 * The account's votes, a Query page at a time, with only `projection`. Strongly consistent, so a vote saved
 * before the message was delivered is always among them.
 */
async function* votePages(db: Db, config: RestampConfig, userId: string, projection: string): AsyncGenerator<Item[]> {
  const { tableName, partitionKey, sortKey } = config.feedback;
  let startKey: Item | undefined;
  do {
    const page = await db.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "#pk = :pk",
        ExpressionAttributeNames: { "#pk": partitionKey, "#sk": sortKey },
        ExpressionAttributeValues: { ":pk": { S: userId } },
        ProjectionExpression: `#pk, #sk, ${projection}`,
        ConsistentRead: true,
        ExclusiveStartKey: startKey,
      }),
    );
    yield page.Items ?? [];
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

/**
 * Marks one vote not counted, if it is still the vote that was read: same time, or still without one (a vote
 * from before votes were timed). A vote cast since has a new time and keeps the mark SetFeedback gave it, and a
 * vote deleted since is not recreated.
 */
async function markVoteNotCounted(db: Db, config: RestampConfig, row: Item): Promise<void> {
  const { tableName, partitionKey, sortKey } = config.feedback;
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: { [partitionKey]: row[partitionKey], [sortKey]: row[sortKey] },
        UpdateExpression: "SET adultEligible = :notCounted",
        ConditionExpression: `attribute_exists(#pk) AND ${row.votedAt ? "votedAt = :votedAt" : "attribute_not_exists(votedAt)"}`,
        ExpressionAttributeNames: { "#pk": partitionKey },
        ExpressionAttributeValues: {
          ":notCounted": { BOOL: false },
          ...(row.votedAt ? { ":votedAt": row.votedAt } : {}),
        },
      }),
    );
  } catch (error) {
    if ((error as { name?: string })?.name !== "ConditionalCheckFailedException") throw error;
  }
}

/**
 * Marks every vote of an under-18 account not counted, old ones without a mark, a stamp or a time included; the
 * feedback stream then recomputes their bills.
 *
 * The account is read again after each page, before any vote on it is marked. While it is still under 18, no vote
 * that was on the page may be counted, whenever it was cast. Once it is not, the job stops: the person has said they
 * are 18 or older since, and a vote on the page can be one they cast after that. A vote cast later still has another
 * time, which markVoteNotCounted leaves alone. So no order of answers and votes needs a clock here. The one thing a
 * read cannot see is a vote decided before the answer and still being saved: the message of an age answer waits longer
 * than that can take (AGE_ANSWER_MESSAGE_DELAY_SECONDS).
 *
 * Safe to repeat: a vote already marked is not written again, so a retry after a failure goes on with what is left.
 * It logs nothing: neither an age answer nor what follows from it belongs in a log.
 */
async function takeVotesOutOfResults(db: Db, config: RestampConfig, userId: string): Promise<void> {
  for await (const page of votePages(db, config, userId, "votedAt, adultEligible")) {
    if (!isUnder18(await readAccount(db, config, userId))) return;
    const counted = page.filter((row) => !isMarkedNotCounted(row));
    await mapWithConcurrency(counted, RESTAMP_UPDATE_CONCURRENCY, (row) => markVoteNotCounted(db, config, row));
  }
}

/**
 * The UserPII write that leaves an under-18 account with its district as a picked one, in the shape DistrictVerification
 * stores a pick, and without a trace of an address. It lands only while the account is still under 18 (a deleted
 * account's tombstone has no answer) and still has the verification that was read, so an address or district saved
 * since is not overwritten.
 */
function pickedDistrictUpdate(config: RestampConfig, userId: string, account: Item): Update {
  const set = [
    "constituentVerified = :notVerified",
    "verificationStatus = :selfAttested",
    "verificationMethod = :picked",
    "ipStateConsistency = :unknown",
    "updatedAt = :now",
  ];
  const values: Item = {
    ":notVerified": { BOOL: false },
    ":selfAttested": { S: "self_attested" },
    ":picked": { S: "manual_state_district" },
    ":unknown": { S: "unknown" },
    ":now": { S: new Date().toISOString() },
    ":under18": { S: "self_reported_under18" },
  };
  const [state, district] =
    account.resolvedState && account.resolvedDistrict
      ? [account.resolvedState, account.resolvedDistrict]
      : [account.selfAttestedState, account.selfAttestedDistrict];
  if (state && district) {
    set.push("selfAttestedState = :state", "selfAttestedDistrict = :district", "claimedDistrict = :district");
    Object.assign(values, { ":state": state, ":district": district });
  }
  const conditions = ["adultStatus = :under18"];
  VERIFICATION_VERSION.forEach((attribute, index) => {
    const read = account[attribute];
    conditions.push(read ? `${attribute} = :read${index}` : `attribute_not_exists(${attribute})`);
    if (read) values[`:read${index}`] = read;
  });
  return {
    TableName: config.pii.tableName,
    Key: { [config.pii.partitionKey]: { S: userId } },
    UpdateExpression: `SET ${set.join(", ")} REMOVE ${ADDRESS_TRACES.join(", ")}`,
    ConditionExpression: conditions.join(" AND "),
    ExpressionAttributeValues: values,
  };
}

/** Tries before the message fails: each one lost means the account's verification changed since it was read. */
const REMOVE_ADDRESS_ATTEMPTS = 4;

/**
 * Removes the home address from an under-18 account: gives back its place at the address (the claim and both counters)
 * and rewrites its UserPII row, in one transaction, so neither happens without the other. Safe to repeat: an account
 * with nothing left from an address is not written. It logs nothing about ages, as takeVotesOutOfResults: only a place
 * or a counter that should have been there and was not (writeReleasingClaim).
 */
async function removeAddress(db: Db, config: RestampConfig, userId: string): Promise<void> {
  for (let attempt = 0; attempt < REMOVE_ADDRESS_ATTEMPTS; attempt += 1) {
    const account = await readAccount(db, config, userId);
    if (!account || !isUnder18(account) || !ADDRESS_TRACES.some((attribute) => account[attribute])) return;
    const outcome = await writeReleasingClaim({
      db,
      tableName: config.addressClaims.tableName,
      userId,
      claim: heldAddressClaimFromPii(account),
      update: pickedDistrictUpdate(config, userId, account),
    });
    if (outcome === "ok") return;
  }
  throw new Error("The account's verification kept changing while the message was handled");
}

/**
 * Corrects one account's votes from its UserPII row (see the module comment): first the ages, then the
 * verification stamp. Reads the votes a Query page at a time and, in apply mode, updates the rows of each page
 * whose stamp differs with at most RESTAMP_UPDATE_CONCURRENCY in flight. The result is about the stamp only.
 * `onlyIfUnder18` stops before the stamp when the account is not under 18, also when it changed during the ages.
 */
export async function restampUserVotes(
  db: Db,
  config: RestampConfig,
  { userId, onlyIfUnder18 }: RestampMessage,
): Promise<RestampResult> {
  const result: RestampResult = {
    outcome: "planned",
    votes: 0,
    differing: 0,
    updated: 0,
    vanished: 0,
    legacyUnstamped: 0,
  };

  let item = await readAccount(db, config, userId);
  if (isUnder18(item)) {
    await takeVotesOutOfResults(db, config, userId);
    await removeAddress(db, config, userId);
    item = await readAccount(db, config, userId);
  }
  if (!item) return { ...result, outcome: "skipped_no_profile" };
  const deletion = normalizeDeletionStatus(item.deletionStatus?.S);
  if (deletion === "in_progress" || deletion === "completed") return { ...result, outcome: "skipped_deletion" };
  if (onlyIfUnder18 && !isUnder18(item)) return { ...result, outcome: "skipped_not_needed" };

  const target = verificationStampFromPii(item);
  result.outcome = config.mode === "apply" ? "applied" : "planned";
  result.targetVerified = target.constituentVerified;

  for await (const page of votePages(db, config, userId, STAMP_FIELDS.join(", "))) {
    const differing: Array<{ billId: string; changes: string[] }> = [];
    for (const row of page) {
      const billId = row[config.feedback.sortKey]?.S;
      if (!billId) continue;
      result.votes += 1;
      if (isLegacyUnstampedRow(row)) {
        result.legacyUnstamped += 1;
        continue;
      }
      const stamp = stampOfVoteRow(row);
      if (!sameVerificationStamp(stamp, target)) differing.push({ billId, changes: changedFields(stamp, target) });
    }
    result.differing += differing.length;

    if (config.mode === "apply") {
      const outcomes = await mapWithConcurrency(differing, RESTAMP_UPDATE_CONCURRENCY, (row) =>
        updateVoteRow(db, config, userId, row.billId, target),
      );
      for (const outcome of outcomes) {
        if (outcome === "updated") result.updated += 1;
        else result.vanished += 1;
      }
    } else {
      for (let start = 0; start < differing.length; start += PLANNED_ROWS_PER_LOG_LINE) {
        logger.info("Vote re-stamp planned rows", {
          voteRestampMode: config.mode,
          rows: differing.slice(start, start + PLANNED_ROWS_PER_LOG_LINE),
        });
      }
    }
  }

  return result;
}

const db = new DynamoDBClient({});

export async function handler(event: SQSEvent, context?: LambdaContextLike): Promise<SQSBatchResponse> {
  logger.resetContext(context);
  return processSqsRecords(
    event,
    async (record) => {
      const message = parseRestampMessage(record.body);
      if (!message) throw new Error('Re-stamp message must be {"userId": "<sub>"}');
      const config = restampConfigFromEnv();

      const result = await restampUserVotes(db, config, message);
      logger.info("Vote re-stamp summary", { voteRestampMode: config.mode, ...result });
      if (result.outcome === "applied") {
        emitEmbeddedMetric(ACCOUNT_INTEGRITY_METRIC_NAMESPACE, METRIC_VOTES_RESTAMPED, result.updated, {
          properties: { voteRestampMode: config.mode },
        });
      } else if (result.outcome === "planned") {
        emitEmbeddedMetric(ACCOUNT_INTEGRITY_METRIC_NAMESPACE, METRIC_VOTES_RESTAMP_PLANNED, result.differing, {
          properties: { voteRestampMode: config.mode },
        });
      }
    },
    { label: "Vote re-stamp failed" },
  );
}

export default { handler };
