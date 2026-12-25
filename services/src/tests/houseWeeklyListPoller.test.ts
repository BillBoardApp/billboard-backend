import type { HouseWeeklyList } from "../shared/houseWeeklyList";
import { applyTestEnv } from "./fixtures/env";
import { houseDayXml, houseWeekXml, type FloorStep, type ListedItem, type OtherMeetings } from "./fixtures/houseFloor";
import { logLines } from "./logLines";

// HouseWeeklyListPoller's runs: what it asks the House for and how often, and what it keeps when a file is late, gone,
// malformed or empty. The House's sites and S3 are maps in memory.

const mockStored = new Map<string, string>();
let mockS3Error: Error | undefined;
jest.mock("@aws-sdk/client-s3", () => {
  const command = (type: string) => jest.fn().mockImplementation((input) => ({ __type: type, input }));
  const send = async ({ __type, input }: { __type: string; input: { Key: string; Body?: string } }) => {
    if (mockS3Error) throw mockS3Error;
    if (__type === "PutObjectCommand") {
      mockStored.set(input.Key, input.Body!);
      return {};
    }
    const body = mockStored.get(input.Key);
    if (body === undefined) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return { Body: { transformToString: async () => body } };
  };
  return {
    S3Client: jest.fn(() => ({ send })),
    GetObjectCommand: command("GetObjectCommand"),
    PutObjectCommand: command("PutObjectCommand"),
  };
});

import { handler } from "../handlers/houseWeeklyListPoller";

