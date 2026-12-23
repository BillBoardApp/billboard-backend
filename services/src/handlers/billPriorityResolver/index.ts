import { type AttributeValue, DynamoDBClient, QueryCommand } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ACTIVE_PRIORITY_STATUS, INACTIVE_PRIORITY_STATUS, type BillPriorityRecord } from "../../models/billPriority";
import type { BillManifestEntry } from "../../models/bill";
import { MANIFEST_DATE_BASIS_ATTRIBUTE, parseDateBasis } from "../../shared/billVersionChange";
import { activeCompanionPairs, BillCompanionDao } from "../../adapters/billCompanionDao";
import { BillPriorityDao } from "../../adapters/billPriorityDao";
import { isNoSuchKeyError } from "../../adapters/billStorage";
import { buildRawBillRootGuidKey } from "../../adapters/rawBillKeys";
import { mapWithConcurrency } from "../../shared/concurrency";
import {
  BEDROCK_METRIC_NAMESPACE,
  createBedrockClient,
  invokeMessages,
  parseEffort,
  requestProfileForModel,
} from "../../shared/bedrockMessages";
import { companionIndex, plainBillGuid, type CompanionIndex } from "../../shared/billCompanions";
import { buildPrioritySortKey, isPriorityRecordActive, parseIsoDate } from "../../shared/billPriority";
import { logger, type LambdaContextLike } from "../../shared/logger";
import { emitEmbeddedMetric, emitEmbeddedMetrics } from "../../shared/metrics";
import { activityOf, calendarDay, daysSince, utcDayOf, type Activity } from "./activity";
import { capTitle, titlesFromRawBill, type BillTitles } from "./billTitles";
import { compareFinds, fetchGdeltArticles, type GdeltAnswer, type GdeltArticle, type HeadlineFinds } from "./gdelt";
import {
  candidateExclusion,
  candidateTypeOf,
  matchHeadlines,
  newestCongressByNumber,
  newestCongressByShortTitle,
  normalizeText,
  type CandidateExclusion,
} from "./headlineMatching";
import {
  buildPriorityPayload,
  buildPriorityRequestBody,
  parseBedrockResponse,
  sanitizePriorityReason,
  type BedrockPriorityDecision,
  type PriorityBillCandidateInput,
  type PriorityHeadlineInput,
} from "./prompts";

const MANIFEST_TABLE_NAME = process.env.MANIFEST_TABLE_NAME!;
const MANIFEST_PRIMARY_KEY = process.env.MANIFEST_PRIMARY_KEY ?? "pk";
const MANIFEST_SORT_KEY = process.env.MANIFEST_SORT_KEY ?? "sk";
const MANIFEST_PK_VALUE = process.env.MANIFEST_PK_VALUE ?? "BILL";

const PRIORITY_TABLE_NAME = process.env.PRIORITY_TABLE_NAME!;
const PRIORITY_TABLE_PARTITION_KEY = process.env.PRIORITY_TABLE_PARTITION_KEY ?? "guid";
const PRIORITY_ACTIVE_INDEX_NAME = process.env.PRIORITY_ACTIVE_INDEX_NAME!;
const PRIORITY_STATUS_ATTRIBUTE = process.env.PRIORITY_STATUS_ATTRIBUTE ?? "status";
const PRIORITY_SORT_KEY_ATTRIBUTE = process.env.PRIORITY_SORT_KEY_ATTRIBUTE ?? "prioritySortKey";
const PRIORITY_ACTIVE_STATUS_VALUE = process.env.PRIORITY_ACTIVE_STATUS_VALUE ?? ACTIVE_PRIORITY_STATUS;

