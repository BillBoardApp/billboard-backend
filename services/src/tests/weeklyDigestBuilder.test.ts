/**
 * What the Weekly Brief says (feature review 2026-10-28: S2, and S6 for the brief). The builder alone, on the
 * test week Mar 15-21, 2026 (Sunday to Saturday, New York time; published Sunday Mar 22, 10:00).
 *
 * App 1.1 shows each item's title, summary, detail (two lines) and reason, the section titles and subtitles, and
 * the figures with the server's labels. App 1.2 shows the title, summary and reason, its own section titles and
 * its own figure words. So the summary carries what happened, and the detail only what the summary did not say.
 */
import type { BillManifestEntry, ProcessedBillDocument } from "../models/bill";
import type { WeeklyDigest, WeeklyDigestItem } from "../models/weeklyDigest";
import { applyTestEnv } from "./fixtures/env";
import { WEEKLY_DIGEST_TEST_ENV, WEEKLY_DIGEST_TEST_NOW } from "./fixtures/weeklyDigest";
import { CURATED_OVERRIDE_CASES } from "./fixtures/curatedCeremonialOverrides";

type Builder = typeof import("../shared/weeklyDigestBuilder").buildWeeklyDigest;
type Window = import("../shared/weeklyDigestSchedule").WeeklyDigestPublicationWindow;

let restoreEnv: () => void;
let buildWeeklyDigest: Builder;
let window: Window;

beforeEach(() => {
  jest.resetModules();
  restoreEnv = applyTestEnv(WEEKLY_DIGEST_TEST_ENV, { replace: true });
  ({ buildWeeklyDigest } = require("../shared/weeklyDigestBuilder"));
  window = require("../shared/weeklyDigestSchedule").latestPublishedWindow(new Date(WEEKLY_DIGEST_TEST_NOW));
});

afterEach(() => restoreEnv());

/** A manifest row for `guid` ("BILLS-119hr77"), Updated on Wednesday Mar 18 in the followed topic Energy. */
function entry(guid: string, fields: Partial<BillManifestEntry> = {}): BillManifestEntry {
  const [, billType, billNumber] = /^BILLS-\d+([a-z]+?)(\d+)/.exec(guid) ?? [];
  return {
    guid,
    billType,
    congress: "119",
    billNumber,
    updatedAt: "2026-03-18T15:00:00.000Z",
    title: `Title of ${guid}`,
    subCategories: ["Energy"],
    lifeAreas: [],
    sponsors: [],
    cosponsors: [],
    billStatus: "Updated",
    ...fields,
  };
}

type Processed = Record<string, unknown>;

/** A processed bill: "what it does", a bottom line, and Congress's actions newest first. */
function processed(fields: Processed = {}): Processed {
  return {
    soWhat: "Households could pay less for power.",
    billBreakdown: { who: "", what: "Funds grid repairs in rural areas.", how: "", when: "", where: "", why: "" },
    actions: [],
    ...fields,
  };
}

interface BuildOptions {
  items: BillManifestEntry[];
  bills?: Record<string, Processed>;
  topics?: string[];
  lifeAreas?: string[];
  followed?: string[];
  watched?: string[];
  /** The bills with the Bill row the apps save with a vote, which is not a watch. */
  billRows?: string[];
  votedOn?: string[];
  memberNames?: Record<string, string>;
  /** The bill types the reader chose; default: all. */
  contentTypes?: Array<"bills" | "joint_resolutions" | "other_resolutions">;
  /** Companion pairs (APPF-23), House bill first. */
  companions?: Array<[string, string]>;
  /** Collects the guids whose processed bills the builder loads. */
  loaded?: string[];
  /** The brief's week; default: Mar 15-21, 2026. */
  window?: Window;
}

async function build(options: BuildOptions): Promise<WeeklyDigest | null> {
  return buildWeeklyDigest({
    window: options.window ?? window,
    preferences: {
      trackedTopics: options.topics ?? ["Energy"],
      trackedLifeAreas: options.lifeAreas ?? [],
      followedMembers: options.followed ?? [],
      watchedBillGuids: [...(options.watched ?? []), ...(options.billRows ?? [])],
      watchRowBillGuids: options.watched ?? [],
      selectedBillContentTypes: options.contentTypes ?? [],
    },
    voteStatesByBillId: new Map(
      (options.votedOn ?? []).map((billId) => [billId.toLowerCase(), { billId, feedback: "Yea" }]),
    ),
    manifestItems: options.items,
    memberNameById: new Map(Object.entries(options.memberNames ?? {})),
    ...(options.companions
      ? { companionIndex: require("../shared/billCompanions").companionIndex(options.companions) }
      : {}),
    loadProcessedBill: async (item) => {
      options.loaded?.push(item.guid);
      const bill = options.bills?.[item.guid];
      if (!bill) return null;
      return {
        schemaVersion: 1,
        kind: "processed",
        storedAt: item.updatedAt,
        identifier: { congress: "119", billType: item.billType, billNumber: item.billNumber },
        guid: item.guid,
        title: item.title,
        link: "",
        subCategories: item.subCategories,
        lifeAreas: item.lifeAreas,
        sponsors: item.sponsors,
        cosponsors: item.cosponsors,
        committees: [],
        billStatus: item.billStatus,
        ...(bill as Partial<ProcessedBillDocument>),
      } as ProcessedBillDocument;
    },
  });
}

const section = (digest: WeeklyDigest | null, kind: string): WeeklyDigestItem[] =>
  digest?.sections.find((candidate) => candidate.kind === kind)?.items ?? [];

const items = (digest: WeeklyDigest | null): WeeklyDigestItem[] =>
  digest?.sections.flatMap((candidate) => candidate.items) ?? [];

/** Every text either app can show: the headline, the figure labels, section titles and subtitles, item texts. */
const shownTexts = (digest: WeeklyDigest): string[] =>
  [
    digest.title,
    digest.summary,
    ...digest.stats.map((stat) => stat.label),
    ...digest.sections.flatMap((candidate) => [candidate.title, candidate.subtitle]),
    ...items(digest).flatMap((item) => [item.title, item.eyebrow, item.summary, item.detail, item.reason]),
  ].filter((text): text is string => typeof text === "string");

describe("a bill item says what happened this week (S2)", () => {
  const GUID = "BILLS-119hr77";

  const itemFor = async (bill: Processed, fields: Partial<BillManifestEntry> = {}) =>
    items(await build({ items: [entry(GUID, fields)], bills: { [GUID]: bill } }))[0];

  it("leads with Congress's latest action of the week and its date; 1.1's detail keeps what the bill does", async () => {
    const item = await itemFor(
      processed({
        actions: [
          { actionDate: "2026-03-23", text: "Passed the House." }, // the next week
          { actionDate: "2026-03-19", text: "Reported by the Committee on Energy and Commerce." },
          { actionDate: "2026-03-16", text: "Ordered to be reported by voice vote." },
          { actionDate: "2026-03-02", text: "Introduced in House" },
        ],
      }),
    );

    expect(item).toMatchObject({
      title: `Title of ${GUID}`,
      summary: "Mar 19: Reported by the Committee on Energy and Commerce.",
      detail: "Funds grid repairs in rural areas.",
    });
  });

  it("reads an action's date as the calendar day Congress gave, the week's Sunday and Saturday included", async () => {
    // "2026-03-15" is Sunday Mar 15 in New York, though as an instant it is Saturday evening there.
    const sunday = await itemFor(processed({ actions: [{ actionDate: "2026-03-15", text: "Introduced in House" }] }));
    expect(sunday.summary).toBe("Mar 15: Introduced in House");

    const saturday = await itemFor(processed({ actions: [{ actionDate: "2026-03-21", text: "Held at the desk." }] }));
    expect(saturday.summary).toBe("Mar 21: Held at the desk.");

    // A timestamp is placed on its New York day: 02:00 UTC on Mar 22 is still Saturday Mar 21 there.
    const late = await itemFor(processed({ actions: [{ actionDate: "2026-03-22T02:00:00Z", text: "Received." }] }));
    expect(late.summary).toBe("Mar 21: Received.");

    for (const outside of ["2026-03-14", "2026-03-22"]) {
      const item = await itemFor(processed({ actions: [{ actionDate: outside, text: "Not this week." }] }));
      expect(item.summary).toBe("Funds grid repairs in rural areas.");
    }
  });

  it("takes the first action listed on the latest day, passing over the House's motion to reconsider", async () => {
    const item = await itemFor(
      processed({
        actions: [
          { actionDate: "2026-03-19", text: "Motion to reconsider laid on the table Agreed to without objection." },
          { actionDate: "2026-03-19", text: "On passage Passed by recorded vote: 245 - 180 (Roll no. 301)." },
          { actionDate: "2026-03-19", text: "Considered as unfinished business." },
        ],
      }),
      { billStatus: "Passed" },
    );
    expect(item.summary).toBe("Mar 19: On passage Passed by recorded vote: 245 - 180 (Roll no. 301).");

    const alone = await itemFor(
      processed({
        actions: [
          { actionDate: "2026-03-19", text: "Motion to reconsider laid on the table Agreed to without objection." },
        ],
      }),
    );
    expect(alone.summary).toBe("Mar 19: Motion to reconsider laid on the table Agreed to without objection.");
  });

  // Congress.gov lists these above the action they follow, the same day or the next.
  it.each([
    [
      "Placed on the Union Calendar, Calendar No. 123.",
      "2026-03-19",
      "Reported by the Committee on Energy and Commerce. H. Rept. 119-45.",
      "Mar 19: Reported by the Committee on Energy and Commerce. H. Rept. 119-45.",
    ],
    [
      "Placed on the House Calendar, Calendar No. 12.",
      "2026-03-19",
      "Reported by the Committee on Rules. H. Rept. 119-46.",
      "Mar 19: Reported by the Committee on Rules. H. Rept. 119-46.",
    ],
    [
      "Placed on Senate Legislative Calendar under General Orders. Calendar No. 210.",
      "2026-03-19",
      "Committee on Energy and Natural Resources. Reported by Senator Lee without amendment.",
      "Mar 19: Committee on Energy and Natural Resources. Reported by Senator Lee without amendment.",
    ],
    [
      "Message on Senate action sent to the House.",
      "2026-03-18",
      "Passed Senate without amendment by Unanimous Consent.",
      "Mar 18: Passed Senate without amendment by Unanimous Consent.",
    ],
    ["Held at the desk.", "2026-03-19", "Received in the House.", "Mar 19: Received in the House."],
  ])("passes over the routine follow-up %j for the action it follows", async (followUp, day, action, summary) => {
    const item = await itemFor(
      processed({
        actions: [
          { actionDate: "2026-03-19", text: followUp },
          { actionDate: day, text: action },
          { actionDate: "2026-03-02", text: "Introduced in House" },
        ],
      }),
    );
    expect(item.summary).toBe(summary);

    // With nothing else in the week, the follow-up is still what happened.
    const alone = await itemFor(
      processed({
        actions: [
          { actionDate: "2026-03-19", text: followUp },
          { actionDate: "2026-03-12", text: action }, // the week before
        ],
      }),
    );
    expect(alone.summary).toBe(`Mar 19: ${followUp}`);
  });

  it("without an action in the week, says what the bill does, and 1.1's detail gives the bottom line", async () => {
    const item = await itemFor(processed({ actions: [{ actionDate: "2026-02-10", text: "Introduced in House" }] }));

    expect(item.summary).toBe("Funds grid repairs in rural areas.");
    expect(item.detail).toBe("Households could pay less for power.");
  });

  it("never shows a sentence twice: the detail is left out when it repeats the summary or the title", async () => {
    const sameBottomLine = await itemFor(
      processed({ soWhat: "Funds grid repairs in rural areas", actions: [] }), // the summary, without its period
    );
    expect(sameBottomLine.summary).toBe("Funds grid repairs in rural areas.");
    expect(sameBottomLine).not.toHaveProperty("detail");

    const whatIsTitle = await itemFor(
      processed({
        billBreakdown: { what: `Title of ${GUID}` },
        soWhat: "",
        actions: [{ actionDate: "2026-03-17", text: "Referred to the Subcommittee on Energy." }],
      }),
    );
    expect(whatIsTitle.summary).toBe("Mar 17: Referred to the Subcommittee on Energy.");
    expect(whatIsTitle).not.toHaveProperty("detail");
  });

  it("falls back to the status line when the processed bill cannot be read, never to the title", async () => {
    const digest = await build({ items: [entry(GUID, { billStatus: "New" })], bills: {} });
    expect(items(digest)[0]).toMatchObject({ title: `Title of ${GUID}`, summary: "New this week." });
    expect(items(digest)[0]).not.toHaveProperty("detail");
  });

  it("keeps quoted text to a sensible length, cut at a word", async () => {
    const longAction = `Providing for consideration of the bill (H.R. 77) ${"to amend the Federal Power Act and ".repeat(10)}for other purposes.`;
    const longWhat = `Funds grid repairs ${"in every rural county ".repeat(30)}nationwide.`;
    const item = await itemFor(
      processed({ billBreakdown: { what: longWhat }, actions: [{ actionDate: "2026-03-18", text: longAction }] }),
    );

    expect(item.summary.startsWith("Mar 18: Providing for consideration of the bill (H.R. 77) to amend")).toBe(true);
    expect(item.summary.endsWith("…")).toBe(true);
    expect(item.summary.length).toBeLessThanOrEqual("Mar 18: ".length + 200);
    expect(item.summary).not.toMatch(/\s…$/);
    expect(item.detail!.endsWith("…")).toBe(true);
    expect(item.detail!.length).toBeLessThanOrEqual(300);
  });
});

