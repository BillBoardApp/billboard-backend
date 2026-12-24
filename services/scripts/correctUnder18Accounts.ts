#!/usr/bin/env node

// Corrects the accounts whose age answer the server could not act on by itself (project decision, 2026-12-23). Votes of
// an account marked under 18, ages 13 to 17 included, are in no result other people see, and nothing from a home
// address stays on it. AdultAttestation sees to that when the answer comes in; this script does it for what it missed.
//
//   npm run correct:under-18-accounts                                  dry run (the default; reads only)
//   npm run correct:under-18-accounts -- --apply                       queues the correction
//   npm run correct:under-18-accounts -- --restored-to <time>          dry run after a restore of UserPII
//   npm run correct:under-18-accounts -- --restored-to <time> --apply  removes the answers that restore lost
//
// Without --restored-to it reads every UserPII row and, with --apply, sends a message to RestampUserVotesQueue for
// each account marked under 18, whatever its group. RestampUserVotes then takes the account's votes out of results
// and its home address off it, and does nothing where that is already so, or for an account that is not under 18 by
// then. Run it:
// - once, after the deploy with which an age answer does this by itself: answers from before it were never acted on;
// - after a restore of UserFeedback, which can bring back votes as they were before they were taken out. Someone who
//   is 18 or older again by then keeps such a vote counted: nothing on their account says it was taken out;
// - after a rollback of AdultAttestation or RestampUserVotes, once they are forward again;
// - after a restore of UserPII, but only after the second mode: this one would take out, for good, the votes of
//   people who answered 18 or older after the moment the table was restored to.
//
// --restored-to is for a restore of UserPII, and <time> is the moment the table was restored to. An answer given
// after that moment is lost, the account is back at the one before, and nothing else would notice. Its votes tell:
// - it is back at 18 or older, and holds a vote that is marked not counted and is newer than that answer;
// - it is back at under 18, and holds a counted vote that is more than a minute newer than that answer. No account that
//   is under 18 can cast one.
// With --apply the script removes that answer, so app 1.4 asks the person once more. It never writes an answer for
// them. Only answers from <time> or before are looked at, so one given since the restore stays; when in doubt about
// the moment, give a later one. An account whose answer is already gone is asked anyway. Two limits:
// - an account without such a vote is not found. One back at 18 or older looks like one that rightly is, and was under
//   18 before. One back at under 18 has no counted vote to lose, and the person can change the answer;
// - someone who is rightly 18 or older can be found too, when they changed the reasons on an old vote that is not
//   counted. They are asked once more, and nothing else changes.
//
// It corrects votes, not stored results: the UserFeedback stream then has their bills recounted. A second run does
// not repeat that for a vote that is already marked. So when a batch of that stream failed
// (BillStatsAggregatorStreamDLQ), or a result still shows votes that are out, invoke BillStatsAggregator with
// {"billIds": [...]} to recount those bills.
//
// It never says how many accounts it finds, or whether it finds any, and it prints no user id: the output is the
// same for every result. An error is named without its text, which can hold what was read or sent. Every step may be
// repeated, so after an error run it again. Exit codes: 0 done, 1 an error stopped it.
//
// Environment: AWS_REGION (us-east-1), PII_TABLE_NAME (UserPII), FEEDBACK_TABLE_NAME (UserFeedback),
// VOTE_RESTAMP_QUEUE_URL (else the queue named RestampUserVotesQueue).
// IAM: dynamodb:Scan on UserPII, sqs:GetQueueUrl and sqs:SendMessage on the queue; with --restored-to dynamodb:Scan on
// UserFeedback, dynamodb:GetItem and dynamodb:UpdateItem on UserPII.

import {
  DynamoDBClient,
  ScanCommand,
  UpdateItemCommand,
  type AttributeValue,
  type ScanCommandInput,
} from "@aws-sdk/client-dynamodb";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

import { isMarkedNotCounted } from "../src/models/feedback";
import { under18MessageBody } from "../src/shared/addressClaims";
import {
  loadUserEligibility,
  NOT_DELETING_CONDITION,
  NOT_DELETING_VALUES,
  type UserEligibility,
} from "../src/shared/adultEligibility";
import { mapWithConcurrency } from "../src/shared/concurrency";

type Item = Record<string, AttributeValue>;

/** Calls in flight at once. The queue's consumer sets the pace of the corrections, not this. */
const CONCURRENCY = 4;

/**
 * How much newer than an under-18 answer a counted vote has to be to show that a later answer was lost. One decided
 * just before the answer is stored at most 10 s after it, SetFeedback's time limit.
 */
const VOTE_ON_ITS_WAY_MS = 60_000;

export interface CorrectConfig {
  region: string;
  accountsTable: string;
  votesTable: string;
  /** Used as is when set; otherwise the queue is looked up by `queueName`. */
  queueUrl: string;
  queueName: string;
}