const MODEL_ID = process.env.MODEL_ID!;
// LLM-11: a model this code has no request shape for fails at cold start.
const REQUEST_PROFILE = requestProfileForModel(MODEL_ID);
// Haiku 5.5 only; ranking titles against headlines needs little thinking.
const BEDROCK_EFFORT = parseEffort(process.env.BEDROCK_EFFORT, "low");
const NEWS_FEED_URLS = (process.env.NEWS_FEED_URLS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
// CON-15 (project decision of 2026-12-22): "on" also reads the GDELT Project's search and logs which bills it and today's
// feed each find (gdelt_comparison). The run itself never uses it. Anything but "on", or no query, is off.
const GDELT_QUERY = process.env.GDELT_COMPARISON?.trim() === "on" ? (process.env.GDELT_QUERY?.trim() ?? "") : "";
const BILL_LOOKBACK_DAYS = Number(process.env.BILL_LOOKBACK_DAYS ?? "7");
// REL-51, the activity rule (activity.ts): inside the window a bill is a candidate when Congress acted on it in the last
// PRIORITY_ACTIVE_DAYS, when it passed or became law with its latest action in the last PRIORITY_ENACTED_DAYS, or when a
// headline names it. The defaults are the stack's (infra/lib/config/priority-service-constants.ts), so a deploy of the
// function alone behaves as the stack's.
const PRIORITY_ACTIVE_DAYS = Number(process.env.PRIORITY_ACTIVE_DAYS ?? "10");
const PRIORITY_ENACTED_DAYS = Number(process.env.PRIORITY_ENACTED_DAYS ?? "60");
const ACTIVITY_WINDOWS = { activeDays: PRIORITY_ACTIVE_DAYS, enactedDays: PRIORITY_ENACTED_DAYS };
const MAX_CANDIDATE_BILLS = Number(process.env.MAX_CANDIDATE_BILLS ?? "50");
const MAX_HEADLINES = Number(process.env.MAX_HEADLINES ?? "30");
const MAX_PRIORITY_RESULTS = Number(process.env.MAX_PRIORITY_RESULTS ?? "8");
// Haiku 5.5's thinking counts toward it.
const MAX_OUTPUT_TOKENS = Number(process.env.MAX_OUTPUT_TOKENS ?? "4096");
const HEADLINE_MAX_AGE_HOURS = Number(process.env.HEADLINE_MAX_AGE_HOURS ?? "48");
const DEFAULT_PRIORITY_DURATION_HOURS = Number(process.env.DEFAULT_PRIORITY_DURATION_HOURS ?? "12");
const PRIORITY_MIN_SCORE = Number(process.env.PRIORITY_MIN_SCORE ?? "75");
const PRIORITY_MIN_CONFIDENCE = Number(process.env.PRIORITY_MIN_CONFIDENCE ?? "0.55");
const BEDROCK_MAX_RETRIES = Number(process.env.BEDROCK_MAX_RETRIES ?? "4");
const BEDROCK_BASE_DELAY_MS = Number(process.env.BEDROCK_BASE_DELAY_MS ?? "1000");
const BEDROCK_MAX_DELAY_MS = Number(process.env.BEDROCK_MAX_DELAY_MS ?? "15000");
// One attempt's deadline; an attempt also ends 5 s before the invocation would.
const BEDROCK_CALL_TIMEOUT_MS = Number(process.env.BEDROCK_CALL_TIMEOUT_MS ?? "75000");
// No Bedrock call or retry starts with less than this left in the invocation.
const BEDROCK_MIN_REMAINING_MS = Number(process.env.BEDROCK_MIN_REMAINING_MS ?? "20000");
// REL-51: headline text sent to the model is capped, so a request's size (and cost) has a ceiling.
const HEADLINE_TITLE_MAX_CHARS = 300;

// REL-51: the bill store whose raw bills hold the short and official titles; unset, no titles are read and
// headlines are matched against Billboard's own headline only (as before REL-51).
const BILL_STORE_BUCKET_NAME = process.env.BILL_STORE_BUCKET_NAME?.trim() ?? "";
// Raw bills read per run, most likely first (title lookups); the rest are matched by Billboard's headline only.
const MAX_TITLE_LOOKUPS = Number(process.env.MAX_TITLE_LOOKUPS ?? "200");
const TITLE_LOOKUP_CONCURRENCY = Number(process.env.TITLE_LOOKUP_CONCURRENCY ?? "6");
// No raw bill read starts after this long, and none runs longer than TITLE_READ_TIMEOUT_MS, so the lookups leave the
// Bedrock call its time.
const TITLE_LOOKUP_BUDGET_MS = Number(process.env.TITLE_LOOKUP_BUDGET_MS ?? "15000");
const TITLE_READ_TIMEOUT_MS = Number(process.env.TITLE_READ_TIMEOUT_MS ?? "5000");
// A raw bill holds the bill's full text (billXML) and member votes, and only its titles are read: reading one costs
// about three times its size in memory while it is parsed (the bytes, the string, the parsed copy). Most are under
// 200 KB; a defense authorization or an omnibus runs to megabytes. A body over TITLE_LARGE_BODY_BYTES is read one at a
// time, so six large ones never sit in the 512 MB function at once; one over TITLE_MAX_BODY_BYTES is not read at all
// (titleLookups.tooLarge) and keeps Billboard's headline only.
const TITLE_LARGE_BODY_BYTES = Number(process.env.TITLE_LARGE_BODY_BYTES ?? String(2 * 1024 * 1024));
const TITLE_MAX_BODY_BYTES = Number(process.env.TITLE_MAX_BODY_BYTES ?? String(40 * 1024 * 1024));

const ddb = new DynamoDBClient({});
const s3 = BILL_STORE_BUCKET_NAME ? new S3Client({}) : null;
const bedrock = createBedrockClient();
const priorityDao = new BillPriorityDao(ddb, {
  tableName: PRIORITY_TABLE_NAME,
  partitionKey: PRIORITY_TABLE_PARTITION_KEY,
  activeIndexName: PRIORITY_ACTIVE_INDEX_NAME,
  statusAttribute: PRIORITY_STATUS_ATTRIBUTE,
  prioritySortKeyAttribute: PRIORITY_SORT_KEY_ATTRIBUTE,
  activeStatusValue: PRIORITY_ACTIVE_STATUS_VALUE as BillPriorityRecord["status"],
});

// APPF-23: the companion groups PublishBillsManifest last published (none while they are turned off).
const COMPANION_METRIC_NAMESPACE = "BillBoard/BillsManifest";
const companionDao = MANIFEST_TABLE_NAME?.trim() ? new BillCompanionDao(ddb) : null;

/** A bill of the run's pool (buildCandidatePool). */
type PoolBill = PriorityBillCandidateInput & {
  /**
   * In the pool only through its active BillPriority record: the bill's manifest row has left the window. Without a
   * stored latestActionDate the activity rule counts it `inactive` (activity.ts). Never sent to the model.
   */
  recordOnly?: true;
};

type CandidateBill = PoolBill & {
  heuristicScore: number;
  /** Of explicitHeadlineMatches, the headlines that name the bill by a short title only (for the logs). */
  shortTitleMatches?: number;
  /** How the activity rule sees it (activity.ts). */
  activity: Activity;
};

/**
 * A manifest row as the resolver reads it (loadRecentBills' projection), with the date of Congress's latest action on
 * the bill from the row's dateBasis.
 */
type WindowBill = Pick<
  BillManifestEntry,
  "guid" | "billType" | "congress" | "billNumber" | "title" | "billStatus" | "updatedAt"
> & {
  /** YYYY-MM-DD; absent when the row has no dateBasis, or one without a dated action. */
  latestActionDate?: string;
};

/**
 * What a run matches headlines with: the headlines, and the pool's newest Congress of each bill number and of each
 * short-title phrase (REL-46). Before the titles are read no bill has short titles, so the second map is empty.
 */
type MatchContext = {
  headlines: ParsedHeadline[];
  newestCongress: ReadonlyMap<string, number>;
  newestShortTitleCongress: ReadonlyMap<string, number>;
  now: Date;
};

/** The pool by the activity rule, for priority_candidates (REL-51). */
type ActivityCounts = {
  /** Candidates acted on in the last PRIORITY_ACTIVE_DAYS. */
  active: number;
  /** Candidates that passed or became law, with their latest action in the last PRIORITY_ENACTED_DAYS. */
  passed: number;
  /** Candidates without a latest action date (eligible, as before the rule). */
  unknown: number;
  /** Bills left out by the rule (excluded.inactive). */
  inactiveExcluded: number;
  /** Bills the rule would leave out, kept because a headline names them. */
  inactiveNamed: number;
};

type ParsedHeadline = PriorityHeadlineInput & {
  normalizedTitle: string;
  sourceKey: string;
};

type InvocationContext = LambdaContextLike & { getRemainingTimeInMillis?: () => number };

/** Why a run had no answer it could use; logged as priority_no_answer. */
type NoAnswerReason = "refusal" | "max_tokens" | "incomplete" | "empty" | "unparseable";

type ModelAnswer =
  | { answered: true; decisions: BedrockPriorityDecision[] }
  | { answered: false; reason: NoAnswerReason };

const VALID_STATUSES: ReadonlySet<string> = new Set(["New", "Updated", "Passed", "Failed", "Finalized"]);

const toWindowBill = (item: Record<string, AttributeValue> | undefined): WindowBill | null => {
  if (!item) {
    return null;
  }

  const guid = item.guid?.S ?? "";
  const billType = item.billType?.S ?? "";
  if (!guid || !billType) {
    return null;
  }

  const billStatus = item.billStatus?.S ?? undefined;
  // REL-51: field 3 of the row's dateBasis (shared/billVersionChange.ts), which no re-date of the row moves.
  const latestActionDate = calendarDay(parseDateBasis(item[MANIFEST_DATE_BASIS_ATTRIBUTE]?.S)?.latestActionDate);

  return {
    guid,
    billType,
    congress: item.congress?.S ?? "",
    billNumber: item.billNumber?.S ?? "",
    updatedAt: item.updatedAt?.S ?? "",
    title: item.title?.S ?? "",
    ...(billStatus && VALID_STATUSES.has(billStatus) ? { billStatus: billStatus as WindowBill["billStatus"] } : {}),
    ...(latestActionDate ? { latestActionDate } : {}),
  };
};

const xmlEntityMap: Record<string, string> = {
  "&amp;": "&",
  "&apos;": "'",
  "&gt;": ">",
  "&lt;": "<",
  "&quot;": '"',
};

const decodeXml = (value: string): string =>
  value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(amp|apos|gt|lt|quot);/g, (match) => xmlEntityMap[match] ?? match)
    .replace(/\s+/g, " ")
    .trim();

const sourceKey = (value: string): string => normalizeText(value).replace(/\s+/g, "_");

const headlineKey = (headline: ParsedHeadline): string => `${headline.normalizedTitle}||${headline.sourceKey}`;

/** Overlapping headlines past this many add nothing to the heuristic. */
const MAX_SCORED_OVERLAPS = 4;

/**
 * The order of the pool, which decides whose titles are read and which candidates are cut at MAX_CANDIDATE_BILLS (the
 * model gets them sorted by guid, LLM-08). REL-51, the activity rule: 400 for a bill already in the news while it is
 * still a candidate (active, passed, unknown or named), 180 for each headline that names it, 50 for each headline that
 * shares words with one of its titles (at most 4), and 4 for each day its latest action is inside the last
 * PRIORITY_ACTIVE_DAYS (at most 40, for an action today). So one overlap outranks any recency, and recency is
 * Congress's: a row Billboard re-dated an hour ago gains nothing. Without a latest action date, the day of the row's
 * updatedAt stands in for it.
 */
const heuristicScoreOf = (candidate: PoolBill & { activity: Activity }, now: Date): number => {
  const explicit = candidate.explicitHeadlineMatches ?? 0;
  const days = daysSince(candidate.latestActionDate ?? utcDayOf(candidate.updatedAt), now);
  const recencyDays = days === null ? 0 : Math.max(0, PRIORITY_ACTIVE_DAYS - days);
  const stillCandidate = candidate.activity !== "inactive" || explicit > 0;
  return (
    (candidate.alreadyPriority === true && stillCandidate ? 400 : 0) +
    explicit * 180 +
    Math.min(candidate.headlineOverlapCount ?? 0, MAX_SCORED_OVERLAPS) * 50 +
    recencyDays * 4
  );
};

const scoreCandidate = (candidate: PoolBill, context: MatchContext): CandidateBill => {
  const { explicitHeadlineMatches, shortTitleMatches, headlineOverlapCount } = matchHeadlines(
    candidate,
    context.headlines,
    context.newestCongress,
    context.newestShortTitleCongress,
  );
  const scored = {
    ...candidate,
    explicitHeadlineMatches,
    headlineOverlapCount,
    activity: activityOf(candidate, context.now, ACTIVITY_WINDOWS),
  };
  return { ...scored, shortTitleMatches, heuristicScore: heuristicScoreOf(scored, context.now) };
};