describe("member items name their bills, counted over the whole week (S2)", () => {
  const MEMBER = "D000001";
  const memberNames = { [MEMBER]: "Rep. Jane Doe" };

  it("names the first bill by its number and counts the rest", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr77", { cosponsors: [MEMBER], billStatus: "Passed" }),
        entry("BILLS-119s12", { cosponsors: ["X000009", MEMBER], updatedAt: "2026-03-17T15:00:00.000Z" }),
      ],
      followed: [MEMBER],
      memberNames,
    });

    expect(section(digest, "representatives")).toEqual([
      {
        id: `member|${MEMBER}|BILLS-119hr77`,
        kind: "member",
        title: "Rep. Jane Doe",
        eyebrow: "2 bills this week",
        summary: "Cosponsored H.R. 77 and 1 more bill that moved this week.",
        detail: "H.R. 77: Title of BILLS-119hr77",
        reason: "Member you follow",
        accent: "representative",
        billGuid: "BILLS-119hr77",
        primaryMemberBioguideId: MEMBER,
      },
    ]);
  });

  it.each([
    [[{ sponsors: true }], "Sponsored H.R. 1, which moved this week."],
    [[{ sponsors: false }], "Cosponsored H.R. 1, which moved this week."],
    [
      [{ sponsors: true }, { sponsors: true }, { sponsors: true }],
      "Sponsored H.R. 1 and 2 more bills that moved this week.",
    ],
    [[{ sponsors: true }, { sponsors: false }], "Sponsored H.R. 1 and cosponsored 1 more bill that moved this week."],
    [[{ sponsors: false }, { sponsors: true }], "Cosponsored H.R. 1 and sponsored 1 more bill that moved this week."],
    [
      [{ sponsors: true }, { sponsors: true }, { sponsors: false }],
      "Sponsored H.R. 1 and sponsored or cosponsored 2 more bills that moved this week.",
    ],
  ])("says what the member's name is on: %j", async (roles, summary) => {
    const digest = await build({
      // H.R. 1 moved last, so it ranks first and is the one named.
      items: roles.map((role, index) =>
        entry(`BILLS-119hr${index + 1}`, {
          updatedAt: `2026-03-${String(19 - index).padStart(2, "0")}T15:00:00.000Z`,
          ...(role.sponsors ? { sponsors: [MEMBER] } : { cosponsors: [MEMBER] }),
        }),
      ),
      followed: [MEMBER],
      memberNames,
    });

    expect(section(digest, "representatives")[0].summary).toBe(summary);
  });

  it("counts the member's bills beyond the dozen the bill sections draw on", async () => {
    // Twelve watched bills fill every loaded slot; the member's three bills rank after them.
    const watched = Array.from({ length: 12 }, (_, index) => entry(`BILLS-119hr${100 + index}`));
    const memberBills = [7, 8, 9].map((number) =>
      entry(`BILLS-119s${number}`, { cosponsors: [MEMBER], subCategories: [], updatedAt: "2026-03-16T15:00:00.000Z" }),
    );
    const loaded: string[] = [];
    const digest = await buildWeeklyDigest({
      window,
      preferences: {
        trackedTopics: ["Energy"],
        trackedLifeAreas: [],
        followedMembers: [MEMBER],
        watchedBillGuids: watched.map((bill) => bill.guid),
        watchRowBillGuids: watched.map((bill) => bill.guid),
        selectedBillContentTypes: [],
      },
      voteStatesByBillId: new Map(),
      manifestItems: [...watched, ...memberBills],
      memberNameById: new Map(Object.entries(memberNames)),
      loadProcessedBill: async (item) => {
        loaded.push(item.guid);
        return null;
      },
    });

    expect(loaded).toHaveLength(12);
    expect(loaded).not.toContain("BILLS-119s7");
    expect(section(digest, "representatives")).toEqual([
      expect.objectContaining({
        eyebrow: "3 bills this week",
        summary: "Cosponsored S. 7 and 2 more bills that moved this week.",
        reason: "Member you follow",
      }),
    ]);
  });

  it("without a usable bill number, says how many bills, never a guid", async () => {
    const odd = entry("custom-77", { billType: "hr", billNumber: "", sponsors: [MEMBER] });
    const digest = await build({
      items: [odd, entry("custom-78", { billType: "hr", billNumber: "", cosponsors: [MEMBER] })],
      followed: [MEMBER],
      memberNames,
    });

    expect(section(digest, "representatives")[0]).toMatchObject({
      summary: "Sponsored or cosponsored 2 bills that moved this week.",
      detail: "Title of custom-77",
    });
  });

  it("writes each kind of bill number as the apps do", () => {
    const { officialBillNumber } = require("../shared/billNumbers");
    expect(officialBillNumber({ billType: "hr", billNumber: "77" })).toBe("H.R. 77");
    expect(officialBillNumber({ billType: "HRES", billNumber: "0826" })).toBe("H.Res. 826");
    expect(officialBillNumber({ billType: "S.J.Res.", billNumber: "S.J.Res. 213" })).toBe("S.J.Res. 213");
    expect(officialBillNumber({ billType: "house-concurrent-resolution", billNumber: 5 })).toBe("H.Con.Res. 5");
    // A composite number is not a number: the guid decides.
    expect(officialBillNumber({ billType: "s", billNumber: "119-s-12", guid: "BILLS-119sconres12is" })).toBe(
      "S.Con.Res. 12",
    );
    expect(officialBillNumber({ guid: "BILLS-119hjres4enr" })).toBe("H.J.Res. 4");
    expect(officialBillNumber({ billType: "x", billNumber: "1", guid: "not-a-guid" })).toBeNull();
  });
});

