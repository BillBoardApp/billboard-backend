/**
 * Whether Congress is still acting on a bill, for In the news (REL-51, the activity rule).
 *
 * The resolver's window is the manifest rows Billboard wrote in the last 7 days (sk > now - 7 days), because that is
 * what the apps' windowed fetch delivers. But a row's date says when Billboard last wrote it, not when Congress last
 * acted: a refetch that brings a new text version, a status change, the poller's catch-up or the REL-56 backfill
 * re-dates rows of bills whose latest action is months old. All three picks of 2026-10-30 to 11-11 were such bills
 * (last actions 7 to 21 months old), each picked on coverage of its subject an hour or a day after Billboard rewrote its
 * row. So inside the window a bill is judged by its latest action (the row's dateBasis, field 3), which no re-date
 * moves:
 *
 * - `active`: its latest action is at most `activeDays` (10) old. Of the 651 dated rows written 2026-10-29 to 11-12,
 *   74 reached the manifest 1 to 4 days after their latest action and 9 after 6 to 10 days, so 10 covers congress.gov's
 *   and the poller's lag. The 7-day row window still bounds what the apps receive.
 * - `passed`: its status is Passed or Finalized and its latest action is at most `enactedDays` (60) old, so a law back
 *   in the news while it takes effect stays a candidate (H.R. 5334 on 2026-10-17, enacted 29 days before).
 * - `unknown`: its row has no date basis (a row not written since 2026-10-28) or the date cannot be read; it stays
 *   eligible, as every bill was before the rule.
 * - `inactive`: anything else. It is a candidate only when a headline names it (by number or short title).
 *
 * A bill in the pool only through its active BillPriority record (`recordOnly`: its row has left the window) is judged
 * by the latest action stored on the record when it was picked. A record without one is `inactive`, not `unknown`:
 * it was written before the rule (every row written since 2026-10-28 has a date basis) or for a row without a dated
 * action, and Billboard has written no row for the bill in 7 days. Counted `unknown`, it would keep its guaranteed
 * place and be renewed, still without a date, every hour the model picks it.
 *
 * Days are whole UTC days, from the latest action's date to today's UTC date.
 */

export type Activity = "active" | "passed" | "unknown" | "inactive";

export interface ActivityWindows {
  /** A bill whose latest action is at most this many days old is `active`. */
  activeDays: number;
  /** A Passed or Finalized bill whose latest action is at most this many days old is `passed`. */
  enactedDays: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const PASSED_STATUSES: ReadonlySet<string> = new Set(["Passed", "Finalized"]);

/** The UTC date of a timestamp as YYYY-MM-DD, or undefined when it is not one. */
export const utcDayOf = (timestamp: string | undefined): string | undefined => {
  if (!timestamp) return undefined;
  const time = Date.parse(timestamp);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString().slice(0, 10);
};

/** A YYYY-MM-DD date that exists (2026-02-30 does not), or undefined. */
export const calendarDay = (value: unknown): string | undefined => {
  const match = typeof value === "string" ? DAY_PATTERN.exec(value) : null;
  if (!match) return undefined;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(time).toISOString().slice(0, 10) === value ? value : undefined;
};

/** Whole days from the date `day` (YYYY-MM-DD) to `now`'s UTC date: 0 for today or a later day; null when not a date. */
export const daysSince = (day: string | undefined, now: Date): number | null => {
  const valid = calendarDay(day);
  if (!valid) return null;
  const then = Date.parse(`${valid}T00:00:00.000Z`);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.round((today - then) / DAY_MS));
};

/** How the activity rule sees the bill (see the module comment). */
export const activityOf = (
  bill: { latestActionDate?: string; billStatus?: string; recordOnly?: boolean },
  now: Date,
  windows: ActivityWindows,
): Activity => {
  const days = daysSince(bill.latestActionDate, now);
  if (days === null) return bill.recordOnly === true ? "inactive" : "unknown";
  if (days <= windows.activeDays) return "active";
  if (PASSED_STATUSES.has(bill.billStatus ?? "") && days <= windows.enactedDays) return "passed";
  return "inactive";
};