/** Later first, by latestActionDate (YYYY-MM-DD, so as strings), a bill without one last. */
const byLatestActionDesc = (left: PriorityBillCandidateInput, right: PriorityBillCandidateInput): number => {
  const leftDay = left.latestActionDate ?? "";
  const rightDay = right.latestActionDate ?? "";
  return leftDay === rightDay ? 0 : leftDay < rightDay ? 1 : -1;
};

/** Newer first, by updatedAt (Billboard's write time), a bill without one last. */
const byUpdatedAtDesc = (left: PriorityBillCandidateInput, right: PriorityBillCandidateInput): number =>
  (parseIsoDate(right.updatedAt)?.getTime() ?? 0) - (parseIsoDate(left.updatedAt)?.getTime() ?? 0);

// ─── Companion groups (APPF-23) ───────────────────────────────────────────────

/** The published companion groups; empty when they are off, not configured or cannot be read. */
const loadCompanionIndex = async (): Promise<CompanionIndex> => {
  if (!companionDao) return new Map();
  try {
    return companionIndex(activeCompanionPairs(await companionDao.getCurrentGroups()));
  } catch (error) {
    logger.warn("Priority resolver could not read the companion groups; ranking every bill on its own", { error });
    emitEmbeddedMetric(COMPANION_METRIC_NAMESPACE, "CompanionGroupsReadFailed", 1);
    return new Map();
  }
};

/**
 * The guid of the group's primary for a grouped bill, else the plain guid (a suffixed guid counts as its plain guid;
 * a guid naming no bill stays as it is).
 */
const companionGroupKey = (guid: string, index: CompanionIndex): string => {
  const plain = plainBillGuid(guid);
  return (plain ? (index.get(plain)?.primaryGuid ?? plain) : undefined) ?? guid;
};

const isNewerCompanionCandidate = (candidate: CandidateBill, than: CandidateBill, primaryGuid: string): boolean => {
  const byAction = byLatestActionDesc(candidate, than);
  if (byAction !== 0) return byAction < 0;
  const byUpdated = byUpdatedAtDesc(candidate, than);
  if (byUpdated !== 0) return byUpdated < 0;
  return plainBillGuid(candidate.guid) === primaryGuid && plainBillGuid(than.guid) !== primaryGuid;
};

/**
 * One candidate per companion group, so a pair never takes two of the model's slots. The member with
 * the latest action in Congress (REL-51), then the newest updatedAt, stands for the group (a tie goes
 * to the primary) and carries the group's strongest signals: already a priority if any member is, and
 * the most headline matches of any member (a headline may name either number). Ungrouped candidates
 * are unchanged.
 */
const collapseCompanionCandidates = (
  candidates: CandidateBill[],
  index: CompanionIndex,
  now: Date,
): CandidateBill[] => {
  if (index.size === 0) return candidates;

  const byGroup = new Map<string, CandidateBill[]>();
  for (const candidate of candidates) {
    const key = companionGroupKey(candidate.guid, index);
    const members = byGroup.get(key);
    if (members) members.push(candidate);
    else byGroup.set(key, [candidate]);
  }

  return Array.from(byGroup.entries()).map(([primaryGuid, members]) => {
    if (members.length === 1) return members[0];
    const kept = members.reduce((best, member) =>
      isNewerCompanionCandidate(member, best, primaryGuid) ? member : best,
    );
    const merged: CandidateBill = {
      ...kept,
      alreadyPriority: members.some((member) => member.alreadyPriority === true),
      explicitHeadlineMatches: Math.max(...members.map((member) => member.explicitHeadlineMatches ?? 0)),
      headlineOverlapCount: Math.max(...members.map((member) => member.headlineOverlapCount ?? 0)),
      shortTitleMatches: Math.max(...members.map((member) => member.shortTitleMatches ?? 0)),
    };
    logger.info("Collapsed companion bills into one priority candidate", {
      kept: kept.guid,
      dropped: members.filter((member) => member !== kept).map((member) => member.guid),
    });
    return { ...merged, heuristicScore: heuristicScoreOf(merged, now) };
  });
};

const toCandidateFromManifest = (entry: WindowBill): PriorityBillCandidateInput | null => {
  if (!entry.guid || !entry.title || !candidateTypeOf(entry.billType)) {
    return null;
  }

  return {
    // A bill is ranked and stored under its plain guid: a suffixed manifest row (REL-41) is the same bill.
    guid: plainBillGuid(entry.guid) ?? entry.guid,
    congress: entry.congress,
    billType: entry.billType,
    billNumber: entry.billNumber,
    title: entry.title,
    billStatus: entry.billStatus,
    updatedAt: entry.updatedAt,
    ...(entry.latestActionDate ? { latestActionDate: entry.latestActionDate } : {}),
    // The active records say which bills are in the news (buildCandidatePool); the row's isPriority is not stored.
    alreadyPriority: false,
  };
};

const toCandidateFromPriorityRecord = (record: BillPriorityRecord): PriorityBillCandidateInput | null => {
  if (!record.guid || !record.title || !record.billType || !candidateTypeOf(record.billType)) {
    return null;
  }

  // REL-51: the latest action when the bill was picked. A record written before the activity rule has none; while its
  // row is outside the window (buildCandidatePool marks it recordOnly), its bill counts as inactive (activity.ts).
  const latestActionDate = calendarDay(record.latestActionDate);
  return {
    guid: plainBillGuid(record.guid) ?? record.guid,
    congress: record.congress,
    billType: record.billType,
    billNumber: record.billNumber,
    title: record.title,
    billStatus: record.billStatus,
    updatedAt: record.updatedAt,
    ...(latestActionDate ? { latestActionDate } : {}),
    alreadyPriority: record.isPriority === true,
  };
};

const fetchFeedText = async (url: string): Promise<string> => {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "user-agent": "BillBoardPriorityResolver/1.0",
      accept: "application/rss+xml, application/atom+xml, text/xml, application/xml",
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    throw new Error(`Feed request failed (${response.status}) for ${url}`);
  }

  return await response.text();
};

const parseFeedItems = (xml: string): ParsedHeadline[] => {
  const headlines: ParsedHeadline[] = [];

  const itemBlocks = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  for (const block of itemBlocks) {
    const title = capTitle(decodeXml(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? ""), HEADLINE_TITLE_MAX_CHARS);
    const link = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? "");
    const source =
      decodeXml(block.match(/<source(?:\s+[^>]*)?>([\s\S]*?)<\/source>/i)?.[1] ?? "") ||
      decodeXml(block.match(/<dc:creator>([\s\S]*?)<\/dc:creator>/i)?.[1] ?? "");
    const publishedAt =
      decodeXml(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? "") ||
      decodeXml(block.match(/<updated>([\s\S]*?)<\/updated>/i)?.[1] ?? "");

    if (!title || !link) {
      continue;
    }

    const normalizedTitle = normalizeText(title);
    if (!normalizedTitle) {
      continue;
    }

    headlines.push({
      title,
      source: source || "Unknown",
      publishedAt: publishedAt || undefined,
      normalizedTitle,
      sourceKey: sourceKey(source || "Unknown"),
    });
  }

  const entryBlocks = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const block of entryBlocks) {
    const title = capTitle(
      decodeXml(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ""),
      HEADLINE_TITLE_MAX_CHARS,
    );
    const link =
      decodeXml(block.match(/<link[^>]*href="([^"]+)"[^>]*\/?>/i)?.[1] ?? "") ||
      decodeXml(block.match(/<id>([\s\S]*?)<\/id>/i)?.[1] ?? "");
    const source =
      decodeXml(block.match(/<source[^>]*>[\s\S]*?<title[^>]*>([\s\S]*?)<\/title>[\s\S]*?<\/source>/i)?.[1] ?? "") ||
      decodeXml(block.match(/<author[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i)?.[1] ?? "");
    const publishedAt =
      decodeXml(block.match(/<updated>([\s\S]*?)<\/updated>/i)?.[1] ?? "") ||
      decodeXml(block.match(/<published>([\s\S]*?)<\/published>/i)?.[1] ?? "");

    if (!title || !link) {
      continue;
    }

    const normalizedTitle = normalizeText(title);
    if (!normalizedTitle) {
      continue;
    }

    headlines.push({
      title,
      source: source || "Unknown",
      publishedAt: publishedAt || undefined,
      normalizedTitle,
      sourceKey: sourceKey(source || "Unknown"),
    });
  }

  return headlines;
};