// UX-41 concept 4 (approved 2026-11-23): "Your bills this week", a top-level list app 1.3 shows first. Apps 1.1 and 1.2 never
// read it, so the sections stay exactly as they were and a listed bill can also be in one.
describe("your bills this week (yourBills)", () => {
  const acted = (day: string, text = "Passed the House.") => processed({ actions: [{ actionDate: day, text }] });

  it("lists every voted bill whose latest action is dated in the week, newest first, saying only 'You voted on this'", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr1", { billStatus: "Passed" }),
        entry("BILLS-119hr2", { billStatus: "Passed" }),
        entry("BILLS-119hr3", { billStatus: "Passed" }),
      ],
      bills: {
        "BILLS-119hr1": acted("2026-03-16"),
        "BILLS-119hr2": acted("2026-03-20"),
        "BILLS-119hr3": acted("2026-03-18"),
      },
      votedOn: ["BILLS-119hr1", "BILLS-119hr2"],
    });

    expect(digest!.yourBills).toEqual([
      expect.objectContaining({
        id: "bill|BILLS-119hr2",
        kind: "bill",
        billGuid: "BILLS-119hr2",
        // Stored in the week: the eyebrow gives that day, as a section item's does.
        eyebrow: "Passed Mar 18",
        summary: "Mar 20: Passed the House.",
        reason: "You voted on this",
        accent: "movement",
        billState: "passed",
      }),
      expect.objectContaining({ billGuid: "BILLS-119hr1", summary: "Mar 16: Passed the House." }),
    ]);
  });

  it("leaves the sections as 1.1 and 1.2 read them: a listed bill is still under Moved, and the headline is unchanged", async () => {
    const options = {
      items: [entry("BILLS-119hr9", { billStatus: "Passed" as const })],
      bills: { "BILLS-119hr9": acted("2026-03-19") },
      votedOn: ["BILLS-119hr9"],
    };
    const digest = await build(options);

    expect(section(digest, "moved_this_week")).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr9", reason: "You voted on this" }),
    ]);
    expect(digest!.yourBills!.map((item) => item.billGuid)).toEqual(["BILLS-119hr9"]);
    expect(digest!.summary).toBe("One bill moved this week.");
  });

  it("also lists a voted bill that needs attention again, which stays there", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr9")],
      bills: { "BILLS-119hr9": acted("2026-03-19", "Reported by the Committee on Energy and Commerce.") },
      votedOn: ["BILLS-119hr9"],
    });

    expect(section(digest, "needs_attention")).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr9", reason: "You voted on this before" }),
    ]);
    expect(digest!.yourBills).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr9", reason: "You voted on this" }),
    ]);
  });

  it("leaves out a voted bill with no action dated in the week, and the field when nothing is left", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr1"), entry("BILLS-119hr2")],
      // A summary change only (no action in the week), and a bill whose processed copy cannot be read.
      bills: { "BILLS-119hr1": acted("2026-03-02", "Introduced in House") },
      votedOn: ["BILLS-119hr1", "BILLS-119hr2"],
    });

    expect(
      items(digest)
        .map((item) => item.billGuid)
        .sort(),
    ).toEqual(["BILLS-119hr1", "BILLS-119hr2"]);
    expect(digest).not.toHaveProperty("yourBills");
  });

  it("is left out for a reader with no vote", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr1", { billStatus: "Passed" })],
      bills: { "BILLS-119hr1": acted("2026-03-19") },
    });

    expect(digest).not.toHaveProperty("yourBills");
  });

  it("loads and lists voted bills ranked past the dozen the sections draw on, and lists 20", async () => {
    // Twelve watched bills fill the sections' slots; 25 voted bills rank after them.
    const watched = Array.from({ length: 12 }, (_, index) =>
      entry(`BILLS-119hr${100 + index}`, { billStatus: "Passed" }),
    );
    const voted = Array.from({ length: 25 }, (_, index) =>
      entry(`BILLS-119s${index + 1}`, { subCategories: [], updatedAt: "2026-03-16T15:00:00.000Z" }),
    );
    const bills = Object.fromEntries(
      voted.map((bill, index) => [bill.guid, acted(`2026-03-${String(15 + (index % 7)).padStart(2, "0")}`)]),
    );
    const loaded: string[] = [];
    const digest = await build({
      items: [...watched, ...voted],
      bills,
      watched: watched.map((bill) => bill.guid),
      votedOn: voted.map((bill) => bill.guid),
      loaded,
    });

    expect(loaded.filter((guid) => guid.startsWith("BILLS-119s"))).toHaveLength(25);
    expect(digest!.yourBills).toHaveLength(20);
    const days = digest!.yourBills!.map((item) => item.summary.slice(0, 6));
    expect(days).toEqual([...days].sort((left, right) => Date.parse(`${right} 2026`) - Date.parse(`${left} 2026`)));
    expect(items(digest).some((item) => item.billGuid?.startsWith("BILLS-119s"))).toBe(false);
  });

  // UX-28 review: Your bills was built from the section candidates, so a voted bill with no bucket of its own never
  // reached it, and when it was the reader's only match they got no brief and no push.
  it.each(["Passed", "Failed", "Finalized", "New"] as const)(
    "lists a voted bill that is %s with no watch, followed member, topic or life area",
    async (billStatus) => {
      const digest = await build({
        items: [entry("BILLS-119hr5", { billStatus, subCategories: [] })],
        bills: { "BILLS-119hr5": acted("2026-03-19") },
        topics: [],
        votedOn: ["BILLS-119hr5"],
      });

      expect(digest!.yourBills).toEqual([
        expect.objectContaining({ billGuid: "BILLS-119hr5", reason: "You voted on this" }),
      ]);
      // No section shows it, as before: the brief holds Your bills alone, which only app 1.3 is served.
      expect(digest!.sections).toEqual([]);
      expect(digest!.summary).toBe("Here is your week in Congress.");
    },
  );

  it("lists a voted bill the sections leave out: a ceremonial resolution, or a bill type the reader turned off", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hres10", { billStatus: "Passed", title: "Recognizing National Farm Safety Week" }),
        entry("BILLS-119hjres11", { billStatus: "Passed", updatedAt: "2026-03-17T15:00:00.000Z" }),
      ],
      bills: {
        "BILLS-119hres10": acted("2026-03-19", "Resolution agreed to in House."),
        "BILLS-119hjres11": acted("2026-03-17"),
      },
      contentTypes: ["bills"],
      votedOn: ["BILLS-119hres10", "BILLS-119hjres11"],
    });

    expect(digest!.yourBills!.map((item) => item.billGuid)).toEqual(["BILLS-119hres10", "BILLS-119hjres11"]);
    expect(digest!.sections).toEqual([]);
  });

  it("loads at most 40 voted bills, the most recently updated first", async () => {
    const voted = Array.from({ length: 45 }, (_, index) =>
      entry(`BILLS-119s${index + 1}`, {
        billStatus: "Passed",
        subCategories: [],
        updatedAt: new Date(Date.parse("2026-03-15T12:00:00.000Z") + index * 3_600_000).toISOString(),
      }),
    );
    const loaded: string[] = [];
    const digest = await build({
      items: voted,
      bills: Object.fromEntries(voted.map((bill) => [bill.guid, acted("2026-03-19")])),
      topics: [],
      votedOn: voted.map((bill) => bill.guid),
      loaded,
    });

    expect(new Set(loaded)).toEqual(new Set(voted.slice(5).map((bill) => bill.guid)));
    expect(digest!.yourBills).toHaveLength(20);
  });

  it("leaves out a voted bill not updated in the week", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr5", { billStatus: "Passed", subCategories: [], updatedAt: "2026-03-10T15:00:00.000Z" }),
      ],
      bills: { "BILLS-119hr5": acted("2026-03-19") },
      topics: [],
      votedOn: ["BILLS-119hr5"],
    });

    expect(digest).toBeNull();
  });

  it("lists a companion pair once, whichever bill the reader voted on", async () => {
    const HOUSE = "BILLS-119hr1285ih";
    const SENATE = "BILLS-119s570is";
    const digest = await build({
      items: [entry(HOUSE, { billStatus: "Passed" }), entry(SENATE, { billStatus: "Passed" })],
      bills: { [HOUSE]: acted("2026-03-19"), [SENATE]: acted("2026-03-18", "Passed the Senate.") },
      companions: [[HOUSE, SENATE]],
      votedOn: [SENATE],
    });

    expect(digest!.yourBills).toHaveLength(1);
    expect(items(digest).map((item) => item.billGuid)).toEqual([digest!.yourBills![0].billGuid]);
  });

  // Review of UX-41 concept 4: a section ranks only the members of a companion group that have a bucket, and Your bills
  // every voted member, so the two stood for the pair by different bills. App 1.3, which matches the lists by billGuid,
  // and the push ("Includes Lower Energy Costs Act and Lower Energy Costs Act.") then named it twice.
  it.each([["the House bill"], ["the Senate bill"]])(
    "gives a companion pair in a section the section's billGuid, so it is named once (voted on %s)",
    async (votedBill) => {
      const HOUSE = "BILLS-119hr1285ih";
      const SENATE = "BILLS-119s570is";
      const title = "Lower Energy Costs Act";
      const passed = "Passed/agreed to in House: On passage Passed by the Yeas and Nays.";
      const digest = await build({
        // The House bill passed and nothing but the vote makes it the reader's; the Senate bill changed.
        items: [
          entry(HOUSE, { billStatus: "Passed", subCategories: [], title }),
          entry(SENATE, { billStatus: "Updated", subCategories: [], title }),
        ],
        bills: {
          [HOUSE]: acted("2026-03-19", passed),
          [SENATE]: acted("2026-03-18", "Read twice and referred to the Committee on Energy."),
        },
        topics: [],
        companions: [[HOUSE, SENATE]],
        votedOn: [votedBill === "the House bill" ? HOUSE : SENATE],
      });

      // The sections are as before: the Senate bill needs attention again.
      expect(digest!.sections.map((candidate) => candidate.kind)).toEqual(["needs_attention"]);
      expect(section(digest, "needs_attention")).toEqual([
        expect.objectContaining({ billGuid: SENATE, reason: "You voted on this before" }),
      ]);
      // Your bills still says the group's news of the week, the House passage, under the section's billGuid.
      expect(digest!.yourBills).toEqual([
        expect.objectContaining({
          id: `bill|${SENATE}`,
          billGuid: SENATE,
          title,
          summary: `Mar 19: ${passed}`,
          billState: "passed",
          reason: "You voted on this",
        }),
      ]);
      const { weeklyBriefPushBody } = require("../shared/weeklyBriefPushCopy");
      expect(weeklyBriefPushBody(digest)).toBe("Includes Lower Energy Costs Act.");
    },
  );

  // Review of UX-41 concept 4: the voted bills were made one candidate per companion group before any bill was loaded,
  // so the bill that stood for a pair was chosen by status and row date, not by which bill moved. A twin with no action
  // in the week that tied or outranked the bill that moved, and whose row was rewritten later (a text version, or after
  // the week and before the build), stood for the pair, and the pair was left out of Your bills.
  it.each([
    ["ties", "in the week", "Passed", "2026-03-19T15:00:00.000Z"],
    ["ties", "on Sunday morning, before the build", "Passed", "2026-03-22T12:00:00.000Z"],
    ["outranks", "in the week", "Updated", "2026-03-19T15:00:00.000Z"],
    ["outranks", "on Sunday morning, before the build", "Updated", "2026-03-22T12:00:00.000Z"],
  ] as const)(
    "lists a companion pair by the bill that moved when the twin that did not move %s it and was rewritten %s",
    async (_rank, _when, houseStatus, senateUpdatedAt) => {
      const HOUSE = "BILLS-119hr1285ih";
      const SENATE = "BILLS-119s570es";
      const title = "Lower Energy Costs Act";
      const houseAction =
        houseStatus === "Passed"
          ? "Passed/agreed to in House: On passage Passed by the Yeas and Nays."
          : "Ordered to be Reported by the Yeas and Nays.";
      const digest = await build({
        // The reader voted on the House bill, which moved on Mar 18. The Senate bill passed in February.
        items: [
          entry(HOUSE, { billStatus: houseStatus, subCategories: [], title }),
          entry(SENATE, { billStatus: "Passed", subCategories: [], title, updatedAt: senateUpdatedAt }),
        ],
        bills: {
          [HOUSE]: acted("2026-03-18", houseAction),
          [SENATE]: acted("2026-02-10", "Passed Senate without amendment by Unanimous Consent."),
        },
        topics: [],
        companions: [[HOUSE, SENATE]],
        votedOn: [HOUSE],
      });

      expect(digest!.yourBills).toEqual([
        expect.objectContaining({
          id: `bill|${HOUSE}`,
          billGuid: HOUSE,
          title,
          summary: `Mar 18: ${houseAction}`,
          reason: "You voted on this",
        }),
      ]);
      // The sections are as before: the House bill needs attention again when it only changed, and a bill that passed
      // with nothing but the vote is in no section.
      expect(items(digest).map((item) => item.billGuid)).toEqual(houseStatus === "Updated" ? [HOUSE] : []);
      const { weeklyBriefPushBody } = require("../shared/weeklyBriefPushCopy");
      expect(weeklyBriefPushBody(digest)).toBe("Includes Lower Energy Costs Act.");
    },
  );

  it("lists a companion pair once, by the higher rank, when both bills moved in the week", async () => {
    const HOUSE = "BILLS-119hr1285ih";
    const SENATE = "BILLS-119s570es";
    const digest = await build({
      items: [
        entry(HOUSE, { billStatus: "Updated", subCategories: [] }),
        entry(SENATE, { billStatus: "Passed", subCategories: [], updatedAt: "2026-03-17T15:00:00.000Z" }),
      ],
      bills: {
        [HOUSE]: acted("2026-03-18", "Ordered to be Reported by the Yeas and Nays."),
        [SENATE]: acted("2026-03-16", "Passed Senate without amendment by Unanimous Consent."),
      },
      topics: [],
      companions: [[HOUSE, SENATE]],
      votedOn: [HOUSE],
    });

    // Needs attention has the House bill, the only one with a bucket. Your bills says the Senate passage, the higher
    // rank, under the billGuid of the section's item.
    expect(items(digest).map((item) => item.billGuid)).toEqual([HOUSE]);
    expect(digest!.yourBills).toEqual([
      expect.objectContaining({
        billGuid: HOUSE,
        summary: "Mar 16: Passed Senate without amendment by Unanimous Consent.",
        billState: "passed",
      }),
    ]);
  });

  // Review of UX-41 concept 4: a row rewritten between Sunday 00:00 and the 10:00 build (weekend ingestion of a Friday or
  // Saturday action) was after the week for this brief, and its action was before the week for the next one.
  it("lists a voted bill whose row was rewritten on Sunday morning, before the build, in that week's brief only", async () => {
    const options = {
      items: [entry("BILLS-119hr5", { billStatus: "Passed" as const, updatedAt: "2026-03-22T12:00:00.000Z" })],
      bills: { "BILLS-119hr5": acted("2026-03-19") },
      votedOn: ["BILLS-119hr5"],
    };

    const digest = await build(options);
    // Stored on Mar 22, after the week: the eyebrow gives the day of the week's action, as the summary does.
    expect(digest!.yourBills).toEqual([
      expect.objectContaining({
        billGuid: "BILLS-119hr5",
        eyebrow: "Passed Mar 19",
        summary: "Mar 19: Passed the House.",
      }),
    ]);
    // The sections still take only rows written in the week, as before: written on Friday, this bill on a followed
    // topic would be under Moved.
    expect(digest!.sections).toEqual([]);

    // Next week the row is in the window but the action is not.
    const nextWeek = require("../shared/weeklyDigestSchedule").latestPublishedWindow(
      new Date("2026-03-29T14:00:00.000Z"),
    );
    expect((await build({ ...options, window: nextWeek }))?.yourBills).toBeUndefined();
  });

  it("never writes the reader's vote", async () => {
    const digest = await buildWeeklyDigest({
      window,
      preferences: {
        trackedTopics: ["Energy"],
        trackedLifeAreas: [],
        followedMembers: [],
        watchedBillGuids: [],
        watchRowBillGuids: [],
        selectedBillContentTypes: [],
      },
      voteStatesByBillId: new Map([
        ["bills-119hr1", { billId: "BILLS-119hr1", feedback: "Nay", votedAt: "2026-03-10T12:00:00.000Z" }],
      ]),
      manifestItems: [entry("BILLS-119hr1", { billStatus: "Passed" })],
      memberNameById: new Map(),
      loadProcessedBill: async () =>
        ({ ...acted("2026-03-19"), guid: "BILLS-119hr1" }) as unknown as ProcessedBillDocument,
    });

    expect(digest!.yourBills).toHaveLength(1);
    expect(JSON.stringify(digest)).not.toMatch(/\bNay\b|2026-03-10/);
  });
});

