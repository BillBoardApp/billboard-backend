import type { S3Client } from "@aws-sdk/client-s3";
import type { SQSClient, SendMessageCommandInput } from "@aws-sdk/client-sqs";
import { FakeVersionedS3, preconditionFailed, type FakeS3Command } from "./fakeVersionedS3";

let mockS3: FakeVersionedS3;
jest.mock("@aws-sdk/client-s3", () => require("./fakeVersionedS3").mockS3Module(() => mockS3));
jest.mock("../shared/senateMemberIds.generated", () => ({
  SENATE_MEMBER_IDS_SOURCE: { asOf: "2026-12-22" },
  SENATE_MEMBER_IDS: { S101: "P000001", S102: "N000001", S103: "O000001" },
}));

import { configFromEnv, type ReconcileConfig } from "../../scripts/reconcileProcessedBills";
import {
  creditSenateRows,
  parseArgs,
  RefusedError,
  runRepair,
  senatorsById,
  USAGE,
  type CliOptions,
} from "../../scripts/repairSenateVoteMembers";
import { parseSenators } from "../../scripts/updateSenateMemberIds";
import type { OfficialChamberVote, ProcessedBillDocument, RawBill } from "../models/bill";
import {
  applyDerivedFields,
  planReconcile,
  processedSourceMetadata,
  sourceTextHash,
} from "../shared/billSourceReconcile";
import { classifyBillVersionChange, manifestDateBasis, manifestDateMoves } from "../shared/billVersionChange";

const config: ReconcileConfig = configFromEnv({});
const NOW = new Date("2027-01-15T12:00:00.000Z");
const QUEUE_URL = "https://sqs.example.test/BillDifferQueue";

// ── The two files ───────────────────────────────────────────────────────────

const person = (bioguide: string, last: string, state: string, start: string, end: string) => ({
  id: { bioguide },
  name: { last },
  terms: [{ type: "sen", state, start, end }],
});
/** A predecessor and a successor with the same surname and state, and the state's other senator. */
const HISTORICAL = [person("P000001", "Example", "SC", "2021-01-03", "2026-07-11")];
const CURRENT = [
  person("N000001", "Example", "SC", "2026-07-14", "2027-01-03"),
  person("O000001", "Other", "SC", "2023-01-03", "2029-01-03"),
  person("L000001", "Luján", "NM", "2021-01-03", "2027-01-03"),
  person("M000001", "Lujan", "NM", "2009-01-03", "2015-01-03"),
];
const senators = senatorsById(parseSenators(JSON.stringify([...CURRENT, ...HISTORICAL]), "both"));

// ── Bills ───────────────────────────────────────────────────────────────────

const row = (bioguideId: string, displayName = "Example (R-SC)", state = "SC", votePosition = "Yea") => ({
  bioguideId,
  displayName,
  party: "R",
  state,
  votePosition,
});
type Row = ReturnType<typeof row>;
const other = row("O000001", "Other (R-SC)", "SC", "Nay");

const senateVote = (members: Row[], actionDate: string | undefined = "2026-03-05T14:30:00.000Z") => ({
  yea: 1,
  nay: 1,
  present: 0,
  notVoting: 0,
  totalCounted: 2,
  actionCode: "17000",
  ...(actionDate ? { actionDate } : {}),
  resultText: "Passed Senate by Yea-Nay Vote. 1 - 1.",
  memberDataAvailable: members.length > 0,
  members,
});

type SenateVote = ReturnType<typeof senateVote>;
interface RawFixture {
  [field: string]: unknown;
  metadata: { guid: string; [field: string]: unknown };
  content: {
    [field: string]: unknown;
    billXML: string;
    actions: { actions: Array<Record<string, unknown>> };
    officialVotes?: { [field: string]: unknown; senate?: SenateVote };
  };
}

const rawBill = (number: string, senate: SenateVote | null): RawFixture => ({
  schemaVersion: 1,
  kind: "raw",
  storedAt: "2026-10-29T08:00:00.000Z",
  identifier: { congress: "119", billType: "s", billNumber: number },
  metadata: { guid: `BILLS-119s${number}`, title: "A title", fetchedAt: "2026-10-29T07:59:00.000Z" },
  content: {
    billXML: "<bill/>",
    actions: { actions: [{ actionCode: "17000", actionDate: "2026-03-05", text: "Passed Senate by Yea-Nay Vote." }] },
    ...(senate
      ? {
          officialVotes: {
            senate,
            lastSyncedAt: "2026-10-29T08:00:00.000Z",
            source: "congress_api",
            completeness: "complete",
          },
        }
      : {}),
  },
});

