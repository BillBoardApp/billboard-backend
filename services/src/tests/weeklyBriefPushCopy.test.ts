import type { WeeklyDigest, WeeklyDigestItem } from "../models/weeklyDigest";
import {
  weeklyBriefBillTitles,
  weeklyBriefPushBody,
  weeklyBriefPushCopy,
  weeklyBriefPushTitle,
} from "../shared/weeklyBriefPushCopy";
import { formatWeeklyDigestShortRange, latestPublishedWindow } from "../shared/weeklyDigestSchedule";

/*
 * UX-28, approved 2026-11-23: the Sunday push names the brief's week and its bills. The title is the front page's docket
 * range ("Weekly Brief · Nov 15–21"); the body lists the brief's bills in page order and never counts sections.
 */

const bill = (title: string, guid = `BILLS-119hr${title.length}`): WeeklyDigestItem => ({
  id: `bill|${guid}`,
  kind: "bill",
  title,
  summary: "Nov 18: Passed the House.",
  accent: "movement",
  billGuid: guid,
});

const member = (name: string): WeeklyDigestItem => ({
  id: `member|A000360|BILLS-119hr1`,
  kind: "member",
  title: name,
  summary: "Cosponsored H.R. 1, which moved this week.",
  accent: "representative",
  billGuid: "BILLS-119hr1",
  primaryMemberBioguideId: "A000360",
});

const digest = (
  sections: Array<{ kind: WeeklyDigest["sections"][number]["kind"]; items: WeeklyDigestItem[] }>,
  summary = "One bill needs your attention.",
): WeeklyDigest => ({
  id: "2026-11-22T15:00:00.000Z",
  title: "Your Week in Congress | Nov 15-21, 2026",
  summary,
  weekStart: "2026-11-15T05:00:00.000Z",
  weekEnd: "2026-11-21T05:00:00.000Z",
  publishedAt: "2026-11-22T15:00:00.000Z",
  isRead: false,
  stats: [],
  sections: sections.map((section) => ({ ...section, title: section.kind })),
});

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

describe("the push title (the front page's docket range)", () => {
  it.each([
    ["the week of 2026-11-22", "2026-11-22T15:30:00Z", "Weekly Brief · Nov 15–21"],
    ["a week across two months", "2026-11-01T15:30:00Z", "Weekly Brief · Oct 25–31"],
    ["a week ending in the next month", "2026-11-08T15:30:00Z", "Weekly Brief · Nov 1–7"],
    ["a week across two years", "2027-01-03T15:30:00Z", "Weekly Brief · Dec 27–Jan 2"],
    ["a week across the fall clock change", "2026-11-08T16:30:00Z", "Weekly Brief · Nov 1–7"],
  ])("%s", (_label, now, title) => {
    const window = latestPublishedWindow(new Date(now));
    expect(weeklyBriefPushTitle(window.start, window.end)).toBe(title);
  });

  it("names both months when the week crosses them", () => {
    expect(
      formatWeeklyDigestShortRange(new Date("2026-10-25T04:00:00.000Z"), new Date("2026-11-01T04:00:00.000Z")),
    ).toBe("Oct 25–Nov 1");
  });

  it("is built from the snapshot's own week", () => {
    expect(weeklyBriefPushCopy(digest([{ kind: "moved_this_week", items: [bill("Rural Broadband Act")] }])).title).toBe(
      "Weekly Brief · Nov 15–21",
    );
  });
});

