#!/usr/bin/env node

// How far bills got (STAGE-VIEW): counts the stored processed bills per stage, as CreateBillsManifest would write it on
// each manifest row (src/shared/billStages.ts), and per group of the shared table (contracts/tables/bill-stages.v1.json),
// for each Congress as if it sat and as if it had ended. It is the dry run before the replay that adds the stage to the
// rows there already, and it prints what a person should look at before that:
//   - every passed_both_differ bill: once a Congress has ended, these are the bills both chambers passed that never
//     became one text;
//   - every reported bill, and every bill whose text says a committee reported it without one of the codes the rule
//     reads (the government's list of those codes says it is not complete). Neither changes a bill's group, as reported
//     and committee bills share one;
//   - every bill its chamber put aside for good without a vote on that (tabled by consent or through a rule, or postponed
//     indefinitely), which counts as in committee, and that is not quite true of it;
//   - every bill presented to the President without a passage by both chambers in its actions: a vote is missing there,
//     or congress.gov made a mistake;
//   - with --list <stage>, every bill of that stage, with its days and its latest action.
//
// Strictly read-only: it lists processed-bills/ and reads each bill once (ListObjectsV2, GetObject); a few minutes for a
// whole Congress. With --dir it reads saved processed bills from a folder instead and makes no AWS call. It writes no
// file. The last line is
//   Bill stages: bills= differ= reported= uncoded= putAside= presentedEarly= undated= unreadable=
// where undated counts the stages without a day.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

import {
  BILL_STAGE_TABLE_V1,
  BILL_STAGE_VALUES_V1,
  type BillStageGroupEntryV1,
  type BillStageV1,
} from "../src/contracts";
import { parseBillGuid } from "../src/shared/billCompanions";
import { billIntroducedDate, latestManifestAction } from "../src/shared/billManifestFacts";
import { chamberPassageDates, deriveBillVetoedFromActions } from "../src/shared/billOutcomes";
import {
  billStageFacts,
  billStageGroup,
  isPresentedAction,
  isPutAsideAction,
  isReportedAction,
  type BillStageFacts,
} from "../src/shared/billStages";
import { mapWithConcurrency } from "../src/shared/concurrency";
import { documentActions } from "./listVetoedBills";

type Log = (...args: unknown[]) => void;

// ─── Configuration and arguments ────────────────────────────────────────────

const DEFAULT_CONCURRENCY = 16;
const MAX_CONCURRENCY = 32;

export interface CliOptions {
  help: boolean;
  /** A folder of saved processed bills to read instead of the bucket; null for the bucket. */
  dir: string | null;
  /** The stages whose bills are printed. */
  list: BillStageV1[];
  concurrency: number;
}

const isStage = (value: string): value is BillStageV1 => (BILL_STAGE_VALUES_V1 as readonly string[]).includes(value);