const RAW = (guid: string) => `raw-bills/${guid}.json`;
const PROCESSED = (guid: string) => `processed-bills/${guid}.json`;

/** The bill with a sponsor, as congress.gov gives one. */
const withSponsor = (bill: RawFixture): RawFixture => {
  const sponsor = { bioguideId: "O000001", fullName: "Sen. Other, Robin [R-SC]", party: "R", state: "SC" };
  bill.content.bill = { bill: { sponsors: [sponsor] } };
  return bill;
};

/** Stores the raw bill and, unless told otherwise, the processed bill billDiffer built from it, with `change` made. */
const seed = (
  bill: RawFixture,
  { processed = true, change }: { processed?: boolean; change?: (document: ProcessedBillDocument) => void } = {},
) => {
  const { guid } = bill.metadata;
  const rawVersion = mockS3.put(RAW(guid), bill, { "correlation-id": `fetch:${guid}`, "source-x": "kept" });
  if (!processed) return;
  // A copy, as it shares its vote rows with the raw bill.
  const document = structuredClone(
    applyDerivedFields(
      {
        guid,
        title: "A title",
        billStatus: "New",
        storedAt: "2026-10-29T08:01:00.000Z",
      } as unknown as ProcessedBillDocument,
      bill as unknown as RawBill,
    ),
  );
  change?.(document);
  mockS3.put(
    PROCESSED(guid),
    document,
    processedSourceMetadata({
      textHash: sourceTextHash(bill as unknown as RawBill),
      rawVersion,
      fetchedAt: String(bill.metadata.fetchedAt),
    }),
  );
};

/** Credits the bill's first Senate row to this member. */
const creditFirstRow = (bioguideId: string) => (document: ProcessedBillDocument) => {
  document.officialVotes!.senate!.members[0].bioguideId = bioguideId;
};

/** What billDiffer does with a sent bill: its own plan, and the patch stored. */
const runBillDiffer = (guid: string) => {
  const stored = mockS3.current(PROCESSED(guid))!;
  const raw = mockS3.current(RAW(guid))!;
  const before = JSON.parse(stored.body) as ProcessedBillDocument;
  const plan = planReconcile({
    processed: { bill: before, key: PROCESSED(guid), location: "flat", etag: stored.etag, metadata: stored.metadata },
    raw: { value: JSON.parse(raw.body) as RawBill, versionId: raw.versionId, etag: raw.etag },
    messageGuid: guid,
  });
  if (plan.next && plan.source) mockS3.put(PROCESSED(guid), plan.next, processedSourceMetadata(plan.source));
  return { plan, before, after: mockS3.json<ProcessedBillDocument>(PROCESSED(guid))! };
};

const rawOf = (guid: string) => mockS3.json<RawFixture>(RAW(guid))!;
const rawIds = (guid: string) => rawOf(guid).content.officialVotes!.senate!.members.map((member) => member.bioguideId);

// ── The run ─────────────────────────────────────────────────────────────────

const fakeSqs = ({ failSend = false } = {}) => {
  const sent: SendMessageCommandInput[] = [];
  const send = jest.fn(async (command: { constructor: { name: string }; input: SendMessageCommandInput }) => {
    if (command.constructor.name === "GetQueueUrlCommand") return { QueueUrl: QUEUE_URL };
    if (failSend) throw new Error("SQS unavailable");
    sent.push(command.input);
    return { MessageId: "m" };
  });
  return { sqs: { send } as unknown as Pick<SQSClient, "send">, sent };
};
const sentGuids = (sent: SendMessageCommandInput[]) =>
  sent.map((input) => (JSON.parse(input.MessageBody!) as { guid: string }).guid).sort();
const writes = () => mockS3.calls.filter((call) => call.__cmd === "PutObject").map((call) => call.input.Key);

