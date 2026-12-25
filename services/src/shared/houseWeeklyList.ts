import { normalizeBillTypeCode } from "./billCompanions";
import { calendarDay } from "./calendarDay";
import { addDays, CIVIC_DAY_TIME_ZONE, nextEasternMidnight, easternDayKey, weekStartOf } from "./civicDays";
import { congressInSessionAt } from "./memberCounters";
import { localTimeIn } from "./quietHours";

// The House's weekly list of the bills it may vote on, and what ends a listing (FLOOR-HOUSE, a project decision of
// 2026-12-23: the House only, since the Senate publishes no such list). Everything here is pure: HouseWeeklyListPoller
// reads the House's files and stores what it made of them, and PublishPublicBills puts it in the public index.
//
// Two files, both public and neither with a written promise about its shape:
//   docs.house.gov/billsthisweek/20261221/20261221.xml   the list of a week, by its Monday
//   clerk.house.gov/floor/20261221.xml                   the Clerk's record of a day, step by step, while it happens
// The second is there because congress.gov reports a vote the next morning at the earliest, and "may vote" would be
// wrong for that long. The spellings below are those of the 58 lists from January 2025 to December 2026.

/** A bill on a list. */
export interface HouseListedBill {
  guid: string;
  /** When the House published the entry: Eastern time without a zone, as in the file (2026-12-18T18:51:07). */
  listedAt: string;
  /** Only as true: the entry is the Senate's changes to the bill, which came back to the House. */
  senateChanges?: true;
  /** Only as true: the House has voted on it since (houseVotedOn). */
  voted?: true;
}

/** A week's list as it was last read. */
export interface HouseWeek {
  /** The week's Monday. */
  weekOf: string;
  readAt: string;
  /** The file's Last-Modified header, to ask for it again only when it changed. */
  lastModified?: string;
  /** Nothing of the list may be shown from this time on (showHouseWeekUntil). */
  showUntil: string;
  bills: HouseListedBill[];
}

/** What HouseWeeklyListPoller keeps between its runs, and PublishPublicBills reads. */
export interface HouseWeeklyList {
  /** The start of the last run in which every file answered as it should. */
  lastGoodRunAt: string;
  /** When the House's votes were last known up to then; absent until they are for the first time. */
  votesReadAt?: string;
  /** The last vote on each bill in the last weeks, by guid: Eastern time without a zone. */
  votes: Record<string, string>;
  /** The days that are over and whose record needs no more reading, each with when the House meets next (meetsNextAt). */
  closedDays: Record<string, string>;
  weeks: HouseWeek[];
}

/**
 * The stored file. Throws when a part of it is missing: the job that writes it and the one that publishes it are deployed
 * apart, and a week of another shape would stop the public bill files, or reach their readers.
 */
export const parseHouseWeeklyList = (text: string): HouseWeeklyList => {
  const list = JSON.parse(text) as Partial<HouseWeeklyList> | null;
  const isWeek = (week: Partial<HouseWeek> | null): boolean =>
    [week?.weekOf, week?.readAt, week?.showUntil].every((at) => calendarDay(at) !== null) &&
    Array.isArray(week?.bills) &&
    week.bills.every((bill: Partial<HouseListedBill> | null) => typeof bill?.guid === "string");
  if (!list?.votes || !list.closedDays || Array.isArray(list.closedDays) || !list.weeks?.every(isWeek)) {
    throw new Error("It is not a House list");
  }
  return list as HouseWeeklyList;
};

/** How long the last good copy counts when a file is gone, cannot be read or does not answer. */
export const HOUSE_LIST_KEEP_MS = 24 * 60 * 60 * 1000;

/** The Monday of a day's week, Monday to Sunday, as the House's lists have it. */
export const mondayOf = (day: string): string => addDays(weekStartOf(addDays(day, -1)), 1);

/**
 * The Congress whose bills a week's list names, from the date: the first list of the 119th said congress-num 118. It is
 * the one that sits on the week's Friday. In a week a Congress starts in, that is mostly the new one, whose bills we do
 * not hold yet, so a wrong guess shows nothing.
 */
export const congressOfHouseWeek = (weekOf: string): number => congressOn(addDays(weekOf, 4));

/** The Congress in session on the afternoon of a day. */
const congressOn = (day: string): number => congressInSessionAt(Date.parse(`${day}T18:00:00Z`));

