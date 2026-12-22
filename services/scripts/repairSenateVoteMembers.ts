#!/usr/bin/env node

// Repair of the member rows of stored Senate votes. Before the fix, EnrichOfficialVotes matched a roll call's voters by
// state and surname to the senators in office on the day it ran, not by the Senate's own member ID: the votes of a
// senator whose successor has the same surname were stored under the successor's Bioguide ID, and a voter nobody in
// office matched kept the raw member ID ("S428"). The roll call's own IDs are not stored, so what is stored is judged
// row by row, and only what can be proved moves:
//   - a raw member ID the checked-in table knows (src/shared/senateMemberIds.ts) becomes its Bioguide ID;
//   - a stored Bioguide ID whose senator did not serve that state on the vote's day becomes that of the one other
//     senator of that surname who did. Terms come from the two files update:senate-member-ids reads (--current and
//     --historical); a senator they do not know, no such senator or two of them, or a vote without a day: the row stays.
// No row moves to a senator the roll call already has. Only bioguideId changes; positions, names and counts stay.
//
// Dry run (the default, read-only): reads raw-bills/ (or the --guid ones) and the processed bill of each one with a
// Senate vote, and reports counts. A bill is planned for repair when its raw bill's Senate rows need it (when a refetch
// dropped them from the raw bill, the processed bill's rows of the same roll call are used, as billDiffer does).
// Counts only, never a member; bill ids of those left out or failed, and of the planned ones with --list. Ends with
//   Senate vote member plan: bills= rows= resend= held= unreadable=
//
// --apply --expect-bills <n>: n is the dry run's bills plus resend; another count stops the run before the first write
// (exit 2). Try one bill first (--guid <guid> --expect-bills 1). That bill is then no longer planned, so take the dry
// run again, once the queues are empty, for the count of the rest. It plans each bill again, rewrites the raw bill's
// Senate rows on the condition that the ETag is the one read, so a pipeline write in between is never overwritten, and
// sends {guid} to BillDifferQueue. BillDiffer patches the processed bill from it, and CongressMemberStats then writes
// the members' vote rows of that bill again and deletes the ones that were not theirs.
//
// What the write sets off, and why it stays quiet. A new raw version makes billDiffer derive every field it maintains
// and compare the bill text again, which could move the bill's row, push, or start a summary (Bedrock) for a bill that
// is behind on something else. So each bill is planned with billDiffer's own rule (planReconcile) on the raw bill as it
// would be written, and is left alone ("held") unless the patch is officialVotes alone (sponsorDetails may be added
// too, as billDiffer does for every bill that lacks it). For such a patch:
//   - billDiffer sends no summary, as the text is unchanged;
//   - createBillsManifest keeps the row's date: member votes are not news (shared/billVersionChange.ts). The priority
//     run picks bills by that date, so it has nothing new either;
//   - notificationType sends nothing: summary, title and actions are unchanged.
// A bill with no processed copy is rewritten but not sent: billDiffer would send it to billSummarizer, which takes the
// repaired rows from the raw bill when it runs anyway. No congress.gov, senate.gov or Bedrock call is made.
//
// Order: deploy EnrichOfficialVotes and CongressMemberStats first (until then an enrichment would match by name again,
// and the stats would move the repaired rows back), then this repair, then backfill:member-vote-record once
// BillDifferQueue and CongressMemberStatsQueue are empty: it also puts right the bills this script has nothing to do
// on, where only the members' vote rows were wrong.
//
// Idempotent: a repaired bill is not planned again. One whose raw bill is right while its processed bill is not (the
// run stopped before the send) counts as resend and is sent again.
//
// A held bill can be repaired once billDiffer has caught up with it: reconcile:processed-bills shows what it lacks, and
// can send it. One that script does not plan was built from this very raw version by an older rule for some field, and
// billDiffer leaves it as it is until there is a new raw version: refetch it (refetch:stale-bills, or wait for the
// poller), then run this again.