const loadHeadlines = async (): Promise<ParsedHeadline[]> => {
  if (NEWS_FEED_URLS.length === 0) {
    return [];
  }

  const results = await Promise.allSettled(NEWS_FEED_URLS.map(async (url) => parseFeedItems(await fetchFeedText(url))));

  return newestHeadlines(
    results.flatMap((result) => {
      if (result.status === "fulfilled") return result.value;
      console.warn("Failed to load priority news feed", result.reason);
      return [];
    }),
  );
};

/** The headlines a run uses: each once, of the last HEADLINE_MAX_AGE_HOURS, the newest MAX_HEADLINES of them. */
const newestHeadlines = (headlines: ParsedHeadline[]): ParsedHeadline[] => {
  const deduped = new Map<string, ParsedHeadline>();
  const maxAgeMs = HEADLINE_MAX_AGE_HOURS * 60 * 60 * 1000;
  const now = Date.now();

  for (const headline of headlines) {
    const publishedAt = parseIsoDate(headline.publishedAt);
    if (publishedAt && now - publishedAt.getTime() > maxAgeMs) {
      continue;
    }

    const key = headlineKey(headline);
    if (!deduped.has(key)) {
      deduped.set(key, headline);
    }
  }

  return Array.from(deduped.values())
    .sort((left, right) => {
      const leftDate = parseIsoDate(left.publishedAt)?.getTime() ?? 0;
      const rightDate = parseIsoDate(right.publishedAt)?.getTime() ?? 0;
      return rightDate - leftDate;
    })
    .slice(0, MAX_HEADLINES);
};

/**
 * The window: the manifest rows Billboard wrote in the last BILL_LOOKBACK_DAYS (what the apps' windowed fetch
 * delivers), of the candidate types. Only the attributes the resolver uses are read, so a window a backfill or the
 * poller's catch-up floods with re-dated rows costs fewer bytes to parse.
 */
const loadRecentBills = async (): Promise<WindowBill[]> => {
  const bills: WindowBill[] = [];
  const updatedAfterDate = new Date(Date.now() - BILL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  let startKey: Record<string, AttributeValue> | undefined;

  do {
    const response = await ddb.send(
      new QueryCommand({
        TableName: MANIFEST_TABLE_NAME,
        KeyConditionExpression: "#pk = :pk AND #sk > :updatedAfter",
        ProjectionExpression: "#guid, #billType, #congress, #billNumber, #title, #billStatus, #updatedAt, #dateBasis",
        ExpressionAttributeNames: {
          "#pk": MANIFEST_PRIMARY_KEY,
          "#sk": MANIFEST_SORT_KEY,
          "#guid": "guid",
          "#billType": "billType",
          "#congress": "congress",
          "#billNumber": "billNumber",
          "#title": "title",
          "#billStatus": "billStatus",
          "#updatedAt": "updatedAt",
          "#dateBasis": MANIFEST_DATE_BASIS_ATTRIBUTE,
        },
        ExpressionAttributeValues: {
          ":pk": { S: MANIFEST_PK_VALUE },
          ":updatedAfter": { S: updatedAfterDate },
        },
        ExclusiveStartKey: startKey,
      }),
    );

    for (const item of response.Items ?? []) {
      const entry = toWindowBill(item);
      if (entry && candidateTypeOf(entry.billType)) {
        bills.push(entry);
      }
    }

    startKey = response.LastEvaluatedKey;
  } while (startKey);

  return bills;
};

/**
 * The bills the run may rank: the window's manifest rows and the records still active, one per plain guid (a record
 * whose bill is in the window marks that bill already a priority). Only candidate types (headlineMatching.ts) get
 * here; whether an H.Res. impeaches, censures or expels, and whether a resolution is ceremonial by its official
 * title, is decided once the titles are read (excludeCandidates).
 */
const buildCandidatePool = (recentBills: WindowBill[], activePriorityRecords: BillPriorityRecord[]): PoolBill[] => {
  const byGuid = new Map<string, PoolBill>();

  for (const entry of recentBills) {
    const candidate = toCandidateFromManifest(entry);
    if (candidate) {
      byGuid.set(candidate.guid, candidate);
    }
  }

  for (const record of activePriorityRecords) {
    const candidate = toCandidateFromPriorityRecord(record);
    if (!candidate) {
      continue;
    }

    const existing = byGuid.get(candidate.guid);
    if (existing) {
      byGuid.set(candidate.guid, {
        ...existing,
        alreadyPriority: true,
        congress: existing.congress ?? candidate.congress,
        billType: existing.billType || candidate.billType,
        billNumber: existing.billNumber ?? candidate.billNumber,
        title: existing.title || candidate.title,
        billStatus: existing.billStatus ?? candidate.billStatus,
        updatedAt: existing.updatedAt ?? candidate.updatedAt,
        ...((existing.latestActionDate ?? candidate.latestActionDate)
          ? { latestActionDate: existing.latestActionDate ?? candidate.latestActionDate }
          : {}),
      });
    } else {
      byGuid.set(candidate.guid, { ...candidate, recordOnly: true });
    }
  }

  return Array.from(byGuid.values());
};

/** By the heuristic, then the latest action, then Billboard's write time, then guid. */
const byHeuristicThenNewest = (left: CandidateBill, right: CandidateBill): number =>
  right.heuristicScore - left.heuristicScore ||
  byLatestActionDesc(left, right) ||
  byUpdatedAtDesc(left, right) ||
  left.guid.localeCompare(right.guid);

// ─── Titles (REL-51) ─────────────────────────────────────────────────────────

/** What the title lookups of one run did, for priority_candidates. */
type TitleLookupStats = {
  /** Raw bills read with at least one title. */
  found: number;
  /** Raw bills read without a title, or not found. */
  missing: number;
  /** Reads that failed or timed out (the bill is matched by Billboard's headline only). */
  failed: number;
  /** Bills not read: past MAX_TITLE_LOOKUPS or TITLE_LOOKUP_BUDGET_MS, or no bill store configured. */
  skipped: number;
  /** Raw bills over TITLE_MAX_BODY_BYTES, not read (an INFO line names the guid and size). */
  tooLarge: number;
};

/** A lock that lets one caller through at a time: `await acquire()` resolves to the function that releases it. */
const oneAtATime = (): (() => Promise<() => void>) => {
  let tail: Promise<void> = Promise.resolve();
  return () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const acquired = tail.then(() => release);
    tail = tail.then(() => released);
    return acquired;
  };
};

/** What reading one raw bill gave. */
type RawBillRead =
  | { outcome: "read"; titles: BillTitles | null }
  | { outcome: "tooLarge"; bytes: number }
  | { outcome: "skipped" };

/** Lets a stream go without reading it; an unread body would hold its connection. */
const discardBody = (body: unknown): void => {
  (body as { destroy?: () => void } | undefined)?.destroy?.();
};

/**
 * One raw bill's titles (null when the raw bill does not exist). Throws on a failed read, or one that takes longer
 * than TITLE_READ_TIMEOUT_MS. A body over TITLE_LARGE_BODY_BYTES waits for `largeBodies` (its clock stops while it
 * waits) and is not read when the lookups' deadline has passed by then; one over TITLE_MAX_BODY_BYTES is not read.
 */
const readRawBillTitles = async (
  guid: string,
  largeBodies: () => Promise<() => void>,
  deadline: number,
): Promise<RawBillRead> => {
  const controller = new AbortController();
  const startClock = () => setTimeout(() => controller.abort(), TITLE_READ_TIMEOUT_MS);
  let clock = startClock();
  let release: (() => void) | undefined;
  try {
    const response = await s3!.send(
      new GetObjectCommand({ Bucket: BILL_STORE_BUCKET_NAME, Key: buildRawBillRootGuidKey(guid) }),
      { abortSignal: controller.signal },
    );
    const bytes = response.ContentLength ?? 0;
    if (bytes > TITLE_MAX_BODY_BYTES) {
      discardBody(response.Body);
      return { outcome: "tooLarge", bytes };
    }
    if (bytes > TITLE_LARGE_BODY_BYTES) {
      clearTimeout(clock);
      release = await largeBodies();
      if (Date.now() >= deadline) {
        discardBody(response.Body);
        return { outcome: "skipped" };
      }
      clock = startClock();
    }
    const body = await response.Body?.transformToString();
    return { outcome: "read", titles: body ? titlesFromRawBill(JSON.parse(body)) : null };
  } catch (error) {
    if (isNoSuchKeyError(error)) return { outcome: "read", titles: null };
    throw error;
  } finally {
    clearTimeout(clock);
    release?.();
  }
};

