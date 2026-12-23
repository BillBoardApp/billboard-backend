// UX-39l: a manifest row takes the bill's short titles and Congress's own introduced date from the raw bill, the only
// copy with them (handlers/createBillsManifest/rawBillFacts.ts). They never date the row, forward nothing more, and a
// raw bill that is missing, too large, refused or malformed leaves the row what it has. A read that is cut off fails its
// record instead (createBillsManifest.cutOffReads.test.ts).
process.env.BUCKET_NAME = "test-bucket";
process.env.TABLE_NAME = "test-table";
process.env.PRIMARY_KEY = "pk";
process.env.SORT_KEY = "sk";
process.env.PK_VALUE = "BILL";
process.env.QUEUE_URL = "https://example.com/notification-type";
process.env.CONGRESS_MEMBER_STATS_QUEUE_URL = "https://example.com/member-stats";

import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import type { S3ClientConfig } from "@aws-sdk/client-s3";
import { handler, type ManifestUpdateEvent } from "../handlers/createBillsManifest";
import { MANIFEST_READ_TIMEOUT_MS } from "../handlers/createBillsManifest/rawBillFacts";
import { billContentHash, formatDateBasis, manifestDateBasis } from "../shared/billVersionChange";
import { RAW_BILL_MAX_BODY_BYTES } from "../shared/rawBillBody";
import { asSqsEvent } from "./fixtures/awsEvents";
import { evaluateCondition, type ConditionInput } from "./fixtures/dynamoCondition";
import { jsonReadable } from "./fixtures/streams";
import { FakeVersionedS3, type FakeS3Command } from "./fakeVersionedS3";

type Item = Record<string, AttributeValue>;
type DdbCommand = { __type: string; input: Record<string, unknown> };
type WriteSpec = ConditionInput & { Item?: Item; Key?: Item };
type TransactItem = { Put?: WriteSpec; Delete?: WriteSpec };
type SqsEntry = { Id: string; MessageBody: string };
type SendOptions = { abortSignal?: AbortSignal };

let mockS3 = new FakeVersionedS3("2026-11-20T15:00:00.000Z");
/** The table: items by "pk|sk". */
let mockTable = new Map<string, Item>();
/** Runs once, before the next transaction is checked (a concurrent writer). */
let mockBeforeTransaction: (() => void) | null = null;
/** Answers a GetObject of a raw bill in the fake bucket's place, when set. */
let mockRawAnswer: ((key: string, options: SendOptions) => Promise<object> | null) | null = null;
const mockSqsSends: Array<{ QueueUrl: string; Entries: SqsEntry[] }> = [];
/** Each S3 read's key, with the response checksum setting of the client that sent it. */
const mockChecksumSettings: Array<[string, S3ClientConfig["responseChecksumValidation"]]> = [];

const mockItemKey = (key: Item | undefined): string => {
  if (!key?.pk?.S || !key?.sk?.S) throw new Error("Missing pk or sk");
  return `${key.pk.S}|${key.sk.S}`;
};

/** A GetObject answer from the fake bucket: it carries a body that reads as a string. */
const hasBody = (response: object): response is { Body: { transformToString(): Promise<string> } } =>
  "Body" in response;

const mockSendS3 = async (command: FakeS3Command, options: SendOptions = {}) => {
  const key = String(command.input.Key);
  const answered = command.__cmd === "GetObject" && key.startsWith("raw-bills/") && mockRawAnswer?.(key, options);
  if (answered) {
    mockS3.calls.push(command);
    return answered;
  }
  const response = await mockS3.send(command);
  if (command.__cmd !== "GetObject" || !hasBody(response) || key.startsWith("raw-bills/")) return response;
  // The handler streams the body, as the SDK's Readable in Lambda.
  return { ...response, Body: jsonReadable(JSON.parse(await response.Body.transformToString())) };
};