/** The time in Washington, as both files have it: without a zone (2026-12-21T09:00). */
export const easternTime = (atMs: number): string => {
  const { hour, minute } = localTimeIn(atMs, CIVIC_DAY_TIME_ZONE);
  return `${easternDayKey(atMs)}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
};

// "H.R. 8770", "S. 277", "H. Con. Res. 14", "H.J. Res. 152": the kind, then the number.
const BILL = String.raw`([HS]\.[A-Za-z. ]*?) ?([1-9]\d*)`;
const LISTED_BILL_RE = new RegExp(String.raw`^(.*\b(?:amendments?|amdts?\.?) to )?${BILL}$`, "i");
/** What a step of the Clerk's record is about. */
const RECORDED_BILL_RE = new RegExp(`^${BILL}$`, "i");
/** Nothing, a measure without a number yet ("H. Res. ___ – (H. Rept. 119-468)"), or "Senate Amendment" to no bill. */
const NO_NUMBER_RE = /^(?:[HS]\.[A-Za-z. ]*_.*|(?:senate|house) amendments?)?$/i;

const guidOf = (congress: number, kind: string, number: string): string | null => {
  const type = normalizeBillTypeCode(kind);
  return type ? `BILLS-${congress}${type}${number}` : null;
};

const attribute = (attributes: string, name: string): string =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1].trim() ?? "";

/** An element's text on one line, without the tags in it. No bill number or vote word needs an entity decoded. */
const elementText = (xml: string, name: string): string =>
  (new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

export interface ParsedHouseWeek {
  bills: HouseListedBill[];
  /** How many entries are on the list, a repeated bill and one without a number included. */
  entries: number;
  /** The entries that are neither a bill nor known to come without a number, as written. */
  unknown: string[];
}

/**
 * The bills of a week's list, in its order. An entry with a removal date is off the list. A bill listed twice (moved
 * from one kind of vote to another) counts once, as its later entry. Throws when the file is not that week's list, whole,
 * or when it has entries and none is understood: the caller then keeps its last good copy. A list without entries is a
 * list: it names no bill.
 */
export const parseHouseWeekXml = (xml: string, weekOf: string): ParsedHouseWeek => {
  const attributes = /<floorschedule\s([^>]*)>[\s\S]*<\/floorschedule>/.exec(xml)?.[1];
  if (attributes === undefined) throw new Error("The file is not a whole House list");
  const week = attribute(attributes, "week-date");
  if (week !== weekOf) throw new Error(`The file is the House's list for ${week || "no week"}, not ${weekOf}`);

  const congress = congressOfHouseWeek(weekOf);
  const bills = new Map<string, HouseListedBill>();
  const unknown: string[] = [];
  let entries = 0;
  for (const [, itemAttributes, item] of xml.matchAll(/<floor-item\s([^>]*)>([\s\S]*?)<\/floor-item>/g)) {
    if (attribute(itemAttributes, "remove-date")) continue;
    entries += 1;
    const legisNum = elementText(item, "legis-num");
    const [, changes, kind, number] = LISTED_BILL_RE.exec(legisNum) ?? [];
    const guid = kind ? guidOf(congress, kind, number) : null;
    if (!guid) {
      if (!NO_NUMBER_RE.test(legisNum)) unknown.push(legisNum);
      continue;
    }
    const listedAt = attribute(itemAttributes, "publish-date").slice(0, 19);
    if ((bills.get(guid)?.listedAt ?? "") > listedAt) continue;
    bills.set(guid, { guid, listedAt, ...(changes ? { senateChanges: true } : {}) });
  }
  if (bills.size === 0 && unknown.length > 0)
    throw new Error(`No entry of the House's list is understood: ${unknown[0]}`);
  return { bills: [...bills.values()], entries, unknown };
};

/**
 * The floor steps that are the House's vote on a measure itself, whichever way it went: on passage (a veto override
 * included), under suspension of the rules, on the Senate's changes, on a conference report, or to table it. Not one on
 * an amendment, on sending it back to committee or on procedure, after which its vote is still to come.
 */
const HOUSE_VOTE_RE = new RegExp(
  [
    "on passage\\b",
    "on agreeing to the (?:resolution|conference report)\\b",
    "on motion to suspend the rules and\\b",
    "on motion that the house (?:suspend the rules and )?(?:agree|concur|recede)\\b",
    "on motion to table agreed to\\b",
    "two-thirds of the members present having voted in the affirmative\\b",
  ]
    .map((pattern) => `^${pattern}`)
    .join("|"),
  "i",
);
/** The title of a resolution through which the House agrees to the Senate's changes to a bill, with changes of its own. */
const AGREES_TO_CHANGES_RE = new RegExp(
  String.raw`\bproviding for the concurrence by the house in the (?:senate|house) amendments?\b.*? to ${BILL}\b`,
  "i",
);

/** A time of the Clerk's record (20261221T09:00) as the lists write it (2026-12-21T09:00); "" for none. */
const clerkTime = (value: string): string => {
  const at = value.replace(/^(\d{4})(\d\d)(\d\d)T/, "$1-$2-$3T");
  return calendarDay(at) ? at : "";
};