import { readFileSync } from "node:fs";
import { S3Client } from "@aws-sdk/client-s3";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

import { BillStorage, isPreconditionFailure, type StoredJson } from "../src/adapters/billStorage";
import { ProcessedBillDao, type ProcessedBillRevision } from "../src/adapters/processedBillDao";
import type { OfficialChamberVote, OfficialVoteMember, OfficialVotesBreakdown, RawBill } from "../src/models/bill";
import {
  ADDED_FIELDS,
  legacyAnchorHash,
  mergeOfficialVotes,
  needsLegacyAnchor,
  planReconcile,
  type VisibleField,
} from "../src/shared/billSourceReconcile";
import { mapWithConcurrency } from "../src/shared/concurrency";
import { computeCompleteness, usableOfficialVotes } from "../src/shared/congressVotes";
import { CORRELATION_ID_METADATA_KEY, correlationIdMessageAttributes } from "../src/shared/correlation";
import { voteRecordDayOf } from "../src/shared/memberVoteRecord";
import { senateBioguideIdOf } from "../src/shared/senateMemberIds";
import { SENATE_MEMBER_IDS } from "../src/shared/senateMemberIds.generated";
import {
  configFromEnv,
  listRawKeys,
  plainGuid,
  resolveBillDifferQueueUrl,
  type ReconcileConfig,
} from "./reconcileProcessedBills";
import { CURRENT_FILE, HISTORICAL_FILE, parseSenators, SOURCE_URL, type Senator } from "./updateSenateMemberIds";

export interface CliOptions {
  help: boolean;
  apply: boolean;
  currentPath: string;
  historicalPath: string;
  guids: string[];
  expectBills: number | null;
  concurrency: number;
  list: boolean;
}

export const DEFAULT_CONCURRENCY = 8;
const MAX_CONCURRENCY = 25;

export const parseArgs = (argv: readonly string[]): CliOptions => {
  const options: CliOptions = {
    help: false,
    apply: false,
    currentPath: "",
    historicalPath: "",
    guids: [],
    expectBills: null,
    concurrency: DEFAULT_CONCURRENCY,
    list: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const valueOf = (what: string): string => {
      const value = argv[(index += 1)];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs ${what}`);
      return value;
    };
    const wholeOf = (min: number, max: number): number => {
      const what = `a whole number from ${min} to ${max}`;
      const value = Number(valueOf(what));
      if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${arg} needs ${what}`);
      return value;
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--dry-run") options.apply = false;
    else if (arg === "--list") options.list = true;
    else if (arg === "--current") options.currentPath = valueOf("a file path");
    else if (arg === "--historical") options.historicalPath = valueOf("a file path");
    else if (arg === "--guid") {
      const guid = plainGuid(valueOf("a bill guid"));
      if (!guid) throw new Error("--guid needs a bill guid such as BILLS-119s25");
      if (!options.guids.includes(guid)) options.guids.push(guid);
    } else if (arg === "--expect-bills") options.expectBills = wholeOf(0, 1_000_000);
    else if (arg === "--concurrency") options.concurrency = wholeOf(1, MAX_CONCURRENCY);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.help) return options;
  if (!options.currentPath || !options.historicalPath) {
    throw new Error("--current and --historical are both needed (--help shows them)");
  }
  if (options.apply && options.expectBills === null) {
    throw new Error("--apply needs --expect-bills <the dry run's bills plus resend>");
  }
  return options;
};

