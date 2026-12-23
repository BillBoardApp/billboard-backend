// An S3 read that is cut off, by the time limit or by a lost connection (adapters/boundedS3Read.ts), leaves its record
// to SQS to deliver again. The row is not written without what the read would have told, and the batch's other records
// do not wait for it.
process.env.BUCKET_NAME = "test-bucket";
process.env.TABLE_NAME = "test-table";
process.env.PRIMARY_KEY = "pk";
process.env.SORT_KEY = "sk";
process.env.PK_VALUE = "BILL";
process.env.QUEUE_URL = "https://example.com/notification-type";
process.env.CONGRESS_MEMBER_STATS_QUEUE_URL = "https://example.com/member-stats";

import { Readable } from "node:stream";
import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { handler } from "../handlers/createBillsManifest";
import { MANIFEST_READ_TIMEOUT_MS } from "../handlers/createBillsManifest/rawBillFacts";
import { asSqsEvent } from "./fixtures/awsEvents";
import { jsonReadable } from "./fixtures/streams";
import { FakeVersionedS3, type FakeS3Command } from "./fakeVersionedS3";

type Item = Record<string, AttributeValue>;
type DdbCommand = { __type: string; input: Record<string, unknown> };
type TransactItem = { Put?: { Item: Item }; Delete?: { Key: Item } };

let mockS3 = new FakeVersionedS3("2026-11-20T15:00:00.000Z");
/** The table: items by "pk|sk". */
let mockTable = new Map<string, Item>();
/** The read to cut off, and how. */
let mockCut: {
  matches: (command: FakeS3Command) => boolean;
  answer: () => Promise<object>;
  reached: () => void;
} | null = null;
const mockForwarded: string[] = [];

const mockItemKey = (key: Item): string => `${key.pk.S}|${key.sk.S}`;

const mockSendS3 = async (command: FakeS3Command) => {
  if (mockCut?.matches(command)) {
    mockCut.reached();
    return mockCut.answer();
  }
  const response = await mockS3.send(command);
  if (!("Body" in response)) return response;
  // The handler streams the body, as the SDK's Readable in Lambda.
  const { transformToString } = response.Body as { transformToString: () => Promise<string> };
  return { ...response, Body: jsonReadable(JSON.parse(await transformToString())) };
};

const mockSendDdb = async (command: DdbCommand) => {
  if (command.__type === "GetItem") return { Item: mockTable.get(mockItemKey(command.input.Key as Item)) };
  for (const op of command.input.TransactItems as TransactItem[]) {
    if (op.Delete) mockTable.delete(mockItemKey(op.Delete.Key));
    if (op.Put) mockTable.set(mockItemKey(op.Put.Item), op.Put.Item);
  }
  return {};
};

jest.mock("@aws-sdk/client-s3", () => {
  const command = (name: string) => jest.fn().mockImplementation((input: unknown) => ({ __cmd: name, input }));
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send: (cmd: FakeS3Command) => mockSendS3(cmd) })),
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
    send: async (cmd: { input: { Entries: Array<{ Id: string; MessageBody: string }> } }) => {
      mockForwarded.push(...cmd.input.Entries.map((entry) => entry.MessageBody));
      return { Successful: cmd.input.Entries.map((entry) => ({ Id: entry.Id })), Failed: [] };
    },
  })),
  SendMessageBatchCommand: jest.fn().mockImplementation((input: unknown) => ({ input })),
}));

const GUID = "BILLS-119hr2207";
const KEY = `processed-bills/${GUID}.json`;
const RAW_KEY = `raw-bills/${GUID}.json`;
const OTHER_GUID = "BILLS-119s88";
const OTHER_KEY = `processed-bills/${OTHER_GUID}.json`;
const textHash = (letter: string) => ({ "source-text-hash": letter.repeat(64) });

const processedDoc = (changes: Record<string, unknown> = {}) => ({
  kind: "processed",
  storedAt: "2026-03-02T15:00:00.000Z",
  identifier: { congress: "119", billType: "hr", billNumber: "2207" },
  guid: GUID,
  title: "Fund rural water systems",
  actions: [{ actionDate: "2026-03-01", text: "Ordered to be Reported by Voice Vote." }],
  billStatus: "New",
  ...changes,
});
const laterDoc = processedDoc({ storedAt: "2026-04-10T08:00:00.000Z", title: "Pay for rural water systems" });
const rawBill = { content: { bill: { bill: { title: "WELLS Act", introducedDate: "2025-03-18" } } } };

const event = (...keys: string[]) =>
  asSqsEvent({
    Records: keys.map((key) => ({
      messageId: key,
      body: JSON.stringify({ Records: [{ s3: { object: { key } } }] }),
    })),
  });

const cuts: Array<[string, (command: FakeS3Command) => Promise<object>, number]> = [
  [
    "stalls",
    // Nothing more ever arrives, and the stream does not notice an abort either.
    async ({ __cmd }) =>
      __cmd === "GetObject" ? { Body: new Readable({ read: () => undefined }) } : new Promise(() => undefined),
    MANIFEST_READ_TIMEOUT_MS,
  ],
  [
    "loses its connection",
    async ({ __cmd }) => {
      const lost = Object.assign(new Error("aborted"), { code: "ECONNRESET" });
      if (__cmd !== "GetObject") throw lost;
      return {
        Body: new Readable({
          read() {
            this.destroy(lost);
          },
        }),
      };
    },
    0,
  ],
];