const mockSendDdb = async (command: DdbCommand) => {
  if (command.__type === "GetItem") {
    return { Item: mockTable.get(mockItemKey(command.input.Key as Item)) };
  }
  if (command.__type === "TransactWriteItems") {
    const hook = mockBeforeTransaction;
    mockBeforeTransaction = null;
    hook?.();
    const ops = command.input.TransactItems as TransactItem[];
    const keys = ops.map((op) => mockItemKey(op.Put?.Item ?? op.Delete?.Key));
    const codes = ops.map((op, index) =>
      evaluateCondition(mockTable.get(keys[index]), op.Put ?? op.Delete) ? "None" : "ConditionalCheckFailed",
    );
    if (codes.some((code) => code !== "None")) {
      throw Object.assign(new Error("Transaction cancelled"), {
        name: "TransactionCanceledException",
        CancellationReasons: codes.map((Code) => ({ Code })),
      });
    }
    ops.forEach((op, index) => {
      if (op.Put?.Item) mockTable.set(keys[index], op.Put.Item);
      else mockTable.delete(keys[index]);
    });
    return {};
  }
  throw new Error(`Unexpected DynamoDB command ${command.__type}`);
};

jest.mock("@aws-sdk/client-s3", () => {
  const command = (name: string) => jest.fn().mockImplementation((input: unknown) => ({ __cmd: name, input }));
  return {
    S3Client: jest.fn().mockImplementation((config: S3ClientConfig) => ({
      send: (cmd: FakeS3Command, options?: SendOptions) => {
        mockChecksumSettings.push([String(cmd.input.Key), config.responseChecksumValidation]);
        return mockSendS3(cmd, options);
      },
    })),
    GetObjectCommand: command("GetObject"),
    ListObjectVersionsCommand: command("ListObjectVersions"),
  };
});

jest.mock("@aws-sdk/client-dynamodb", () => {
  const command = (name: string) => jest.fn().mockImplementation((input: unknown) => ({ __type: name, input }));
  return {
    DynamoDBClient: jest.fn().mockImplementation(() => ({ send: (cmd: DdbCommand) => mockSendDdb(cmd) })),
    GetItemCommand: command("GetItem"),
    QueryCommand: command("Query"),
    TransactWriteItemsCommand: command("TransactWriteItems"),
  };
});

jest.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: jest.fn().mockImplementation(() => ({
    send: async (cmd: { input: { QueueUrl: string; Entries: SqsEntry[] } }) => {
      mockSqsSends.push(cmd.input);
      return { Successful: cmd.input.Entries.map((entry) => ({ Id: entry.Id })), Failed: [] };
    },
  })),
  SendMessageBatchCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));

const GUID = "BILLS-119hr2207";
const KEY = `processed-bills/${GUID}.json`;
const RAW_KEY = `raw-bills/${GUID}.json`;
const STORED_AT = "2026-03-02T15:00:00.000Z";
const TEXT = { "source-text-hash": "a".repeat(64) };
const INTRODUCED = "2025-03-18";
const TITLES = ["WELLS Act", "Rural Water Systems Act of 2025"];

const processedDoc = (changes: Record<string, unknown> = {}) => ({
  kind: "processed",
  storedAt: STORED_AT,
  identifier: { congress: "119", billType: "hr", billNumber: "2207" },
  guid: GUID,
  title: "Fund rural water systems",
  soWhat: "Small towns could replace old pipes.",
  subCategories: ["Conservation and Natural Resources"],
  lifeAreas: ["Utility Bills"],
  sponsors: ["W000001"],
  cosponsors: [] as string[],
  actions: [
    { actionDate: "2026-03-01", text: "Ordered to be Reported by Voice Vote." },
    { actionDate: "2025-04-02", text: "Referred to the Subcommittee on Water." },
  ],
  committees: [],
  billStatus: "New",
  ...changes,
});