export const configFromEnv = (env: NodeJS.ProcessEnv = process.env): CorrectConfig => ({
  region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1",
  accountsTable: env.PII_TABLE_NAME?.trim() || "UserPII",
  votesTable: env.FEEDBACK_TABLE_NAME?.trim() || "UserFeedback",
  queueUrl: env.VOTE_RESTAMP_QUEUE_URL?.trim() || "",
  queueName: "RestampUserVotesQueue",
});

export interface CliOptions {
  help: boolean;
  apply: boolean;
  /** The moment UserPII was restored to (epoch ms); null for the correction of accounts marked under 18. */
  restoredTo: number | null;
}

const USAGE = `Usage: npm run correct:under-18-accounts [-- [--restored-to <time>] [--apply]]

  (no flag)             Dry run: read every account and send nothing
  --apply               Queue the correction of every account marked under 18: its votes leave the results other people
                        see, and its home address leaves the account
  --restored-to <time>  After a restore of UserPII only, and before the run without it: look instead for accounts whose
                        last age answer the restore lost. <time> is the moment the table was restored to, such as
                        2027-03-01T15:00:00Z
  --restored-to <time> --apply
                        Remove the answer such an account is left with, so the app asks the person again
  --help                Show this text

It never says how many accounts it finds, or whether it finds any.

Environment: AWS_REGION (us-east-1), PII_TABLE_NAME (UserPII), FEEDBACK_TABLE_NAME (UserFeedback),
VOTE_RESTAMP_QUEUE_URL (else the queue named RestampUserVotesQueue).`;

/** A date and time with its zone, so the moment does not depend on where the script runs. */
const TIME_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export const parseArgs = (argv: readonly string[], nowMs = Date.now()): CliOptions => {
  const options: CliOptions = { help: false, apply: false, restoredTo: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--restored-to") {
      const value = argv[index + 1] ?? "";
      const time = TIME_WITH_ZONE.test(value) ? Date.parse(value) : Number.NaN;
      if (Number.isNaN(time)) throw new Error("--restored-to needs a time with its zone, such as 2027-03-01T15:00:00Z");
      if (time > nowMs) throw new Error("--restored-to is a moment in the past: the one UserPII was restored to");
      options.restoredTo = time;
      index += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
};

export interface CorrectDeps {
  db: Pick<DynamoDBClient, "send">;
  sqs: Pick<SQSClient, "send">;
  config: CorrectConfig;
  options: CliOptions;
  log?: (line: string) => void;
}

/** Every item of a strongly consistent scan. */
async function* scan(db: CorrectDeps["db"], input: ScanCommandInput): AsyncGenerator<Item> {
  let ExclusiveStartKey: Item | undefined;
  do {
    const page = await db.send(new ScanCommand({ ...input, ConsistentRead: true, ExclusiveStartKey }));
    yield* page.Items ?? [];
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
}

/** The accounts marked under 18, ages 13 to 17 included. The row a deleted account leaves holds no answer. */
async function accountsUnder18({ db, config }: CorrectDeps): Promise<string[]> {
  const accounts = scan(db, {
    TableName: config.accountsTable,
    FilterExpression: "adultStatus = :under18",
    ExpressionAttributeValues: { ":under18": { S: "self_reported_under18" } },
    ProjectionExpression: "userId",
  });
  const userIds: string[] = [];
  for await (const { userId } of accounts) if (userId?.S) userIds.push(userId.S);
  return userIds;
}

async function restampQueueUrl({ sqs, config }: CorrectDeps): Promise<string> {
  if (config.queueUrl) return config.queueUrl;
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: config.queueName }));
  if (!QueueUrl) throw new Error(`Queue ${config.queueName} not found`);
  return QueueUrl;
}

/** The times of a person's newest counted vote and newest vote marked not counted (epoch ms). */
interface NewestVotes {
  counted: number;
  notCounted: number;
}

/** Each person's newest votes. A vote without a time is left out. */
async function newestVotes({ db, config }: CorrectDeps): Promise<Map<string, NewestVotes>> {
  const votes = scan(db, { TableName: config.votesTable, ProjectionExpression: "userId, votedAt, adultEligible" });
  const newest = new Map<string, NewestVotes>();
  for await (const vote of votes) {
    const userId = vote.userId?.S;
    const time = Date.parse(vote.votedAt?.S ?? "");
    if (!userId || Number.isNaN(time)) continue;
    const times = newest.get(userId) ?? { counted: 0, notCounted: 0 };
    const kind = isMarkedNotCounted(vote) ? "notCounted" : "counted";
    times[kind] = Math.max(times[kind], time);
    newest.set(userId, times);
  }
  return newest;
}