export const parseArgs = (argv: readonly string[]): CliOptions => {
  const options: CliOptions = { help: false, dir: null, list: [], concurrency: DEFAULT_CONCURRENCY };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    const value = argv[(index += 1)] ?? "";
    if (arg === "--dir") {
      if (!value || value.startsWith("--")) throw new Error("--dir needs a folder of saved processed bills");
      options.dir = value;
    } else if (arg === "--list") {
      if (!isStage(value)) throw new Error(`--list needs one of ${BILL_STAGE_VALUES_V1.join(", ")}`);
      options.list.push(value);
    } else if (arg === "--concurrency") {
      const count = Number(value);
      if (!Number.isInteger(count) || count < 1 || count > MAX_CONCURRENCY) {
        throw new Error(`--concurrency needs a whole number from 1 to ${MAX_CONCURRENCY}`);
      }
      options.concurrency = count;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
};

const USAGE = [
  "Count the stored processed bills per stage and per group of the shared stage table (STAGE-VIEW). Read-only.",
  "",
  "Usage:",
  "  npm run count:bill-stages                          Every stored bill",
  "  npm run count:bill-stages -- --dir <folder>        Saved processed bills (*.json) from a folder, without AWS",
  "",
  "Options:",
  "  --list <stage>       Print every bill of this stage too (repeatable)",
  `  --concurrency <n>    Bills read at once (default ${DEFAULT_CONCURRENCY}, at most ${MAX_CONCURRENCY})`,
  "",
  "AWS calls: ListObjectsV2 of the processed-bills prefix, and one GetObject per bill.",
  "Exit codes: 0 done; 1 a bill could not be read, or a usage error.",
  "",
  "Environment: AWS_PROFILE, AWS_REGION / AWS_DEFAULT_REGION, BILL_STORE_BUCKET (or BUCKET_NAME),",
  "PROCESSED_BILLS_PREFIX",
].join("\n");

// ─── Where the bills come from ───────────────────────────────────────────────

/** The processed bills to count: their names, and one bill's JSON by its name. */
export interface BillSource {
  describe: string;
  names(): Promise<string[]>;
  read(name: string): Promise<string>;
}

const isBillFile = (name: string): boolean => /^BILLS-[^/]+\.json$/i.test(name);

export const folderSource = (dir: string): BillSource => ({
  describe: dir,
  names: async () => readdirSync(dir).filter(isBillFile),
  read: async (name) => readFileSync(join(dir, name), "utf8"),
});

export const bucketSource = (s3: Pick<S3Client, "send">, bucket: string, prefix: string): BillSource => ({
  describe: `s3://${bucket}/${prefix}`,
  names: async () => {
    const names: string[] = [];
    let token: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
      );
      names.push(...(page.Contents ?? []).map(({ Key = "" }) => Key.slice(prefix.length)).filter(isBillFile));
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return names;
  },
  read: async (name) => {
    const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}${name}` }));
    return (await Body?.transformToString()) ?? "";
  },
});

// ─── One bill ────────────────────────────────────────────────────────────────

/** A counted bill: its stage and what a person needs to judge it. */
export interface CountedBill extends BillStageFacts {
  guid: string;
  congress: string;
  status: string;
  latest: string;
  /** A line that says a committee reported it, when no action has one of the codes; null otherwise. */
  uncodedReport: string | null;
  /** Its chamber put it aside for good, and its stage does not say so: it counts as in committee. */
  putAside: boolean;
  /** Presented to the President, though its actions do not show that both chambers passed it. */
  presentedEarly: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const REPORTED_TEXT = /\breported (?:by|to senate by|an original measure)\b/i;
const ORDERED_REPORTED = /\bordered to be reported\b/i;

/** The stages of a bill both chambers passed as one text, as every bill is that is presented to the President. */
const PASSED_AS_ONE: ReadonlySet<BillStageV1> = new Set(["law", "vetoed", "passed_both"]);

/** The bill's stage from its stored document, from the facts CreateBillsManifest puts on its row. */
export const countBill = (name: string, json: string): CountedBill => {
  const guid = parseBillGuid(name.replace(/\.json$/i, ""));
  if (!guid) throw new Error("not a bill guid");
  const document: unknown = JSON.parse(json);
  const actions = documentActions(document);
  const status = asRecord(asRecord(asRecord(document).content).rawSnapshot).billStatus ?? asRecord(document).billStatus;
  const latest = latestManifestAction(actions);
  const has = (test: (action: Record<string, unknown>) => boolean) => actions.some((action) => test(asRecord(action)));
  const report = has(isReportedAction)
    ? undefined
    : actions
        .map((action) => String(asRecord(action).text ?? ""))
        .find((text) => REPORTED_TEXT.test(text) && !ORDERED_REPORTED.test(text));
  const facts = billStageFacts({
    billType: guid.billType,
    ...(typeof status === "string" ? { billStatus: status } : {}),
    vetoed: deriveBillVetoedFromActions(actions),
    passages: chamberPassageDates(actions),
    introducedDate: billIntroducedDate(undefined, actions),
    actions,
  });
  return {
    guid: guid.plainGuid,
    congress: String(guid.congress),
    status: typeof status === "string" ? status : "(none)",
    latest: latest ? `${latest.actionDate} ${latest.text ?? ""}`.trim() : "(none)",
    uncodedReport: report ?? null,
    putAside: billStageGroup(facts.stage, false) === "in_committee" && has(isPutAsideAction),
    presentedEarly: !PASSED_AS_ONE.has(facts.stage) && has(isPresentedAction),
    ...facts,
  };
};

// ─── The run ─────────────────────────────────────────────────────────────────

export interface CountSummary {
  bills: number;
  differ: number;
  reported: number;
  uncoded: number;
  putAside: number;
  presentedEarly: number;
  undated: number;
  unreadable: number;
}

const billLine = (bill: CountedBill): string =>
  `  ${bill.guid} ${bill.status}: ${bill.stage} on ${bill.stageOn ?? "(no day)"}; last floor step ` +
  `${bill.lastFloorOn ?? "none"}; latest ${bill.latest.slice(0, 160)}`;

const groupCounts = (bills: readonly CountedBill[], groups: readonly BillStageGroupEntryV1[], ended: boolean): string =>
  groups
    .map(({ group, title }) => `${title} ${bills.filter((bill) => billStageGroup(bill.stage, ended) === group).length}`)
    .join(" | ");

/** Counts every bill of the source and prints the counts and the lists (the output is described at the top). */
export const runCountBillStages = async (
  source: BillSource,
  options: Pick<CliOptions, "list" | "concurrency">,
  log: Log = console.log,
): Promise<{ exitCode: 0 | 1; summary: CountSummary }> => {
  log(`count:bill-stages from ${source.describe} (read-only)`);
  const names = (await source.names()).sort();
  let unreadable = 0;
  const counted = await mapWithConcurrency(names, options.concurrency, async (name) => {
    try {
      return countBill(name, await source.read(name));
    } catch (error) {
      unreadable += 1;
      log(`  unreadable ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  });
  const bills = counted.filter((bill) => bill !== null);

  for (const congress of [...new Set(bills.map((bill) => bill.congress))].sort((a, b) => Number(a) - Number(b))) {
    const own = bills.filter((bill) => bill.congress === congress);
    log(`Congress ${congress}: ${own.length} bills`);
    for (const { stage } of BILL_STAGE_TABLE_V1.stages) {
      log(`  ${stage.padEnd(20)}${String(own.filter((bill) => bill.stage === stage).length).padStart(7)}`);
    }
    log(`  While it sits: ${groupCounts(own, BILL_STAGE_TABLE_V1.groups, false)}`);
    log(`  Once it has ended: ${groupCounts(own, BILL_STAGE_TABLE_V1.endedGroups, true)}`);
  }

  const listed = [...new Set<BillStageV1>(["passed_both_differ", "reported", ...options.list])];
  for (const stage of listed) {
    const own = bills.filter((bill) => bill.stage === stage);
    log(`${stage}: ${own.length}`);
    for (const bill of own) log(billLine(bill));
  }
  const uncoded = bills.filter((bill) => bill.uncodedReport !== null);
  log(`Reported by a committee in words, without a code the rule reads: ${uncoded.length}`);
  for (const bill of uncoded) log(`  ${bill.guid} ${bill.stage}: ${bill.uncodedReport?.slice(0, 160)}`);

  const putAside = bills.filter((bill) => bill.putAside);
  log(`Put aside by its chamber, and counted as in committee: ${putAside.length}`);
  for (const bill of putAside) log(billLine(bill));
  const presentedEarly = bills.filter((bill) => bill.presentedEarly);
  log(`Presented to the President, without a passage by both chambers: ${presentedEarly.length}`);
  for (const bill of presentedEarly) log(billLine(bill));

  const count = (test: (bill: CountedBill) => boolean) => bills.filter(test).length;
  const summary: CountSummary = {
    bills: bills.length,
    differ: count((bill) => bill.stage === "passed_both_differ"),
    reported: count((bill) => bill.stage === "reported"),
    uncoded: uncoded.length,
    putAside: putAside.length,
    presentedEarly: presentedEarly.length,
    undated: count((bill) => bill.stageOn === undefined),
    unreadable,
  };
  log(
    "Bill stages: " +
      Object.entries(summary)
        .map(([name, value]) => `${name}=${value}`)
        .join(" "),
  );
  return { exitCode: unreadable > 0 ? 1 : 0, summary };
};

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const { env } = process;
  const source =
    options.dir !== null
      ? folderSource(options.dir)
      : bucketSource(
          new S3Client({ region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1" }),
          env.BILL_STORE_BUCKET || env.BUCKET_NAME || "billboard-bill-store-bucket",
          env.PROCESSED_BILLS_PREFIX || "processed-bills/",
        );
  const { exitCode } = await runCountBillStages(source, options);
  process.exitCode = exitCode;
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Counting bill stages failed", error);
    process.exitCode = 1;
  });
}