/** A raw bill as FetchRawBill stores it, with these short titles (the latest first) and introduced date. */
const rawBill = (shortTitles: string[] = TITLES, introducedDate: string | undefined = INTRODUCED) => ({
  schemaVersion: 1,
  kind: "raw",
  identifier: { congress: "119", billType: "hr", billNumber: "2207" },
  metadata: { guid: GUID, title: "To amend the Safe Drinking Water Act to fund rural water systems." },
  content: {
    bill: { bill: { number: "2207", ...(introducedDate ? { introducedDate } : {}) } },
    titles: {
      titles: [
        ...shortTitles.map((title) => ({ title, titleType: "Short Title(s) as Introduced" })),
        { title: "To amend the Safe Drinking Water Act.", titleType: "Official Title as Introduced" },
      ],
    },
    billXML: "<bill/>",
  },
});

const rowSk = (at = STORED_AT) => `${at}#${GUID}`;
const row = (at = STORED_AT) => mockTable.get(`BILL|${rowSk(at)}`);
const titleList = (titles: string[]): AttributeValue => ({ L: titles.map((S) => ({ S })) });

/** The row and lookup written from `doc`, dated `at`, with the facts of the raw bill in `facts` or none of them. */
const seedRow = (doc: ReturnType<typeof processedDoc>, at = STORED_AT, facts: Item = {}) => {
  const strings = (values: string[]): AttributeValue => ({ L: values.map((S) => ({ S })) });
  mockTable.set(`BILL|${rowSk(at)}`, {
    pk: { S: "BILL" },
    sk: { S: rowSk(at) },
    guid: { S: GUID },
    billType: { S: "hr" },
    congress: { S: "119" },
    billNumber: { S: "2207" },
    updatedAt: { S: at },
    title: { S: doc.title },
    subCategories: strings(doc.subCategories),
    lifeAreas: strings(doc.lifeAreas),
    sponsors: strings(doc.sponsors),
    cosponsors: strings(doc.cosponsors),
    contentHash: { S: billContentHash(doc) },
    dateBasis: { S: formatDateBasis(manifestDateBasis(doc, TEXT["source-text-hash"])) },
    documentStoredAt: { S: doc.storedAt },
    billStatus: { S: doc.billStatus },
    introducedDate: { S: "2025-04-02" },
    latestAction: { M: { actionDate: { S: "2026-03-01" }, text: { S: "Ordered to be Reported by Voice Vote." } } },
    stage: { S: "committee" },
    stageOn: facts.introducedDate ?? { S: "2025-04-02" },
    ...facts,
  });
  mockTable.set(`BILL_GUID|${GUID}`, {
    pk: { S: "BILL_GUID" },
    sk: { S: GUID },
    guid: { S: GUID },
    manifestSk: { S: rowSk(at) },
    updatedAt: { S: at },
  });
};

const event = (key = KEY) =>
  asSqsEvent({
    Records: [{ messageId: "m1", body: JSON.stringify({ Records: [{ s3: { object: { key } } }] }) }],
  });
/** A rows-only replay, as backfill:bills-manifest invokes the function. */
const replay = () => handler({ ...event(), forward: false } as ManifestUpdateEvent);
const rawReads = () => mockS3.commands("GetObject").filter((call) => String(call.input.Key).startsWith("raw-bills/"));

const TOO_LARGE = "Skipped a raw bill too large to read; its manifest row keeps the titles and introduced date it has";
const UNREAD = "Could not read a raw bill; its manifest row keeps the titles and introduced date it has";
const CUT_OFF = "The read of a raw bill was cut off; its manifest row waits for the next delivery";

