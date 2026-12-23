import {
  congressOfHouseWeek,
  houseVotedOn,
  mondayOf,
  parseHouseDayXml,
  parseHouseWeeklyList,
  parseHouseWeekXml,
  showHouseWeekUntil,
} from "../shared/houseWeeklyList";
import { houseDayXml, houseWeekXml } from "./fixtures/houseFloor";

// The House's weekly list and the Clerk's record of its votes: every spelling the 58 lists of January 2025 to December
// 2026 used, which floor steps end a listing, and until when a list may be shown.

const WEEK = "2026-12-21";
const guidsOf = (...numbers: string[]) => parseHouseWeekXml(houseWeekXml(WEEK, numbers), WEEK).bills;

describe("the House's weekly list", () => {
  it.each([
    ["H.R. 8770", "BILLS-119hr8770"],
    ["S. 277 ", "BILLS-119s277"],
    ["H. Res. 1705 ", "BILLS-119hres1705"],
    ["H.J. Res. 152", "BILLS-119hjres152"],
    ["S.J. Res. 18", "BILLS-119sjres18"],
    ["H. Con. Res. 14", "BILLS-119hconres14"],
    ["S. Con. Res.  7", "BILLS-119sconres7"],
  ])("reads %j as %s", (legisNum, guid) => {
    expect(guidsOf(legisNum)).toEqual([{ guid, listedAt: "2026-12-16T18:51:07" }]);
  });

  it.each([
    ["Senate Amendment to H.R. 8770", "BILLS-119hr8770"],
    ["Senate amendments to H.R. 7148", "BILLS-119hr7148"],
    ["Senate Amendment to H.R.1520 ", "BILLS-119hr1520"],
    ["Senate Amendment to H. Con. Res. 14", "BILLS-119hconres14"],
    ["S. Amdt. to H.R. 452", "BILLS-119hr452"],
    ["House Amendment to Senate Amendment to H.R. 2317", "BILLS-119hr2317"],
  ])("reads %j as the Senate's changes to %s", (legisNum, guid) => {
    expect(guidsOf(legisNum)).toEqual([{ guid, listedAt: "2026-12-16T18:51:07", senateChanges: true }]);
  });

  // An entry without a number is ordinary, mostly a resolution that has none yet: no bill of ours, nothing to look into.
  it.each(["", "H. Res. ___", "H.Res. __", "S. ____ ", "H. Res. ___ – (H. Rept. 119-468)", "Senate Amendment"])(
    "steps over %j, which has no number",
    (legisNum) => {
      const list = parseHouseWeekXml(houseWeekXml(WEEK, [legisNum, "H.R. 1"]), WEEK);
      expect(list.bills.map(({ guid }) => guid)).toEqual(["BILLS-119hr1"]);
      expect([list.entries, list.unknown]).toEqual([2, []]);
      expect(guidsOf(legisNum)).toEqual([]);
    },
  );

  it.each(["HR 5", "Conference Report to H.R. 5", "H. Rept. 119-468", "Motion to Go to Conference on H.R. 6"])(
    "says that it does not know %j",
    (legisNum) => {
      const list = parseHouseWeekXml(houseWeekXml(WEEK, [legisNum, "H.R. 1"]), WEEK);
      expect(list.bills.map(({ guid }) => guid)).toEqual(["BILLS-119hr1"]);
      expect(list.unknown).toEqual([legisNum]);
    },
  );

  it("leaves out a bill with a removal date, and takes the later listing of one listed twice", () => {
    const xml = houseWeekXml(WEEK, [
      { legisNum: "Senate Amendment to H.R. 1", published: "2026-12-16T09:00:00.000" },
      { legisNum: "H.R. 2", removed: "2026-12-20T09:00:00.000" },
      { legisNum: "H.R. 1", published: "2026-12-20T09:00:00.000" },
      { legisNum: "Senate Amendment to H.R. 1", published: "2026-12-18T09:00:00.000" },
    ]);
    expect(parseHouseWeekXml(xml, WEEK)).toEqual({
      bills: [{ guid: "BILLS-119hr1", listedAt: "2026-12-20T09:00:00" }],
      entries: 3,
      unknown: [],
    });
  });

  it("reads a list without entries as one that names no bill", () => {
    expect(parseHouseWeekXml(houseWeekXml(WEEK, []), WEEK)).toEqual({ bills: [], entries: 0, unknown: [] });
  });

  it.each([
    ["an empty file", ""],
    ["a web page", "<!DOCTYPE html><html><body>Down for maintenance</body></html>"],
    ["a file cut short", houseWeekXml(WEEK, ["H.R. 1", "H.R. 2"]).slice(0, 1500)],
    ["the list of another week", houseWeekXml("2026-12-14", ["H.R. 1"])],
    ["a list with no bill number it knows", houseWeekXml(WEEK, ["HR One", "HR Two", "H. Res. ___"])],
  ])("cannot read %s", (_what, xml) => {
    expect(() => parseHouseWeekXml(xml, WEEK)).toThrow();
  });
});

