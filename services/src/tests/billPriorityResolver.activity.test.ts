import { activityOf, calendarDay, daysSince, utcDayOf } from "../handlers/billPriorityResolver/activity";

// REL-51, the activity rule: inside the 7-day window a bill is judged by Congress's latest action on it (its manifest
// row's dateBasis), not by when Billboard last wrote its row.

const WINDOWS = { activeDays: 10, enactedDays: 60 };
// 23:30 in New York on 2026-11-11 is already 2026-11-12 in UTC: days are counted on UTC dates.
const NOW = new Date("2026-11-12T04:30:00.000Z");

describe("daysSince", () => {
  it("counts whole UTC days from the date to today's UTC date", () => {
    expect(daysSince("2026-11-12", NOW)).toBe(0);
    expect(daysSince("2026-11-11", NOW)).toBe(1);
    expect(daysSince("2026-11-02", NOW)).toBe(10);
    expect(daysSince("2026-09-13", NOW)).toBe(60);
    // Across a month, a year and a leap day.
    expect(daysSince("2025-11-12", NOW)).toBe(365);
    expect(daysSince("2028-03-01", new Date("2028-03-01T00:00:00.000Z"))).toBe(0);
    expect(daysSince("2028-02-29", new Date("2028-03-01T23:59:59.999Z"))).toBe(1);
  });

  it("is 0 for a date after today", () => {
    expect(daysSince("2026-11-13", NOW)).toBe(0);
  });

  it.each([[undefined], [""], ["2026-11"], ["2026-02-30"], ["11/12/2026"], ["2026-11-12T00:00:00Z"]])(
    "is null for %p, which is not a date",
    (value) => {
      expect(daysSince(value, NOW)).toBeNull();
    },
  );
});

describe("calendarDay and utcDayOf", () => {
  it("keeps a date that exists and drops anything else", () => {
    expect(calendarDay("2026-04-15")).toBe("2026-04-15");
    expect(calendarDay("2026-02-29")).toBeUndefined();
    expect(calendarDay(20260415)).toBeUndefined();
    expect(calendarDay(undefined)).toBeUndefined();
  });

  it("reads a timestamp's UTC date", () => {
    expect(utcDayOf("2026-11-11T23:30:00.000-05:00")).toBe("2026-11-12");
    expect(utcDayOf("2026-11-12T09:21:04.512Z")).toBe("2026-11-12");
    expect(utcDayOf("not a time")).toBeUndefined();
    expect(utcDayOf(undefined)).toBeUndefined();
  });
});

describe("activityOf", () => {
  it.each([
    ["2026-11-12", "New"],
    ["2026-11-02", "Updated"],
    ["2026-11-02", "Failed"],
    ["2026-11-02", "Passed"],
  ])("is active with a latest action on %s (%s): at most 10 days old", (latestActionDate, billStatus) => {
    expect(activityOf({ latestActionDate, billStatus }, NOW, WINDOWS)).toBe("active");
  });

  it("is inactive from the 11th day, whatever the status other than Passed or Finalized", () => {
    for (const billStatus of ["New", "Updated", "Failed", undefined]) {
      expect(activityOf({ latestActionDate: "2026-11-01", billStatus }, NOW, WINDOWS)).toBe("inactive");
    }
  });

  // H.R. 5334 on 2026-10-17: in the news as the law it became, 29 days after it was signed.
  it.each([
    ["Passed", "2026-11-01"],
    ["Finalized", "2026-10-18"],
    ["Finalized", "2026-09-13"],
  ])("is passed when %s with a latest action on %s: at most 60 days old", (billStatus, latestActionDate) => {
    expect(activityOf({ latestActionDate, billStatus }, NOW, WINDOWS)).toBe("passed");
  });

  it("is inactive when Passed or Finalized more than 60 days ago", () => {
    expect(activityOf({ latestActionDate: "2026-09-12", billStatus: "Passed" }, NOW, WINDOWS)).toBe("inactive");
    expect(activityOf({ latestActionDate: "2025-07-04", billStatus: "Finalized" }, NOW, WINDOWS)).toBe("inactive");
  });

  // The three picks of 2026-10-30 to 11-11 had last actions 7 to 21 months old.
  it.each([
    ["2025-01-31", "New"],
    ["2026-04-15", "New"],
    ["2026-04-13", "New"],
  ])("is inactive with a latest action on %s (%s)", (latestActionDate, billStatus) => {
    expect(activityOf({ latestActionDate, billStatus }, NOW, WINDOWS)).toBe("inactive");
  });

  it("is unknown without a latest action date, or with one that is not a date", () => {
    expect(activityOf({ billStatus: "New" }, NOW, WINDOWS)).toBe("unknown");
    expect(activityOf({ latestActionDate: "", billStatus: "Finalized" }, NOW, WINDOWS)).toBe("unknown");
    expect(activityOf({ latestActionDate: "2026-13-01" }, NOW, WINDOWS)).toBe("unknown");
  });

  it("is inactive without a latest action date for a bill in the pool only through its record", () => {
    expect(activityOf({ billStatus: "New", recordOnly: true }, NOW, WINDOWS)).toBe("inactive");
    expect(
      activityOf({ latestActionDate: "2026-02-30", billStatus: "Finalized", recordOnly: true }, NOW, WINDOWS),
    ).toBe("inactive");
    // A record that stores the date is judged by it.
    expect(activityOf({ latestActionDate: "2026-11-05", recordOnly: true }, NOW, WINDOWS)).toBe("active");
    expect(activityOf({ latestActionDate: "2026-10-01", billStatus: "Passed", recordOnly: true }, NOW, WINDOWS)).toBe(
      "passed",
    );
  });

  it("follows the windows it is given", () => {
    expect(activityOf({ latestActionDate: "2026-11-05" }, NOW, { activeDays: 7, enactedDays: 30 })).toBe("active");
    expect(activityOf({ latestActionDate: "2026-11-04" }, NOW, { activeDays: 7, enactedDays: 30 })).toBe("inactive");
    expect(
      activityOf({ latestActionDate: "2026-10-13", billStatus: "Finalized" }, NOW, { activeDays: 7, enactedDays: 30 }),
    ).toBe("passed");
    expect(
      activityOf({ latestActionDate: "2026-10-12", billStatus: "Finalized" }, NOW, { activeDays: 7, enactedDays: 30 }),
    ).toBe("inactive");
  });
});