// REL-46 A4: from the first brief after Jan 3, 2027, members who left Congress are no longer in the members table. The
// brief used to print their bioguide id as a name ("Backed by D000002"), which apps 1.1 and 1.2 show as is.
describe("a followed member the members table does not name (one who left Congress)", () => {
  const LEFT = "L000001";
  const STAYED = "S000001";

  it("gets no member item and no Backed by reason, and the brief never shows the id", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr77", { sponsors: [LEFT], billStatus: "Passed" })],
      followed: [LEFT],
      memberNames: {},
    });

    expect(section(digest, "representatives")).toEqual([]);
    expect(items(digest)).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr77", reason: "Matches your topic: Energy" }),
    ]);
    expect(items(digest)[0].primaryMemberBioguideId).toBeUndefined();
    expect(shownTexts(digest!).join("\n")).not.toContain(LEFT);
    expect(digest!.summary).not.toMatch(/member/i);
  });

  it("names the member who stayed, and counts only them in the headline", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr77", { sponsors: [LEFT], cosponsors: [STAYED], subCategories: [] })],
      followed: [LEFT, STAYED],
      topics: [],
      memberNames: { [STAYED]: "Rep. Jane Doe" },
    });

    expect(items(digest).find((item) => item.kind === "bill")).toEqual(
      expect.objectContaining({ reason: "Backed by Rep. Jane Doe", primaryMemberBioguideId: STAYED }),
    );
    expect(section(digest, "representatives").map((item) => item.title)).toEqual(["Rep. Jane Doe"]);
    expect(digest!.summary).toContain("one member you follow had a bill move");
    expect(shownTexts(digest!).join("\n")).not.toContain(LEFT);
  });

  // UX-28 review: such a member still ranked the bill second ("followed_representatives"), so it took a slot in What
  // moved this week with no reason line, mainly in the Jan 3-9 week, when 119th bills are signed after the Congress ends.
  it("does not make a bill the reader's: a bill only that member backs is not in the brief", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr77", { sponsors: [LEFT], subCategories: [], billStatus: "New" }),
        entry("BILLS-119hr78", { sponsors: [STAYED], subCategories: [], billStatus: "New" }),
      ],
      followed: [LEFT, STAYED],
      topics: [],
      memberNames: { [STAYED]: "Rep. Jane Doe" },
    });

    expect(items(digest).filter((item) => item.kind === "bill")).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr78", reason: "Backed by Rep. Jane Doe" }),
    ]);
    expect(shownTexts(digest!).join("\n")).not.toContain(LEFT);
  });

  it("ranks a bill that member backs by its other matches only", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr77", { sponsors: [LEFT], updatedAt: "2026-03-16T15:00:00.000Z" }),
        entry("BILLS-119hr78", { updatedAt: "2026-03-17T15:00:00.000Z" }),
        entry("BILLS-119hr79", { updatedAt: "2026-03-18T15:00:00.000Z" }),
        entry("BILLS-119hr80", { updatedAt: "2026-03-19T15:00:00.000Z" }),
      ],
      followed: [LEFT],
      memberNames: { [STAYED]: "Rep. Jane Doe" },
    });

    // All four are topic matches, newest first. The departed member's bill no longer leads What moved this week (it
    // ranked second of five buckets as a followed member's bill), and now may be worth a quick look.
    expect(section(digest, "moved_this_week").map((item) => item.billGuid)).toEqual([
      "BILLS-119hr80",
      "BILLS-119hr79",
      "BILLS-119hr78",
    ]);
    expect(section(digest, "worth_quick_look")).toEqual([
      expect.objectContaining({ billGuid: "BILLS-119hr77", reason: "Matches your topic: Energy" }),
    ]);
  });

  it("still counts a followed member, unnamed, when the members table named nobody", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr77", { sponsors: [LEFT], subCategories: [], billStatus: "New" })],
      followed: [LEFT],
      topics: [],
      memberNames: {},
    });

    expect(items(digest)).toEqual([expect.objectContaining({ billGuid: "BILLS-119hr77", reason: undefined })]);
    expect(section(digest, "representatives")).toEqual([]);
    expect(shownTexts(digest!).join("\n")).not.toContain(LEFT);
  });
});