export const USAGE = [
  "Credit stored Senate votes to the senators who cast them.",
  "",
  "Usage:",
  "  npm run repair:senate-vote-members -- --current <path> --historical <path>      Dry run: counts, no writes",
  "  npm run repair:senate-vote-members -- ... --guid BILLS-119s25 --apply --expect-bills 1      One bill first",
  "  npm run repair:senate-vote-members -- ... --apply --expect-bills <n>      The rest, by a new dry run's count",
  "",
  "Options:",
  `  --current <path>     ${CURRENT_FILE} from ${SOURCE_URL}`,
  `  --historical <path>  ${HISTORICAL_FILE} from the same place and day`,
  "  --apply              Rewrite the raw bills' Senate rows and send their guids to BillDifferQueue (the default is a",
  "                       dry run). Run it only after the EnrichOfficialVotes and CongressMemberStats fix is deployed.",
  "  --expect-bills <n>   With --apply: the dry run's bills plus resend; another count stops before a write (exit 2)",
  "  --guid <guid>        Only this bill (repeatable; a text-version suffix is ignored)",
  `  --concurrency <n>    Bills in flight (default ${DEFAULT_CONCURRENCY}, at most ${MAX_CONCURRENCY})`,
  "  --list               Print the bill ids planned, with how many rows change",
  "",
  "It never calls Congress.gov, the Senate or Bedrock, and its patches send no pushes (see the header).",
  "",
  "Environment: AWS_PROFILE, AWS_REGION / AWS_DEFAULT_REGION, BILL_STORE_BUCKET (or BUCKET_NAME),",
  "RAW_BILLS_PREFIX, BILL_DIFFER_QUEUE_URL (or BILL_DIFFER_QUEUE_NAME)",
].join("\n");

/** Refused before the first write; exit code 2. */
export class RefusedError extends Error {}

// ── Who cast a stored vote (pure) ────────────────────────────────────────────

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** "Luján (D-NM)" and "Lujan": the letters alone, without the party and state. */
const surnameKey = (value: string): string =>
  value
    .replace(/\s*\([^)]+\)\s*$/, "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");

const servedOn = (senator: Senator, state: string, day: string): boolean =>
  senator.terms.some((term) => term.state === state && term.start <= day && day <= term.end);

export type SenatorsById = ReadonlyMap<string, Senator>;

/**
 * The senators of the two files by Bioguide ID. Refuses files that lack a senator the checked-in table has: they are
 * older than the table, and with an old file a predecessor's term can seem to go on.
 */
export const senatorsById = (senators: readonly Senator[]): SenatorsById => {
  const byId = new Map(senators.map((senator) => [senator.bioguideId, senator]));
  const absent = Object.values(SENATE_MEMBER_IDS).filter((bioguideId) => !byId.has(bioguideId));
  if (absent.length > 0) {
    throw new RefusedError(
      `the two files lack ${absent.length} senators of the checked-in table: use files as new as the table's`,
    );
  }
  return byId;
};

/** What became of each member row. The first two move; the others stay as they are. */
export interface RowCounts {
  /** A raw Senate member ID the table knows. */
  fromSenateId: number;
  /** Stored under a senator who did not serve that day; the one of that state and surname who did takes it. */
  servedThen: number;
  /** The stored senator served that state on that day. */
  right: number;
  /** A raw ID the table does not know (run update:senate-member-ids). */
  unknownId: number;
  /** A Bioguide ID on a vote without a day. */
  undated: number;
  /** The stored senator did not serve that day, or is in neither file, and nobody else is proved. */
  unproven: number;
  /** Would move to a senator the roll call already has. */
  conflict: number;
}

const noRows = (): RowCounts => ({
  fromSenateId: 0,
  servedThen: 0,
  right: 0,
  unknownId: 0,
  undated: 0,
  unproven: 0,
  conflict: 0,
});

const movedRows = (counts: RowCounts): number => counts.fromSenateId + counts.servedThen;

type RowVerdict = { reason: keyof RowCounts; bioguideId: string };