describe("the week and its Congress", () => {
  it("is the House's own, Monday to Sunday", () => {
    expect(["2026-12-20", "2026-12-21", "2026-12-27", "2026-12-28"].map(mondayOf)).toEqual([
      "2026-12-14",
      "2026-12-21",
      "2026-12-21",
      "2026-12-28",
    ]);
  });

  // The first list of the 119th Congress said congress-num 118, so the file is not asked.
  it("comes from the date, whatever the file says", () => {
    expect(congressOfHouseWeek("2025-01-06")).toBe(119);
    expect(congressOfHouseWeek("2026-12-28")).toBe(119);
    expect(congressOfHouseWeek("2027-01-04")).toBe(120);
    const xml = houseWeekXml("2027-01-04", ["H.R. 1"]);
    expect(xml).toContain('congress-num="119"');
    expect(parseHouseWeekXml(xml, "2027-01-04").bills[0].guid).toBe("BILLS-120hr1");
  });

  // January 3, 2029 is a Wednesday. A bill of the new Congress is not in our list yet, so a wrong guess shows nothing.
  it("is the new one in a week a Congress starts in", () => {
    expect(congressOfHouseWeek("2029-01-01")).toBe(121);
  });
});

describe("the House's record of a day", () => {
  const votesOf = (bill: string | undefined, text: string) =>
    parseHouseDayXml(houseDayXml("20261221", [{ bill, at: "20261221T10:07:58", text }]), "2026-12-21").votes;

  it.each([
    "On passage Passed by the Yeas and Nays: 218 - 205 (Roll no. 364).",
    "On passage Passed without objection.",
    "On passage, the objections of the President to the contrary notwithstanding Failed by the Yeas and Nays: (2/3 required): 201 - 200.",
    "Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding.",
    "On agreeing to the resolution Failed by recorded vote: 197 - 224 (Roll no. 351).",
    "On agreeing to the resolution, as amended Agreed to by voice vote.",
    "On agreeing to the conference report Agreed to by recorded vote: 300 - 100 (Roll no. 1).",
    "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote.",
    "On motion to suspend the rules and pass Failed by the Yeas and Nays: (2/3 required): 250 - 173 (Roll no. 372).",
    "On motion to suspend the rules and agree to the resolution Agreed to by voice vote.",
    "On motion that the House suspend the rules and agree to the Senate amendment Agreed to by voice vote.",
    "On motion that the House agree to the Senate amendments Agreed to by recorded vote: 218 - 214 (Roll no. 190).",
    "On motion to table Agreed to by the Yeas and Nays: 237 - 140 (Roll no. 322).",
  ])("a vote on the bill: %s", (text) => {
    expect(votesOf("H.R. 8770", text)).toEqual(new Map([["BILLS-119hr8770", "2026-12-21T10:07:58"]]));
  });

  it.each([
    "Mr. Strong moved to suspend the rules and pass the bill.",
    "Mr. Strong moved that the House suspend the rules and agree to the Senate amendment.",
    "At the conclusion of debate, the Yeas and Nays were demanded and ordered. Pursuant to the provisions of clause 8, rule XX, the Chair announced that further proceedings on the motion would be postponed.",
    "On agreeing to the Smith amendment (A001) Agreed to by voice vote.",
    "On motion to recommit Failed by the Yeas and Nays: 208 - 209 (Roll no. 363).",
    "On motion to table the motion to reconsider Agreed to by voice vote.",
    "On motion to table Failed by the Yeas and Nays: 140 - 237 (Roll no. 322).",
    "On ordering the previous question Agreed to by the Yeas and Nays: 213 - 210 (Roll no. 360).",
    "Motion to reconsider laid on the table Agreed to without objection.",
    "The title of the measure was amended. Agreed to without objection.",
  ])("not a vote on the bill: %s", (text) => {
    expect(votesOf("H.R. 8770", text)).toEqual(new Map());
  });

  it("no bill, no vote", () => {
    expect(votesOf(undefined, "On motion to adjourn Agreed to by voice vote.")).toEqual(new Map());
    expect(votesOf("Journal", "On passage Passed without objection.")).toEqual(new Map());
  });

  // December 14, 2026: the list said "Senate Amendment to H.R. 2290", and the House settled it by agreeing to H. Res. 1697.
  it("counts a vote on a resolution that agrees to the Senate's changes for the bill it names too", () => {
    const { votes } = parseHouseDayXml(
      houseDayXml("20261214", [
        {
          bill: "H. Res. 1697",
          at: "20261214T19:00:15",
          text: "On motion to suspend the rules and agree to the resolution Agreed to by the Yeas and Nays: (2/3 required): 358 - 6 (Roll no. 356).",
        },
        {
          bill: "H. Res. 1698",
          at: "20261214T18:59:00",
          text: "On agreeing to the resolution Agreed to by voice vote.",
        },
        {
          bill: "H. Res. 1698",
          at: "20261214T18:40:00",
          text: 'Considered as privileged matter. H. Res. 1698 &#8212; "<b>Providing for consideration of the bill (S. 4668) to protect college sports</b>."',
        },
        {
          bill: "H. Res. 1697",
          at: "20261214T15:52:15",
          text: 'Mr. Guthrie moved to suspend the rules and agree to the resolution. <a rel="bill" href="https://www.congress.gov/bill/119th-congress/house-resolution/1697">H. Res. 1697</a> &#8212; "<b>Providing for the concurrence by the House in the Senate amendments to H.R. 2290, with amendments</b>."',
        },
      ]),
      "2026-12-14",
    );
    expect(votes).toEqual(
      new Map([
        ["BILLS-119hres1697", "2026-12-14T19:00:15"],
        ["BILLS-119hr2290", "2026-12-14T19:00:15"],
        ["BILLS-119hres1698", "2026-12-14T18:59:00"],
      ]),
    );
  });

  it("keeps a bill's last vote, and the end of the day for one without a time", () => {
    const passed = "On passage Passed without objection.";
    const day = (steps: Array<[string, string]>) =>
      parseHouseDayXml(
        houseDayXml(
          "20261221",
          steps.map(([bill, at]) => ({ bill, at, text: passed })),
        ),
        "2026-12-21",
      );
    expect(
      day([
        ["H.R. 1", "20261221T10:00:00"],
        ["H.R. 1", "20261221T18:00:00"],
        ["H.R. 1", "20261221T12:00:00"],
        ["H.R. 2", "soon"],
      ]).votes,
    ).toEqual(
      new Map([
        ["BILLS-119hr1", "2026-12-21T18:00:00"],
        ["BILLS-119hr2", "2026-12-21T23:59:59"],
      ]),
    );
  });

  // The values of Thursday, December 17, 2026, the last day of its week.
  it("says whether the day is over, when the House met before, and once it is over when it meets next", () => {
    const meetings = { before: "20261216T10:00:00", next: "20261221T09:00" };
    const day = (finished: boolean, other = meetings) =>
      parseHouseDayXml(houseDayXml("20261217", [], finished, other), "2026-12-17");
    expect(day(true)).toMatchObject({ finished: true, metBefore: "2026-12-16", meetsNextAt: "2026-12-21T09:00" });
    // Until then it is a plan.
    expect(day(false)).toMatchObject({ finished: false, metBefore: "2026-12-16", meetsNextAt: "" });
    expect(day(true, { before: "", next: "" })).toMatchObject({ metBefore: "", meetsNextAt: "" });
    expect(day(true, { before: "soon", next: "20261321T09:00" })).toMatchObject({ metBefore: "", meetsNextAt: "" });
  });

  it.each([
    ["an empty file", ""],
    ["a web page", "<html><body>Error</body></html>"],
    [
      "a file cut short",
      houseDayXml("20261221", [{ bill: "H.R. 1", at: "20261221T10:00:00", text: "x" }]).slice(0, 700),
    ],
    ["another day's record", houseDayXml("20261220", [])],
  ])("cannot read %s", (_what, xml) => {
    expect(() => parseHouseDayXml(xml, "2026-12-21")).toThrow();
  });
});