describe("the headline and labels (S2)", () => {
  const MEMBER = "D000001";

  it("counts each section in page order and says members you follow", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr1", { billStatus: "Passed", updatedAt: "2026-03-20T15:00:00.000Z" }), // attention
        entry("BILLS-119hr2", { sponsors: [MEMBER] }), // moved, by a followed member
        entry("BILLS-119hr3", { sponsors: [MEMBER], updatedAt: "2026-03-17T15:00:00.000Z" }), // moved
        entry("BILLS-119hr4", { cosponsors: [MEMBER], updatedAt: "2026-03-16T15:00:00.000Z" }), // moved
        entry("BILLS-119hr5", { updatedAt: "2026-03-16T12:00:00.000Z" }), // worth a look
        entry("BILLS-119hr6", { cosponsors: ["E000002"], updatedAt: "2026-03-15T15:00:00.000Z" }),
      ],
      followed: [MEMBER, "E000002"],
      memberNames: { [MEMBER]: "Rep. Jane Doe", E000002: "Sen. Eve Roe" },
    });

    expect(digest!.summary).toBe(
      "One bill needs your attention, 3 more moved, 2 members you follow had bills move, and one more is worth a look.",
    );
    expect(section(digest, "moved_this_week")).toHaveLength(3);
    expect(digest!.stats).toEqual([
      { id: "attention", label: "Need attention", value: "1", accent: "attention" },
      { id: "representatives", label: "Members active", value: "2", accent: "representative" },
      { id: "quicklook", label: "Worth a look", value: "1", accent: "discovery" },
    ]);
    expect(digest!.sections.map((candidate) => [candidate.kind, candidate.title, candidate.subtitle])).toEqual([
      [
        "needs_attention",
        "Needs Your Attention",
        "Bills you watch, changes since your vote, and outcomes on your topics.",
      ],
      ["moved_this_week", "What Moved This Week", "Other bills that moved this week."],
      [
        "representatives",
        "Members You Follow",
        "Members you follow who sponsor or cosponsor a bill that moved this week.",
      ],
      ["worth_quick_look", "Worth A Quick Look", "More new or updated bills on your topics."],
    ]);
  });

  it.each([
    [{ items: [entry("BILLS-119hr1")] }, "One bill moved this week."],
    [{ items: [entry("BILLS-119hr1"), entry("BILLS-119hr2")] }, "2 bills moved this week."],
    [
      { items: [entry("BILLS-119hr1", { billStatus: "Failed" }), entry("BILLS-119hr2", { billStatus: "Passed" })] },
      "2 bills need your attention.",
    ],
    [
      { items: [entry("BILLS-119hr1", { billStatus: "Passed" }), entry("BILLS-119hr2")] },
      "One bill needs your attention, and one more moved.",
    ],
    [
      {
        items: [1, 2, 3, 4, 5].map((number) =>
          entry(`BILLS-119hr${number}`, { updatedAt: `2026-03-${15 + number}T15:00:00.000Z` }),
        ),
      },
      "3 bills moved this week, and 2 more are worth a look.",
    ],
  ])("words each count: %#", async (options, summary) => {
    expect((await build(options))!.summary).toBe(summary);
  });

  it("fits the three lines app 1.1's Updates card shows, for every mix of section sizes", () => {
    const { weeklyDigestHeadline } = require("../shared/weeklyDigestBuilder");
    // Each section holds at most 3 items, "Worth a quick look" 2.
    const headlines: string[] = [];
    for (const attention of [0, 1, 2, 3])
      for (const moved of [0, 1, 2, 3])
        for (const members of [0, 1, 2, 3])
          for (const quickLook of [0, 1, 2])
            if (attention + moved + members + quickLook > 0)
              headlines.push(weeklyDigestHeadline({ attention, moved, members, quickLook }));

    // 1.1 cuts the headline after three lines of 16 pt rounded type, 295 pt wide on a 375 pt phone. 115 characters
    // is the longest that was measured to fit there at the default text size and the next one up; the old
    // headline's longest was 97.
    const longest = headlines.reduce((left, right) => (right.length > left.length ? right : left));
    expect(longest).toBe(
      "One bill needs your attention, one more moved, one member you follow had a bill move, and one more is worth a look.",
    );
    expect(longest.length).toBeLessThanOrEqual(115);
    expect(new Set(headlines).size).toBe(headlines.length);
    for (const headline of headlines) {
      expect(headline).toMatch(/^[A-Z0-9].*[a-z]\.$/);
      expect(headline).not.toMatch(/took action|representative|meaningful|tracked areas/i);
    }
    expect(weeklyDigestHeadline({ attention: 3, moved: 3, members: 3, quickLook: 2 })).toBe(
      "3 bills need your attention, 3 more moved, 3 members you follow had bills move, and 2 more are worth a look.",
    );
    expect(weeklyDigestHeadline({ attention: 0, moved: 0, members: 1, quickLook: 1 })).toBe(
      "One member you follow had a bill move, and one bill is worth a look.",
    );
  });

  it("never says took action, representatives, meaningful or tracked areas, anywhere in the brief", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr1", { billStatus: "Passed", sponsors: [MEMBER] }),
        entry("BILLS-119hr2", { cosponsors: [MEMBER] }),
        entry("BILLS-119hr3"),
        entry("BILLS-119hr4", { updatedAt: "2026-03-16T15:00:00.000Z" }),
        entry("BILLS-119hr5", { updatedAt: "2026-03-15T15:00:00.000Z" }),
        entry("BILLS-119hr6", { updatedAt: "2026-03-15T14:00:00.000Z" }),
      ],
      followed: [MEMBER],
      watched: ["BILLS-119hr3"],
      memberNames: { [MEMBER]: "Rep. Jane Doe" },
    });

    expect(section(digest, "representatives")).toHaveLength(1);
    const shown = shownTexts(digest!);
    expect(shown.length).toBeGreaterThan(20);
    for (const text of shown) {
      expect(text).not.toMatch(/took action|representative|\breps\b|meaningful|tracked areas|areas you track/i);
    }
  });
});

// Project decision of 2026-12-19: app 1.3 shows a voted bill once, under Your bills, so a headline that counts the
// sections did not match its page. The stored headline stays as it was; 1.3 and later are served these counts.
describe("the headline app 1.3 and later get for a brief with Your bills (yourBillsHeadlineCounts)", () => {
  const { weeklyDigestHeadline, yourBillsHeadlineCounts } =
    require("../shared/weeklyDigestBuilder") as typeof import("../shared/weeklyDigestBuilder");
  const acted = (day: string) => processed({ actions: [{ actionDate: day, text: "Passed the House." }] });
  const NONE = { attention: 0, moved: 0, members: 0, quickLook: 0 };

  it("matches the page for the example of the decision, and leaves the stored headline alone", async () => {
    const MEMBERS = { A000001: "Rep. Ann Ash", B000002: "Rep. Bo Birch", C000003: "Sen. Cy Cedar" };
    // Six voted bills that passed; hr6 is also a followed member's, so it is under What moved this week too.
    const voted = [6, 7, 8, 9, 10, 11].map((number) => `BILLS-119hr${number}`);
    const digest = await build({
      items: [
        ...["BILLS-119hr1", "BILLS-119hr2", "BILLS-119hr3"].map((guid) => entry(guid)),
        entry("BILLS-119hr4", { sponsors: ["A000001"] }),
        entry("BILLS-119hr5", { sponsors: ["B000002"] }),
        ...voted.map((guid) =>
          entry(guid, {
            billStatus: "Passed",
            subCategories: [],
            sponsors: guid === "BILLS-119hr6" ? ["C000003"] : [],
          }),
        ),
      ],
      bills: Object.fromEntries(voted.map((guid) => [guid, acted("2026-03-18")])),
      watched: ["BILLS-119hr1", "BILLS-119hr2", "BILLS-119hr3"],
      followed: Object.keys(MEMBERS),
      memberNames: MEMBERS,
      votedOn: voted,
    });

    expect(digest!.yourBills).toHaveLength(6);
    expect(section(digest, "moved_this_week").map((item) => item.billGuid)).toContain("BILLS-119hr6");
    // A member item can name a bill under Your bills; it stays.
    expect(section(digest, "representatives").map((item) => item.billGuid)).toContain("BILLS-119hr6");
    expect(digest!.summary).toBe("3 bills need your attention, 3 more moved, and 3 members you follow had bills move.");

    const counts = yourBillsHeadlineCounts(digest!);
    expect(counts).toEqual({ yourBills: 6, attention: 3, moved: 2, members: 3, quickLook: 0 });
    expect(weeklyDigestHeadline(counts!)).toBe(
      "6 bills you voted on moved, 3 more need your attention, 2 more moved, and 3 members you follow had bills move.",
    );
  });

  it("counts a companion pair once, listed under Your bills and in Needs attention by different bills", async () => {
    const HOUSE = "BILLS-119hr1285ih";
    const SENATE = "BILLS-119s570is";
    const digest = await build({
      items: [
        entry(HOUSE, { billStatus: "Passed", subCategories: [] }),
        entry(SENATE, { billStatus: "Updated", subCategories: [] }),
      ],
      bills: { [HOUSE]: acted("2026-03-19"), [SENATE]: acted("2026-03-18") },
      topics: [],
      companions: [[HOUSE, SENATE]],
      votedOn: [HOUSE],
    });

    expect(section(digest, "needs_attention").map((item) => item.billGuid)).toEqual([SENATE]);
    expect(digest!.summary).toBe("One bill needs your attention.");
    expect(yourBillsHeadlineCounts(digest!)).toEqual({ ...NONE, yourBills: 1 });
  });

  it("has no counts for a brief with no Your bills", async () => {
    const digest = await build({ items: [entry("BILLS-119hr1")] });

    expect(digest!.yourBills).toBeUndefined();
    expect(yourBillsHeadlineCounts(digest!)).toBeNull();
    expect(yourBillsHeadlineCounts({ ...digest!, yourBills: [] })).toBeNull();
  });

  it.each([
    [{ yourBills: 6 }, "6 bills you voted on moved this week."],
    [{ yourBills: 1 }, "One bill you voted on moved this week."],
    [{ yourBills: 1, attention: 1 }, "One bill you voted on moved, and one more needs your attention."],
    [{ yourBills: 2, attention: 2 }, "2 bills you voted on moved, and 2 more need your attention."],
    [{ yourBills: 2, moved: 1 }, "2 bills you voted on moved, and one more moved."],
    [{ yourBills: 2, moved: 3 }, "2 bills you voted on moved, and 3 more moved."],
    [{ yourBills: 2, members: 1 }, "2 bills you voted on moved, and one member you follow had a bill move."],
    [{ yourBills: 2, quickLook: 1 }, "2 bills you voted on moved, and one more is worth a look."],
    [
      { yourBills: 1, attention: 1, moved: 1, members: 1, quickLook: 2 },
      "One bill you voted on moved, one more needs your attention, one more moved, one member you follow had a bill move, and 2 more are worth a look.",
    ],
    // No Your bills: the words of the stored headline.
    [{ yourBills: 0, attention: 1, moved: 1 }, "One bill needs your attention, and one more moved."],
  ])("words %j", (counts, headline) => {
    expect(weeklyDigestHeadline({ ...NONE, ...counts })).toBe(headline);
  });
});

