import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { addDays, easternDayKey } from "../../shared/civicDays";
import { fetchWithTimeout } from "../../shared/http";
import {
  easternTime,
  HOUSE_LIST_KEEP_MS,
  houseVotedOn,
  mondayOf,
  parseHouseDayXml,
  parseHouseWeeklyList,
  parseHouseWeekXml,
  showHouseWeekUntil,
  type HouseWeek,
  type HouseWeeklyList,
} from "../../shared/houseWeeklyList";
import { logger, type LambdaContextLike } from "../../shared/logger";
import { emitEmbeddedMetrics } from "../../shared/metrics";

// Reads the House's weekly list of the bills it may vote on (FLOOR-HOUSE), once an hour: this week's and the next two.
// While a listed bill waits for a vote it also reads the Clerk's record of the House's days, so a bill goes within the
// hour of its vote. What it made of them is one small file in the bill store, which PublishPublicBills copies into the
// public index. No bill row changes, so no list is rewritten and no alert goes out.
//
// A list must never be shown when it no longer holds. So:
//   - a week without votes has no file (404), which is ordinary;
//   - a list that was there and is gone, does not answer or cannot be read keeps its last good copy for 24 hours, and
//     no longer, whatever happens to this job: each week carries the time it may be shown until (showHouseWeekUntil);
//   - so does a week that has begun, when the House's votes cannot be read. A day without a record (404) is ordinary: the
//     House did not meet. It is not when another record says that it met that day or was to meet by now, or when no day
//     of the last 7 has one, because the House meets every few days even in a recess;
//   - a week ends early when the record of a day says that the House meets next in a later one.
// A run with a file that is missing or not understood counts HouseWeeklyListAgeMinutes on from the last good one, for an
// alarm after 6 hours; it does not fail, since the next run is the retry. Only our own storage failing fails a run.

const LIST_BASE_URL = "https://docs.house.gov/billsthisweek";
const RECORD_BASE_URL = "https://clerk.house.gov/floor";
const USER_AGENT = "BillBoardFetcher/1.0 (+https://billboard-project.com/privacy.html)";
const REQUEST_TIMEOUT_MS = 10_000;
const METRIC_NAMESPACE = "BillBoard/BillIngestion";
/**
 * This week and the next two. A list mostly comes out in the week before its own; an earlier one is read from the Monday
 * two weeks before.
 */
const WEEKS_AHEAD = [0, 7, 14];
/** The House's days that are read, today's included. One not over yet is read again. */
const RECORD_DAYS = 7;
/** Longer than a list can be out before its week ends. */
const KEEP_VOTES_DAYS = 28;
/** More entries than this share that are neither a bill nor without a number: the way the House writes them changed. */
const UNKNOWN_SHARE = 0.25;

const s3 = new S3Client({});

/** Where the last run left its file and this one leaves the next. */
const storedAt = (): { Bucket: string; Key: string } => {
  const { BUCKET_NAME, HOUSE_WEEKLY_LIST_KEY } = process.env;
  if (!BUCKET_NAME || !HOUSE_WEEKLY_LIST_KEY) throw new Error("Missing env var BUCKET_NAME or HOUSE_WEEKLY_LIST_KEY");
  return { Bucket: BUCKET_NAME, Key: HOUSE_WEEKLY_LIST_KEY };
};

const NOTHING_YET: Pick<HouseWeeklyList, "votes" | "closedDays" | "weeks"> = { votes: {}, closedDays: {}, weeks: [] };

/** What the last run left; nothing yet when there is no file, or none that can be read. Other S3 errors propagate. */
const readStored = async (): Promise<typeof NOTHING_YET & Partial<HouseWeeklyList>> => {
  let text: string;
  try {
    const { Body } = await s3.send(new GetObjectCommand(storedAt()));
    text = await Body!.transformToString();
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === "NoSuchKey") return NOTHING_YET;
    throw error;
  }
  try {
    return parseHouseWeeklyList(text);
  } catch (error) {
    logger.warn("Could not read the stored House list; starting again", { error });
    return NOTHING_YET;
  }
};

interface Answer {
  status: number;
  body: string;
  lastModified?: string;
}

const get = async (url: string, modifiedSince?: string): Promise<Answer> => {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT, Accept: "application/xml, text/xml" };
  if (modifiedSince) headers["If-Modified-Since"] = modifiedSince;
  const response = await fetchWithTimeout(url, { headers }, REQUEST_TIMEOUT_MS);
  const lastModified = response.headers.get("last-modified") ?? undefined;
  return { status: response.status, body: await response.text(), lastModified };
};