export interface ParsedHouseDay {
  /** Whether the House has ended the day, after which its record gets no more votes. */
  finished: boolean;
  /** The last day before this one that the House met; "" when the record does not say. */
  metBefore: string;
  /** When the House meets next, Eastern time without a zone; "" when the record does not say, or the day is not over. */
  meetsNextAt: string;
  /** The last vote on each bill, by guid: Eastern time without a zone. */
  votes: Map<string, string>;
}

/** The House's votes on bills in the Clerk's record of a day. Throws when the file is not that day's record, whole. */
export const parseHouseDayXml = (xml: string, day: string): ParsedHouseDay => {
  if (!/<legislative_activity>[\s\S]*<\/legislative_activity>/.test(xml)) {
    throw new Error("The file is not a whole House record");
  }
  const attributesOf = (name: string): string => new RegExp(`<${name}\\s([^>]*)>`).exec(xml)?.[1] ?? "";
  const recorded = attribute(attributesOf("legislative_day"), "date");
  if (recorded !== day.replaceAll("-", ""))
    throw new Error(`The file is the House's record of ${recorded || "no day"}, not ${day}`);

  const congress = congressOn(day);
  const billIn = (text: string, pattern: RegExp): string | null => {
    const [, kind, number] = pattern.exec(text) ?? [];
    return kind ? guidOf(congress, kind, number) : null;
  };
  /** The bill whose changes a resolution agrees to, by the resolution's guid. */
  const settledBy = new Map<string, string>();
  const steps: { guid: string; at: string; text: string }[] = [];
  for (const [step] of xml.matchAll(/<floor_action\s[\s\S]*?<\/floor_action>/g)) {
    const guid = billIn(elementText(step, "action_item"), RECORDED_BILL_RE);
    if (!guid) continue;
    const text = elementText(step, "action_description");
    const changed = billIn(text, AGREES_TO_CHANGES_RE);
    if (changed) settledBy.set(guid, changed);
    const at = attribute(/<action_time\s([^>]*)>/.exec(step)?.[1] ?? "", "for-search");
    steps.push({ guid, at: clerkTime(at), text });
  }

  const votes = new Map<string, string>();
  for (const { guid, at, text } of steps) {
    if (!HOUSE_VOTE_RE.test(text)) continue;
    const votedAt = at || `${day}T23:59:59`;
    for (const bill of [guid, settledBy.get(guid)]) {
      if (bill && votedAt > (votes.get(bill) ?? "")) votes.set(bill, votedAt);
    }
  }
  const finished = elementText(xml, "legislative_day_finished").toLowerCase() === "yes";
  return {
    finished,
    metBefore: clerkTime(attribute(attributesOf("legislative_day"), "previous-legislative-day-convened")).slice(0, 10),
    meetsNextAt: finished
      ? clerkTime(attribute(attributesOf("legislative_day_finished"), "next-legislative-day-convenes"))
      : "",
    votes,
  };
};

/**
 * Whether the House has voted on a listed bill: in the list's week, or before it but after the bill was listed. A vote
 * before that is why it is listed again, such as one that fell short of two thirds.
 */
export const houseVotedOn = (
  { guid, listedAt }: HouseListedBill,
  weekOf: string,
  votes: Readonly<Record<string, string>>,
): boolean => {
  const votedAt = votes[guid];
  return votedAt !== undefined && (votedAt >= weekOf || votedAt >= listedAt);
};

/**
 * From when on nothing of a week's list may be shown: the end of its Sunday in Eastern time, the end of its Congress
 * (noon Eastern on January 3), or HOUSE_LIST_KEEP_MS after it was last read. Once the week has begun it also needs the
 * House's votes to be known that recently, or a bill the House has voted on would stay. And at once when the House has
 * gone home until a later week (meetsNextAt, of its newest record; "" while it meets): what is left on the list gets no
 * vote in its week.
 */
export const showHouseWeekUntil = (
  { weekOf, readAt }: Pick<HouseWeek, "weekOf" | "readAt">,
  { votesReadAt, meetsNextAt }: { votesReadAt?: string; meetsNextAt: string },
  atMs: number,
): string => {
  const begun = weekOf <= easternDayKey(atMs);
  const readMs = Math.min(Date.parse(readAt), begun ? Date.parse(votesReadAt ?? "1970-01-01") : Infinity);
  const endOfWeekMs = nextEasternMidnight(Date.parse(`${addDays(weekOf, 6)}T12:00:00Z`));
  const endOfCongressMs = Date.UTC(1789 + 2 * congressOfHouseWeek(weekOf), 0, 3, 17);
  const goneHomeMs = meetsNextAt >= addDays(weekOf, 7) ? atMs : Infinity;
  return new Date(Math.min(readMs + HOUSE_LIST_KEEP_MS, endOfWeekMs, endOfCongressMs, goneHomeMs)).toISOString();
};
