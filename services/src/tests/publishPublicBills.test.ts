import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type {
  BillsManifestItemV1,
  BillsManifestV1,
  CompanionGroupV1,
  PublicBillsFileV1,
  PublicBillsIndexV1,
  PublicBillV1,
} from "../contracts";
import type { HouseWeek, HouseWeeklyList } from "../shared/houseWeeklyList";
import { applyTestEnv } from "./fixtures/env";
import { logLines } from "./logLines";

// The public bill files: which fields leave the private list, how a Congress's bills are counted, when each file is
// written again, and which old files go. S3 is a map in memory.

interface StoredObject {
  Body: Buffer | string;
  LastModified: Date;
  CacheControl?: string;
  ContentEncoding?: string;
  ContentType?: string;
}
interface FakeCommand {
  __type: string;
  input: Record<string, unknown> & { Bucket: string; Key: string };
}

const mockStore = new Map<string, StoredObject>();
const mockCalls: FakeCommand[] = [];
/** What happens in the bucket right after the next read of an object. */
let mockAfterRead: (() => void) | undefined;

jest.mock("@aws-sdk/client-s3", () => {
  const command = (type: string) => jest.fn().mockImplementation((input) => ({ __type: type, input }));
  const missing = () => Object.assign(new Error("missing"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
  const send = async ({ __type, input }: FakeCommand) => {
    mockCalls.push({ __type, input });
    const { Bucket, Key, Prefix } = input;
    if (__type === "GetObjectCommand") {
      const stored = mockStore.get(`${Bucket}/${Key}`);
      mockAfterRead?.();
      if (!stored) throw missing();
      return { ...stored, Body: { transformToByteArray: async () => Buffer.from(stored.Body) } };
    }
    if (__type === "PutObjectCommand") {
      mockStore.set(`${Bucket}/${Key}`, { ...(input as unknown as StoredObject), LastModified: new Date() });
      return {};
    }
    if (__type === "ListObjectsV2Command") {
      // Two pages, so a reader that stops after the first misses files.
      const all = [...mockStore.entries()]
        .filter(([path]) => path.startsWith(`${Bucket}/${Prefix}`))
        .map(([path, { LastModified }]) => ({ Key: path.slice(Bucket.length + 1), LastModified }));
      const half = Math.ceil(all.length / 2);
      return input.ContinuationToken
        ? { Contents: all.slice(half), IsTruncated: false }
        : { Contents: all.slice(0, half), IsTruncated: true, NextContinuationToken: "more" };
    }
    if (__type === "DeleteObjectsCommand") {
      const { Objects } = input.Delete as { Objects: { Key: string }[] };
      for (const { Key: key } of Objects) mockStore.delete(`${Bucket}/${key}`);
      return {};
    }
    throw new Error(`Unexpected ${__type}`);
  };
  return {
    S3Client: jest.fn(() => ({ send })),
    GetObjectCommand: command("GetObjectCommand"),
    PutObjectCommand: command("PutObjectCommand"),
    ListObjectsV2Command: command("ListObjectsV2Command"),
    DeleteObjectsCommand: command("DeleteObjectsCommand"),
  };
});

import { handler } from "../handlers/publishPublicBills";
import { countGroups, toPublicBill } from "../handlers/publishPublicBills/publicFiles";

const PRIVATE = "private-list";
const PUBLIC = "public-files";
const LIST = `${PRIVATE}/bills/manifest-v1.json`;
const LAST_RUN = `${PRIVATE}/bills/manifest-v1.last-run.json`;
const HOUSE_LISTS = "bill-store/house-weekly-list.json";
const INDEX = `${PUBLIC}/v1/index.json`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-22T15:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

/** Every field a manifest row can have, with the ones no public file may show. */
const FULL_ROW: Required<BillsManifestItemV1> = {
  guid: "BILLS-119hr1",
  billType: "house-bill",
  congress: "119",
  billNumber: "1",
  updatedAt: "2026-12-20T10:00:00.000Z",
  title: "Pays for clean drinking water tests",
  subCategories: ["Social Justice", "Civil Rights and Liberties", "Education"],
  lifeAreas: ["Utility Bills"],
  sponsors: ["D000001"],
  cosponsors: ["S000001"],
  voteCount: 7,
  isPriority: true,
  priorityRank: 1,
  priorityReason: "Major national coverage.",
  priorityExpiresAt: "2026-12-23T08:00:00.000Z",
  billStatus: "Passed",
  vetoed: true,
  isCommemorative: true,
  introducedDate: "2026-01-12",
  passedHouseOn: "2026-02-03",
  passedSenateOn: "2026-02-19",
  latestAction: { actionDate: "2026-03-02", text: "Vetoed by President." },
  shortTitles: ["Clean Water Testing Act"],
  stage: "vetoed",
  stageOn: "2026-02-27",
  lastFloorOn: "2026-03-02",
  civicProfile: { localVsFederal: 0.4 },
};
const PUBLIC_FIELDS = [
  "billNumber",
  "billStatus",
  "billType",
  "congress",
  "group",
  "guid",
  "introducedDate",
  "isCommemorative",
  "lastFloorOn",
  "latestAction",
  "lifeAreas",
  "passedHouseOn",
  "passedSenateOn",
  "shortTitles",
  "stage",
  "stageOn",
  "subCategories",
  "title",
  "updatedAt",
  "vetoed",
];

const row = (guid: string, over: Partial<BillsManifestItemV1> = {}): BillsManifestItemV1 => {
  const [, congress, billType, billNumber] = /^BILLS-(\d+)([a-z]+)(\d+)/.exec(guid)!;
  return {
    guid,
    billType,
    congress,
    billNumber,
    updatedAt: "2026-06-01T10:00:00.000Z",
    title: `Bill ${billNumber}`,
    subCategories: [],
    lifeAreas: [],
    sponsors: [],
    cosponsors: [],
    billStatus: "New",
    stage: "committee",
    stageOn: "2026-05-01",
    ...over,
  };
};
const pair = (primaryGuid: string, other: string): CompanionGroupV1 => ({
  primaryGuid,
  memberGuids: [primaryGuid, other],
  relationship: "identical",
});

const setList = (bills: BillsManifestItemV1[], companionGroups: CompanionGroupV1[] = [], generatedAt = iso(START)) => {
  const list: BillsManifestV1 = { generatedAt, count: bills.length, bills, companionGroups };
  mockStore.set(LIST, { Body: gzipSync(JSON.stringify(list)), ContentEncoding: "gzip", LastModified: new Date() });
};
const setLastRun = (at: number) =>
  mockStore.set(LAST_RUN, { Body: JSON.stringify({ finishedAt: iso(at) }), LastModified: new Date() });

const readPublic = <T>(name: string): T =>
  JSON.parse(gunzipSync(mockStore.get(`${PUBLIC}/v1/${name}`)!.Body as Buffer).toString("utf8")) as T;
const readIndex = () => readPublic<PublicBillsIndexV1>("index.json");
const readFile = (name: string) => readPublic<PublicBillsFileV1>(name);
const publicNames = (): string[] =>
  [...mockStore.keys()].filter((path) => path.startsWith(`${PUBLIC}/`)).map((path) => path.slice(PUBLIC.length + 1));
const writes = (): string[] =>
  mockCalls.filter(({ __type }) => __type === "PutObjectCommand").map(({ input }) => input.Key);

describe("publishPublicBills", () => {
  let restoreEnv: () => void;
  let log: jest.SpyInstance;

  /** One run of the job at a time, with the list job's last good run at `lastRun` (the same time by default). */
  const runAt = async (at: number, lastRun: number | null = at) => {
    jest.setSystemTime(at);
    if (lastRun !== null) setLastRun(lastRun);
    mockCalls.length = 0;
    await handler({}, { awsRequestId: "req-1" });
    return readIndex();
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: START, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    mockStore.clear();
    mockCalls.length = 0;
    mockAfterRead = undefined;
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    restoreEnv = applyTestEnv({
      MANIFEST_SNAPSHOT_BUCKET: PRIVATE,
      MANIFEST_SNAPSHOT_KEY: "bills/manifest-v1.json",
      MANIFEST_LAST_RUN_KEY: "bills/manifest-v1.last-run.json",
      PUBLIC_BILLS_BUCKET: PUBLIC,
      BROWSE_ENABLED: undefined,
      BILL_STORE_BUCKET: "bill-store",
      HOUSE_WEEKLY_LIST_KEY: "house-weekly-list.json",
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    restoreEnv();
  });

  describe("what a public bill holds", () => {
    // A private field in a public file is the one mistake this job must never make: the row below has every field of the
    // contract and two it does not have, its pair has one more, and only the named ones come out.
    it("only the named fields, whatever the row and its pair hold", async () => {
      const extra = { ...FULL_ROW, results: { yea: 3 }, userId: "someone" } as unknown as BillsManifestItemV1;
      setList(
        [{ ...extra, latestAction: { ...FULL_ROW.latestAction, actionCode: "31000" } } as BillsManifestItemV1],
        [{ ...pair("BILLS-119hr1", "BILLS-119s1"), voteCount: 7 } as CompanionGroupV1],
      );

      const index = await runAt(START);

      const files = [index.recent.file, index.congresses[0].file].map(readFile);
      for (const file of files) {
        expect(Object.keys(file)).toEqual(["bills", "companionGroups"]);
        expect(file.bills.map((bill) => Object.keys(bill).sort())).toEqual([PUBLIC_FIELDS]);
        expect(Object.keys(file.bills[0].latestAction!)).toEqual(["actionDate", "text"]);
        expect(file.companionGroups.map((group) => Object.keys(group))).toEqual([
          ["primaryGuid", "memberGuids", "relationship"],
        ]);
      }
      for (const [path, { Body }] of mockStore) {
        if (!path.startsWith(`${PUBLIC}/`)) continue;
        const text = gunzipSync(Body as Buffer).toString("utf8");
        expect(text).not.toMatch(/civicProfile|priority|sponsors|voteCount|results|userId|actionCode|D000001|S000001/i);
      }
    });

    it("exactly the fields of the contract", () => {
      const schema = JSON.parse(
        readFileSync(join(__dirname, "../../../contracts/schemas/entities/public-bills-file.v1.schema.json"), "utf8"),
      );
      expect(Object.keys(schema.$defs.publicBill.properties).sort()).toEqual(PUBLIC_FIELDS);
      expect(schema.$defs.publicBill.additionalProperties).toBe(false);
    });

    it("the number read from the guid, and each topic once under its current name", () => {
      expect(toPublicBill(FULL_ROW, START)).toMatchObject({
        congress: "119",
        billType: "hr",
        billNumber: "1",
        subCategories: ["Civil Rights and Liberties", "Education"],
      });
    });

    it("no optional field a row does not have", () => {
      const bill = toPublicBill({ guid: "BILLS-119s5", billType: "s" }, START);
      expect(bill).toEqual({
        guid: "BILLS-119s5",
        congress: "119",
        billType: "s",
        billNumber: "5",
        title: "",
        subCategories: [],
        lifeAreas: [],
      });
    });

    // The private list puts the In the news bills first, so keeping its order would show which they are.
    it("the newest first, so the order does not show which bills are in the news", async () => {
      const news = row("BILLS-119hr3", { isPriority: true, priorityRank: 1, updatedAt: "2026-01-02T10:00:00.000Z" });
      setList([
        news,
        row("BILLS-119hr9"),
        row("BILLS-119hr8"),
        row("BILLS-119hr7", { updatedAt: "2026-07-01T10:00:00.000Z" }),
      ]);

      const index = await runAt(START);

      expect(readFile(index.congresses[0].file).bills.map(({ guid }) => guid)).toEqual([
        "BILLS-119hr7",
        "BILLS-119hr8",
        "BILLS-119hr9",
        "BILLS-119hr3",
      ]);
    });
  });

  describe("the files", () => {
    it("one for the recent bills and one for each Congress from the 119th on", async () => {
      setList(
        [
          row("BILLS-115hr4275", { updatedAt: "2026-12-21T10:00:00.000Z" }),
          row("BILLS-119hr1", { updatedAt: "2026-12-21T10:00:00.000Z" }),
          // On the first of the 28 days, and a moment before it.
          row("BILLS-119hr2", { updatedAt: "2026-11-24T00:00:00.000Z" }),
          row("BILLS-119s3", { updatedAt: "2026-11-23T23:59:59.999Z" }),
          row("BILLS-120hr1", { updatedAt: "2026-12-22T10:00:00.000Z" }),
        ],
        [pair("BILLS-119hr2", "BILLS-119s3"), pair("BILLS-115hr4275", "BILLS-115s9")],
      );

      const index = await runAt(START);

      expect(index.congresses.map(({ congress, count }) => [congress, count])).toEqual([
        [120, 1],
        [119, 3],
      ]);
      const recent = readFile(index.recent.file);
      expect(index.recent).toEqual({ file: index.recent.file, since: "2026-11-24", count: 3 });
      expect(recent.bills.map(({ guid }) => guid)).toEqual(["BILLS-120hr1", "BILLS-119hr1", "BILLS-119hr2"]);
      // A pair is named when either bill is in the file, and never for a Congress that is not published.
      expect(recent.companionGroups).toEqual([pair("BILLS-119hr2", "BILLS-119s3")]);
      expect(readFile(index.congresses[0].file).companionGroups).toEqual([]);
      expect(readFile(index.congresses[1].file).companionGroups).toEqual([pair("BILLS-119hr2", "BILLS-119s3")]);
    });

    it("are stored compressed, kept a year by readers, and named by what they hold; the index is kept 5 minutes", async () => {
      setList([row("BILLS-119hr1")]);
      const index = await runAt(START);

      expect(index.congresses[0].file).toMatch(/^congress-119-[0-9a-f]{16}\.json$/);
      expect(index.recent.file).toMatch(/^recent-[0-9a-f]{16}\.json$/);
      expect(mockStore.get(`${PUBLIC}/v1/${index.congresses[0].file}`)).toMatchObject({
        ContentType: "application/json",
        ContentEncoding: "gzip",
        CacheControl: "public, max-age=31536000, immutable",
      });
      expect(mockStore.get(INDEX)).toMatchObject({
        ContentType: "application/json",
        ContentEncoding: "gzip",
        CacheControl: "public, max-age=300",
      });
      // The files are there before the index names them.
      expect(writes().at(-1)).toBe("v1/index.json");
    });

    it("a run without changes writes the index only", async () => {
      setList([row("BILLS-119hr1")]);
      const first = await runAt(START);
      const second = await runAt(START + 30 * MINUTE);

      expect(writes()).toEqual(["v1/index.json"]);
      expect(second.congresses).toEqual(first.congresses);
      expect(second.recent).toEqual(first.recent);
    });

    it("a corrected older bill shows once its Congress's file is 6 hours old", async () => {
      setList([row("BILLS-119hr1")]);
      const first = await runAt(START);
      setList([row("BILLS-119hr1", { title: "Corrected", stage: "calendar" })]);

      const soon = await runAt(START + 5.5 * HOUR);
      expect(soon.congresses[0]).toMatchObject({ file: first.congresses[0].file, writtenAt: iso(START) });
      // The counts are of the bills as they are now.
      expect(soon.congresses[0].groups.find(({ group }) => group === "waiting")?.count).toBe(1);

      const later = await runAt(START + 6 * HOUR);
      expect(later.congresses[0].writtenAt).toBe(iso(START + 6 * HOUR));
      expect(readFile(later.congresses[0].file).bills[0].title).toBe("Corrected");
    });

    it("a bill something happened to shows on the next run, in the recent file", async () => {
      setList([row("BILLS-119hr1")]);
      const first = await runAt(START);
      setList([row("BILLS-119hr1", { title: "News", updatedAt: iso(START + 10 * MINUTE) })]);

      const next = await runAt(START + 30 * MINUTE);
      expect(next.congresses[0].file).toBe(first.congresses[0].file);
      expect(readFile(next.recent.file).bills.map(({ title }) => title)).toEqual(["News"]);
    });

    it.each(['{"congresses":', "{}"])(
      "an index that cannot be read (%s) is made again, with every file",
      async (body) => {
        setList([row("BILLS-119hr1")]);
        await runAt(START);
        mockStore.set(INDEX, { Body: body, LastModified: new Date() });
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

        const index = await runAt(START + 30 * MINUTE);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(writes()).toEqual([`v1/${index.recent.file}`, `v1/${index.congresses[0].file}`, "v1/index.json"]);
      },
    );

    it("an empty list fails the run and leaves the files as they were", async () => {
      setList([row("BILLS-119hr1")]);
      const before = await runAt(START);
      setList([row("BILLS-115hr4275")]);

      await expect(runAt(START + 30 * MINUTE)).rejects.toThrow("no bill of the 119th Congress or later");
      expect(readIndex()).toEqual(before);
    });
  });

  describe("the end of a Congress", () => {
    const NOON = Date.parse("2027-01-03T17:00:00.000Z");
    const bills = [
      row("BILLS-119hr1"),
      row("BILLS-119hr2", { stage: "passed_house", billStatus: "Passed" }),
      row("BILLS-119hr3", { stage: "law", billStatus: "Finalized" }),
    ];

    it("changes the groups at noon Eastern on January 3, in the file too, however new it is", async () => {
      setList(bills);
      const before = await runAt(NOON - MINUTE);
      expect(before.congresses[0]).toMatchObject({
        ended: false,
        groups: [
          { group: "in_committee", count: 1 },
          { group: "waiting", count: 0 },
          { group: "passed_one", count: 1 },
          { group: "approved", count: 1 },
          { group: "rejected", count: 0 },
        ],
      });

      const after = await runAt(NOON);
      expect(after.congresses[0]).toMatchObject({
        ended: true,
        writtenAt: iso(NOON),
        groups: [
          { group: "ended", count: 1 },
          { group: "passed_one", count: 1 },
          { group: "approved", count: 1 },
          { group: "rejected", count: 0 },
        ],
      });
      expect(readFile(after.congresses[0].file).bills.map(({ group }) => group)).toEqual([
        "ended",
        "passed_one",
        "approved",
      ]);
    });
  });

  describe("the counts", () => {
    const publicRows = (rows: BillsManifestItemV1[]): PublicBillV1[] =>
      rows.map((item) => toPublicBill(item, START)).filter((bill) => bill !== null);

    it("count a pair once, in the group of the bill that got furthest, and add up", () => {
      const bills = publicRows([
        row("BILLS-119hr1"),
        row("BILLS-119s1", { stage: "calendar" }),
        row("BILLS-119hr2", { stage: "passed_house" }),
        row("BILLS-119s2", { stage: "passed_both_differ" }),
        row("BILLS-119hr3", { stage: undefined }),
        row("BILLS-119s3", { stage: "failed" }),
        row("BILLS-119hr4"),
        row("BILLS-119hr5", { stage: undefined }),
      ]);
      const groups = [
        pair("BILLS-119hr1", "BILLS-119s1"),
        pair("BILLS-119hr2", "BILLS-119s2"),
        pair("BILLS-119hr3", "BILLS-119s3"),
        // Its other bill is not there: it still counts, once.
        pair("BILLS-119hr4", "BILLS-119s4"),
      ];

      const { counts, withoutStage } = countGroups(bills, groups, false);

      expect(counts).toEqual([
        { group: "in_committee", count: 1 },
        { group: "waiting", count: 2 },
        { group: "passed_one", count: 0 },
        { group: "approved", count: 0 },
        { group: "rejected", count: 1 },
      ]);
      expect(withoutStage).toBe(1);
      // Eight bills, three of them the second of a pair.
      expect(counts.reduce((sum, { count }) => sum + count, withoutStage)).toBe(8 - 3);
    });
  });

  describe("when the list was last checked", () => {
    it("moves when the list job ran and found nothing new, and stands still when it stopped", async () => {
      setList([row("BILLS-119hr1")], [], iso(START - DAY));
      expect((await runAt(START, START - 5 * MINUTE)).lastCheckedAt).toBe(iso(START - 5 * MINUTE));
      expect((await runAt(START + 30 * MINUTE, START + 25 * MINUTE)).lastCheckedAt).toBe(iso(START + 25 * MINUTE));
      expect((await runAt(START + 3 * HOUR, null)).lastCheckedAt).toBe(iso(START + 25 * MINUTE));

      const ages = logLines(log).flatMap((line) => (line._aws ? [line.LastCheckedAgeMinutes] : []));
      expect(ages).toEqual([5, 5, 155]);
    });

    // Both jobs run on fixed schedules, so the list job can finish while this one reads.
    it("is not later than the list in the files, when a new list comes out between the two reads", async () => {
      setList([row("BILLS-119hr1", { title: "Old" })], [], iso(START - DAY));
      setLastRun(START - 10 * MINUTE);
      mockAfterRead = () => {
        mockAfterRead = undefined;
        setList([row("BILLS-119hr1", { title: "New" })], [], iso(START - MINUTE));
        setLastRun(START);
      };

      const index = await runAt(START, null);

      const [{ title }] = readFile(index.congresses[0].file).bills;
      expect([title, index.lastCheckedAt]).toEqual(["New", iso(START - MINUTE)]);
    });

    it("is the list's own time while there is no last-run file, or when that time is the later one", async () => {
      setList([row("BILLS-119hr1")], [], iso(START - 20 * MINUTE));
      expect((await runAt(START, null)).lastCheckedAt).toBe(iso(START - 20 * MINUTE));
      expect((await runAt(START, START - HOUR)).lastCheckedAt).toBe(iso(START - 20 * MINUTE));
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      for (const body of ["{}", '{"finishedAt":']) {
        mockStore.set(LAST_RUN, { Body: body, LastModified: new Date() });
        expect((await runAt(START, null)).lastCheckedAt).toBe(iso(START - 20 * MINUTE));
      }
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  it("offers browsing only when the switch is exactly true", async () => {
    setList([row("BILLS-119hr1")]);
    expect((await runAt(START)).browseEnabled).toBe(false);
    process.env.BROWSE_ENABLED = "TRUE";
    expect((await runAt(START)).browseEnabled).toBe(false);
    process.env.BROWSE_ENABLED = "true";
    expect((await runAt(START)).browseEnabled).toBe(true);
  });

  describe("the House's weekly lists", () => {
    const MONDAY = "2026-12-21";
    const week = (over: Partial<HouseWeek> = {}): HouseWeek => ({
      weekOf: MONDAY,
      readAt: iso(START - 20 * MINUTE),
      lastModified: "Sun, 20 Dec 2026 20:47:11 GMT",
      showUntil: iso(START + DAY - 20 * MINUTE),
      bills: [{ guid: "BILLS-119hr1", listedAt: "2026-12-18T18:51:07" }],
      ...over,
    });
    const setHouseWeeks = (weeks: HouseWeek[]) => {
      const lists: HouseWeeklyList = { lastGoodRunAt: iso(START), votes: {}, closedDays: {}, weeks };
      mockStore.set(HOUSE_LISTS, { Body: JSON.stringify(lists), LastModified: new Date() });
    };
    const listedAt = "2026-12-18T18:51:07";

    it("go in the index: the week, when it was read, until when it may be shown, and the bills that wait", async () => {
      setList([
        row("BILLS-119hr1"),
        row("BILLS-119hr2", { stage: "passed_both_differ", passedHouseOn: "2026-03-02", passedSenateOn: "2026-12-10" }),
        row("BILLS-119s3"),
        row("BILLS-119s4", { passedHouseOn: MONDAY }),
      ]);
      const next = week({ weekOf: "2026-12-28", bills: [{ guid: "BILLS-119s3", listedAt }] });
      setHouseWeeks([
        week({
          bills: [
            { guid: "BILLS-119hr2", listedAt, senateChanges: true },
            { guid: "BILLS-119hr1", listedAt },
            { guid: "BILLS-119s3", listedAt, voted: true },
            // congress.gov has its passage and the House's record did not: it was passed through a rule, say.
            { guid: "BILLS-119s4", listedAt },
            // Not in our list yet: nobody could open it.
            { guid: "BILLS-119hr9999", listedAt },
          ],
        }),
        next,
      ]);

      const index = await runAt(START);

      expect(index.houseLists).toEqual([
        {
          weekOf: MONDAY,
          readAt: iso(START - 20 * MINUTE),
          showUntil: iso(START + DAY - 20 * MINUTE),
          bills: [{ guid: "BILLS-119hr2", senateChanges: true }, { guid: "BILLS-119hr1" }],
        },
        { weekOf: "2026-12-28", readAt: next.readAt, showUntil: next.showUntil, bills: [{ guid: "BILLS-119s3" }] },
      ]);
      const [{ houseListsLeftOut }] = logLines(log).filter((line) => line.houseListsLeftOut);
      expect(houseListsLeftOut).toEqual(["BILLS-119hr9999"]);
    });

    it("change no bill and write no file again but the index", async () => {
      setList([row("BILLS-119hr1")]);
      const before = await runAt(START);
      setHouseWeeks([week()]);
      const after = await runAt(START + 30 * MINUTE);
      expect(writes()).toEqual(["v1/index.json"]);
      expect(after.houseLists).toHaveLength(1);
      expect({ ...after, houseLists: undefined, lastCheckedAt: before.lastCheckedAt }).toEqual(before);
    });

    it("are left out from the time they may be shown until, and when no bill waits", async () => {
      setList([row("BILLS-119hr1")]);
      setHouseWeeks([week({ showUntil: iso(START + HOUR) })]);
      expect((await runAt(START + HOUR - 1)).houseLists).toHaveLength(1);
      expect(await runAt(START + HOUR)).not.toHaveProperty("houseLists");

      setHouseWeeks([week({ bills: [] }), week({ bills: [{ guid: "BILLS-119hr1", listedAt, voted: true }] })]);
      expect(await runAt(START)).not.toHaveProperty("houseLists");
    });

    // H.R. 6500 came back from the Senate and was on the list of August 31, 2026 by its number alone.
    it("say that a bill came back with changes when its own record does and the House's list does not", async () => {
      const back = { stage: "passed_both_differ", passedHouseOn: "2026-01-12", passedSenateOn: "2026-08-08" } as const;
      setList([
        row("BILLS-119hr6500", back),
        // Both chambers passed it, and the House votes on the veto and not on changes.
        row("BILLS-119hr2", { ...back, stage: "vetoed", vetoed: true }),
        row("BILLS-119hr3", { stage: "passed_house", passedHouseOn: "2026-01-12" }),
        row("BILLS-119s4", { ...back, passedHouseOn: undefined }),
      ]);
      const guids = ["BILLS-119hr6500", "BILLS-119hr2", "BILLS-119hr3", "BILLS-119s4"];
      setHouseWeeks([week({ bills: guids.map((guid) => ({ guid, listedAt })) })]);
      expect((await runAt(START)).houseLists?.[0].bills).toEqual([
        { guid: "BILLS-119hr6500", senateChanges: true },
        ...guids.slice(1).map((guid) => ({ guid })),
      ]);
    });

    it("are an extra: without their file, or with one that cannot be read, the bills go out as before", async () => {
      setList([row("BILLS-119hr1")]);
      expect(await runAt(START)).not.toHaveProperty("houseLists");
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      expect(warn).not.toHaveBeenCalled();
      for (const body of ['{"weeks":', "{}"]) {
        mockStore.set(HOUSE_LISTS, { Body: body, LastModified: new Date() });
        expect(await runAt(START)).not.toHaveProperty("houseLists");
      }
      // Of another shape: the job that writes it is deployed apart from this one.
      for (const damaged of [null, { ...week(), bills: undefined }, { ...week(), readAt: undefined }]) {
        setHouseWeeks([week(), damaged as unknown as HouseWeek]);
        expect(await runAt(START)).not.toHaveProperty("houseLists");
      }
      delete process.env.HOUSE_WEEKLY_LIST_KEY;
      expect((await runAt(START)).congresses[0].count).toBe(1);
      expect(warn).toHaveBeenCalledTimes(6);
    });
  });

  describe("old files", () => {
    it("go 7 days after another took their place", async () => {
      // Clear of January 3, which writes a Congress's file again.
      const FALL = START - 60 * DAY;
      setList([row("BILLS-119hr1")]);
      const first = await runAt(FALL);
      setList([row("BILLS-119hr1", { title: "Second" })]);
      const second = await runAt(FALL + 10 * DAY);
      const old = `v1/${first.congresses[0].file}`;
      expect(second.congresses[0].file).not.toBe(first.congresses[0].file);
      // Ten days old, but only just replaced: a page opened a minute ago may still ask for it.
      expect(publicNames()).toContain(old);

      await runAt(FALL + 17 * DAY - MINUTE);
      expect(publicNames()).toContain(old);
      const last = await runAt(FALL + 17 * DAY);
      expect(publicNames().sort()).toEqual(
        ["v1/index.json", `v1/${last.recent.file}`, `v1/${second.congresses[0].file}`].sort(),
      );
    });

    // A run that stopped before it wrote the index leaves a newer file that no index names.
    it("never go while the index names them, however old the newer file is", async () => {
      const FALL = START - 60 * DAY;
      setList([row("BILLS-119hr1")]);
      const [{ file }] = (await runAt(FALL)).congresses;
      const unnamed = `${PUBLIC}/v1/congress-119-${"0".repeat(16)}.json`;
      mockStore.set(unnamed, { Body: "", LastModified: new Date(FALL + DAY) });

      const index = await runAt(FALL + 10 * DAY);

      expect(index.congresses[0].file).toBe(file);
      expect(publicNames()).toContain(`v1/${file}`);
    });

    it("leaves a file it did not name alone", async () => {
      mockStore.set(`${PUBLIC}/v1/notes.txt`, { Body: "", LastModified: new Date(START - 90 * DAY) });
      setList([row("BILLS-119hr1")]);
      await runAt(START);
      expect(publicNames()).toContain("v1/notes.txt");
    });
  });

  it("fails without its settings", async () => {
    delete process.env.PUBLIC_BILLS_BUCKET;
    await expect(handler({}, {})).rejects.toThrow("Missing env var PUBLIC_BILLS_BUCKET");
  });

  it("reads the private list and never writes there", async () => {
    setList([row("BILLS-119hr1")]);
    await runAt(START);
    const privateCalls = mockCalls.filter(({ input }) => input.Bucket === PRIVATE);
    expect(privateCalls.map(({ __type, input }) => [__type, input.Key])).toEqual([
      ["GetObjectCommand", "bills/manifest-v1.last-run.json"],
      ["GetObjectCommand", "bills/manifest-v1.json"],
    ]);
  });
});