describe("a decided bill the user voted on leaves Needs attention (S2)", () => {
  it.each(["Passed", "Failed", "Finalized"] as const)(
    "a %s bill in a followed topic: under Moved this week, 'You voted on this'",
    async (billStatus) => {
      const guid = "BILLS-119hr9";
      const unvoted = await build({ items: [entry(guid, { billStatus })] });
      expect(section(unvoted, "needs_attention").map((item) => item.billGuid)).toEqual([guid]);

      const voted = await build({ items: [entry(guid, { billStatus })], votedOn: [guid] });
      expect(section(voted, "needs_attention")).toEqual([]);
      expect(section(voted, "moved_this_week")).toEqual([
        expect.objectContaining({ billGuid: guid, reason: "You voted on this" }),
      ]);
      expect(voted!.summary).toBe("One bill moved this week.");
    },
  );

  it.each(["Passed", "Failed", "Finalized"] as const)(
    "a watched %s bill the user voted on leaves it too, and stays in the brief as watched",
    async (billStatus) => {
      const guid = "BILLS-119hr9";
      const watchedOnly = await build({ items: [entry(guid, { billStatus })], watched: [guid] });
      expect(section(watchedOnly, "needs_attention").map((item) => item.billGuid)).toEqual([guid]);

      const voted = await build({ items: [entry(guid, { billStatus })], watched: [guid], votedOn: [guid] });
      expect(section(voted, "needs_attention")).toEqual([]);
      expect(section(voted, "moved_this_week")).toEqual([
        expect.objectContaining({ billGuid: guid, reason: "You're watching this" }),
      ]);
    },
  );

  it("an Updated bill the user voted on still needs attention: they may want to vote again", async () => {
    const guid = "BILLS-119hr9";
    const digest = await build({ items: [entry(guid)], votedOn: [guid] });
    expect(section(digest, "needs_attention")).toEqual([
      expect.objectContaining({ billGuid: guid, reason: "You voted on this before" }),
    ]);
  });
});

describe("the Bill row a vote saves chooses the bill as a watch does, and does not say the reader watches it", () => {
  const GUID = "BILLS-119hr9";

  it.each([
    ["Updated", "needs_attention", "You voted on this before"],
    ["New", "needs_attention", "You voted on this"],
    ["Passed", "moved_this_week", "You voted on this"],
    ["Failed", "moved_this_week", "You voted on this"],
    ["Finalized", "moved_this_week", "You voted on this"],
  ] as const)("a voted %s bill: under %s, %j", async (billStatus, kind, reason) => {
    // Nothing but the row makes the bill the reader's, except the vote on an Updated one.
    const options = { items: [entry(GUID, { billStatus, subCategories: [] })], votedOn: [GUID] };

    const digest = await build({ ...options, billRows: [GUID] });
    expect(items(digest)).toEqual([expect.objectContaining({ billGuid: GUID, reason })]);
    expect(section(digest, kind)).toHaveLength(1);

    const watched = await build({ ...options, watched: [GUID], billRows: [`${GUID}ih`] });
    expect(section(watched, kind)).toEqual([
      expect.objectContaining({ billGuid: GUID, reason: "You're watching this" }),
    ]);
  });

  it("a row whose vote does not count (a 1.0 or 1.1 dismissal) says what else makes the bill the reader's", async () => {
    const digest = await build({
      items: [entry(GUID), entry("BILLS-119hr10", { subCategories: [] })],
      billRows: [GUID, "BILLS-119hr10"],
    });
    expect(section(digest, "needs_attention")).toEqual([
      expect.objectContaining({ billGuid: GUID, reason: "Matches your topic: Energy" }),
      expect.objectContaining({ billGuid: "BILLS-119hr10", reason: undefined }),
    ]);
  });

  it("a companion group says so for a Watch row on either bill, else for the vote", async () => {
    const [house, senate] = ["BILLS-119hr1285", "BILLS-119s570"];
    const options: BuildOptions = {
      items: [entry(house), entry(senate, { updatedAt: "2026-03-19T15:00:00.000Z" })],
      companions: [[house, senate]],
      billRows: [house],
      votedOn: [house],
    };

    expect(items(await build(options))).toEqual([
      expect.objectContaining({ billGuid: senate, reason: "You voted on this before" }),
    ]);
    expect(items(await build({ ...options, watched: [senate] }))).toEqual([
      expect.objectContaining({ billGuid: senate, reason: "You're watching this" }),
    ]);
  });

  it("changes nothing in the brief but the reason", async () => {
    const statuses = ["New", "Updated", "Passed", "Failed", "Finalized"] as const;
    const bills = Array.from({ length: 20 }, (_, index) =>
      entry(`BILLS-119hr${index + 1}`, {
        billStatus: statuses[index % statuses.length],
        updatedAt: `2026-03-${15 + (index % 6)}T15:00:00.000Z`,
        subCategories: index % 3 === 0 ? ["Energy"] : [],
        cosponsors: index % 4 === 0 ? ["D000001"] : [],
      }),
    );
    const withoutReasons = (digest: WeeklyDigest | null) => ({
      ...digest,
      sections: digest!.sections.map((candidate) => ({
        ...candidate,
        items: candidate.items.map((item) => ({ ...item, reason: undefined })),
      })),
    });

    // Each run of three bills, voted on or not: every status, with and without a topic or followed member.
    for (let start = 0; start + 3 <= bills.length; start += 1) {
      const rows = bills.slice(start, start + 3).map((bill) => bill.guid);
      for (const votedOn of [rows, rows.slice(1), []]) {
        const options = { items: bills, votedOn, followed: ["D000001"], memberNames: { D000001: "Rep. Jane Doe" } };
        const byWatch = await build({ ...options, watched: rows });
        const byVote = await build({ ...options, billRows: rows });

        expect(withoutReasons(byVote)).toEqual(withoutReasons(byWatch));
        expect(items(byVote).map((item) => item.reason)).not.toContain("You're watching this");
      }
    }
  });
});