const judgeRow = (member: OfficialVoteMember, day: string | null, senators: SenatorsById): RowVerdict => {
  const stored = text(member.bioguideId).toUpperCase();
  const known = senateBioguideIdOf(stored);
  if (!known) return { reason: "unknownId", bioguideId: stored };
  if (known !== stored) return { reason: "fromSenateId", bioguideId: known };
  if (!day) return { reason: "undated", bioguideId: stored };

  const state = text(member.state).toUpperCase();
  const senator = senators.get(stored);
  if (!senator) return { reason: "unproven", bioguideId: stored };
  if (servedOn(senator, state, day)) return { reason: "right", bioguideId: stored };
  const surname = surnameKey(text(member.displayName));
  const others = [...senators.values()].filter(
    (other) => other !== senator && servedOn(other, state, day) && surnameKey(other.lastName) === surname,
  );
  return others.length === 1
    ? { reason: "servedThen", bioguideId: others[0].bioguideId }
    : { reason: "unproven", bioguideId: stored };
};

/** A Senate vote's member rows with each one credited to the senator proved to have cast it. */
export const creditSenateRows = (
  vote: OfficialChamberVote | undefined,
  senators: SenatorsById,
): { members: OfficialVoteMember[]; counts: RowCounts } => {
  const members = Array.isArray(vote?.members) ? vote.members : [];
  const day = voteRecordDayOf(vote?.actionDate);
  const verdicts = members.map((member) => judgeRow(member, day, senators));
  const timesNamed = new Map<string, number>();
  for (const { bioguideId } of verdicts) timesNamed.set(bioguideId, (timesNamed.get(bioguideId) ?? 0) + 1);

  const counts = noRows();
  const credited = members.map((member, index) => {
    const { reason, bioguideId } = verdicts[index];
    const moves = reason === "fromSenateId" || reason === "servedThen";
    if (moves && timesNamed.get(bioguideId)! > 1) {
      counts.conflict += 1;
      return member;
    }
    counts[reason] += 1;
    return moves ? { ...member, bioguideId } : member;
  });
  return { members: credited, counts };
};

// ── The plan of one bill ─────────────────────────────────────────────────────

export type BillAction =
  /** No Senate member rows in the raw or the processed bill. */
  | "noSenateRows"
  /** Every row stays as it is, in both. */
  | "clean"
  /** Rewrite the raw bill, and send it unless `send` is false. */
  | "repair"
  /** The raw bill is right and the processed bill is not: send it. */
  | "resend"
  /** Rows would change, but billDiffer would do more than patch them. */
  | "held"
  | "missing";

export interface BillPlan {
  guid: string;
  key: string;
  action: BillAction;
  counts: RowCounts;
  /** For "repair": false when billDiffer has nothing to patch (no processed bill, or one that is right already). */
  send: boolean;
  noProcessed: boolean;
  /** For "repair": what to write, over which version. */
  write?: { rawBill: RawBill; raw: StoredJson<RawBill> };
}

const hasMembers = (vote: OfficialChamberVote | undefined): boolean =>
  Array.isArray(vote?.members) && vote.members.length > 0;

/** Whether billDiffer, given this raw bill, would patch the votes and nothing a reader is told about. */
const isQuietPatch = (changedFields: readonly VisibleField[], processed: ProcessedBillRevision): boolean =>
  changedFields.every(
    (field) =>
      field === "officialVotes" ||
      ((ADDED_FIELDS as readonly VisibleField[]).includes(field) && processed.bill[field] === undefined),
  );

export interface BillStore {
  storage: BillStorage;
  processedDao: ProcessedBillDao;
}