const KEY = "house-weekly-list.json";
const HOUR = 60 * 60 * 1000;
/** Tuesday, December 22, 2026, 10:00 AM Eastern. */
const TUESDAY = Date.parse("2026-12-22T15:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const PASSED = "On motion to suspend the rules and pass the bill Agreed to by voice vote.";

type Answer = { status: number; body?: string; lastModified?: string } | Error;
/** What the House's sites answer, by the date in the address: a week's list or a day's record. 404 when not set. */
const lists = new Map<string, Answer>();
const days = new Map<string, Answer>();
const requests: { url: string; headers: Record<string, string> }[] = [];

const setList = (weekOf: string, items: ReadonlyArray<string | ListedItem>, lastModified?: string) =>
  lists.set(weekOf, { status: 200, body: houseWeekXml(weekOf, items), lastModified });
const setDay = (day: string, steps: FloorStep[], finished = false, meetings: OtherMeetings = {}) =>
  days.set(day, { status: 200, body: houseDayXml(day.replaceAll("-", ""), steps, finished, meetings) });

const readStored = (): HouseWeeklyList => JSON.parse(mockStored.get(KEY)!) as HouseWeeklyList;
const askedFor = (): string[] =>
  requests.map(({ url }) =>
    url.replace("https://docs.house.gov/billsthisweek/", "list ").replace("https://clerk.house.gov/floor/", "day "),
  );

describe("houseWeeklyListPoller", () => {
  let restoreEnv: () => void;
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;

  const runAt = async (at: number): Promise<HouseWeeklyList> => {
    jest.setSystemTime(at);
    requests.length = 0;
    await handler({}, { awsRequestId: "req-1" });
    return readStored();
  };
  /** The bills a reader would show at the time of the run, by week. */
  const shownAt = (stored: HouseWeeklyList, at: number): Record<string, string[]> =>
    Object.fromEntries(
      stored.weeks
        .filter(({ showUntil }) => Date.parse(showUntil) > at)
        .map(({ weekOf, bills }) => [
          weekOf,
          bills.filter(({ voted }) => !voted).map(({ guid }) => guid.replace("BILLS-", "")),
        ]),
    );

  beforeEach(() => {
    jest.useFakeTimers({ now: TUESDAY, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    mockStored.clear();
    mockS3Error = undefined;
    lists.clear();
    days.clear();
    setDay("2026-12-21", [], true);
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    restoreEnv = applyTestEnv({ BUCKET_NAME: "bills", HOUSE_WEEKLY_LIST_KEY: KEY });
    jest.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = init?.headers as Record<string, string>;
      requests.push({ url, headers });
      const compact = /\/(\d{8})\.xml$/.exec(url)![1];
      const date = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6)}`;
      const answer = (url.includes("clerk") ? days : lists).get(date) ?? { status: 404, body: "<html>404</html>" };
      if (answer instanceof Error) throw answer;
      if (answer.lastModified && answer.lastModified === headers["If-Modified-Since"]) {
        return new Response(null, { status: 304 });
      }
      return new Response(answer.body, {
        status: answer.status,
        headers: answer.lastModified ? { "Last-Modified": answer.lastModified } : {},
      });
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    restoreEnv();
  });

  const ages = (): unknown[] => logLines(log).flatMap((line) => (line._aws ? [line.HouseWeeklyListAgeMinutes] : []));

  it("keeps the lists of this week and the next two, with the bills the House has not voted on", async () => {
    setList("2026-12-21", ["H.R. 1", "Senate Amendment to H.R. 2", "S. 3"]);
    setList("2027-01-04", ["H.R. 1"]);
    setDay("2026-12-21", [{ bill: "S. 3", at: "20261221T10:07:58", text: PASSED }], true, { next: "20261222T10:00" });
    setDay("2026-12-22", [], false, { before: "20261221T09:00:00" });

    const stored = await runAt(TUESDAY);

    expect(stored).toEqual({
      lastGoodRunAt: iso(TUESDAY),
      votesReadAt: iso(TUESDAY),
      votes: { "BILLS-119s3": "2026-12-21T10:07:58" },
      closedDays: { "2026-12-21": "2026-12-22T10:00" },
      weeks: [
        {
          weekOf: "2026-12-21",
          readAt: iso(TUESDAY),
          showUntil: iso(TUESDAY + 24 * HOUR),
          bills: [
            { guid: "BILLS-119hr1", listedAt: "2026-12-16T18:51:07" },
            { guid: "BILLS-119hr2", listedAt: "2026-12-16T18:51:07", senateChanges: true },
            { guid: "BILLS-119s3", listedAt: "2026-12-16T18:51:07", voted: true },
          ],
        },
        {
          weekOf: "2027-01-04",
          readAt: iso(TUESDAY),
          showUntil: iso(TUESDAY + 24 * HOUR),
          bills: [{ guid: "BILLS-120hr1", listedAt: "2026-12-16T18:51:07" }],
        },
      ],
    });
    expect(ages()).toEqual([0]);
    expect(warn).not.toHaveBeenCalled();
  });

  describe("asks gently", () => {
    it("for a list again only when it changed, and for a day until its record says that it is over", async () => {
      setList("2026-12-21", ["H.R. 1", "S. 3"], "Sun, 20 Dec 2026 20:47:11 GMT");
      setDay("2026-12-21", [{ bill: "S. 3", at: "20261221T10:07:58", text: PASSED }], true);
      setDay("2026-12-22", []);
      const first = await runAt(TUESDAY);
      expect(askedFor()).toEqual([
        "list 20261221/20261221.xml",
        "list 20261228/20261228.xml",
        "list 20270104/20270104.xml",
        ...["16", "17", "18", "19", "20", "21", "22"].map((day) => `day 202612${day}.xml`),
      ]);
      expect(requests.every(({ headers }) => /^BillBoardFetcher\//.test(headers["User-Agent"]))).toBe(true);
      expect(requests.some(({ headers }) => headers["If-Modified-Since"])).toBe(false);

      const second = await runAt(TUESDAY + HOUR);
      expect(askedFor()).toEqual([
        "list 20261221/20261221.xml",
        "list 20261228/20261228.xml",
        "list 20270104/20270104.xml",
        // A day without a record too: it can come late.
        ...["16", "17", "18", "19", "20", "22"].map((day) => `day 202612${day}.xml`),
      ]);
      expect(requests.flatMap(({ headers }) => headers["If-Modified-Since"] ?? [])).toEqual([
        "Sun, 20 Dec 2026 20:47:11 GMT",
      ]);
      expect(requests[0].headers["If-Modified-Since"]).toBeDefined();
      // Not changed is read again: the same bills, for another hour.
      expect(second.weeks).toEqual([
        { ...first.weeks[0], readAt: iso(TUESDAY + HOUR), showUntil: iso(TUESDAY + 25 * HOUR) },
      ]);
    });

    it("never for a day's record while no listed bill waits for a vote", async () => {
      await runAt(TUESDAY);
      expect(askedFor().filter((asked) => asked.startsWith("day"))).toEqual([]);

      setList("2026-12-21", ["H. Res. ___"]);
      const stored = await runAt(TUESDAY + HOUR);
      expect(askedFor().filter((asked) => asked.startsWith("day"))).toEqual([]);
      expect(stored.lastGoodRunAt).toBe(iso(TUESDAY + HOUR));
    });
  });

  describe("a bill stops waiting", () => {
    it("on the run after the House votes on it at noon", async () => {
      setList("2026-12-21", ["H.R. 1", "H.R. 2"]);
      setDay("2026-12-22", [
        { bill: "H.R. 1", at: "20261222T11:40:00", text: "Mr. Strong moved to suspend the rules and pass the bill." },
      ]);
      expect(shownAt(await runAt(TUESDAY + HOUR), TUESDAY + HOUR)).toEqual({ "2026-12-21": ["119hr1", "119hr2"] });

      setDay("2026-12-22", [{ bill: "H.R. 1", at: "20261222T12:00:00", text: PASSED }]);
      expect(shownAt(await runAt(TUESDAY + 2 * HOUR), TUESDAY + 2 * HOUR)).toEqual({ "2026-12-21": ["119hr2"] });

      // The vote is kept when the list changes later, and when the day's record is no longer read.
      setDay("2026-12-22", [], true);
      setList("2026-12-21", ["H.R. 1", "H.R. 2", "H.R. 3"]);
      expect(shownAt(await runAt(TUESDAY + 3 * HOUR), TUESDAY + 3 * HOUR)).toEqual({
        "2026-12-21": ["119hr2", "119hr3"],
      });
    });

    it("on the run after the House takes it off the list, by leaving it out or by a removal date", async () => {
      setList("2026-12-21", ["H.R. 1", "H.R. 2", "H.R. 3"]);
      await runAt(TUESDAY);
      setList("2026-12-21", ["H.R. 1", { legisNum: "H.R. 2", removed: "2026-12-22T10:30:00.000" }]);
      expect(shownAt(await runAt(TUESDAY + HOUR), TUESDAY + HOUR)).toEqual({ "2026-12-21": ["119hr1"] });
    });

    // No list was ever empty, so it could be a file whose entries we no longer find: the bills go and we look into it.
    it("at once when the House's list has no entries, which counts as trouble until it has some", async () => {
      setList("2026-12-21", ["H.R. 1"]);
      await runAt(TUESDAY);
      setList("2026-12-21", [], "Tue, 22 Dec 2026 15:30:00 GMT");
      for (let hours = 1; hours <= 6; hours++) {
        const stored = await runAt(TUESDAY + hours * HOUR);
        expect(shownAt(stored, TUESDAY + hours * HOUR)).toEqual({ "2026-12-21": [] });
      }
      expect(ages()).toEqual([0, 60, 120, 180, 240, 300, 360]);
      expect(warn).toHaveBeenCalledTimes(6);
      setList("2026-12-21", ["H. Res. ___"]);
      expect((await runAt(TUESDAY + 7 * HOUR)).lastGoodRunAt).toBe(iso(TUESDAY + 7 * HOUR));
    });

    // The week of December 14, 2026: the House ended Thursday at 2:23 PM, to meet again on Monday, December 21.
    it("on the run after the House ends its last day of the week, unless it is called back", async () => {
      const [NOON, THREE_PM] = ["2026-12-17T17:00:00.000Z", "2026-12-17T20:00:00.000Z"].map((at) => Date.parse(at));
      setList("2026-12-14", ["H.R. 11321"]);
      setList("2026-12-21", ["H.R. 1"]);
      const next = { "2026-12-21": ["119hr1"] };
      const both = { "2026-12-14": ["119hr11321"], ...next };
      setDay("2026-12-16", [], true, { next: "20261217T09:00" });
      setDay("2026-12-17", [], false, { before: "20261216T10:00:00" });
      expect(shownAt(await runAt(NOON), NOON)).toEqual(both);

      setDay("2026-12-17", [], true, { before: "20261216T10:00:00", next: "20261221T09:00" });
      for (const at of [THREE_PM, THREE_PM + 24 * HOUR, THREE_PM + 72 * HOUR]) {
        const stored = await runAt(at);
        expect(shownAt(stored, at)).toEqual(next);
        expect(stored.lastGoodRunAt).toBe(iso(at));
      }

      setDay("2026-12-19", [], false, { before: "20261217T09:00:00" });
      expect(shownAt(await runAt(THREE_PM + 72 * HOUR), THREE_PM + 72 * HOUR)).toEqual(both);
    });

    it("not when the House meets again in the same week", async () => {
      setList("2026-12-21", ["H.R. 1"]);
      setDay("2026-12-21", [], true, { next: "20261224T11:00" });
      expect(shownAt(await runAt(TUESDAY), TUESDAY)).toEqual({ "2026-12-21": ["119hr1"] });
    });

    it("on Sunday at midnight Eastern, when its week is no longer asked for", async () => {
      const SUNDAY_10_PM = Date.parse("2026-12-21T03:00:00.000Z");
      const MIDNIGHT = Date.parse("2026-12-21T05:00:00.000Z");
      setList("2026-12-14", ["H.R. 1"]);
      // A record that does not say when the House meets next.
      setDay("2026-12-17", [], true);
      const sunday = await runAt(SUNDAY_10_PM);
      expect(shownAt(sunday, MIDNIGHT - 1)).toEqual({ "2026-12-14": ["119hr1"] });
      expect(shownAt(sunday, MIDNIGHT)).toEqual({});
      const monday = await runAt(MIDNIGHT);
      expect(monday.weeks).toEqual([]);
      expect(askedFor()[0]).toBe("list 20261221/20261221.xml");
    });
  });

  describe("a week without a list", () => {
    // 45 of 103 weeks had none: the House was not voting.
    it("is ordinary", async () => {
      const stored = await runAt(TUESDAY);
      expect(stored.weeks).toEqual([]);
      expect(stored.lastGoodRunAt).toBe(iso(TUESDAY));
      expect(warn).not.toHaveBeenCalled();
      expect(ages()).toEqual([0]);
    });
  });

  describe("a list that was there", () => {
    const TROUBLE: Array<[string, Answer]> = [
      ["is gone (404)", { status: 404 }],
      ["is refused (403)", { status: 403 }],
      ["answers with an error (503)", { status: 503 }],
      ["does not answer", new Error("fetch failed")],
      ["is an empty file", { status: 200, body: "" }],
      ["is a web page", { status: 200, body: "<html>Down for maintenance</html>" }],
      ["is cut short", { status: 200, body: houseWeekXml("2026-12-21", ["H.R. 1", "H.R. 2"]).slice(0, 1500) }],
      ["is another week's", { status: 200, body: houseWeekXml("2026-12-14", ["H.R. 9"]) }],
      ["has no bill number we understand", { status: 200, body: houseWeekXml("2026-12-21", ["HR One"]) }],
    ];

    it.each(TROUBLE)("and %s keeps its last good copy for 24 hours, then goes", async (_what, trouble) => {
      setList("2026-12-21", ["H.R. 1"]);
      const good = await runAt(TUESDAY);
      lists.set("2026-12-21", trouble);

      const soon = await runAt(TUESDAY + 23 * HOUR);
      expect(soon.weeks).toEqual(good.weeks);
      expect(shownAt(soon, TUESDAY + 23 * HOUR)).toEqual({ "2026-12-21": ["119hr1"] });
      // Whatever happens to this job after that, a reader stops at the time it was given.
      expect(shownAt(soon, TUESDAY + 24 * HOUR)).toEqual({});
      expect(warn).toHaveBeenCalled();
      expect(soon.lastGoodRunAt).toBe(iso(TUESDAY));

      expect((await runAt(TUESDAY + 24 * HOUR)).weeks).toEqual([]);
      expect(ages()).toEqual([0, 23 * 60, _what.startsWith("is gone") ? 0 : 24 * 60]);
    });

    it("comes back when the file does", async () => {
      setList("2026-12-21", ["H.R. 1"], "Sun, 20 Dec 2026 20:47:11 GMT");
      await runAt(TUESDAY);
      const kept = lists.get("2026-12-21")!;
      lists.set("2026-12-21", { status: 503 });
      await runAt(TUESDAY + HOUR);
      lists.set("2026-12-21", kept);
      const back = await runAt(TUESDAY + 2 * HOUR);
      expect(back.weeks[0]).toMatchObject({ readAt: iso(TUESDAY + 2 * HOUR), showUntil: iso(TUESDAY + 26 * HOUR) });
      expect(back.lastGoodRunAt).toBe(iso(TUESDAY + 2 * HOUR));
    });

    it("shows the bills it understands when more than a quarter of it is not, and says so", async () => {
      setList("2026-12-21", ["H.R. 1", "H.R. 2", "H.R. 3", "HR Four"]);
      expect((await runAt(TUESDAY)).lastGoodRunAt).toBe(iso(TUESDAY));
      setList("2026-12-21", ["H.R. 1", "H.R. 2", "HR Three", "H. Res. ___"]);
      expect((await runAt(TUESDAY + HOUR)).lastGoodRunAt).toBe(iso(TUESDAY + HOUR));
      setList("2026-12-21", ["H.R. 1", "H.R. 2", "HR Three", "HR Four"]);
      const stored = await runAt(TUESDAY + 2 * HOUR);
      expect(shownAt(stored, TUESDAY + 2 * HOUR)).toEqual({ "2026-12-21": ["119hr1", "119hr2"] });
      expect(stored.lastGoodRunAt).toBe(iso(TUESDAY + HOUR));
    });

    // The House's site answers "not changed" when it is asked with the list's date, which must not read as a good list.
    it("stays in trouble while the same list is there, so the alarm after 6 hours can fire", async () => {
      setList("2026-12-21", ["H.R. 1", "HR Two", "HR Three", "HR Four"], "Sun, 20 Dec 2026 20:47:11 GMT");
      for (let hours = 0; hours <= 7; hours++) {
        const stored = await runAt(TUESDAY + hours * HOUR);
        expect(shownAt(stored, TUESDAY + hours * HOUR)).toEqual({ "2026-12-21": ["119hr1"] });
      }
      expect(ages()).toEqual([0, 60, 120, 180, 240, 300, 360, 420]);
      expect(warn).toHaveBeenCalledTimes(8);
    });
  });

  // Without the House's record a bill it voted on would stay on the list, so the list may not outlive it either.
  it.each<[string, Answer]>([
    ["does not answer", new Error("fetch failed")],
    ["answers with an error", { status: 500 }],
    ["cannot be read", { status: 200, body: "<html></html>" }],
  ])("a week that has begun goes 24 hours after the House's record %s; a later week stays", async (_what, trouble) => {
    setList("2026-12-21", ["H.R. 1"]);
    setList("2026-12-28", ["H.R. 2"]);
    await runAt(TUESDAY);
    days.set("2026-12-22", trouble);
    days.set("2026-12-23", trouble);

    const soon = await runAt(TUESDAY + 23 * HOUR);
    expect(soon.votesReadAt).toBe(iso(TUESDAY));
    expect(soon.weeks.map(({ showUntil }) => showUntil)).toEqual([iso(TUESDAY + 24 * HOUR), iso(TUESDAY + 47 * HOUR)]);
    expect(shownAt(await runAt(TUESDAY + 24 * HOUR), TUESDAY + 24 * HOUR)).toEqual({ "2026-12-28": ["119hr2"] });
    expect(ages()).toEqual([0, 23 * 60, 24 * 60]);
  });

  it("shows nothing of a week that has begun before the House's votes are known for the first time", async () => {
    setList("2026-12-21", ["H.R. 1"]);
    days.set("2026-12-22", { status: 503 });
    const stored = await runAt(TUESDAY);
    expect(stored.votesReadAt).toBeUndefined();
    expect(shownAt(stored, TUESDAY)).toEqual({});
    // No run was ever good, so the age counts from the first.
    expect(ages()).toEqual([0]);
    await runAt(TUESDAY + 7 * HOUR);
    expect(ages()).toEqual([0, 7 * 60]);
  });

  // Only a day the House did not meet has no record. A missing one must not read as a day without votes.
  describe("a record of the House that is not there (404)", () => {
    it("counts as votes we do not know when it is all of them: the list goes, and the alarm can fire", async () => {
      days.clear();
      setList("2026-12-21", ["H.R. 1"]);
      for (let hours = 0; hours <= 7; hours++) {
        const stored = await runAt(TUESDAY + hours * HOUR);
        expect(stored.votesReadAt).toBeUndefined();
        expect(shownAt(stored, TUESDAY + hours * HOUR)).toEqual({});
      }
      expect(ages()).toEqual([0, 60, 120, 180, 240, 300, 360, 420]);
      expect(warn).toHaveBeenCalledTimes(8);
    });

    it("counts so from the time the last record says the House meets next", async () => {
      const NINE_AM = TUESDAY - HOUR;
      setList("2026-12-21", ["H.R. 1"]);
      setDay("2026-12-21", [], true, { next: "20261222T10:00" });
      expect((await runAt(NINE_AM)).votesReadAt).toBe(iso(NINE_AM));
      expect(warn).not.toHaveBeenCalled();

      const stored = await runAt(TUESDAY);
      expect(stored).toMatchObject({ votesReadAt: iso(NINE_AM), lastGoodRunAt: iso(NINE_AM) });
      expect(stored.weeks[0].showUntil).toBe(iso(NINE_AM + 24 * HOUR));
      expect(shownAt(await runAt(NINE_AM + 24 * HOUR), NINE_AM + 24 * HOUR)).toEqual({});
      expect(ages()).toEqual([0, 60, 24 * 60]);

      setDay("2026-12-22", [], true, { before: "20261221T09:00:00", next: "20261224T11:00" });
      const back = await runAt(NINE_AM + 25 * HOUR);
      expect(shownAt(back, NINE_AM + 25 * HOUR)).toEqual({ "2026-12-21": ["119hr1"] });
      expect(back.lastGoodRunAt).toBe(iso(NINE_AM + 25 * HOUR));
    });

    it("is asked for again, so a vote in one that comes back is not missed", async () => {
      days.delete("2026-12-21");
      setList("2026-12-21", ["H.R. 1", "H.R. 2"]);
      setDay("2026-12-22", [], false, { before: "20261221T09:00:00" });
      expect((await runAt(TUESDAY)).votesReadAt).toBeUndefined();

      setDay("2026-12-21", [{ bill: "H.R. 1", at: "20261221T10:07:58", text: PASSED }], true, {
        next: "20261222T10:00",
      });
      const stored = await runAt(TUESDAY + HOUR);
      expect(shownAt(stored, TUESDAY + HOUR)).toEqual({ "2026-12-21": ["119hr2"] });
      expect(stored.lastGoodRunAt).toBe(iso(TUESDAY + HOUR));
    });

    it("is missed for as long as a later record says the House met that day", async () => {
      days.delete("2026-12-21");
      setList("2026-12-21", ["H.R. 1"]);
      setDay("2026-12-22", [], true, { before: "20261221T09:00:00", next: "20261224T11:00" });
      for (const hours of [0, 1, 2]) {
        const stored = await runAt(TUESDAY + hours * HOUR);
        expect(shownAt(stored, TUESDAY + hours * HOUR)).toEqual({});
      }
      expect(ages()).toEqual([0, 60, 120]);
      expect(warn).toHaveBeenCalledTimes(3);
    });
  });

  it("forgets a vote after four weeks, and the days of last week", async () => {
    setList("2026-12-21", ["H.R. 1", "H.R. 2"]);
    setDay("2026-12-21", [{ bill: "H.R. 1", at: "20261221T10:07:58", text: PASSED }], true);
    await runAt(TUESDAY);
    const later = await runAt(TUESDAY + 27 * 24 * HOUR);
    expect(Object.keys(later.votes)).toEqual(["BILLS-119hr1"]);
    expect(later.closedDays).toEqual({});
    expect((await runAt(TUESDAY + 28 * 24 * HOUR)).votes).toEqual({});
  });

  it("starts again from a stored file it cannot read", async () => {
    setList("2026-12-21", ["H.R. 1"]);
    const good = JSON.stringify(await runAt(TUESDAY));
    for (const body of ['{"weeks":', "{}", good.replace(/"weeks":.*/, '"weeks":[null]}')]) {
      mockStored.set(KEY, body);
      expect(shownAt(await runAt(TUESDAY), TUESDAY)).toEqual({ "2026-12-21": ["119hr1"] });
    }
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("fails the run when the storage does, so the Errors alarm sees it", async () => {
    mockS3Error = new Error("AccessDenied");
    await expect(runAt(TUESDAY)).rejects.toThrow("AccessDenied");
  });

  it("fails without its settings", async () => {
    delete process.env.HOUSE_WEEKLY_LIST_KEY;
    await expect(handler({}, {})).rejects.toThrow("HOUSE_WEEKLY_LIST_KEY");
  });
});