describe("ceremonial resolutions in the brief (S6)", () => {
  const MEMBER = "D000001";
  const RECOGNIZE = "BILLS-119hres1187";
  const recognize = (fields: Partial<BillManifestEntry> = {}) =>
    entry(RECOGNIZE, {
      title: "Recognize Community Health Workers Week",
      billStatus: "New",
      subCategories: ["Energy"],
      lifeAreas: ["Utility Bills"],
      ...fields,
    });

  it("never shows one only for a topic or life area, so never in Worth a quick look", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr1"),
        entry("BILLS-119hr2"),
        entry("BILLS-119hr3"),
        recognize(),
        entry("BILLS-119hr4", { updatedAt: "2026-03-16T15:00:00.000Z" }),
      ],
      lifeAreas: ["Utility Bills"],
    });

    expect(section(digest, "worth_quick_look").map((item) => item.billGuid)).toEqual(["BILLS-119hr4"]);
    expect(items(digest).map((item) => item.billGuid)).not.toContain(RECOGNIZE);

    // Alone, it makes no brief at all: nothing is stored, and apps 1.1 and 1.2 build their own (RUNBOOK 11.4).
    expect(await build({ items: [recognize()], lifeAreas: ["Utility Bills"] })).toBeNull();
  });

  describe("a headline that only looks ceremonial (the official title adds 'condemning' or 'calling on')", () => {
    const HONOR = "BILLS-119sres300";
    const honor = (fields: Partial<BillManifestEntry> = {}) =>
      entry(HONOR, { title: "Honor Victims of the Springfield Attack", billStatus: "Passed", ...fields });
    const honorOfficial = {
      [HONOR]: processed({
        officialTitle: "Honoring the victims of the attack in Springfield and condemning the antisemitic violence.",
      }),
    };

    it("keeps a resolution linked only by its topic, once the official title shows it is not ceremonial", async () => {
      const digest = await build({ items: [honor()], bills: honorOfficial });
      expect(section(digest, "needs_attention")).toEqual([
        expect.objectContaining({ billGuid: HONOR, reason: "Matches your topic: Energy" }),
      ]);
      expect(digest!.summary).toBe("One bill needs your attention.");

      const nato = "BILLS-119hres410";
      const recognized = await build({
        items: [entry(nato, { title: "Recognize NATO's 75th Anniversary" })],
        bills: {
          [nato]: processed({
            officialTitle:
              "Recognizing the 75th anniversary of NATO and calling on allies to meet their defense commitments.",
          }),
        },
      });
      expect(section(recognized, "moved_this_week")).toEqual([
        expect.objectContaining({ billGuid: nato, reason: "Matches your topic: Energy" }),
      ]);
    });

    it("without an official title, the headline decides", async () => {
      expect(await build({ items: [honor()] })).toBeNull();
      expect(await build({ items: [honor()], bills: { [HONOR]: processed() } })).toBeNull();
    });

    it("until the bill is loaded, the headline only ranks it after the rest", async () => {
      // Passed in a followed topic, it would outrank twelve Updated bills; its headline puts it thirteenth.
      const others = Array.from({ length: 12 }, (_, index) =>
        entry(`BILLS-119hr${100 + index}`, { updatedAt: "2026-03-16T15:00:00.000Z" }),
      );
      const loaded: string[] = [];
      await build({
        items: [honor({ updatedAt: "2026-03-20T15:00:00.000Z" }), ...others],
        bills: honorOfficial,
        loaded,
      });
      expect(loaded).toHaveLength(12);
      expect(loaded).not.toContain(HONOR);

      // Loaded, it ranks as an ordinary bill: first, as the only Passed one.
      const few = await build({ items: [honor(), ...others.slice(0, 2)], bills: honorOfficial });
      expect(items(few).map((item) => item.billGuid)).toEqual([HONOR, "BILLS-119hr100", "BILLS-119hr101"]);
    });
  });

  // The curated overrides of 2026-10-29 (RUNBOOK 4.12), as each bill is stored now and once a re-summary stores
  // Congress's title. The row still has its lists here (a row not yet relabelled, or the review kept them). The
  // user follows the bill's first topic, or its first life area when it has no topic (hres955, hres440, hres1528).
  it.each(CURATED_OVERRIDE_CASES)(
    "counts %s's followed topic or life area only when its curated override says it is not ceremonial, by %s",
    async (guid, _titles, decision) => {
      const [topic] = decision.subCategories;
      const digest = await build({
        items: [
          entry(guid, {
            title: decision.headline,
            subCategories: decision.subCategories,
            lifeAreas: decision.lifeAreas,
            billStatus: "Passed",
          }),
        ],
        bills: { [guid]: processed(decision.officialTitle ? { officialTitle: decision.officialTitle } : {}) },
        topics: topic ? [topic] : [],
        lifeAreas: topic ? [] : [decision.lifeAreas[0]],
      });
      if (decision.ceremonial) {
        expect(digest).toBeNull();
      } else {
        // "Social Justice" is shown by its current name (LLM-10).
        expect(items(digest)).toEqual([
          expect.objectContaining({
            billGuid: guid,
            reason: expect.stringMatching(topic ? /^Matches your topic: / : /^Matches your life area: /),
          }),
        ]);
      }
    },
  );

  it("goes by the official title once the bill is loaded, which the headline may not show", async () => {
    const guid = "BILLS-119hres826";
    const supportWeek = entry(guid, { title: "Support Careers in Energy Week", billStatus: "New" });
    const official = {
      [guid]: processed({
        officialTitle:
          'Expressing support for the designation of October 20 through October 24, 2025, as "Careers in Energy Week".',
      }),
    };

    const digest = await build({ items: [entry("BILLS-119hr1"), supportWeek], bills: official });
    expect(items(digest).map((item) => item.billGuid)).toEqual(["BILLS-119hr1"]);

    // A resolution whose official title is not ceremonial counts its topic, whatever its headline says.
    const condemn = entry("BILLS-119hres900", {
      title: "Recognize the embassy staff",
      cosponsors: [MEMBER],
      updatedAt: "2026-03-20T15:00:00.000Z",
    });
    const notCeremonial = await build({
      items: [entry("BILLS-119hr1", { cosponsors: [MEMBER] }), condemn],
      bills: {
        "BILLS-119hres900": processed({
          officialTitle: "Condemning the attack on the embassy and recognizing the courage of its staff.",
        }),
      },
      followed: [MEMBER],
    });
    // Moved most recently, it ranks first as an ordinary bill would.
    expect(section(notCeremonial, "moved_this_week").map((item) => item.billGuid)).toEqual([
      "BILLS-119hres900",
      "BILLS-119hr1",
    ]);
  });

  it("a ceremonial resolution that passed in a followed topic does not need attention", async () => {
    const digest = await build({
      items: [entry("BILLS-119hr1"), recognize({ billStatus: "Passed" })],
    });
    expect(section(digest, "needs_attention")).toEqual([]);
    expect(items(digest).map((item) => item.billGuid)).toEqual(["BILLS-119hr1"]);
  });

  it("a watched one, or one the user voted on that changed, still needs attention", async () => {
    const watched = await build({ items: [recognize()], watched: [RECOGNIZE] });
    expect(section(watched, "needs_attention")).toEqual([
      expect.objectContaining({ billGuid: RECOGNIZE, reason: "You're watching this" }),
    ]);

    const voted = await build({ items: [recognize({ billStatus: "Updated" })], votedOn: [RECOGNIZE] });
    expect(section(voted, "needs_attention")).toEqual([
      expect.objectContaining({ billGuid: RECOGNIZE, reason: "You voted on this before" }),
    ]);
  });

  it("one a followed member is on ranks after every other bill, and is named last for that member", async () => {
    const digest = await build({
      items: [
        recognize({ cosponsors: [MEMBER], updatedAt: "2026-03-20T15:00:00.000Z" }),
        entry("BILLS-119hr1", { updatedAt: "2026-03-16T15:00:00.000Z" }),
        entry("BILLS-119hr2", { cosponsors: [MEMBER], updatedAt: "2026-03-15T15:00:00.000Z" }),
      ],
      followed: [MEMBER],
      memberNames: { [MEMBER]: "Rep. Jane Doe" },
    });

    expect(section(digest, "moved_this_week").map((item) => [item.billGuid, item.reason])).toEqual([
      ["BILLS-119hr2", "Backed by Rep. Jane Doe"],
      ["BILLS-119hr1", "Matches your topic: Energy"],
      [RECOGNIZE, "Backed by Rep. Jane Doe"],
    ]);
    expect(section(digest, "representatives")[0].summary).toBe(
      "Cosponsored H.R. 2 and 1 more bill that moved this week.",
    );
  });

  describe("a companion pair of resolutions (APPF-23)", () => {
    const HOUSE = "BILLS-119hres10";
    const SENATE = "BILLS-119sres20";
    const pair = (houseTitle: string, senateTitle: string, fields: Partial<BillManifestEntry> = {}) => [
      entry(HOUSE, { title: houseTitle, billStatus: "New", updatedAt: "2026-03-19T15:00:00.000Z", ...fields }),
      entry(SENATE, { title: senateTitle, billStatus: "New", ...fields }),
    ];
    const officialSupport = {
      [HOUSE]: processed({ officialTitle: "Supporting the goals and ideals of Careers in Energy Week." }),
    };

    it("is ceremonial as a whole once the loaded bill's official title says so", async () => {
      const digest = await build({
        items: [entry("BILLS-119hr1"), ...pair("Support Careers in Energy Week", "Support Careers in Energy Week")],
        bills: officialSupport,
        companions: [[HOUSE, SENATE]],
      });
      expect(items(digest).map((item) => item.billGuid)).toEqual(["BILLS-119hr1"]);

      // Kept for a followed member on the Senate bill, but ranked last.
      const backed = await build({
        items: [
          entry("BILLS-119hr1", { updatedAt: "2026-03-16T15:00:00.000Z" }),
          ...pair("Support Careers in Energy Week", "Support Careers in Energy Week").map((bill) =>
            bill.guid === SENATE ? { ...bill, cosponsors: [MEMBER] } : bill,
          ),
        ],
        bills: officialSupport,
        companions: [[HOUSE, SENATE]],
        followed: [MEMBER],
        memberNames: { [MEMBER]: "Sen. Jane Doe" },
      });
      expect(section(backed, "moved_this_week").map((item) => [item.billGuid, item.reason])).toEqual([
        ["BILLS-119hr1", "Matches your topic: Energy"],
        [HOUSE, "Backed by Sen. Jane Doe"],
      ]);
    });

    it("is not ceremonial when the loaded bill's official title is not, whatever the headlines say", async () => {
      const digest = await build({
        items: pair("Honor the Springfield Victims", "Honor the Springfield Victims", { billStatus: "Passed" }),
        bills: {
          [HOUSE]: processed({
            officialTitle: "Honoring the victims of the attack in Springfield and condemning the violence.",
          }),
        },
        companions: [[HOUSE, SENATE]],
      });
      expect(section(digest, "needs_attention")).toEqual([
        expect.objectContaining({ billGuid: HOUSE, reason: "Matches your topic: Energy" }),
      ]);
      expect(items(digest)).toHaveLength(1);
    });

    it("follows the curated overrides: H.Con.Res. 107 and its identical S.Con.Res. 34 are not ceremonial (2026-10-29)", async () => {
      // As stored now: no official titles, and headlines that read as ceremonial; S.Con.Res. 34 has no topics, and
      // is a candidate through a followed cosponsor, so the Brief shows the pair as one item.
      const house = "BILLS-119hconres107";
      const senate = "BILLS-119sconres34";
      const digest = await build({
        items: [
          entry(house, {
            title: "Recognizing gun violence as a serious problem on America's 250th birthday",
            subCategories: ["Healthcare"],
            billStatus: "Passed",
            updatedAt: "2026-03-19T15:00:00.000Z",
          }),
          entry(senate, {
            title: "Recognizing gun violence as a public health problem on America's 250th birthday",
            subCategories: [],
            cosponsors: [MEMBER],
            billStatus: "Passed",
          }),
        ],
        bills: { [house]: processed(), [senate]: processed() },
        companions: [[house, senate]],
        topics: ["Healthcare"],
        followed: [MEMBER],
        memberNames: { [MEMBER]: "Sen. Jane Doe" },
      });
      // Passed in a followed topic, the pair needs attention; tagged by S.Con.Res. 34's headline, the pair would be
      // ceremonial and its topic would not count (it would only have moved this week, for the followed member).
      expect(section(digest, "needs_attention").map((item) => item.billGuid)).toEqual([house]);
      expect(section(digest, "moved_this_week")).toEqual([]);
    });

    it("is ceremonial when either bill's headline is, and neither bill's topics count", async () => {
      const digest = await build({
        items: [
          entry("BILLS-119hr1", { updatedAt: "2026-03-16T15:00:00.000Z" }),
          ...pair("Recognize Careers in Energy Week", "Support Careers in Energy Week", { cosponsors: [MEMBER] }),
        ],
        companions: [[HOUSE, SENATE]],
        followed: [MEMBER],
        memberNames: { [MEMBER]: "Rep. Jane Doe" },
      });

      expect(section(digest, "moved_this_week").map((item) => [item.billGuid, item.reason])).toEqual([
        ["BILLS-119hr1", "Matches your topic: Energy"],
        [HOUSE, "Backed by Rep. Jane Doe"],
      ]);
      expect(section(digest, "worth_quick_look")).toEqual([]);
    });
  });
});