/** Read-only: what this bill needs. */
export const planBill = async (
  store: BillStore,
  senators: SenatorsById,
  key: string,
  guid: string,
): Promise<BillPlan> => {
  const plan = (action: BillAction, extra: Partial<BillPlan> = {}): BillPlan => ({
    guid,
    key,
    action,
    counts: noRows(),
    send: false,
    noProcessed: false,
    ...extra,
  });
  const raw = await store.storage.getJsonObject<RawBill>(key);
  if (!raw.value) return plan("missing");
  const content = raw.value.content as { officialVotes?: unknown } | undefined;
  const rawVotes = usableOfficialVotes(content?.officialVotes);
  if (!rawVotes?.senate) return plan("noSenateRows");

  const processed = await store.processedDao.getRevisionByGuid(guid);
  const noProcessed = !processed;
  const senate = mergeOfficialVotes(processed?.bill.officialVotes, rawVotes)?.senate;
  if (!senate || !hasMembers(senate)) return plan("noSenateRows");

  const { members, counts } = creditSenateRows(senate, senators);
  const anchorHash = needsLegacyAnchor(processed, raw)
    ? await legacyAnchorHash(store.storage, key, raw, processed?.lastModified)
    : undefined;
  const differPlan = (latest: StoredJson<RawBill>) =>
    planReconcile({ processed, raw: latest, messageGuid: guid, anchorHash });

  if (movedRows(counts) === 0) {
    const behind = creditSenateRows(processed?.bill.officialVotes?.senate, senators).counts;
    if (!processed || movedRows(behind) === 0) return plan("clean", { counts, noProcessed });
    const { kind, changedFields } = differPlan(raw);
    const quiet = kind === "patch" && isQuietPatch(changedFields, processed);
    return plan(quiet ? "resend" : "held", { counts, send: quiet });
  }

  const officialVotes: OfficialVotesBreakdown = { ...rawVotes, senate: { ...senate, members } };
  if (!hasMembers(rawVotes.senate)) officialVotes.completeness = computeCompleteness(officialVotes);
  const rawBill = { ...raw.value, content: { ...raw.value.content, officialVotes } } as RawBill;
  const repair = (send: boolean) => plan("repair", { counts, send, noProcessed, write: { rawBill, raw } });
  if (!processed) return repair(false);
  // As billDiffer will find it: a new version, whose ID nobody knows yet.
  const { kind, changedFields } = differPlan({ ...raw, value: rawBill, versionId: undefined });
  if (kind === "unchanged") return repair(false);
  if (kind === "patch" && isQuietPatch(changedFields, processed)) return repair(true);
  return plan("held", { counts });
};

// ── The run ──────────────────────────────────────────────────────────────────

type QueueSender = Pick<SQSClient, "send">;
type Log = (...args: unknown[]) => void;

export interface ScanResult {
  read: number;
  withSenateRows: number;
  rows: RowCounts;
  /** Bills to repair or resend, without their documents, in the order of their keys. */
  planned: Array<Omit<BillPlan, "write">>;
  held: string[];
  missing: string[];
  unreadable: string[];
}

export interface ApplySummary {
  repaired: number;
  resent: number;
  notSent: number;
  changedConcurrently: number;
  noLongerNeeded: number;
  failed: string[];
  /** Rewritten but not sent: run again, or send {"guid": ...} to the queue by hand. */
  enqueueFailed: string[];
}

export const REPAIR_CORRELATION_PREFIX = "senate-members-repair:";

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const scanBills = async (
  store: BillStore,
  senators: SenatorsById,
  config: ReconcileConfig,
  options: Pick<CliOptions, "guids" | "concurrency">,
  log: Log,
): Promise<ScanResult> => {
  const keys =
    options.guids.length > 0
      ? options.guids.map((guid) => `${config.rawPrefix}${guid}.json`)
      : await listRawKeys(store.storage.s3Client, config.bucket, config.rawPrefix);
  log(`Reading ${keys.length} raw bills under s3://${config.bucket}/${config.rawPrefix}`);
  const result: ScanResult = {
    read: 0,
    withSenateRows: 0,
    rows: noRows(),
    planned: [],
    held: [],
    missing: [],
    unreadable: [],
  };
  await mapWithConcurrency(keys, options.concurrency, async (key) => {
    const guid = key.slice(config.rawPrefix.length, -".json".length);
    try {
      const { write: _write, ...plan } = await planBill(store, senators, key, guid);
      if (plan.action === "missing") result.missing.push(guid);
      else if (plan.action !== "noSenateRows") {
        result.withSenateRows += 1;
        for (const reason of Object.keys(result.rows) as Array<keyof RowCounts>) {
          result.rows[reason] += plan.counts[reason];
        }
        if (plan.action === "held") result.held.push(guid);
        else if (plan.action !== "clean") result.planned.push(plan);
      }
    } catch (error) {
      result.unreadable.push(guid);
      log(`Unreadable ${key}: ${messageOf(error)}`);
    }
    result.read += 1;
    if (result.read % 1000 === 0) log(`Read ${result.read} / ${keys.length} raw bills...`);
  });
  result.planned.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const guids of [result.held, result.missing, result.unreadable]) guids.sort();
  return result;
};