/**
 * The tier of a bill's title read, scored before any title is read (so explicit means named by number): 0 for a bill
 * already in the news or named, 1 for one the activity rule keeps (active, passed or unknown), 2 for one it would
 * leave out, read last only so that a headline naming it by a short title can still keep it.
 */
const titleReadTier = (candidate: CandidateBill): number => {
  if (candidate.alreadyPriority === true || (candidate.explicitHeadlineMatches ?? 0) > 0) return 0;
  return candidate.activity === "inactive" ? 2 : 1;
};

/**
 * Reads the short and official titles of the pool's bills from their raw bills, most likely first: by tier
 * (titleReadTier), then by the heuristic without titles (an inactive bill's is its overlaps with Billboard's headline),
 * then the latest action. At most MAX_TITLE_LOOKUPS of them, TITLE_LOOKUP_CONCURRENCY at a time (a large one alone),
 * starting none after TITLE_LOOKUP_BUDGET_MS. So every bill the activity rule keeps is read before any it would leave
 * out, however many re-dated rows a backfill or the poller's catch-up puts in the window. A bill whose raw bill cannot
 * be read keeps Billboard's headline only: a lookup never fails the run. Titles in `alreadyRead` are not read again.
 */
const lookUpTitles = async (
  pool: PoolBill[],
  context: MatchContext,
  alreadyRead: ReadonlyMap<string, BillTitles> = new Map(),
): Promise<{ titlesByGuid: Map<string, BillTitles>; stats: TitleLookupStats }> => {
  const titlesByGuid = new Map<string, BillTitles>();
  const stats: TitleLookupStats = { found: 0, missing: 0, failed: 0, skipped: 0, tooLarge: 0 };
  if (!s3) {
    stats.skipped = pool.length;
    return { titlesByGuid, stats };
  }

  const ordered = pool
    .map((candidate) => scoreCandidate(candidate, context))
    .sort((left, right) => titleReadTier(left) - titleReadTier(right) || byHeuristicThenNewest(left, right));
  const toRead = ordered.slice(0, Math.max(0, MAX_TITLE_LOOKUPS));
  stats.skipped = ordered.length - toRead.length;
  const deadline = Date.now() + TITLE_LOOKUP_BUDGET_MS;
  const largeBodies = oneAtATime();

  await mapWithConcurrency(toRead, Math.max(1, TITLE_LOOKUP_CONCURRENCY), async (candidate) => {
    const known = alreadyRead.get(candidate.guid);
    if (known) {
      titlesByGuid.set(candidate.guid, known);
      stats.found += 1;
      return;
    }
    if (Date.now() >= deadline) {
      stats.skipped += 1;
      return;
    }
    try {
      const read = await readRawBillTitles(candidate.guid, largeBodies, deadline);
      if (read.outcome === "skipped") {
        stats.skipped += 1;
      } else if (read.outcome === "tooLarge") {
        stats.tooLarge += 1;
        logger.info("Priority resolver did not read a raw bill too large for it; matching it by its headline only", {
          guid: candidate.guid,
          bytes: read.bytes,
        });
      } else if (read.titles && (read.titles.shortTitles.length > 0 || read.titles.officialTitle)) {
        titlesByGuid.set(candidate.guid, read.titles);
        stats.found += 1;
      } else {
        stats.missing += 1;
      }
    } catch (error) {
      stats.failed += 1;
      logger.warn("Priority resolver could not read a raw bill's titles; matching it by its headline only", {
        guid: candidate.guid,
        error,
      });
    }
  });

  return { titlesByGuid, stats };
};

/** The bill with the titles read from its raw bill, if any. */
const withTitlesOf = (candidate: PoolBill, titlesByGuid: Map<string, BillTitles>): PoolBill => {
  const titles = titlesByGuid.get(candidate.guid);
  return titles
    ? {
        ...candidate,
        ...(titles.shortTitles.length > 0 ? { shortTitles: titles.shortTitles } : {}),
        ...(titles.officialTitle ? { officialTitle: titles.officialTitle } : {}),
      }
    : candidate;
};

/** The pool with the titles some headlines had read first, and what to match those headlines with. */
type TitledPool = {
  titledPool: PoolBill[];
  matching: MatchContext;
  titlesByGuid: ReadonlyMap<string, BillTitles>;
  titleLookups: TitleLookupStats;
};

/** Reads the pool's titles for the headlines of `context` (lookUpTitles). Titles in `alreadyRead` are not read again. */
const withTitlesFor = async (
  pool: PoolBill[],
  context: Omit<MatchContext, "newestShortTitleCongress">,
  alreadyRead?: ReadonlyMap<string, BillTitles>,
): Promise<TitledPool> => {
  const { titlesByGuid, stats } = await lookUpTitles(
    pool,
    { ...context, newestShortTitleCongress: new Map() },
    alreadyRead,
  );
  const titledPool = pool.map((candidate) => withTitlesOf(candidate, titlesByGuid));
  // REL-46: the newest Congress of each short title, from every bill whose titles were read, so a 119th bill whose short
  // title the 120th reuses takes no headline (and no guaranteed place) from the 120th's.
  const matching = { ...context, newestShortTitleCongress: newestCongressByShortTitle(titledPool) };
  return { titledPool, matching, titlesByGuid, titleLookups: stats };
};

/**
 * The pool (with its titles), less the bills that are not candidates: first by type and title (headlineMatching.ts
 * candidateExclusion: a ceremonial resolution, an H.Res. that does not impeach, censure or expel, or an H.Res. whose
 * official title was not read), then by the activity rule (activity.ts): a bill Congress has not acted on lately
 * (`inactive`) unless a headline names it. Counts what it left out by reason, and what it kept by activity.
 *
 * An H.Res. whose official title is unknown and that the rule leaves out counts as `inactive`, not `noOfficialTitle`:
 * its title is read last (titleReadTier), so in a full window it is often not read at all, and `noOfficialTitle` keeps
 * meaning an H.Res. the rule would keep whose title could not be read.
 */
const excludeCandidates = (
  pool: PoolBill[],
  context: MatchContext,
): {
  eligible: PoolBill[];
  excluded: Record<CandidateExclusion, number>;
  activity: ActivityCounts;
} => {
  const excluded: Record<CandidateExclusion, number> = {
    type: 0,
    ceremonial: 0,
    resolution: 0,
    noOfficialTitle: 0,
    inactive: 0,
  };
  const activity: ActivityCounts = { active: 0, passed: 0, unknown: 0, inactiveExcluded: 0, inactiveNamed: 0 };
  const eligible: PoolBill[] = [];
  for (const candidate of pool) {
    const exclusion = candidateExclusion(candidate);
    if (exclusion && exclusion !== "noOfficialTitle") {
      excluded[exclusion] += 1;
      continue;
    }
    const state = activityOf(candidate, context.now, ACTIVITY_WINDOWS);
    const named =
      state === "inactive" &&
      matchHeadlines(candidate, context.headlines, context.newestCongress, context.newestShortTitleCongress)
        .explicitHeadlineMatches > 0;
    if (state === "inactive" && !named) {
      excluded.inactive += 1;
      activity.inactiveExcluded += 1;
      continue;
    }
    if (exclusion) {
      excluded[exclusion] += 1;
      continue;
    }
    if (state === "inactive") activity.inactiveNamed += 1;
    else activity[state] += 1;
    eligible.push(candidate);
  }
  return { eligible, excluded, activity };
};

/**
 * At most MAX_CANDIDATE_BILLS candidates for the model, one per companion group: every bill already a priority or
 * named by a headline (by number or short title), then the best of the rest by the heuristic, then the latest action.
 * Every bill here is one the activity rule keeps or a headline names (excludeCandidates), so a bill already in the
 * news keeps its guaranteed place only while it is still a candidate.
 */