/** An account the restore left at an earlier answer: that answer, and when it was given, as stored. */
interface LostAnswer extends Pick<UserEligibility, "adultStatus"> {
  userId: string;
  answeredAt: string | null;
}

/** The accounts whose answer is from `restoredTo` or before, and whose votes show that they gave another one since. */
async function lostAnswers(
  { db, config }: CorrectDeps,
  restoredTo: number,
  votes: Map<string, NewestVotes>,
): Promise<LostAnswer[]> {
  const found = await mapWithConcurrency([...votes], CONCURRENCY, async ([userId, { counted, notCounted }]) => {
    const account = await loadUserEligibility({ db: db as DynamoDBClient, piiTableName: config.accountsTable, userId });
    const { adultStatus, adultStatusSetAt: answeredAt } = account;
    // An answer without a readable date is older than any vote with one. That is enough to ask an adult again, but not
    // to take back an under-18 answer.
    const time = Date.parse(answeredAt ?? "") || 0;
    if (time > restoredTo) return [];
    const isLost =
      (adultStatus === "attested_adult" && notCounted > time) ||
      (adultStatus === "self_reported_under18" && time > 0 && counted > time + VOTE_ON_ITS_WAY_MS);
    return isLost ? [{ userId, adultStatus, answeredAt }] : [];
  });
  return found.flat();
}

/** Removes the answer, unless the person has answered again since it was read or the account is being deleted. */
async function removeAnswer(
  { db, config }: CorrectDeps,
  { userId, adultStatus, answeredAt }: LostAnswer,
): Promise<void> {
  const sameDate = answeredAt === null ? "attribute_not_exists(adultStatusSetAt)" : "adultStatusSetAt = :answeredAt";
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: config.accountsTable,
        Key: { userId: { S: userId } },
        UpdateExpression: "SET updatedAt = :now REMOVE adultStatus, adultMethod, adultStatusSetAt, ageGroup",
        ConditionExpression: `adultStatus = :read AND ${sameDate} AND ${NOT_DELETING_CONDITION}`,
        ExpressionAttributeValues: {
          ":now": { S: new Date().toISOString() },
          ":read": { S: adultStatus },
          ...(answeredAt === null ? {} : { ":answeredAt": { S: answeredAt } }),
          ...NOT_DELETING_VALUES,
        },
      }),
    );
  } catch (error) {
    if ((error as { name?: string })?.name !== "ConditionalCheckFailedException") throw error;
  }
}

/** Runs one mode; the exit code. What it prints depends on the options and on an error, never on what it found. */
export async function correctAccounts(deps: CorrectDeps): Promise<0 | 1> {
  const { config, options, log = console.log } = deps;
  let doing = "";
  const start = (step: string) => {
    doing = step;
    log(`${step}...`);
  };
  const finish = (next: string): 0 => {
    log(`Done. ${next}`);
    return 0;
  };
  try {
    log(options.apply ? "Apply" : "Dry run: nothing is sent or changed");
    if (options.restoredTo === null) {
      start(`Reading the accounts (${config.accountsTable})`);
      const userIds = await accountsUnder18(deps);
      start(`Looking up the queue (${config.queueName})`);
      const QueueUrl = await restampQueueUrl(deps);
      if (!options.apply) return finish("With --apply, the correction of every account marked under 18 is queued.");

      start("Queueing the correction of every account marked under 18");
      await mapWithConcurrency(userIds, CONCURRENCY, (userId) =>
        deps.sqs.send(new SendMessageCommand({ QueueUrl, MessageBody: under18MessageBody(userId) })),
      );
      return finish(
        `It is complete when ${config.queueName} is empty and nothing new is in its dead-letter queue or in ` +
          "BillStatsAggregatorStreamDLQ.",
      );
    }

    start(`Reading the votes (${config.votesTable})`);
    const votes = await newestVotes(deps);
    start(`Reading the accounts they belong to (${config.accountsTable})`);
    const accounts = await lostAnswers(deps, options.restoredTo, votes);
    if (!options.apply) return finish("With --apply, the answer of every account the restore set back is removed.");

    start("Removing the answer of every account the restore set back");
    await mapWithConcurrency(accounts, CONCURRENCY, (account) => removeAnswer(deps, account));
    return finish("Now run it without --restored-to, for the accounts the restore left marked under 18.");
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    log(
      `Stopped (${typeof name === "string" ? name : "Error"}) at: ${doing}. Every step may be repeated: run it again.`,
    );
    return 1;
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const config = configFromEnv();
  const { region } = config;
  process.exitCode = await correctAccounts({
    db: new DynamoDBClient({ region }),
    sqs: new SQSClient({ region }),
    config,
    options,
  });
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Failed");
    process.exitCode = 1;
  });
}