/** Plans each bill again and acts on that plan, so a bill that changed since the scan is judged as it is now. */
export const applyRepairs = async (
  store: BillStore,
  sqs: QueueSender,
  queueUrl: string,
  senators: SenatorsById,
  bills: ReadonlyArray<Pick<BillPlan, "key" | "guid">>,
  { concurrency, logError, now }: { concurrency: number; logError: Log; now: () => Date },
): Promise<ApplySummary> => {
  const summary: ApplySummary = {
    repaired: 0,
    resent: 0,
    notSent: 0,
    changedConcurrently: 0,
    noLongerNeeded: 0,
    failed: [],
    enqueueFailed: [],
  };

  const applyOne = async ({ key, guid }: Pick<BillPlan, "key" | "guid">): Promise<void> => {
    const correlationId = `${REPAIR_CORRELATION_PREFIX}${now().toISOString()}:${guid}`;
    const { action, send, write } = await planBill(store, senators, key, guid);
    if (action !== "repair" && action !== "resend") {
      summary.noLongerNeeded += 1;
      return;
    }
    if (write) {
      if (!write.raw.etag) throw new Error("the raw bill came without an ETag; not overwriting it blindly");
      try {
        await store.storage.putJson(key, write.rawBill, {
          metadata: { ...(write.raw.metadata ?? {}), [CORRELATION_ID_METADATA_KEY]: correlationId },
          ifMatch: write.raw.etag,
        });
      } catch (error) {
        if (!isPreconditionFailure(error)) throw error;
        // A PUT that S3 stored but whose answer was lost is retried with the same IfMatch and fails here too; the
        // object then carries this run's correlation id and must still be sent on.
        const current = await store.storage.getJsonObject<RawBill>(key);
        if (current.metadata?.[CORRELATION_ID_METADATA_KEY] !== correlationId) {
          summary.changedConcurrently += 1;
          return;
        }
      }
      summary.repaired += 1;
    }
    if (!send) {
      summary.notSent += 1;
      return;
    }
    try {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: queueUrl,
          MessageBody: JSON.stringify({ guid }),
          ...correlationIdMessageAttributes(correlationId),
        }),
      );
      if (!write) summary.resent += 1;
    } catch (error) {
      summary.enqueueFailed.push(guid);
      logError("Could not send a bill to BillDifferQueue", { guid, error: messageOf(error) });
    }
  };

  await mapWithConcurrency(bills, concurrency, async (bill) => {
    try {
      await applyOne(bill);
    } catch (error) {
      summary.failed.push(bill.guid);
      logError("Could not repair a bill", { guid: bill.guid, error: messageOf(error) });
    }
  });
  return summary;
};

const countsLine = (counts: object): string =>
  Object.entries(counts)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(" ");

export interface RunOptions {
  s3: S3Client;
  sqs: QueueSender;
  config: ReconcileConfig;
  options: CliOptions;
  readFile?: (path: string) => string;
  log?: Log;
  logError?: Log;
  now?: () => Date;
}