const selectCandidates = (
  eligible: PoolBill[],
  context: MatchContext,
  companions: CompanionIndex = new Map(),
): CandidateBill[] => {
  const scored = collapseCompanionCandidates(
    eligible.map((candidate) => scoreCandidate(candidate, context)),
    companions,
    context.now,
  ).sort(byHeuristicThenNewest);

  const guaranteed = scored.filter(
    (candidate) => candidate.alreadyPriority === true || (candidate.explicitHeadlineMatches ?? 0) > 0,
  );
  const guaranteedIds = new Set(guaranteed.map((candidate) => candidate.guid));

  const selected: CandidateBill[] = [...guaranteed];
  for (const candidate of scored) {
    if (selected.length >= MAX_CANDIDATE_BILLS) {
      break;
    }
    if (guaranteedIds.has(candidate.guid)) {
      continue;
    }
    selected.push(candidate);
  }

  return selected.slice(0, MAX_CANDIDATE_BILLS);
};

/**
 * One line per run that has headlines (INFO, before the model is asked): how the candidates were found. Numbers only;
 * the titles the model was shown are in priority_request.
 */
const logCandidates = (fields: {
  windowBills: number;
  pool: number;
  titleLookups: TitleLookupStats;
  excluded: Record<CandidateExclusion, number>;
  activity: ActivityCounts;
  candidates: CandidateBill[];
  now: Date;
}): void => {
  const { candidates, now, ...rest } = fields;
  logger.info("priority_candidates", {
    event: "priority_candidates",
    ...rest,
    candidatesSent: candidates.length,
    // REL-51: how old the latest actions of the bills sent are, by the rule's own windows (so the buckets follow a
    // raised PRIORITY_ACTIVE_DAYS), so a stale bill that got through (older, without a headline naming it) or a
    // backfill batch reaching In the news shows at a glance.
    activeDays: PRIORITY_ACTIVE_DAYS,
    enactedDays: PRIORITY_ENACTED_DAYS,
    sentLatestActionAge: candidates.reduce(
      (counts, candidate) => {
        const days = daysSince(candidate.latestActionDate, now);
        const bucket =
          days === null
            ? "unknown"
            : days <= PRIORITY_ACTIVE_DAYS
              ? "withinActiveDays"
              : days <= PRIORITY_ENACTED_DAYS
                ? "withinEnactedDays"
                : "older";
        counts[bucket] += 1;
        return counts;
      },
      { withinActiveDays: 0, withinEnactedDays: 0, older: 0, unknown: 0 },
    ),
    // By type, so joint resolutions and impeachment, censure or expulsion resolutions show up.
    candidateTypes: candidates.reduce<Record<string, number>>((counts, candidate) => {
      const type = candidateTypeOf(candidate.billType) ?? "other";
      counts[type] = (counts[type] ?? 0) + 1;
      return counts;
    }, {}),
    withShortTitle: candidates.filter((candidate) => (candidate.shortTitles?.length ?? 0) > 0).length,
    withOfficialTitle: candidates.filter((candidate) => Boolean(candidate.officialTitle)).length,
    namedByNumber: candidates.filter(
      (candidate) => (candidate.explicitHeadlineMatches ?? 0) > (candidate.shortTitleMatches ?? 0),
    ).length,
    namedByShortTitle: candidates.filter((candidate) => (candidate.shortTitleMatches ?? 0) > 0).length,
    overlapping: candidates.filter((candidate) => (candidate.headlineOverlapCount ?? 0) > 0).length,
  });
};

/**
 * Asks the model which candidates are priority bills (LLM-11). An answer the run cannot use (a refusal, an
 * answer cut at max_tokens or otherwise incomplete, no text, or text that does not parse) is not an
 * error: it is logged as priority_no_answer and counted as PriorityResolverNoAnswer, and the run carries
 * the active records over. Throwing would only repeat it, since Lambda retries the run twice with the
 * same headlines, and would trip the Errors alarm and a CodeDeploy rollback on one bad hour. A call with
 * no answer at all (a rejected request, or throttles or timeouts past their retries) still throws.
 */
const askModel = async (
  headlines: ParsedHeadline[],
  candidates: CandidateBill[],
  now: Date,
  remainingMs: (() => number) | undefined,
): Promise<ModelAnswer> => {
  // Public headlines and bill titles only: what the model was shown, so a run can be replayed on another model.
  logger.info("priority_request", {
    event: "priority_request",
    now: now.toISOString(),
    maxResults: MAX_PRIORITY_RESULTS,
    payload: buildPriorityPayload({ headlines, candidates, maxResults: MAX_PRIORITY_RESULTS }),
  });

  const call = await invokeMessages({
    client: bedrock,
    modelId: MODEL_ID,
    caller: "BillPriorityResolver",
    kind: "priority",
    body: buildPriorityRequestBody(headlines, candidates, {
      profile: REQUEST_PROFILE,
      maxTokens: MAX_OUTPUT_TOKENS,
      effort: BEDROCK_EFFORT,
      now,
      maxResults: MAX_PRIORITY_RESULTS,
    }),
    remainingMs,
    callTimeoutMs: BEDROCK_CALL_TIMEOUT_MS,
    minRemainingMs: BEDROCK_MIN_REMAINING_MS,
    maxThrottleRetries: BEDROCK_MAX_RETRIES,
    baseDelayMs: BEDROCK_BASE_DELAY_MS,
    maxDelayMs: BEDROCK_MAX_DELAY_MS,
  });
  // REL-51: the input tokens of the answered attempt, the bulk of the resolver's Bedrock cost (18 calls a day), so the
  // cost of the titles the model now reads can be watched without Logs Insights (bedrock_call has input_tokens too).
  if (call.usage.input !== null) {
    emitEmbeddedMetric(BEDROCK_METRIC_NAMESPACE, "PriorityInputTokens", call.usage.input);
  }

  const hasText = call.text.trim().length > 0;
  const parsed = call.outcome === "ok" && hasText ? parseBedrockResponse(call.text) : null;
  if (parsed) {
    return { answered: true, decisions: parsed.bills };
  }

  // A refusal's text is always empty, and a cut answer is not used even when part of it would parse.
  const reason: NoAnswerReason = call.outcome !== "ok" ? call.outcome : hasText ? "unparseable" : "empty";
  logger.warn("priority_no_answer", {
    event: "priority_no_answer",
    reason,
    stop_reason: call.stopReason,
    refusalCategory: call.refusalCategory,
    output_tokens: call.usage.output,
    ...(reason === "unparseable" ? { preview: call.text.slice(0, 300) } : {}),
  });
  emitEmbeddedMetric(BEDROCK_METRIC_NAMESPACE, "PriorityResolverNoAnswer", 1, { properties: { reason } });
  return { answered: false, reason };
};

/** The returned bills priority_answer lists, at most (the model is asked for at most MAX_PRIORITY_RESULTS). */
const LOGGED_RETURNED_MAX = 20;

/** The largest of the values, or null when there are none. */
const highest = (values: number[]): number | null => (values.length > 0 ? Math.max(...values) : null);

/**
 * Logs what the model decided in one answer it could use (priority_answer) and counts it, so a quiet hour
 * (the model found nothing newsworthy) can be told from a broken one without replaying the call on Bedrock.
 * Numbers and guids only: no titles, headlines or reasons, which priority_request already holds.
 *
 * - candidatesSent: the candidates the model was shown.
 * - billsReturned: the bills in its answer that parsed (an entry without a guid, reason, score or
 *   confidence is dropped by parseBedrockResponse first). answerEmpty is billsReturned 0.
 * - billsPassing: the returned bills the run would activate if it had room for them: isPriority, a score of
 *   at least minScore, a confidence of at least minConfidence and a guid it sent. billsActivated is the
 *   same capped at MAX_PRIORITY_RESULTS, in rank order in activatedGuids.
 * - topScore, topConfidence: the highest of each over all the returned bills, passing or not, so a model that
 *   only reached 70 shows as a near miss; null with no bills. They may come from different bills.
 * - newPicks, newPickGuids (REL-51): the activated bills that were not in the news when the run started, so a pick
 *   that renews an active record (every hour the bill stays in the news) is not counted again.
 * - returned, returnedTruncated (REL-51): each returned bill's guid, score, confidence, isPriority and whether it
 *   passed, highest score first, at most LOGGED_RETURNED_MAX of them (returnedTruncated when the answer had more), so
 *   the bill behind a near miss (a top score of 72) is known and the 75 floor can be judged on per-bill scores.
 *
 * The metrics (BillBoard/Bedrock, no dimensions) are PriorityAnswerBills, PriorityPassingBills, PriorityNewPicks,
 * PriorityTopScore and PriorityTopConfidence. A run without a usable answer logs priority_no_answer instead, and a run
 * that asked nothing (no headlines or no candidates) neither.
 */