describe("a bill that became law in the brief (REL-44)", () => {
  it("is listed where a Passed bill would be, first, labelled 'Became law'", async () => {
    const digest = await build({
      items: [
        entry("BILLS-119hr1", { billStatus: "Passed" }),
        entry("BILLS-119hr2", { billStatus: "Finalized" }),
        entry("BILLS-119hr3", { billStatus: "Failed" }),
      ],
    });
    expect(section(digest, "needs_attention").map((item) => [item.billGuid, item.billState])).toEqual([
      ["BILLS-119hr2", "finalized"],
      ["BILLS-119hr1", "passed"],
      ["BILLS-119hr3", "failed"],
    ]);
    expect(section(digest, "needs_attention")[0]).toMatchObject({
      eyebrow: "Became law Mar 18",
      summary: "Became law this week.",
      reason: "Matches your topic: Energy",
    });
    // The status line stands in when the bill cannot be read; no text either app shows says "Finalized".
    expect(shownTexts(digest!).some((text) => /finalized/i.test(text))).toBe(false);
  });

  it("shows a companion pair as the law when its twin moved later, as the apps do", async () => {
    // H.J.Res. 131 became law on Tuesday; S.J.Res. 91 got a late line on Thursday and is still Passed.
    const house = "BILLS-119hjres131";
    const senate = "BILLS-119sjres91";
    const digest = await build({
      items: [
        entry(house, { billStatus: "Finalized", updatedAt: "2026-03-17T15:00:00.000Z" }),
        entry(senate, { billStatus: "Passed", updatedAt: "2026-03-19T15:00:00.000Z" }),
      ],
      companions: [[house, senate]],
    });
    expect(items(digest)).toHaveLength(1);
    expect(section(digest, "needs_attention")[0]).toMatchObject({
      billGuid: house,
      billState: "finalized",
      eyebrow: "Became law Mar 17",
    });
  });

  it("shows a Passed/Failed companion pair as the Passed bill when the Failed one moved later, as app 1.2's card does", async () => {
    // Passed 3 > Failed 2 (CompanionGroupIndex.statusLead): not a tie that recency decides.
    const house = "BILLS-119hjres131";
    const senate = "BILLS-119sjres91";
    const digest = await build({
      items: [
        entry(house, { billStatus: "Passed", updatedAt: "2026-03-17T15:00:00.000Z" }),
        entry(senate, { billStatus: "Failed", updatedAt: "2026-03-19T15:00:00.000Z" }),
      ],
      companions: [[house, senate]],
    });
    expect(items(digest)).toHaveLength(1);
    expect(section(digest, "needs_attention")[0]).toMatchObject({
      billGuid: house,
      billState: "passed",
    });

    // The other way round (the Passed bill is the Senate's and moved first): still the Passed bill.
    const swapped = await build({
      items: [
        entry(house, { billStatus: "Failed", updatedAt: "2026-03-19T15:00:00.000Z" }),
        entry(senate, { billStatus: "Passed", updatedAt: "2026-03-17T15:00:00.000Z" }),
      ],
      companions: [[house, senate]],
    });
    expect(section(swapped, "needs_attention").map((item) => [item.billGuid, item.billState])).toEqual([
      [senate, "passed"],
    ]);
  });

  it("still leaves out a Finalized bill outside the user's topics", async () => {
    expect(
      await build({ items: [entry("BILLS-119hr2", { billStatus: "Finalized", subCategories: ["Healthcare"] })] }),
    ).toBeNull();
  });
});

describe("a vetoed bill in the brief (project decision 2026-11-19)", () => {
  const GUID = "BILLS-119hr131";
  // The test week is Mar 15-21, 2026. The veto as congress.gov lists it, the House's line first.
  const vetoLines = (actionDate: string) => [
    { actionCode: "E30000", actionDate, text: "Vetoed by President.", type: "President" },
    { actionCode: "31000", actionDate, text: "Vetoed by President.", type: "President" },
  ];
  const failedOverride = (actionDate: string) => ({
    actionCode: "33000",
    actionDate,
    text: "Failed of passage in House over veto On passage, the objections of the President to the contrary notwithstanding Failed by the Yeas and Nays: (2/3 required): 248 - 177, 1 Present (Roll no. 9).",
    type: "Veto",
  });
  const PASSAGES = [
    { actionCode: "17000", actionDate: "2026-02-25", text: "Passed/agreed to in Senate.", type: "Floor" },
    { actionCode: "8000", actionDate: "2026-02-20", text: "Passed/agreed to in House.", type: "Floor" },
  ];
  /** A loaded bill that says nothing of what it does, so a line of the week falls back to the item's own words. */
  const silent = (actions: unknown[]) => processed({ soWhat: "", billBreakdown: { what: "" }, actions });
  /** The same line with no text (the contract allows one): the item says the week's news in its own words. */
  const untexted = ({ text: _text, ...action }: Record<string, unknown>) => action;

  const itemFor = async (bill: Processed | undefined, fields: Partial<BillManifestEntry> = {}) =>
    items(await build({ items: [entry(GUID, fields)], bills: bill ? { [GUID]: bill } : {} }))[0];

  it("adds vetoed: true to a loaded vetoed bill, keeping billState and the eyebrow's status word", async () => {
    const item = await itemFor(
      processed({ actions: [failedOverride("2026-03-18"), ...vetoLines("2026-03-05"), ...PASSAGES] }),
      {
        billStatus: "Failed",
      },
    );

    expect(item).toMatchObject({ billState: "failed", vetoed: true, eyebrow: "Failed Mar 18" });
    expect(item.summary).toMatch(/^Mar 18: Failed of passage in House over veto/);
    // Item order as the contract lists it: billState, then vetoed, then billGuid.
    expect(Object.keys(item).slice(-4, -1)).toEqual(["billState", "vetoed", "billGuid"]);
  });

  it.each([
    [
      "a failed override is dated in the week",
      [untexted(failedOverride("2026-03-18")), ...vetoLines("2026-03-05")],
      "Veto override failed this week.",
    ],
    ["the veto is dated in the week", vetoLines("2026-03-17").map(untexted), "Vetoed this week."],
    [
      "both are, the override being the later news",
      [untexted(failedOverride("2026-03-20")), ...vetoLines("2026-03-16").map(untexted)],
      "Veto override failed this week.",
    ],
    ["neither is", [failedOverride("2026-03-12"), ...vetoLines("2026-03-05")], "Vetoed by the President."],
  ])("says what the veto news was when %s", async (_name, actions, line) => {
    const item = await itemFor(silent([...actions, ...PASSAGES]), { billStatus: "Failed" });
    expect(item).toMatchObject({ summary: line, vetoed: true, billState: "failed" });
  });

  it("takes the row's flag for a bill it cannot load, and says it was vetoed", async () => {
    const item = await itemFor(undefined, { billStatus: "Failed", vetoed: true });
    expect(item).toMatchObject({
      summary: "Vetoed by the President.",
      vetoed: true,
      billState: "failed",
      eyebrow: "Failed Mar 18",
    });

    const notVetoed = await itemFor(undefined, { billStatus: "Failed" });
    expect(notVetoed).toMatchObject({ summary: "Failed this week." });
    expect(notVetoed).not.toHaveProperty("vetoed");
  });

  it("goes by the loaded bill's actions over its row: an override clears a stale flag, a veto sets a missing one", async () => {
    const overridden = [
      { actionCode: "34000", actionDate: "2026-03-19", text: "Passed Senate over veto.", type: "Veto" },
      { actionCode: "32000", actionDate: "2026-03-17", text: "Passed House over veto.", type: "Veto" },
      ...vetoLines("2026-03-05"),
      ...PASSAGES,
    ];
    const stale = await itemFor(processed({ actions: overridden }), { billStatus: "Passed", vetoed: true });
    expect(stale).toMatchObject({ billState: "passed", summary: "Mar 19: Passed Senate over veto." });
    expect(stale).not.toHaveProperty("vetoed");

    // A row written before the flag: the loaded bill's veto still shows.
    const missing = await itemFor(processed({ actions: [...vetoLines("2026-03-18"), ...PASSAGES] }), {
      billStatus: "Passed",
    });
    expect(missing).toMatchObject({ billState: "passed", vetoed: true, eyebrow: "Passed Mar 18" });
  });

  it("never flags a law", async () => {
    const law = await itemFor(undefined, { billStatus: "Finalized", vetoed: true });
    expect(law).toMatchObject({ billState: "finalized", summary: "Became law this week." });
    expect(law).not.toHaveProperty("vetoed");

    const loaded = await itemFor(
      processed({
        billStatus: "Finalized",
        actions: [
          { actionCode: "36000", actionDate: "2026-03-19", text: "Became Public Law No: 119-90.", type: "BecameLaw" },
          ...vetoLines("2026-03-05"),
          ...PASSAGES,
        ],
      }),
      { billStatus: "Finalized", vetoed: true },
    );
    expect(loaded).toMatchObject({ billState: "finalized" });
    expect(loaded).not.toHaveProperty("vetoed");
  });

  describe("a companion pair (APPF-23): the vetoed member stands for the group over a partner that only passed", () => {
    const house = "BILLS-119hr131";
    const senate = "BILLS-119s296";
    const pair = async (houseFields: Partial<BillManifestEntry>, senateFields: Partial<BillManifestEntry>) =>
      items(
        await build({
          items: [
            entry(house, { updatedAt: "2026-03-17T15:00:00.000Z", ...houseFields }),
            entry(senate, { updatedAt: "2026-03-19T15:00:00.000Z", ...senateFields }),
          ],
          companions: [[house, senate]],
        }),
      ).map((item) => [item.billGuid, item.billState, item.vetoed]);

    it("shows the vetoed Failed bill, not the Passed partner that moved later (Passed 3 would beat Failed 2)", async () => {
      expect(await pair({ billStatus: "Failed", vetoed: true }, { billStatus: "Passed" })).toEqual([
        [house, "failed", true],
      ]);
      // Without the flag, as before: the Passed bill.
      expect(await pair({ billStatus: "Failed" }, { billStatus: "Passed" })).toEqual([[senate, "passed", undefined]]);
    });

    it("shows a vetoed Passed bill over a Passed partner that moved later", async () => {
      expect(await pair({ billStatus: "Passed", vetoed: true }, { billStatus: "Passed" })).toEqual([
        [house, "passed", true],
      ]);
    });

    it("still shows a law over a vetoed partner", async () => {
      expect(
        await pair(
          { billStatus: "Failed", vetoed: true, updatedAt: "2026-03-19T15:00:00.000Z" },
          { billStatus: "Finalized", updatedAt: "2026-03-17T15:00:00.000Z" },
        ),
      ).toEqual([[senate, "finalized", undefined]]);
    });
  });
});