/** Scans, prints the report, and repairs when `options.apply` is set. */
export const runRepair = async ({
  s3,
  sqs,
  config,
  options,
  readFile = (path) => readFileSync(path, "utf8"),
  log = console.log,
  logError = console.error,
  now = () => new Date(),
}: RunOptions): Promise<{ scan: ScanResult; summary?: ApplySummary }> => {
  log(`repair:senate-vote-members mode=${options.apply ? "APPLY" : "DRY-RUN"} bucket=${config.bucket}`);
  const senators = senatorsById([
    ...parseSenators(readFile(options.currentPath), CURRENT_FILE),
    ...parseSenators(readFile(options.historicalPath), HISTORICAL_FILE),
  ]);
  // Resolve the queue before reading anything, so --apply fails before any write when it is missing.
  const queueUrl = options.apply ? await resolveBillDifferQueueUrl(sqs, config) : "";
  const store: BillStore = {
    storage: new BillStorage(s3, config.bucket),
    processedDao: new ProcessedBillDao(s3, config.bucket),
  };

  const scan = await scanBills(store, senators, config, options, log);
  const repairs = scan.planned.filter((plan) => plan.action === "repair");
  const resend = scan.planned.length - repairs.length;
  log(`raw bills: read=${scan.read} withSenateRows=${scan.withSenateRows} missing=${scan.missing.length}`);
  log(`member rows: ${countsLine(scan.rows)}`);
  log(
    `to repair: withoutProcessedBill=${repairs.filter((plan) => plan.noProcessed).length} ` +
      `processedAlreadyRight=${repairs.filter((plan) => !plan.send && !plan.noProcessed).length}`,
  );
  if (options.list) {
    for (const plan of scan.planned) log(`  ${plan.guid} ${plan.action} rows=${movedRows(plan.counts)}`);
  }
  if (scan.held.length > 0) {
    log(
      "held, billDiffer would do more than patch the votes (reconcile:processed-bills shows what they lack; one it " +
        `does not plan needs a refetch first): ${scan.held.join(", ")}`,
    );
  }
  if (scan.missing.length > 0) log(`missing: ${scan.missing.join(", ")}`);
  log(
    `Senate vote member plan: bills=${repairs.length} ` +
      `rows=${repairs.reduce((sum, plan) => sum + movedRows(plan.counts), 0)} resend=${resend} ` +
      `held=${scan.held.length} unreadable=${scan.unreadable.length}`,
  );
  if (!options.apply) return { scan };

  if (options.expectBills !== scan.planned.length) {
    throw new RefusedError(
      `--expect-bills ${String(options.expectBills)} but ${scan.planned.length} bills are planned; ` +
        "nothing was written, take the dry run again",
    );
  }
  const summary = await applyRepairs(store, sqs, queueUrl, senators, scan.planned, {
    concurrency: options.concurrency,
    logError,
    now,
  });
  log(
    `Senate vote member repair: repaired=${summary.repaired} resent=${summary.resent} notSent=${summary.notSent} ` +
      `changedConcurrently=${summary.changedConcurrently} noLongerNeeded=${summary.noLongerNeeded} ` +
      `failed=${summary.failed.length} enqueueFailed=${summary.enqueueFailed.length}`,
  );
  if (summary.failed.length > 0) log(`failed: ${summary.failed.join(", ")}`);
  if (summary.enqueueFailed.length > 0) log(`not sent, run again: ${summary.enqueueFailed.join(", ")}`);
  return { scan, summary };
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const config = configFromEnv();
  const { scan, summary } = await runRepair({
    s3: new S3Client({ region: config.region }),
    sqs: new SQSClient({ region: config.region }),
    config,
    options,
  });
  if (scan.unreadable.length > 0 || summary?.failed.length || summary?.enqueueFailed.length) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Senate vote member repair stopped: ${messageOf(error)}`);
    process.exitCode = error instanceof RefusedError ? 2 : 1;
  });
}