/** Applies the event with every read that `matches` cut off, and gives the records SQS delivers again. */
const failedWith = async (
  [, answer, waits]: (typeof cuts)[number],
  matches: (command: FakeS3Command) => boolean,
  sent = event(KEY),
): Promise<string[]> => {
  let command: FakeS3Command;
  const reached = new Promise<void>((resolve) => {
    mockCut = {
      matches: (candidate) => matches(candidate) && Boolean((command = candidate)),
      answer: () => answer(command),
      reached: resolve,
    };
  });
  const response = handler(sent);
  await reached;
  await jest.advanceTimersByTimeAsync(waits);
  const failed = (await response).batchItemFailures.map(({ itemIdentifier }) => itemIdentifier);
  mockCut = null;
  return failed;
};

describe("createBillsManifest: an S3 read that is cut off", () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    mockS3 = new FakeVersionedS3("2026-11-20T15:00:00.000Z");
    mockTable = new Map();
    mockCut = null;
    mockForwarded.length = 0;
    for (const level of ["info", "warn", "error", "log"] as const) {
      jest.spyOn(console, level).mockImplementation(() => undefined);
    }
    mockS3.put(RAW_KEY, rawBill);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe.each(cuts)("%s", (...cut) => {
    it("the processed bill: its record is delivered again, and the rest of the batch is written", async () => {
      mockS3.put(KEY, processedDoc());
      mockS3.put(OTHER_KEY, processedDoc({ guid: OTHER_GUID }));

      const failed = await failedWith(cut, ({ input }) => input.Key === KEY, event(KEY, OTHER_KEY));

      expect(failed).toEqual([KEY]);
      expect([...mockTable.keys()]).toEqual([`BILL|2026-03-02T15:00:00.000Z#${OTHER_GUID}`, `BILL_GUID|${OTHER_GUID}`]);
      expect(mockForwarded).toHaveLength(2);
      expect(mockForwarded.join()).not.toContain(KEY);
    });

    it("the version before it, which a row without a basis is dated by: the row stays as it is", async () => {
      const first = mockS3.put(KEY, processedDoc(), textHash("a"));
      await handler(event(KEY));
      for (const item of mockTable.values()) {
        delete item.contentHash;
        delete item.dateBasis;
      }
      mockS3.put(KEY, laterDoc, textHash("a"));

      await expectRetried(cut, ({ input }) => input.VersionId === first);
    });

    it("the raw copy that dates a backfilled bill: no row is written", async () => {
      const rawVersion = mockS3.versions(RAW_KEY)[0].versionId;
      mockS3.put(KEY, laterDoc, {
        ...textHash("a"),
        "correlation-id": `rel56:2026-11-20T14:30:00.000Z:${GUID}`,
        "source-raw-version": rawVersion,
      });

      await expectRetried(cut, ({ input }) => input.VersionId === rawVersion);
    });

    it.each<[string, FakeS3Command["__cmd"]]>([
      ["list of raw copies", "ListObjectVersions"],
      ["raw copy", "GetObject"],
    ])("the %s that confirms a new text: the row stays as it is", async (_label, name) => {
      mockS3.put(KEY, processedDoc(), textHash("a"));
      await handler(event(KEY));
      const rawVersion = mockS3.put(RAW_KEY, rawBill);
      mockS3.put(KEY, laterDoc, { ...textHash("b"), "source-raw-version": rawVersion });

      await expectRetried(
        cut,
        ({ __cmd, input }) =>
          __cmd === name && (name === "GetObject" ? input.VersionId === rawVersion : input.Prefix === RAW_KEY),
      );
    });

    it("the raw bill's titles and introduced date, of a new bill: no row is written without them", async () => {
      mockS3.put(KEY, processedDoc(), textHash("a"));

      await expectRetried(cut, ({ input }) => input.Key === RAW_KEY);

      expect(mockTable.get(`BILL|2026-03-02T15:00:00.000Z#${GUID}`)).toMatchObject({
        shortTitles: { L: [{ S: "WELLS Act" }] },
        // Not the first action's day, which a row takes when its raw bill has none.
        introducedDate: { S: "2025-03-18" },
        stageOn: { S: "2025-03-18" },
      });
    });

    it("the raw bill's titles and introduced date, of a bill with a row: the row stays as it is", async () => {
      mockS3.put(KEY, processedDoc(), textHash("a"));
      await handler(event(KEY));
      mockS3.put(KEY, laterDoc, textHash("a"));

      await expectRetried(cut, ({ input }) => input.Key === RAW_KEY);
    });

    /** The cut-off read leaves the record to be delivered again and the table alone; the next delivery writes. */
    const expectRetried = async (
      how: (typeof cuts)[number],
      matches: (command: FakeS3Command) => boolean,
    ): Promise<void> => {
      const before = structuredClone(mockTable);
      mockForwarded.length = 0;

      expect(await failedWith(how, matches)).toEqual([KEY]);
      expect(mockTable).toEqual(before);
      expect(mockForwarded).toEqual([]);

      expect((await handler(event(KEY))).batchItemFailures).toEqual([]);
      expect(mockTable).not.toEqual(before);
      expect(mockForwarded).toHaveLength(2);
    };
  });
});