describe("whether the House has voted on a listed bill", () => {
  const bill = { guid: "BILLS-119hr1", listedAt: "2026-12-16T18:51:07" };
  const votedAt = (at?: string) => houseVotedOn(bill, WEEK, at ? { "BILLS-119hr1": at } : {});

  it("no vote, or one before it was listed", () => {
    expect(votedAt()).toBe(false);
    // Fell short of two thirds, and was then listed again for the next week.
    expect(votedAt("2026-12-16T13:00:00")).toBe(false);
  });

  it("a vote in the list's week, or before it but after the bill was listed", () => {
    expect(votedAt("2026-12-17T13:00:00")).toBe(true);
    expect(votedAt("2026-12-21T10:07:58")).toBe(true);
    // Put on the list after its vote, for the record: it is not coming up.
    expect(
      houseVotedOn({ ...bill, listedAt: "2026-12-22T09:00:00" }, WEEK, { [bill.guid]: "2026-12-21T10:07:58" }),
    ).toBe(true);
  });
});

describe("until when a list may be shown", () => {
  const until = (weekOf: string, readAt: string, votesReadAt = readAt, meetsNextAt = "") =>
    showHouseWeekUntil({ weekOf, readAt }, { votesReadAt, meetsNextAt }, Date.parse(readAt));

  it("24 hours after it was last read", () => {
    expect(until(WEEK, "2026-12-22T15:00:00.000Z")).toBe("2026-12-23T15:00:00.000Z");
  });

  it("the end of Sunday in Eastern time, in winter and in summer", () => {
    expect(until("2026-12-14", "2026-12-20T15:00:00.000Z")).toBe("2026-12-21T05:00:00.000Z");
    expect(until("2026-07-13", "2026-07-19T15:00:00.000Z")).toBe("2026-07-20T04:00:00.000Z");
  });

  it("the end of its Congress, noon Eastern on January 3", () => {
    expect(until("2026-12-28", "2027-01-03T12:00:00.000Z")).toBe("2027-01-03T17:00:00.000Z");
  });

  it("in its week, 24 hours after the House's votes were last read; before it, the votes do not matter", () => {
    expect(until(WEEK, "2026-12-22T15:00:00.000Z", "2026-12-22T03:00:00.000Z")).toBe("2026-12-23T03:00:00.000Z");
    expect(until("2026-12-28", "2026-12-22T15:00:00.000Z", "2026-12-22T03:00:00.000Z")).toBe(
      "2026-12-23T15:00:00.000Z",
    );
  });

  it("no longer, once the House has gone home until a later week", () => {
    const thursday = "2026-12-17T20:00:00.000Z";
    expect(until("2026-12-14", thursday, thursday, "2026-12-21T09:00")).toBe(thursday);
    expect(until("2026-12-14", thursday, thursday, "2026-12-20T09:00")).toBe("2026-12-18T20:00:00.000Z");
    // The next week's list stays: that is when it meets.
    expect(until("2026-12-21", thursday, thursday, "2026-12-21T09:00")).toBe("2026-12-18T20:00:00.000Z");
  });
});