const run = async (
  extra: Partial<CliOptions> = {},
  queue = fakeSqs(),
  send: (command: FakeS3Command) => Promise<unknown> = (command) => mockS3.send(command),
) => {
  const lines: string[] = [];
  const result = await runRepair({
    s3: { send } as unknown as S3Client,
    sqs: queue.sqs,
    config,
    options: { ...parseArgs(["--current", "current", "--historical", "historical"]), ...extra },
    readFile: (path) => JSON.stringify(path === "current" ? CURRENT : HISTORICAL),
    log: (...args) => lines.push(args.join(" ")),
    logError: () => undefined,
    now: () => NOW,
  });
  return { ...result, output: lines.join("\n"), sent: queue.sent };
};
const apply = (expectBills: number, extra: Partial<CliOptions> = {}, ...rest: [ReturnType<typeof fakeSqs>?]) =>
  run({ apply: true, expectBills, ...extra }, ...rest);

beforeEach(() => {
  mockS3 = new FakeVersionedS3();
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

describe("creditSenateRows", () => {
  const credit = (members: Row[], actionDate?: string) => {
    const vote = senateVote(members, actionDate) as unknown as OfficialChamberVote;
    const result = creditSenateRows(vote, senators);
    const counted = Object.entries(result.counts).filter(([, count]) => count > 0);
    return { ids: result.members.map((member) => member.bioguideId), counts: Object.fromEntries(counted) };
  };

  it("moves a successor's row to the predecessor who served that day, and leaves the others", () => {
    expect(credit([row("N000001"), other])).toEqual({
      ids: ["P000001", "O000001"],
      counts: { servedThen: 1, right: 1 },
    });
  });

  it("leaves the successor's own votes, from the first day on", () => {
    expect(credit([row("N000001")], "2026-07-14T10:00:00.000Z")).toEqual({ ids: ["N000001"], counts: { right: 1 } });
    expect(credit([row("P000001")], "2026-07-11T10:00:00.000Z")).toEqual({ ids: ["P000001"], counts: { right: 1 } });
  });

  it("maps a raw Senate member ID through the table, also on a vote without a day, and keeps one it does not know", () => {
    expect(credit([row("S101"), row("S999", "New (D-NY)", "NY")], "March 5")).toEqual({
      ids: ["P000001", "S999"],
      counts: { fromSenateId: 1, unknownId: 1 },
    });
  });

  it("matches a surname without its accent", () => {
    expect(credit([row("M000001", "Lujan (D-NM)", "NM")])).toEqual({ ids: ["L000001"], counts: { servedThen: 1 } });
  });

  it.each<[string, Row, string | undefined, string]>([
    ["a vote without a day", row("N000001"), "March 5", "undated"],
    ["a day nobody of that surname served", row("N000001"), "2026-07-12T10:00:00.000Z", "unproven"],
    ["another surname", row("N000001", "Someone (R-SC)"), undefined, "unproven"],
    ["another state", row("N000001", "Example (R-NM)", "NM"), undefined, "unproven"],
    ["a senator the files do not know", row("Z000009"), undefined, "unproven"],
  ])("leaves a row it cannot prove: %s", (_what, member, actionDate, reason) => {
    expect(credit([member], actionDate)).toEqual({ ids: [member.bioguideId], counts: { [reason]: 1 } });
  });

  it("leaves a row when two others of that surname and state served that day", () => {
    const twins = senatorsById(
      parseSenators(
        JSON.stringify([...CURRENT, ...HISTORICAL, person("Q000001", "Example", "SC", "2020-01-03", "2027-01-03")]),
        "both",
      ),
    );
    const vote = senateVote([row("N000001")]) as unknown as OfficialChamberVote;
    expect(creditSenateRows(vote, twins).counts).toMatchObject({ servedThen: 0, unproven: 1 });
  });

  it("never credits one senator twice in a roll call", () => {
    expect(credit([row("N000001"), row("P000001")])).toEqual({
      ids: ["N000001", "P000001"],
      counts: { right: 1, conflict: 1 },
    });
    expect(credit([row("N000001"), row("S101")])).toEqual({ ids: ["N000001", "S101"], counts: { conflict: 2 } });
  });
});

describe("repairSenateVoteMembers", () => {
  it("reports counts and writes nothing in a dry run, without naming a member", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    seed(rawBill("2", senateVote([row("S101"), other])));
    seed(rawBill("3", senateVote([row("P000001"), other])));
    seed(rawBill("4", null));

    const { scan, sent, output } = await run({ list: true });

    expect(scan).toMatchObject({ read: 4, withSenateRows: 3, held: [], unreadable: [] });
    expect(output).toContain(
      "member rows: fromSenateId=1 servedThen=1 right=4 unknownId=0 undated=0 unproven=0 conflict=0",
    );
    expect(output).toContain("  BILLS-119s1 repair rows=1\n  BILLS-119s2 repair rows=1");
    expect(output).toMatch(/Senate vote member plan: bills=2 rows=2 resend=0 held=0 unreadable=0$/);
    expect(output).not.toMatch(/Example|[NPO]000001|S101/);
    expect(writes()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("rewrites only the member ID, over the version read, and sends the bill to billDiffer", async () => {
    const bill = rawBill("1", senateVote([row("N000001"), other]));
    seed(bill);
    seed(rawBill("3", senateVote([row("P000001"), other])));
    const etag = mockS3.current(RAW("BILLS-119s1"))!.etag;

    const { summary, sent } = await apply(1);

    expect(summary).toMatchObject({ repaired: 1, resent: 0, notSent: 0, failed: [], enqueueFailed: [] });
    const { officialVotes } = bill.content;
    expect(rawOf("BILLS-119s1")).toEqual({
      ...bill,
      content: { ...bill.content, officialVotes: { ...officialVotes, senate: senateVote([row("P000001"), other]) } },
    });
    expect(writes()).toEqual([RAW("BILLS-119s1")]);
    const put = mockS3.commands("PutObject", RAW("BILLS-119s1"))[0].input;
    const correlationId = "senate-members-repair:2027-01-15T12:00:00.000Z:BILLS-119s1";
    expect(put.IfMatch).toBe(etag);
    expect(put.Metadata).toEqual({ "correlation-id": correlationId, "source-x": "kept" });
    expect(sentGuids(sent)).toEqual(["BILLS-119s1"]);
    expect(sent[0].MessageAttributes!.correlationId.StringValue).toBe(correlationId);
  });

  it("sets off a votes patch only: no summary, no new date for the row, nothing to push; and then finds nothing", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    await apply(1);

    const { plan, before, after } = runBillDiffer("BILLS-119s1");
    expect(plan).toMatchObject({ kind: "patch", changedFields: ["officialVotes"] });
    expect(after.officialVotes!.senate!.members[0].bioguideId).toBe("P000001");
    expect(classifyBillVersionChange(before, after).changeClass).toBe("detail_only");
    const textHash = mockS3.current(PROCESSED("BILLS-119s1"))!.metadata!["source-text-hash"];
    expect(manifestDateMoves(manifestDateBasis(before, textHash), manifestDateBasis(after, textHash))).toEqual([]);

    const again = await run();
    expect(again.output).toMatch(/plan: bills=0 rows=0 resend=0 held=0 unreadable=0$/);
  });

  it("plans one bill fewer once the first one is repaired, so the rest needs a new dry run's count", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    seed(rawBill("2", senateVote([row("S101"), other])));
    expect((await run()).output).toMatch(/plan: bills=2 /);
    await apply(1, { guids: ["BILLS-119s1"] });
    runBillDiffer("BILLS-119s1");

    await expect(apply(2)).rejects.toThrow(RefusedError);
    expect((await run()).output).toMatch(/plan: bills=1 /);
    expect((await apply(1)).summary).toMatchObject({ repaired: 1 });
  });

  it("refuses another count than the dry run's before it writes anything", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    await expect(apply(2)).rejects.toThrow(RefusedError);
    expect(writes()).toEqual([]);
    expect(await apply(1, { guids: ["BILLS-119s1"] })).toMatchObject({ summary: { repaired: 1 } });
  });

  it.each<[string, (bill: RawFixture) => void]>([
    [
      "a newer action",
      (bill) =>
        bill.content.actions.actions.push({
          actionCode: "36000",
          actionDate: "2026-11-01",
          text: "Became Public Law.",
        }),
    ],
    ["another text", (bill) => (bill.content.billXML = "<bill>new</bill>")],
  ])("holds a bill whose raw bill has %s billDiffer has not handled yet", async (_what, change) => {
    const bill = rawBill("1", senateVote([row("N000001"), other]));
    seed(bill);
    change(bill);
    mockS3.put(RAW("BILLS-119s1"), bill);

    const { scan, output } = await run();

    expect(scan).toMatchObject({ planned: [], held: ["BILLS-119s1"] });
    expect(output).toContain("held=1");
    expect(await apply(0)).toMatchObject({ summary: { repaired: 0 }, sent: [] });
    expect(writes()).toEqual([]);
  });

  it("repairs a bill whose processed copy lacks the sponsor's details, which billDiffer then adds too", async () => {
    seed(withSponsor(rawBill("1", senateVote([row("N000001"), other]))), {
      change: (document) => delete document.sponsorDetails,
    });

    const { summary, sent } = await apply(1);

    expect(summary).toMatchObject({ repaired: 1, notSent: 0 });
    expect(sentGuids(sent)).toEqual(["BILLS-119s1"]);
    expect(runBillDiffer("BILLS-119s1").plan).toMatchObject({
      kind: "patch",
      changedFields: ["sponsorDetails", "officialVotes"],
    });
  });

  it("holds a bill whose sponsor's details would change, until a refetch lets billDiffer catch up", async () => {
    const guid = "BILLS-119s1";
    const bill = withSponsor(rawBill("1", senateVote([row("N000001"), other])));
    // Built from this same raw version, before the details had a title: nothing makes billDiffer derive them again.
    seed(bill, { change: (document) => delete document.sponsorDetails![0].title });

    const { scan, output } = await run();
    expect(scan).toMatchObject({ planned: [], held: [guid] });
    expect(output).toMatch(/^held, .*reconcile:processed-bills.*refetch.*: BILLS-119s1$/m);
    expect(runBillDiffer(guid).plan).toMatchObject({ kind: "unchanged", reason: "same_raw_version" });

    mockS3.put(RAW(guid), { ...bill, storedAt: "2026-12-30T08:00:00.000Z" });
    expect(runBillDiffer(guid).plan).toMatchObject({ kind: "patch", changedFields: ["sponsorDetails"] });
    expect((await run()).output).toMatch(/plan: bills=1 rows=1 resend=0 held=0/);
  });

  it("holds, and does not resend, a bill whose raw bill is right but has another text, so no summary starts", async () => {
    const bill = rawBill("1", senateVote([row("P000001"), other]));
    seed(bill, { change: creditFirstRow("N000001") });
    bill.content.billXML = "<bill>new</bill>";
    mockS3.put(RAW("BILLS-119s1"), bill);
    expect(rawIds("BILLS-119s1")).toEqual(["P000001", "O000001"]);

    expect((await run()).scan).toMatchObject({ planned: [], held: ["BILLS-119s1"] });
    expect((await apply(0)).sent).toEqual([]);
  });

  it("rewrites a raw bill whose processed bill is right already, and sends nothing", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])), { change: creditFirstRow("P000001") });

    const { summary, sent, output } = await apply(1);

    expect(output).toContain("processedAlreadyRight=1");
    expect(summary).toMatchObject({ repaired: 1, notSent: 1 });
    expect(rawIds("BILLS-119s1")).toEqual(["P000001", "O000001"]);
    expect(sent).toEqual([]);
  });

  it("rewrites a bill without a processed copy but does not send it, so no summary starts", async () => {
    seed(rawBill("1", senateVote([row("S101"), other])), { processed: false });
    const { summary, sent, output } = await apply(1);
    expect(output).toContain("withoutProcessedBill=1");
    expect(summary).toMatchObject({ repaired: 1, notSent: 1 });
    expect(rawIds("BILLS-119s1")).toEqual(["P000001", "O000001"]);
    expect(sent).toEqual([]);
  });

  it("repairs the processed bill's rows when a refetch dropped them from the raw bill", async () => {
    const bill = rawBill("1", senateVote([row("N000001"), other]));
    seed(bill);
    const { officialVotes } = bill.content;
    bill.content.officialVotes = { ...officialVotes, completeness: "partial", senate: senateVote([]) };
    mockS3.put(RAW("BILLS-119s1"), bill);

    expect((await apply(1)).summary).toMatchObject({ repaired: 1 });

    expect(rawIds("BILLS-119s1")).toEqual(["P000001", "O000001"]);
    expect(rawOf("BILLS-119s1").content.officialVotes).toMatchObject({
      completeness: "complete",
      senate: { memberDataAvailable: true },
    });
    expect(runBillDiffer("BILLS-119s1").after.officialVotes!.senate!.members[0].bioguideId).toBe("P000001");
  });

  it("sends a bill again that was rewritten and never sent", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    const failed = await apply(1, {}, fakeSqs({ failSend: true }));
    expect(failed.summary).toMatchObject({ repaired: 1, enqueueFailed: ["BILLS-119s1"] });

    expect((await run()).output).toMatch(/plan: bills=0 rows=0 resend=1 held=0/);
    const { summary, sent } = await apply(1);
    expect(summary).toMatchObject({ repaired: 0, resent: 1 });
    expect(sentGuids(sent)).toEqual(["BILLS-119s1"]);
    expect(writes()).toHaveLength(1);
  });

  it("leaves a bill that changed after it was read, and sends nothing for it", async () => {
    const bill = rawBill("1", senateVote([row("N000001"), other]));
    seed(bill);
    mockS3.beforePut(RAW("BILLS-119s1"), (key) => {
      mockS3.put(key, { ...bill, storedAt: "2027-01-15T11:59:59.000Z" });
    });
    const { summary, sent } = await apply(1);
    expect(summary).toMatchObject({ repaired: 0, changedConcurrently: 1 });
    expect(rawIds("BILLS-119s1")).toEqual(["N000001", "O000001"]);
    expect(sent).toEqual([]);
  });

  it("sends on a rewrite S3 stored although it refused the retry of the PUT", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    const { summary, sent } = await run({ apply: true, expectBills: 1 }, fakeSqs(), async (command) => {
      const answer = await mockS3.send(command);
      if (command.__cmd === "PutObject") throw preconditionFailed();
      return answer;
    });
    expect(summary).toMatchObject({ repaired: 1, changedConcurrently: 0 });
    expect(sentGuids(sent)).toEqual(["BILLS-119s1"]);
  });

  it("counts a refused write as failed, and an unreadable bill apart", async () => {
    seed(rawBill("1", senateVote([row("N000001"), other])));
    mockS3.put(RAW("BILLS-119s2"), "{not json");
    mockS3.injectPutError(RAW("BILLS-119s1"), 403);
    const { scan, summary, sent } = await apply(1);
    expect(scan.unreadable).toEqual(["BILLS-119s2"]);
    expect(summary).toMatchObject({ repaired: 0, failed: ["BILLS-119s1"] });
    expect(sent).toEqual([]);
    expect((await run({ guids: ["BILLS-119s9"] })).scan.missing).toEqual(["BILLS-119s9"]);
  });

  it("refuses files that lack a senator of the checked-in table", () => {
    expect(() => senatorsById(parseSenators(JSON.stringify(CURRENT), "current"))).toThrow(
      new RefusedError("the two files lack 1 senators of the checked-in table: use files as new as the table's"),
    );
  });

  it("reads its arguments", () => {
    const files = ["--current", "a.json", "--historical", "b.json"];
    expect(parseArgs(files)).toEqual({
      help: false,
      apply: false,
      currentPath: "a.json",
      historicalPath: "b.json",
      guids: [],
      expectBills: null,
      concurrency: 8,
      list: false,
    });
    expect(
      parseArgs([
        ...files,
        ...["--guid", "BILLS-119s1is", "--guid", "BILLS-119s1", "--apply", "--expect-bills", "0", "--list"],
        ...["--concurrency", "4"],
      ]),
    ).toMatchObject({ guids: ["BILLS-119s1"], apply: true, expectBills: 0, list: true, concurrency: 4 });
    expect(parseArgs([...files, "--apply", "--dry-run"]).apply).toBe(false);
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(USAGE).toContain("npm run repair:senate-vote-members");
    expect(() => parseArgs([])).toThrow("--current and --historical are both needed");
    expect(() => parseArgs([...files, "--apply"])).toThrow("--apply needs --expect-bills");
    expect(() => parseArgs([...files, "--guid", "s1"])).toThrow("--guid needs a bill guid such as");
    expect(() => parseArgs([...files, "--guid", "--apply"])).toThrow("--guid needs a bill guid");
    expect(() => parseArgs([...files, "--expect-bills", "x"])).toThrow("--expect-bills needs a whole number");
    expect(() => parseArgs([...files, "--concurrency", "26"])).toThrow(
      "--concurrency needs a whole number from 1 to 25",
    );
    expect(() => parseArgs([...files, "--force"])).toThrow("Unknown argument: --force");
  });
});