export const handler = async (_event?: unknown, context?: LambdaContextLike): Promise<void> => {
  logger.resetContext(context);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const today = easternDayKey(nowMs);
  const before = await readStored();
  let isGood = true;
  const trouble = (url: string, reason: string, details: Record<string, unknown> = {}): void => {
    isGood = false;
    logger.warn("A file of the House could not be used", { url, reason, ...details });
  };

  /** The week's list as it is now, or the last good copy while that counts; null for none. */
  const readWeek = async (weekOf: string): Promise<Omit<HouseWeek, "showUntil"> | null> => {
    const compact = weekOf.replaceAll("-", "");
    const url = `${LIST_BASE_URL}/${compact}/${compact}.xml`;
    const kept =
      before.weeks.find((week) => week.weekOf === weekOf && nowMs - Date.parse(week.readAt) < HOUSE_LIST_KEEP_MS) ??
      null;
    try {
      const { status, body, lastModified } = await get(url, kept?.lastModified);
      if (status === 404 && !kept) return null;
      if (status === 304 && kept) return { ...kept, readAt: now };
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const { bills, entries, unknown } = parseHouseWeekXml(body, weekOf);
      // A list always had entries, so one without may be a file whose entries we no longer find.
      const isUnderstood = entries > 0 && unknown.length <= entries * UNKNOWN_SHARE;
      if (!isUnderstood)
        trouble(url, "The list has no entries, or too many we do not understand", { entries, unknown });
      // Without its date the next run reads such a list again, and counts it again. "Not changed" would pass for good.
      return { weekOf, readAt: now, ...(isUnderstood && lastModified ? { lastModified } : {}), bills };
    } catch (error) {
      trouble(url, "No list; keeping the last good copy, if any", { error, readAt: kept?.readAt });
      return kept;
    }
  };

  const lists: Omit<HouseWeek, "showUntil">[] = [];
  for (const days of WEEKS_AHEAD) {
    const list = await readWeek(addDays(mondayOf(today), days));
    if (list) lists.push(list);
  }

  const votes = Object.fromEntries(
    Object.entries(before.votes).filter(([, votedAt]) => votedAt > addDays(today, -KEEP_VOTES_DAYS)),
  );
  const recordDays = Array.from({ length: RECORD_DAYS }, (_, at) => addDays(today, at + 1 - RECORD_DAYS));
  const closedDays = Object.fromEntries(Object.entries(before.closedDays).filter(([day]) => recordDays.includes(day)));
  /** The days with a record, each with when the House meets next; "" while it still meets or when that is not said. */
  const meetings = new Map(Object.entries(closedDays));
  const newestMeetsNextAt = (): string => meetings.get([...meetings.keys()].sort().at(-1) ?? "") ?? "";
  let votesReadAt: string | undefined = now;
  const votesUnknown = (url: string, reason: string, details: Record<string, unknown>): void => {
    trouble(url, reason, { ...details, votesReadAt: before.votesReadAt });
    votesReadAt = before.votesReadAt;
  };
  if (lists.some(({ weekOf, bills }) => bills.some((bill) => !houseVotedOn(bill, weekOf, votes)))) {
    for (const day of recordDays.filter((recordDay) => !(recordDay in closedDays))) {
      const url = `${RECORD_BASE_URL}/${day.replaceAll("-", "")}.xml`;
      try {
        const { status, body } = await get(url);
        // The House did not meet that day, or not yet, or the file is late: the next run asks again.
        if (status === 404) continue;
        if (status !== 200) throw new Error(`HTTP ${status}`);
        const { finished, metBefore, meetsNextAt, votes: votesOfDay } = parseHouseDayXml(body, day);
        for (const [guid, votedAt] of votesOfDay) if (votedAt > (votes[guid] ?? "")) votes[guid] = votedAt;
        meetings.set(day, meetsNextAt);
        if (recordDays.includes(metBefore) && !meetings.has(metBefore)) {
          // Not closed, so the next run sees this again while that record is missing.
          votesUnknown(url, "The House met on a day before that has no record", { metBefore });
        } else if (finished) closedDays[day] = meetsNextAt;
      } catch (error) {
        votesUnknown(url, "The House's votes of the day are not known", { error });
      }
    }
    const meetsNextAt = newestMeetsNextAt();
    if (meetings.size === 0 || (meetsNextAt && meetsNextAt <= easternTime(nowMs))) {
      votesUnknown(RECORD_BASE_URL, "There is no record of a day the House should have met by now", { meetsNextAt });
    }
  }

  const stored: HouseWeeklyList = {
    lastGoodRunAt: isGood ? now : (before.lastGoodRunAt ?? now),
    votesReadAt,
    votes,
    closedDays,
    weeks: lists.map((list) => ({
      ...list,
      showUntil: showHouseWeekUntil(list, { votesReadAt, meetsNextAt: newestMeetsNextAt() }, nowMs),
      bills: list.bills.map(({ voted: _voted, ...bill }) => ({
        ...bill,
        ...(houseVotedOn(bill, list.weekOf, votes) ? { voted: true as const } : {}),
      })),
    })),
  };
  await s3.send(new PutObjectCommand({ ...storedAt(), Body: JSON.stringify(stored), ContentType: "application/json" }));
  // The alarm on this also takes a run that never came for a list that is too old.
  emitEmbeddedMetrics(METRIC_NAMESPACE, [
    { name: "HouseWeeklyListAgeMinutes", value: Math.round((nowMs - Date.parse(stored.lastGoodRunAt)) / 60_000) },
  ]);
  logger.info("House weekly lists read", {
    lastGoodRunAt: stored.lastGoodRunAt,
    votesReadAt,
    weeks: stored.weeks.map(({ weekOf, readAt, showUntil, bills }) => ({
      weekOf,
      readAt,
      showUntil,
      listed: bills.length,
      voted: bills.filter(({ voted }) => voted).length,
    })),
  });
};