const logPriorityAnswer = (
  candidatesSent: number,
  returned: BedrockPriorityDecision[],
  passing: BedrockPriorityDecision[],
  activated: BedrockPriorityDecision[],
  newPickGuids: string[],
): void => {
  const topScore = highest(returned.map((decision) => decision.score));
  const topConfidence = highest(returned.map((decision) => decision.confidence));
  const passingSet = new Set(passing);
  const returnedEntries = [...returned]
    .sort(
      (left, right) =>
        right.score - left.score || right.confidence - left.confidence || left.guid.localeCompare(right.guid),
    )
    .slice(0, LOGGED_RETURNED_MAX)
    .map((decision) => ({
      guid: decision.guid,
      score: decision.score,
      confidence: decision.confidence,
      isPriority: decision.isPriority,
      passing: passingSet.has(decision),
    }));

  logger.info("priority_answer", {
    event: "priority_answer",
    candidatesSent,
    billsReturned: returned.length,
    billsPassing: passing.length,
    billsActivated: activated.length,
    activatedGuids: activated.map((decision) => decision.guid),
    newPicks: newPickGuids.length,
    newPickGuids,
    topScore,
    topConfidence,
    returned: returnedEntries,
    returnedTruncated: returned.length > LOGGED_RETURNED_MAX,
    answerEmpty: returned.length === 0,
    minScore: PRIORITY_MIN_SCORE,
    minConfidence: PRIORITY_MIN_CONFIDENCE,
  });
  emitEmbeddedMetrics(BEDROCK_METRIC_NAMESPACE, [
    { name: "PriorityAnswerBills", value: returned.length },
    { name: "PriorityPassingBills", value: passing.length },
    { name: "PriorityNewPicks", value: newPickGuids.length },
    // With no bills there is no top: a 0 would pull the average down.
    ...(topScore !== null && topConfidence !== null
      ? [
          { name: "PriorityTopScore", value: topScore, unit: "None" as const },
          { name: "PriorityTopConfidence", value: topConfidence, unit: "None" as const },
        ]
      : []),
  ]);
};

const materializeActiveRecord = (
  decision: BedrockPriorityDecision,
  candidate: CandidateBill,
  rank: number,
  now: Date,
): BillPriorityRecord => {
  const expiresAt = new Date(now.getTime() + DEFAULT_PRIORITY_DURATION_HOURS * 60 * 60 * 1000);

  return {
    guid: candidate.guid,
    status: ACTIVE_PRIORITY_STATUS,
    isPriority: true,
    congress: candidate.congress,
    billType: candidate.billType,
    billNumber: candidate.billNumber,
    title: candidate.title,
    billStatus: candidate.billStatus as BillPriorityRecord["billStatus"],
    updatedAt: candidate.updatedAt,
    // REL-51: judged by it while the bill's row is outside the window (never served).
    ...(candidate.latestActionDate ? { latestActionDate: candidate.latestActionDate } : {}),
    priorityRank: rank,
    priorityScore: decision.score,
    priorityConfidence: decision.confidence,
    // REL-51: a reason with a loaded word becomes "Named in N recent national news headlines.", which users read as
    // fact, so N counts only the headlines that name the bill (by number or short title), never the word overlaps.
    priorityReason: sanitizePriorityReason(decision.reason, candidate.explicitHeadlineMatches ?? 0),
    priorityUpdatedAt: now.toISOString(),
    priorityExpiresAt: expiresAt.toISOString(),
    prioritySortKey: buildPrioritySortKey(rank, candidate.guid),
    ttl: Math.floor(expiresAt.getTime() / 1000) + 30 * 24 * 60 * 60,
  };
};

const materializeInactiveRecord = (record: BillPriorityRecord, now: Date): BillPriorityRecord => ({
  ...record,
  status: INACTIVE_PRIORITY_STATUS,
  isPriority: false,
  priorityRank: undefined,
  prioritySortKey: undefined,
  priorityUpdatedAt: now.toISOString(),
  ttl: Math.floor(now.getTime() / 1000) + 30 * 24 * 60 * 60,
});

// ─── GDELT comparison (CON-15) ────────────────────────────────────────────────

/**
 * The comparison starts nothing, and waits for nothing, with less than this left in the invocation: a run that times out
 * is started again, with a second call to the model.
 */
const GDELT_MIN_REMAINING_MS = 20_000;

/** GDELT's articles as the run's headlines. One title is one headline, whichever outlets carry it. */
const headlinesFromGdelt = (articles: GdeltArticle[]): ParsedHeadline[] =>
  newestHeadlines(
    articles.map(({ title: fullTitle, seenAt }) => {
      const title = capTitle(fullTitle, HEADLINE_TITLE_MAX_CHARS);
      return {
        title,
        source: "GDELT",
        publishedAt: seenAt,
        normalizedTitle: normalizeText(title),
        sourceKey: "gdelt",
      };
    }),
  );

/** The bills the headlines of `context` find in the pool, by the run's own rules for a candidate and for a match. */
const findsOf = (pool: PoolBill[], context: MatchContext, companions: CompanionIndex): HeadlineFinds => {
  const named = new Set<string>();
  const overlapping = new Set<string>();
  for (const candidate of excludeCandidates(pool, context).eligible) {
    const { explicitHeadlineMatches = 0, headlineOverlapCount = 0 } = scoreCandidate(candidate, context);
    const key = companionGroupKey(candidate.guid, companions);
    if (explicitHeadlineMatches > 0) named.add(key);
    else if (headlineOverlapCount > 0) overlapping.add(key);
  }
  for (const key of named) overlapping.delete(key);
  return { named, overlapping };
};

/** What the comparison takes of a run that had headlines. */
type ComparedRun = {
  pool: PoolBill[];
  /** The pool as today's feed's headlines were matched against it. */
  feed: TitledPool;
  companions: CompanionIndex;
  pickedGuids: string[];
};

/**
 * What the gdelt_comparison line says: which bills today's feed and GDELT each find, or why there is nothing to compare.
 * `run` is null for a run without headlines, which reads no titles.
 *
 * Each source is matched as if it were the run's feed. The headlines decide whose titles are read when the window holds
 * more bills than MAX_TITLE_LOOKUPS, so GDELT's side then has the titles its own headlines put first: matched against
 * the feed's choice, it would miss bills that it names.
 */
const compareWithGdelt = async (
  answered: Promise<GdeltAnswer>,
  run: ComparedRun | null,
): Promise<{ compared: boolean } & Record<string, unknown>> => {
  const answer = await answered;
  if (!answer.ok) return { compared: false, reason: answer.reason };
  const headlines = headlinesFromGdelt(answer.articles);
  const read = { gdeltArticles: answer.articles.length, gdeltHeadlines: headlines.length };
  if (!run) return { compared: false, reason: "no_feed_headlines", ...read };
  // Two days without one story about Congress is a search that did not work, not one that today's feed beat.
  if (headlines.length === 0) return { compared: false, reason: "no_gdelt_headlines", ...read };

  const { pool, feed, companions, pickedGuids } = run;
  const gdelt =
    feed.titleLookups.skipped === 0
      ? { ...feed, matching: { ...feed.matching, headlines } }
      : await withTitlesFor(pool, { ...feed.matching, headlines }, feed.titlesByGuid);
  return {
    compared: true,
    feedHeadlines: feed.matching.headlines.length,
    ...read,
    feedTitlesSkipped: feed.titleLookups.skipped,
    gdeltTitlesSkipped: gdelt.titleLookups.skipped,
    ...compareFinds(
      findsOf(feed.titledPool, feed.matching, companions),
      findsOf(gdelt.titledPool, gdelt.matching, companions),
      pickedGuids.map((guid) => companionGroupKey(guid, companions)),
    ),
  };
};