describe("the stored file", () => {
  const at = "2026-12-22T15:00:00.000Z";
  const bill = { guid: "BILLS-119hr1", listedAt: "2026-12-16T18:51:07" };
  const week = { weekOf: WEEK, readAt: at, showUntil: at, bills: [bill] };
  const list = { lastGoodRunAt: at, votesReadAt: at, votes: {}, closedDays: {}, weeks: [week] };

  it("is read as it was written", () => {
    expect(parseHouseWeeklyList(JSON.stringify(list))).toEqual(list);
    expect(parseHouseWeeklyList(JSON.stringify({ ...list, weeks: [] })).weeks).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["nothing", null],
    ["no weeks", { ...list, weeks: undefined }],
    ["no votes", { ...list, votes: null }],
    ["closed days as a list", { ...list, closedDays: [WEEK] }],
    ["an empty week", { ...list, weeks: [null] }],
    ["a week without bills", { ...list, weeks: [{ ...week, bills: undefined }] }],
    ["a week that does not say when it was read", { ...list, weeks: [{ ...week, readAt: undefined }] }],
    ["a week that does not say until when it holds", { ...list, weeks: [week, { ...week, showUntil: "later" }] }],
    ["an empty bill", { ...list, weeks: [{ ...week, bills: [bill, null] }] }],
    ["a bill without a guid", { ...list, weeks: [{ ...week, bills: [{ listedAt: bill.listedAt }] }] }],
  ])("is refused with %s", (_what, stored) => {
    expect(() => parseHouseWeeklyList(JSON.stringify(stored))).toThrow("not a House list");
  });
});