describe("the push body (the brief's bills, in page order)", () => {
  it("one bill: Includes {title}.", () => {
    expect(
      weeklyBriefPushBody(digest([{ kind: "needs_attention", items: [bill("Rural Broadband Access Act")] }])),
    ).toBe("Includes Rural Broadband Access Act.");
  });

  it("two bills: Includes {1} and {2}.", () => {
    const body = weeklyBriefPushBody(
      digest([
        { kind: "needs_attention", items: [bill("Rural Broadband Access Act")] },
        { kind: "moved_this_week", items: [bill("Clean Water Act")] },
      ]),
    );
    expect(body).toBe("Includes Rural Broadband Access Act and Clean Water Act.");
  });

  it("three or more: Includes {1}, {2}, and {N} more., member items skipped and sections in page order", () => {
    const body = weeklyBriefPushBody(
      digest([
        { kind: "needs_attention", items: [bill("Rural Broadband Access Act")] },
        { kind: "moved_this_week", items: [bill("Clean Water Act"), bill("Farm Credit Act of 2026")] },
        { kind: "representatives", items: [member("Jordan Example")] },
        { kind: "worth_quick_look", items: [bill("Postal Service Reform Act")] },
      ]),
    );
    expect(body).toBe("Includes Rural Broadband Access Act, Clean Water Act, and 2 more.");
  });

  it("cuts each listed title to 36 bytes with ..., and never writes four dots", () => {
    const long = "Lower Energy Costs for Families Through Tax Credits Act";
    const longer = "Strengthening Rural Hospitals Across America Act";
    const two = weeklyBriefPushBody(
      digest([{ kind: "moved_this_week", items: [bill(long, "BILLS-119hr1"), bill(longer, "BILLS-119s2")] }]),
    );
    expect(two).toBe("Includes Lower Energy Costs for Families T... and Strengthening Rural Hospitals Acr...");
    expect(
      two
        .replace(/^Includes /, "")
        .split(" and ")
        .map(bytes),
    ).toEqual([36, 36]);

    const three = weeklyBriefPushBody(
      digest([
        {
          kind: "moved_this_week",
          items: [bill(long, "BILLS-119hr1"), bill(longer, "BILLS-119s2"), bill("Clean Water Act", "BILLS-119s3")],
        },
      ]),
    );
    expect(three).toBe(
      "Includes Lower Energy Costs for Families T..., Strengthening Rural Hospitals Acr..., and 1 more.",
    );
  });

  it("gives a lone title the whole body, within 160 bytes", () => {
    const title = "A".repeat(80) + " " + "B".repeat(120);
    const body = weeklyBriefPushBody(digest([{ kind: "moved_this_week", items: [bill(title)] }]));
    expect(bytes(body)).toBeLessThanOrEqual(160);
    expect(body.startsWith(`Includes ${"A".repeat(80)}`)).toBe(true);
    expect(body.endsWith("...")).toBe(true);
  });

  it("lists a bill once when it shows twice", () => {
    const same = bill("Clean Water Act", "BILLS-119s3");
    expect(weeklyBriefBillTitles(digest([{ kind: "moved_this_week", items: [same, same] }]))).toEqual([
      "Clean Water Act",
    ]);
  });

  it("starts with Your bills this week, as app 1.3's page does, and names a bill listed there and in a section once", () => {
    const voted = bill("Farm Credit Act of 2026", "BILLS-119hr5");
    const body = weeklyBriefPushBody({
      ...digest([
        { kind: "needs_attention", items: [bill("Rural Broadband Access Act", "BILLS-119hr1")] },
        { kind: "moved_this_week", items: [voted, bill("Clean Water Act", "BILLS-119s3")] },
      ]),
      yourBills: [{ ...voted, reason: "You voted on this" }],
    });
    expect(body).toBe("Includes Farm Credit Act of 2026, Rural Broadband Access Act, and 1 more.");
  });

  // Review of UX-41 concept 4: a title check, added to name a companion pair once, also merged two unrelated bills of one
  // name, so "N more" left one of them out. A pair is named once by billGuid instead: the builder gives a companion group
  // one billGuid in the whole brief (weeklyDigestBuilder.test.ts, "your bills this week").
  it("counts two bills that only share a title, as app 1.3 lists both", () => {
    const brief = {
      ...digest([
        {
          kind: "moved_this_week" as const,
          items: [
            bill("Small Business Relief Act", "BILLS-119s128is"),
            bill("Rural Roads Act", "BILLS-119s9is"),
            bill("Clean Water Act", "BILLS-119s3is"),
          ],
        },
      ]),
      yourBills: [
        { ...bill("Small Business Relief Act", "BILLS-119hr22ih"), reason: "You voted on this" },
        { ...bill("Farm Credit Act", "BILLS-119hr7ih"), reason: "You voted on this" },
      ],
    };
    expect(weeklyBriefBillTitles(brief)).toEqual([
      "Small Business Relief Act",
      "Farm Credit Act",
      "Small Business Relief Act",
      "Rural Roads Act",
      "Clean Water Act",
    ]);
    expect(weeklyBriefPushBody(brief)).toBe("Includes Small Business Relief Act, Farm Credit Act, and 3 more.");
  });

  // Review of the push copy: two unrelated bills that share a title were both named, "Includes SAVE Act and SAVE Act."
  // A title is named once; the other bill is still counted, in "N more".
  it("names a shared title once and counts the other bill in N more", () => {
    const two = digest([
      {
        kind: "moved_this_week",
        items: [bill("SAVE Act", "BILLS-119hr22ih"), bill("SAVE Act", "BILLS-119s128is")],
      },
    ]);
    expect(weeklyBriefPushBody(two)).toBe("Includes SAVE Act and 1 more.");

    const four = digest([
      {
        kind: "moved_this_week",
        items: [
          bill("SAVE Act", "BILLS-119hr22ih"),
          bill("save  act", "BILLS-119s128is"),
          bill("Other Act", "BILLS-119hr9ih"),
          bill("Clean Water Act", "BILLS-119s3is"),
        ],
      },
    ]);
    expect(weeklyBriefPushBody(four)).toBe("Includes SAVE Act, Other Act, and 2 more.");
  });

  it("names two long titles that read the same once cut to 36 bytes only once", () => {
    const long = "A Very Long Bill Title That Runs On And On";
    const brief = digest([
      {
        kind: "moved_this_week",
        items: [bill(`${long} Part One`, "BILLS-119hr1ih"), bill(`${long} Part Two`, "BILLS-119hr2ih")],
      },
    ]);
    const body = weeklyBriefPushBody(brief);
    expect(body).toBe("Includes A Very Long Bill Title That Runs... and 1 more.");
    expect(body).not.toContain(" and A Very");
  });

  it("keeps the reader's own bill first when an unrelated section bill shares its title", () => {
    const brief = {
      ...digest([
        {
          kind: "moved_this_week" as const,
          items: [bill("SAVE Act", "BILLS-119s128is"), bill("Farm Act", "BILLS-119hr7ih")],
        },
      ]),
      yourBills: [{ ...bill("SAVE Act", "BILLS-119hr22ih"), reason: "You voted on this" }],
    };
    expect(weeklyBriefPushBody(brief)).toBe("Includes SAVE Act, Farm Act, and 1 more.");
  });

  it("never doubles a title's own closing period", () => {
    const official = "To provide for the regulation of payment stablecoins, and for other purposes.";
    expect(weeklyBriefPushBody(digest([{ kind: "moved_this_week", items: [bill(official, "BILLS-119s394is")] }]))).toBe(
      `Includes ${official}`,
    );
    const two = digest([
      { kind: "moved_this_week", items: [bill("SAVE Act", "BILLS-119hr22ih"), bill("Other Act.", "BILLS-119hr9ih")] },
    ]);
    expect(weeklyBriefPushBody(two)).toBe("Includes SAVE Act and Other Act.");
  });

  it("drops a period at the cut, so a cut after U.S. never reads four dots", () => {
    const brief = digest([
      {
        kind: "moved_this_week",
        items: [
          bill("Strengthening Oversight of the U.S. Courts Act", "BILLS-119hr40ih"),
          bill("Other Act", "BILLS-119hr9ih"),
          bill("Third Act", "BILLS-119hr10ih"),
        ],
      },
    ]);
    const body = weeklyBriefPushBody(brief);
    expect(body).not.toContain("....");
    expect(body).toBe("Includes Strengthening Oversight of the U..., Other Act, and 1 more.");
  });

  it("keeps naming two different titles after a repeat", () => {
    const brief = digest([
      {
        kind: "moved_this_week",
        items: [
          bill("SAVE Act", "BILLS-119hr22ih"),
          bill("SAVE Act", "BILLS-119s128is"),
          bill("Other Act", "BILLS-119hr9ih"),
        ],
      },
    ]);
    expect(weeklyBriefPushBody(brief)).toBe("Includes SAVE Act, Other Act, and 1 more.");
  });

  it("says the brief's own headline when it has no bill item (only members you follow)", () => {
    const body = weeklyBriefPushBody(
      digest(
        [{ kind: "representatives", items: [member("Jordan Example")] }],
        "One member you follow had a bill move.",
      ),
    );
    expect(body).toBe("One member you follow had a bill move.");
  });

  it("keeps every body within 160 bytes", () => {
    const many = Array.from({ length: 8 }, (_, index) => bill(`${index} ${"Ü".repeat(40)}`, `BILLS-119hr${index}`));
    const body = weeklyBriefPushBody(digest([{ kind: "moved_this_week", items: many }]));
    expect(bytes(body)).toBeLessThanOrEqual(160);
    expect(body.endsWith(", and 6 more.")).toBe(true);
  });

  it("never says digest, alert or a count of sections", () => {
    const copy = weeklyBriefPushCopy(
      digest([
        { kind: "needs_attention", items: [bill("Rural Broadband Access Act")] },
        { kind: "moved_this_week", items: [bill("Clean Water Act"), bill("Farm Credit Act of 2026")] },
      ]),
    );
    expect(`${copy.title} ${copy.body}`).not.toMatch(/digest|alert|need attention|worth a look/i);
  });
});