describe("createBillsManifest: short titles and the introduced date from the raw bill (UX-39l)", () => {
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  const lines = (spy: jest.SpyInstance, message: string) =>
    spy.mock.calls.filter(([logged]) => logged === message).map(([, fields]) => fields);
  const dateLines = () => lines(info, "Dated manifest upsert");

  beforeEach(() => {
    mockS3 = new FakeVersionedS3("2026-11-20T15:00:00.000Z");
    mockTable = new Map();
    mockBeforeTransaction = null;
    mockRawAnswer = null;
    mockSqsSends.length = 0;
    mockChecksumSettings.length = 0;
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(Math, "random").mockReturnValue(0); // zero retry backoff
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("writes both on a new row, from one read of the raw bill", async () => {
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, processedDoc(), TEXT);

    await handler(event());

    expect(row()).toMatchObject({
      title: { S: "Fund rural water systems" },
      shortTitles: titleList(TITLES),
      introducedDate: { S: INTRODUCED },
      // A bill still with its committee has been there since the day it was introduced (STAGE-VIEW).
      stage: { S: "committee" },
      stageOn: { S: INTRODUCED },
    });
    expect(mockTable.get(`BILL_GUID|${GUID}`)).not.toHaveProperty("shortTitles");
    expect(rawReads()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves the day of any other stage as the actions give it", async () => {
    const reported = {
      actionCode: "5000",
      actionDate: "2026-03-01",
      text: "Reported by the Committee on Agriculture. H. Rept. 119-90.",
      type: "Committee",
    };
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, processedDoc({ actions: [reported, ...processedDoc().actions] }), TEXT);

    await handler(event());

    expect(row()).toMatchObject({
      introducedDate: { S: INTRODUCED },
      stage: { S: "reported" },
      stageOn: { S: "2026-03-01" },
    });
  });

  it("reads the raw bill and the processed bill with the client that asks for no checksum", async () => {
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, processedDoc(), TEXT);

    await handler(event());

    // createBillsManifest.rawBillRead.test.ts shows why.
    expect(mockChecksumSettings).toEqual([
      [KEY, "WHEN_REQUIRED"],
      [RAW_KEY, "WHEN_REQUIRED"],
    ]);
  });

  it("gives a bill with a full page of stored actions its real introduced date, not none", async () => {
    const page = Array.from({ length: 250 }, (_, i) => ({
      actionDate: "2026-03-01",
      text: `Amendment ${i} agreed to.`,
    }));
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, processedDoc({ actions: page }), TEXT);

    await handler(event());

    expect(row()?.introducedDate).toEqual({ S: INTRODUCED });
  });

  it("keeps at most two titles, a long one cut to 120 characters", async () => {
    const long = `${"Rural Water ".repeat(12)}Act`;
    mockS3.put(RAW_KEY, rawBill([long, "WELLS Act", "Third Act"]));
    mockS3.put(KEY, processedDoc(), TEXT);

    await handler(event());

    const titles = (row()?.shortTitles?.L ?? []).map((title) => title.S ?? "");
    expect(titles).toHaveLength(2);
    expect(titles[0].length).toBeLessThanOrEqual(120);
    expect(titles[0]).toMatch(/^Rural Water .*…$/);
    expect(titles[1]).toBe("WELLS Act");
  });

  it.each([
    ["at its storedAt", STORED_AT],
    ["dated before its storedAt", "2026-03-02T09:00:00.000Z"],
  ])("adds them to a row %s without moving it, and forwards nothing in a rows-only replay", async (_label, at) => {
    const doc = processedDoc();
    seedRow(doc, at);
    const before = { ...row(at) };
    const lookup = { ...mockTable.get(`BILL_GUID|${GUID}`) };
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, doc, TEXT);

    await replay();

    expect(mockTable.size).toBe(2);
    expect(row(at)).toEqual({
      ...before,
      shortTitles: titleList(TITLES),
      introducedDate: { S: INTRODUCED },
      stageOn: { S: INTRODUCED },
    });
    expect(mockTable.get(`BILL_GUID|${GUID}`)).toEqual(lookup);
    expect(mockSqsSends).toEqual([]);
  });

  it("counts no change of them as news: the row keeps its date, hash and basis, and the same is forwarded", async () => {
    const doc = processedDoc();
    seedRow(doc, STORED_AT, { shortTitles: titleList(["Old Name Act"]), introducedDate: { S: "2025-04-02" } });
    // A later version without news (a cosponsor), over a raw bill Congress renamed.
    const later = processedDoc({ storedAt: "2026-04-10T08:00:00.000Z", cosponsors: ["S000001"] });
    mockS3.put(RAW_KEY, rawBill(["New Name Act"]));
    mockS3.put(KEY, later, TEXT);

    const response = await handler(event());

    expect(JSON.parse(response.body).stats).toMatchObject({ upsertsKeptDate: 1 });
    expect(dateLines()).toEqual([expect.objectContaining({ decision: "kept", moves: [], decidedBy: "dateBasis" })]);
    expect(row()).toMatchObject({
      updatedAt: { S: STORED_AT },
      shortTitles: titleList(["New Name Act"]),
      introducedDate: { S: INTRODUCED },
      contentHash: { S: billContentHash(later) },
      dateBasis: { S: formatDateBasis(manifestDateBasis(later, TEXT["source-text-hash"])) },
    });
    // One message a queue for the written version, as for any version: nothing of the raw bill is in it.
    expect(mockSqsSends.map((send) => send.Entries.length)).toEqual([1, 1]);
    expect(JSON.stringify(mockSqsSends)).not.toContain("New Name Act");
  });

  it("drops titles the raw bill no longer has, and takes the document's day when the raw bill has none", async () => {
    const doc = processedDoc();
    seedRow(doc, STORED_AT, { shortTitles: titleList(TITLES) });
    mockS3.put(RAW_KEY, { ...rawBill([], ""), metadata: { guid: GUID } });
    mockS3.put(KEY, doc, TEXT);

    await handler(event());

    expect(row()).not.toHaveProperty("shortTitles");
    expect(row()?.introducedDate).toEqual({ S: "2025-04-02" });
  });

  describe("a raw bill that is not read", () => {
    const failures: Array<[string, () => void, string]> = [
      ["missing", () => undefined, "NoSuchKey"],
      ["malformed", () => void mockS3.put(RAW_KEY, "{not json"), "SyntaxError"],
      ["empty", () => void mockS3.put(RAW_KEY, ""), "Error"],
      [
        "failed by S3",
        () => {
          mockRawAnswer = () => Promise.reject(Object.assign(new Error("Slow down"), { name: "SlowDown" }));
        },
        "SlowDown",
      ],
    ];

    it.each(failures)("%s: writes a new row from the document alone, as before", async (_label, arrange, name) => {
      arrange();
      mockS3.put(KEY, processedDoc(), TEXT);

      const response = await handler(event());

      expect(response.batchItemFailures).toEqual([]);
      expect(row()).toMatchObject({ updatedAt: { S: STORED_AT }, introducedDate: { S: "2025-04-02" } });
      expect(row()).not.toHaveProperty("shortTitles");
      expect(lines(warn, UNREAD)).toEqual([{ guid: GUID, error: expect.objectContaining({ name }) }]);
      expect(mockSqsSends).toHaveLength(2);
    });

    it.each(failures)("%s: leaves a row the titles and introduced date it has", async (_label, arrange) => {
      arrange();
      const doc = processedDoc();
      seedRow(doc, STORED_AT, { shortTitles: titleList(TITLES), introducedDate: { S: INTRODUCED } });
      const before = { ...row() };
      mockS3.put(KEY, doc, TEXT);

      await handler(event());

      expect(row()).toEqual(before);
    });

    it("over the size limit: never reads the body, logs the guid and size, and leaves the row what it has", async () => {
      const bytes = RAW_BILL_MAX_BODY_BYTES + 1;
      const body = { destroy: jest.fn(), transformToString: jest.fn() };
      mockRawAnswer = () => Promise.resolve({ ContentLength: bytes, Body: body });
      const doc = processedDoc();
      seedRow(doc, STORED_AT, { shortTitles: titleList(TITLES), introducedDate: { S: INTRODUCED } });
      const before = { ...row() };
      mockS3.put(KEY, doc, TEXT);

      await handler(event());

      expect(body.transformToString).not.toHaveBeenCalled();
      expect(body.destroy).toHaveBeenCalledTimes(1);
      expect(lines(info, TOO_LARGE)).toEqual([{ guid: GUID, bytes }]);
      expect(warn).not.toHaveBeenCalled();
      expect(row()).toEqual(before);
    });

    it("at the size limit: reads it", async () => {
      mockRawAnswer = () =>
        Promise.resolve({
          ContentLength: RAW_BILL_MAX_BODY_BYTES,
          Body: { transformToString: async () => JSON.stringify(rawBill()) },
        });
      mockS3.put(KEY, processedDoc(), TEXT);

      await handler(event());

      expect(row()?.shortTitles).toEqual(titleList(TITLES));
    });

    it("hanging: gives up after the timeout and leaves the record to be delivered again", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
      const started = new Promise<void>((resolve) => {
        mockRawAnswer = (_key, { abortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("Request aborted"), { name: "AbortError" })),
            );
            resolve();
          });
      });
      mockS3.put(KEY, processedDoc(), TEXT);

      const response = handler(event());
      await started;
      jest.advanceTimersByTime(MANIFEST_READ_TIMEOUT_MS);

      expect((await response).batchItemFailures).toEqual([{ itemIdentifier: "m1" }]);
      expect(mockTable.size).toBe(0);
      expect(lines(warn, UNREAD)).toEqual([]);
      expect(lines(warn, CUT_OFF)).toEqual([{ guid: GUID, error: expect.objectContaining({ name: "TimeoutError" }) }]);
    });

    it.each<[string, Item]>([
      ["short titles", { shortTitles: titleList(TITLES) }],
      ["introduced date", { introducedDate: { S: INTRODUCED }, stageOn: { S: INTRODUCED } }],
    ])("carries the %s another writer of the same document stored meanwhile", async (_label, facts) => {
      const doc = processedDoc();
      seedRow(doc);
      mockS3.put(KEY, doc, TEXT);
      const other = { ...row(), ...facts };
      mockBeforeTransaction = () => void mockTable.set(`BILL|${rowSk()}`, other);

      await handler(event());

      expect(row()).toEqual(other);
      // The raw bill is read once per write, however often the transaction is tried.
      expect(rawReads()).toHaveLength(1);
    });
  });

  it("reads no raw bill for a document it skips", async () => {
    seedRow(processedDoc({ storedAt: "2026-05-01T00:00:00.000Z" }), "2026-05-01T00:00:00.000Z");
    mockS3.put(RAW_KEY, rawBill());
    mockS3.put(KEY, processedDoc(), TEXT);

    const response = await handler(event());

    expect(JSON.parse(response.body).stats).toMatchObject({ upsertsSkipped: 1 });
    expect(rawReads()).toEqual([]);
  });

  it("holds one raw body at a time over a whole batch", async () => {
    let open = 0;
    let most = 0;
    mockRawAnswer = () => {
      open += 1;
      most = Math.max(most, open);
      return Promise.resolve({
        ContentLength: 1000,
        Body: {
          transformToString: async () => {
            await new Promise((resolve) => setImmediate(resolve));
            open -= 1;
            return JSON.stringify(rawBill());
          },
        },
      });
    };
    const keys = [1, 2, 3, 4].map((number) => `processed-bills/BILLS-119hr${number}.json`);
    for (const key of keys) {
      mockS3.put(key, processedDoc({ guid: key.slice("processed-bills/".length, -".json".length) }), TEXT);
    }

    await handler(
      asSqsEvent({
        Records: [
          // Two records, the first naming two bills.
          {
            messageId: "m1",
            body: JSON.stringify({ Records: keys.slice(0, 2).map((key) => ({ s3: { object: { key } } })) }),
          },
          {
            messageId: "m2",
            body: JSON.stringify({ Records: keys.slice(2).map((key) => ({ s3: { object: { key } } })) }),
          },
        ],
      }),
    );

    expect(rawReads()).toHaveLength(4);
    expect(most).toBe(1);
  });
});