/** What `work` gives, or null when it is not done (or not started) with GDELT_MIN_REMAINING_MS left. */
const whileTimeLasts = async <T>(
  remainingMs: (() => number) | undefined,
  work: () => Promise<T>,
): Promise<T | null> => {
  if (!remainingMs) return work();
  const timeLeft = remainingMs() - GDELT_MIN_REMAINING_MS;
  if (timeLeft <= 0) return null;
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeLeft);
  });
  try {
    return await Promise.race([work(), timeUp]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Logs one gdelt_comparison line (compareWithGdelt), once the run's records are written: counts and guids only. Never
 * throws, and ends before the invocation would, so nothing about GDELT can fail a run.
 */
const logGdeltComparison = async (
  answered: Promise<GdeltAnswer>,
  run: ComparedRun | null,
  remainingMs: (() => number) | undefined,
): Promise<void> => {
  const event = "gdelt_comparison";
  try {
    const result = await whileTimeLasts(remainingMs, () => compareWithGdelt(answered, run));
    if (result?.compared) logger.info(event, { event, ...result });
    else logger.warn(event, { event, ...(result ?? { compared: false, reason: "no_time" }) });
  } catch (error) {
    logger.warn(event, { event, compared: false, reason: "error", error });
  }
};

/**
 * modelAnswer in the result: "ok" when the model answered (possibly with no bills), "none" when it gave
 * no usable answer (noAnswerReason says why; active records carry over), "not_asked" with no headlines
 * or candidates.
 */
export async function handler(_event?: unknown, context?: InvocationContext): Promise<Record<string, unknown>> {
  logger.resetContext(context);
  const remainingMs = context?.getRemainingTimeInMillis?.bind(context);
  const now = new Date();
  // Asked now and read after the run's work, so it adds no wait before the model's call.
  const gdelt = GDELT_QUERY ? fetchGdeltArticles(GDELT_QUERY, HEADLINE_MAX_AGE_HOURS) : null;
  const [recentBills, existingActiveRecords, headlines] = await Promise.all([
    loadRecentBills(),
    priorityDao.listActive(),
    loadHeadlines(),
  ]);

  const stillActiveRecords = existingActiveRecords.filter((record) => isPriorityRecordActive(record, now));
  const expiredRecords = existingActiveRecords.filter((record) => !isPriorityRecordActive(record, now));

  if (headlines.length === 0) {
    await Promise.all(expiredRecords.map((record) => priorityDao.put(materializeInactiveRecord(record, now))));
    if (gdelt) await logGdeltComparison(gdelt, null, remainingMs);
    return {
      status: "ok",
      headlinesProcessed: 0,
      candidateBills: 0,
      modelAnswer: "not_asked",
      activated: 0,
      carriedOver: stillActiveRecords.length,
      expired: expiredRecords.length,
    };
  }

  const companions = await loadCompanionIndex();
  const pool = buildCandidatePool(recentBills, stillActiveRecords);
  // REL-46: from the whole pool, so a newer bill the run does not rank (a new House's rules resolution) still takes
  // the headlines that name its number from an older bill.
  const newestCongress = newestCongressByNumber(pool);
  const feed = await withTitlesFor(pool, { headlines, newestCongress, now });
  const { matching, titleLookups } = feed;
  const { eligible, excluded, activity } = excludeCandidates(feed.titledPool, matching);
  const candidates = selectCandidates(eligible, matching, companions);
  const candidateByGuid = new Map(candidates.map((candidate) => [candidate.guid, candidate]));
  logCandidates({
    windowBills: recentBills.length,
    pool: pool.length,
    titleLookups,
    excluded,
    activity,
    candidates,
    now,
  });

  // With no candidate (nothing the activity rule keeps, and no headline naming a bill) there is no call: the active
  // records carry over until they expire and the expired ones retire, as on a run without headlines, and the run
  // succeeds (Billboard-Heartbeat-BillPriorityResolver counts it).
  const answer = candidates.length > 0 ? await askModel(headlines, candidates, now, remainingMs) : null;
  // No usable answer activates nothing, as an answer of no bills does: the records still active carry over.
  const decisions = answer?.answered ? answer.decisions : [];
  // Rank by the model's score, never by its output order: candidates are sent sorted by guid
  // (LLM-08) and models tend to echo input order.
  const passingDecisions = decisions.filter(
    (decision) =>
      decision.isPriority === true &&
      decision.score >= PRIORITY_MIN_SCORE &&
      decision.confidence >= PRIORITY_MIN_CONFIDENCE &&
      candidateByGuid.has(decision.guid),
  );
  const activeDecisions = [...passingDecisions]
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.confidence - left.confidence ||
        candidateByGuid.get(right.guid)!.heuristicScore - candidateByGuid.get(left.guid)!.heuristicScore ||
        left.guid.localeCompare(right.guid),
    )
    .slice(0, MAX_PRIORITY_RESULTS);
  if (answer?.answered) {
    const activeBefore = new Set(stillActiveRecords.map((record) => plainBillGuid(record.guid) ?? record.guid));
    const newPickGuids = activeDecisions.map((decision) => decision.guid).filter((guid) => !activeBefore.has(guid));
    logPriorityAnswer(candidates.length, decisions, passingDecisions, activeDecisions, newPickGuids);
  }

  const returnedGuidSet = new Set(activeDecisions.map((decision) => decision.guid));
  const activatedRecords = activeDecisions.map((decision, index) =>
    materializeActiveRecord(decision, candidateByGuid.get(decision.guid)!, index + 1, now),
  );

  // A companion group keeps one active record: a member the model just picked replaces its partner's
  // carried-over record, and of two carried-over members the better ranked stays (APPF-23). Without
  // groups every key is the record's plain guid, so this only retires a record stored under a suffixed
  // guid (REL-41) whose bill the model just picked, or the worse ranked of two records of one bill.
  const returnedGroupKeys = new Set(activeDecisions.map((decision) => companionGroupKey(decision.guid, companions)));
  const carriedGroupKeys = new Set<string>();
  const carryoverRecords = stillActiveRecords
    .filter((record) => !returnedGuidSet.has(record.guid))
    .filter((record) => !returnedGroupKeys.has(companionGroupKey(record.guid, companions)))
    .sort(
      (left, right) => (left.priorityRank ?? Number.MAX_SAFE_INTEGER) - (right.priorityRank ?? Number.MAX_SAFE_INTEGER),
    )
    .filter((record) => {
      const key = companionGroupKey(record.guid, companions);
      if (carriedGroupKeys.has(key)) return false;
      carriedGroupKeys.add(key);
      return true;
    })
    .map((record, index) => ({
      ...record,
      priorityRank: activatedRecords.length + index + 1,
      prioritySortKey: buildPrioritySortKey(activatedRecords.length + index + 1, record.guid),
    }))
    .slice(0, Math.max(0, MAX_PRIORITY_RESULTS - activatedRecords.length));

  const finalActiveRecords = [...activatedRecords, ...carryoverRecords];
  const finalActiveGuidSet = new Set(finalActiveRecords.map((record) => record.guid));
  const inactiveRecords = [
    ...expiredRecords,
    ...stillActiveRecords.filter((record) => !finalActiveGuidSet.has(record.guid) && !returnedGuidSet.has(record.guid)),
  ].map((record) => materializeInactiveRecord(record, now));

  for (const record of finalActiveRecords) {
    await priorityDao.put(record);
  }
  for (const record of inactiveRecords) {
    await priorityDao.put(record);
  }
  if (gdelt) {
    const pickedGuids = activeDecisions.map((decision) => decision.guid);
    await logGdeltComparison(gdelt, { pool, feed, companions, pickedGuids }, remainingMs);
  }

  return {
    status: "ok",
    headlinesProcessed: headlines.length,
    candidateBills: candidates.length,
    titlesRead: titleLookups.found,
    modelAnswer: answer === null ? "not_asked" : answer.answered ? "ok" : "none",
    ...(answer?.answered === false ? { noAnswerReason: answer.reason } : {}),
    activated: activatedRecords.length,
    carriedOver: carryoverRecords.length,
    expired: inactiveRecords.length,
  };
}
