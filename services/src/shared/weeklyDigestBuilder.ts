import type { CompanionGroupV1 } from "../contracts";
import type { BillManifestEntry, BillStatusValue, ProcessedBillDocument } from "../models/bill";
import { canonicalSubCategory } from "../models/categories";
import type { WeeklyDigest, WeeklyDigestAccent, WeeklyDigestBillState, WeeklyDigestItem } from "../models/weeklyDigest";
import { isRoutineFollowUpText } from "./billActions";
import { plainBillGuid } from "./billCompanions";
import { deriveBillVetoedFromActions, isFailedOverrideAction, isVetoAction } from "./billOutcomes";
import type { BillContentTypePreference } from "./billContentTypes";
import { billTypeMatchesContentPreferences } from "./billContentTypes";
import { officialBillNumber } from "./billNumbers";
import { isCommemorativeResolution } from "./commemorativeResolutions";
import { companionStatusLead } from "./companionStatusLead";
import { deterministicUuidFromString } from "./deterministicUuid";
import {
  addEasternDays,
  formatWeeklyDigestDay,
  formatWeeklyDigestShortDate,
  formatWeeklyDigestTitle,
  weeklyDigestDayKey,
  weeklyDigestDayKeyOf,
  type WeeklyDigestPublicationWindow,
} from "./weeklyDigestSchedule";

/*
 * What the Weekly Brief says (feature review 2026-10-28, S2 and S6). Both apps show an item's `title`, `summary`
 * and `reason`; app 1.1 also shows `detail` (two lines under the summary), app 1.2 never does. So:
 * - A bill's `summary` is what happened this week: Congress's latest action inside the week, with its date
 *   ("Mar 19: Passed the House."), passing over routine follow-ups such as calendar placements. Only without an
 *   action in the week is it the bill's "what it does" text.
 * - Its `detail` (1.1 only) is the context the summary did not use: "what it does" under an action, or the
 *   bottom line (soWhat) under "what it does". Never the same sentence as the summary or the title.
 * - A member item names its bills ("Cosponsored H.R. 77 and 1 more bill that moved this week."), counted over
 *   every candidate of the week, not only the dozen the sections draw on.
 * - The stored headline counts the sections' items and says "members you follow"; it never says a member "took
 *   action", since all the brief knows is that a followed member sponsors or cosponsors a bill that moved. It
 *   stays within the three lines app 1.1's Updates card shows (see `weeklyDigestHeadline`). App 1.3 and later get a
 *   brief with Your bills under a headline that counts what their page shows (`yourBillsHeadlineCounts`).
 * - A decided bill the user already voted on has nothing left to ask, so it leaves "Needs attention".
 * - A bill counts as watched for the user's Watch row and for the Bill row the apps save with each vote: either one
 *   puts it in the brief and ranks it. Only a Watch row makes it say "You're watching this". With a Bill row alone it
 *   says the user voted, or, when that vote does not count (a 1.0 or 1.1 dismissal), what else makes it the user's.
 * - A ceremonial resolution (shared/commemorativeResolutions.ts) never counts as a topic or life-area match,
 *   never shows in "Worth a quick look" and ranks last, unless the user watches it or voted on it. The official
 *   title decides once the bill is loaded; before that, a headline that reads as ceremonial only ranks it last.
 * - A vetoed bill (project decision 2026-11-19) keeps its status everywhere here: its bucket, its rank, `billState`
 *   and the eyebrow's status word, which both apps strip. Its item adds `vetoed: true` for app 1.3's VETOED stamp, and
 *   the lines that would say "Passed this week" or "Failed this week" say what the veto news of the week was instead
 *   (vetoNews). A companion group shows its vetoed member over a partner that only passed (COMPANION_STATUS_RANK).
 * - "Your bills this week" (`yourBills`, UX-41 concept 4, a project decision of 2026-11-23): every bill the user voted on whose latest
 *   action is dated in the week, newest action first, at most YOUR_BILLS_MAX. It is a top-level field because apps 1.1
 *   and 1.2 decode section kinds as a strict enum but ignore unknown top-level keys; app 1.3 shows it first. Its items
 *   say "You voted on this" (1.3 words the reader's own vote from its own store); no vote choice is ever written. It is
 *   built apart from the sections, from the voted bills themselves, so a voted bill no section would show (one that
 *   passed, failed, became law or is new, with no watch, followed member, topic or life area) is listed too. A
 *   companion group is listed once, stood for by a member that moved in the week. The sections are built exactly as
 *   before, so 1.1 and 1.2, which never read the list, keep every item they showed, and the stored headline counts
 *   section items: a bill listed here can also be in a section (project decision 2026-11-25). App 1.3 shows it once,
 *   here, matching the two by companion group (the manifest's companionGroups), not by billGuid alone. It also has the
 *   same billGuid in both lists, a companion group included: the item here takes the guid of the section's item, which
 *   can be the group's other bill, so the push names it once. A voted bill's row rewritten after the week, before the
 *   build, still counts here, though no section takes it: its actions say whether it moved in the week. The field is
 *   left out in a week with no such bill. A brief can hold Your bills alone, with no section; fetchLatestWeeklyDigest
 *   serves that one only to app 1.3 and later, since 1.1 and 1.2 would show it empty.
 * - A member is named only by the name the members table stores (REL-46 A4). One who is not there, such as a member
 *   who left Congress, gets no member item and no "Backed by" reason: the brief never shows a bioguide id as a name.
 *   Nor do they count toward a bill's rank, so a bill that only such a member backs is not in the brief unless
 *   something else makes it the reader's, rather than taking a slot with no reason line. With no names at all (an
 *   empty or unconfigured table) every followed member still counts, unnamed.
 * Nothing here reads other users' votes (INT-11): the only votes in the input are the user's own.
 */

/** The longest Congress action text an item quotes, before "…". */
const ACTION_TEXT_MAX_CHARS = 200;
/** The longest "what it does" or bottom-line text an item quotes, before "…". */
const CONTEXT_TEXT_MAX_CHARS = 300;
/** Candidates whose processed bills are loaded for the bill sections. */
const HYDRATED_CANDIDATES = 12;
/** The most bills "Your bills this week" lists (UX-41 concept 4): a bound on the snapshot, far above a usual week. */
export const YOUR_BILLS_MAX = 20;
/**
 * The most voted bills whose processed bills are loaded for Your bills, the most recently updated first: only a loaded
 * bill shows whether its latest action is dated in the week. Each bill of a companion group counts on its own, since
 * the group is made one item only after loading. Twice YOUR_BILLS_MAX, so a busy voter's list is still full; each bill
 * loads once per run, shared by every user.
 */
export const YOUR_BILLS_HYDRATED = 2 * YOUR_BILLS_MAX;
/** A yourBills item's reason; app 1.3 says the reader's own vote instead ("You voted Yea"). */
export const YOUR_BILLS_REASON = "You voted on this";

export interface WeeklyDigestPreferencesSummary {
  trackedTopics: string[];
  trackedLifeAreas: string[];
  followedMembers: string[];
  /** The bills with a Watch row or the Bill row a vote saves: both choose and rank a bill. */
  watchedBillGuids: string[];
  /** Those of them with a Watch row, the only ones that say "You're watching this". */
  watchRowBillGuids: string[];
  selectedBillContentTypes: BillContentTypePreference[];
}

export interface WeeklyDigestVoteRecord {
  billId: string;
  feedback: string;
  votedAt?: string | null;
}

type ProcessedBillLike = ProcessedBillDocument & {
  summary?: string;
  actions?: unknown[];
};

interface WeeklyDigestBuildInput {
  window: WeeklyDigestPublicationWindow;
  preferences: WeeklyDigestPreferencesSummary;
  voteStatesByBillId: Map<string, WeeklyDigestVoteRecord>;
  manifestItems: BillManifestEntry[];
  memberNameById: Map<string, string>;
  loadProcessedBill: (item: BillManifestEntry) => Promise<ProcessedBillLike | null>;
  /**
   * APPF-23: the published companion groups by member plain guid (shared/billCompanions.ts
   * companionIndex). A group is one candidate, watched or voted when any member is. Empty or absent:
   * every bill is its own candidate, as before.
   */
  companionIndex?: ReadonlyMap<string, CompanionGroupV1>;
}

type PriorityBucket =
  | "watched_changed"
  | "followed_representatives"
  | "voted_updated"
  | "passed_tracked"
  | "tracked_movement"
  /**
   * UX-41 concept 4: a voted bill nothing else makes the reader's (one that passed, failed, became law or is new, with
   * no watch, followed member, topic or life area). Only Your bills this week reads it; no section ever sees it.
   */
  | "voted_moved";

interface Candidate {
  manifest: BillManifestEntry;
  status: BillStatusValue;
  updatedAt: Date;
  /** A Watch row or a vote's Bill row; `hasWatchRow` is the Watch row alone, for the reason line. */
  watched: boolean;
  hasWatchRow: boolean;
  userPreviouslyVoted: boolean;
  /** The bill's topics and life areas the user follows, whether or not they count (see `ceremonial`). */
  followedAreas: { topics: string[]; lifeAreas: string[] };
  /** The followed topics and life areas that count: none for a ceremonial resolution. */
  topicMatches: string[];
  lifeAreaMatches: string[];
  matchingMemberIds: string[];
  /** The followed members who sponsor the bill; the rest of `matchingMemberIds` cosponsor it. */
  sponsoringMemberIds: string[];
  /**
   * A ceremonial resolution (S6): no topic or life-area match, never "Worth a quick look", ranked last. Known only
   * once the processed bill is loaded, from its official title (see `ceremonialVerdict`).
   */
  ceremonial: boolean;
  /**
   * The manifest headline reads as ceremonial (for a companion group, either bill's). Until the bill is loaded this
   * only ranks it last: the headline is the short plain form, which can drop the words that make a resolution more
   * than ceremonial ("Honor the victims" for "Honoring the victims … and condemning the attack").
   */
  looksCeremonial: boolean;
  inTrackedAreas: boolean;
  priorityBucket: PriorityBucket;
  /**
   * The per-bill candidates of a companion group this candidate stands for (APPF-23), whose own
   * sponsors keep the representatives section per bill. Absent for an ungrouped bill.
   */
  companionMembers?: Candidate[];
}

/** A candidate before its matches count: `classify` derives the rest. */
type CandidateFacts = Omit<Candidate, "topicMatches" | "lifeAreaMatches" | "inTrackedAreas" | "priorityBucket">;

interface RankedCandidate extends Candidate {
  bill: ProcessedBillLike;
}

/** One bill a followed member sponsors or cosponsors, and the candidate (maybe a companion group) it is part of. */
interface MemberBill {
  candidate: Candidate;
  manifest: BillManifestEntry;
  sponsored: boolean;
}

interface MemberActivity {
  id: string;
  name: string;
  /** The member's bills that moved this week, the one to name first, without repeats. */
  bills: MemberBill[];
}

const PRIORITY_ORDER: PriorityBucket[] = [
  "watched_changed",
  "followed_representatives",
  "voted_updated",
  "passed_tracked",
  "tracked_movement",
  "voted_moved",
] as const;

// Finalized (the bill became law, REL-44) ranks first: it is the last and biggest step a bill takes. Until REL-44 no
// bill was ever Finalized, so its old weight (1) was never used.
const STATUS_WEIGHT: Record<BillStatusValue, number> = {
  Finalized: 5,
  Passed: 4,
  Failed: 4,
  Updated: 3,
  New: 2,
};

function normalize(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/**
 * A sub-category as a match key, with a former name (LLM-10) folded into its current one, so a follow and a bill
 * label match whichever name either was stored under.
 */
function normalizeTopic(value: string | null | undefined): string {
  return normalize(canonicalSubCategory((value ?? "").trim()));
}

/** A bill's labels under their current names (a former name shown as its current one), unique, in order. */
function currentTopicNames(values: readonly unknown[]): string[] {
  const names = values
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => canonicalSubCategory(value.trim()));
  return Array.from(new Set(names));
}

function normalizeBillGuid(value: string | null | undefined): string {
  return normalize(value);
}

function normalizeBillStatus(value: string | null | undefined): BillStatusValue {
  switch (value) {
    case "Updated":
    case "Passed":
    case "Failed":
    case "Finalized":
      return value;
    case "New":
    default:
      return "New";
  }
}

function bucketRank(bucket: PriorityBucket): number {
  return PRIORITY_ORDER.indexOf(bucket);
}

/** Passed, failed or became law: the bill's outcome is known (S2: a vote on it leaves "Needs attention"). */
function hasOutcome(status: BillStatusValue): boolean {
  return status === "Passed" || status === "Failed" || status === "Finalized";
}

/**
 * The bucket a bill takes for the user, from its matches, or null when it is not for them. Unchanged by S2: a
 * ceremonial resolution simply arrives with no topic or life-area match.
 */
function priorityBucketFor(
  candidate: Pick<Candidate, "watched" | "matchingMemberIds" | "userPreviouslyVoted" | "status" | "inTrackedAreas">,
): PriorityBucket | null {
  const { status, inTrackedAreas } = candidate;
  if (candidate.watched) {
    return "watched_changed";
  }

  if (candidate.matchingMemberIds.length > 0) {
    return "followed_representatives";
  }

  if (candidate.userPreviouslyVoted && status === "Updated") {
    return "voted_updated";
  }

  if (inTrackedAreas && hasOutcome(status)) {
    return "passed_tracked";
  }

  if (inTrackedAreas && (status === "Updated" || status === "New")) {
    return "tracked_movement";
  }

  return null;
}

/** The candidate with the matches that count and its bucket, or null when nothing makes it the user's. */
function classify(facts: CandidateFacts): Candidate | null {
  const topicMatches = facts.ceremonial ? [] : facts.followedAreas.topics;
  const lifeAreaMatches = facts.ceremonial ? [] : facts.followedAreas.lifeAreas;
  const inTrackedAreas = topicMatches.length > 0 || lifeAreaMatches.length > 0;
  const priorityBucket = priorityBucketFor({ ...facts, inTrackedAreas });
  return priorityBucket ? { ...facts, topicMatches, lifeAreaMatches, inTrackedAreas, priorityBucket } : null;
}

/**
 * A ceremonial resolution nobody asked about, or before its bill is loaded one whose headline reads as ceremonial:
 * it ranks after every other candidate (S6).
 */
function ranksLast(candidate: Candidate): boolean {
  return (candidate.ceremonial || candidate.looksCeremonial) && !candidate.watched && !candidate.userPreviouslyVoted;
}

function candidateTieBreaker(candidate: Candidate): number {
  return (
    candidate.matchingMemberIds.length * 10 +
    candidate.topicMatches.length * 6 +
    candidate.lifeAreaMatches.length * 4 +
    (candidate.userPreviouslyVoted ? 3 : 0) +
    (candidate.watched ? 2 : 0)
  );
}

function compareCandidates(left: Candidate, right: Candidate): number {
  const lastDelta = Number(ranksLast(left)) - Number(ranksLast(right));
  if (lastDelta !== 0) {
    return lastDelta;
  }

  const bucketDelta = bucketRank(left.priorityBucket) - bucketRank(right.priorityBucket);
  if (bucketDelta !== 0) {
    return bucketDelta;
  }

  const statusDelta = STATUS_WEIGHT[right.status] - STATUS_WEIGHT[left.status];
  if (statusDelta !== 0) {
    return statusDelta;
  }

  const matchDelta = candidateTieBreaker(right) - candidateTieBreaker(left);
  if (matchDelta !== 0) {
    return matchDelta;
  }

  const updatedDelta = right.updatedAt.getTime() - left.updatedAt.getTime();
  if (updatedDelta !== 0) {
    return updatedDelta;
  }

  return (left.manifest.title ?? "").localeCompare(right.manifest.title ?? "", undefined, {
    sensitivity: "base",
  });
}

function createPlaceholderBill(item: BillManifestEntry): ProcessedBillLike {
  return {
    schemaVersion: 1,
    kind: "processed",
    storedAt: item.updatedAt ?? "",
    identifier: {
      congress: item.congress ?? "",
      billType: item.billType,
      billNumber: item.billNumber ?? "",
    },
    guid: item.guid,
    title: item.title ?? item.guid,
    link: "",
    soWhat: "",
    // No "what it does": the item falls back to its status line rather than repeat the title.
    billBreakdown: {
      who: "",
      what: "",
      how: "",
      when: "",
      where: "",
      why: "",
    },
    subCategories: item.subCategories ?? [],
    lifeAreas: item.lifeAreas ?? [],
    sponsors: item.sponsors ?? [],
    cosponsors: item.cosponsors ?? [],
    actions: [],
    committees: [],
    billStatus: item.billStatus,
  };
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

function statusLabel(status: BillStatusValue): string {
  switch (status) {
    case "Passed":
      return "Passed";
    case "Failed":
      return "Failed";
    case "Updated":
      return "Updated";
    case "Finalized":
      return "Became law";
    case "New":
    default:
      return "New";
  }
}

function digestState(status: BillStatusValue): WeeklyDigestBillState {
  switch (status) {
    case "Passed":
      return "passed";
    case "Failed":
      return "failed";
    case "Updated":
      return "updated";
    case "Finalized":
      return "finalized";
    case "New":
    default:
      return "new";
  }
}

/** The item's line when nothing else says what happened: a vetoed bill's veto news (vetoNews), else its status's. */
function defaultChangeLine(status: BillStatusValue, veto: string | null): string {
  if (veto) {
    return `${veto}.`;
  }

  switch (status) {
    case "Passed":
      return "Passed this week.";
    case "Failed":
      return "Failed this week.";
    case "Updated":
      return "Updated this week.";
    case "Finalized":
      return "Became law this week.";
    case "New":
    default:
      return "New this week.";
  }
}

/** The bill's actions, as the processed bill holds them; none for a placeholder. */
function actionsOf(bill: ProcessedBillLike): unknown[] {
  return Array.isArray(bill.actions) ? bill.actions : [];
}

/**
 * Whether the item says VETOED (project decision 2026-11-19; billOutcomes.ts deriveBillVetoedFromActions): never for
 * a law. A loaded bill decides by its own actions, which may be newer than its manifest row (a row written before the
 * veto flag, or before an override); a placeholder, which has no actions, takes the row's flag.
 */
function billIsVetoed(bill: ProcessedBillLike, manifest: BillManifestEntry, status: BillStatusValue): boolean {
  if (status === "Finalized") {
    return false;
  }

  const actions = actionsOf(bill);
  return actions.length > 0 ? deriveBillVetoedFromActions(actions) : manifest.vetoed === true;
}

/**
 * What a vetoed bill's week brought, for the lines that say what happened without quoting Congress: "Veto override
 * failed this week" when a failed override vote (33000, 35000) is dated in the week, the later news when the veto is
 * too, "Vetoed this week" when the veto (31000, 30000) is, else "Vetoed by the President", as for a placeholder, which
 * has no actions. Days as latestActionInWeek reads them. One line for every week would misdate the news: in the week
 * of 2026-01-08 H.R. 131's news was its failed override, not its veto of 2025-12-29.
 */
function vetoNews(bill: ProcessedBillLike, window: WeeklyDigestPublicationWindow): string {
  const firstDay = weeklyDigestDayKey(window.start);
  const lastDay = weeklyDigestDayKey(window.end);
  const inWeek = (action: unknown): boolean => {
    const actionRecord = (action ?? {}) as Record<string, unknown>;
    const day = weeklyDigestDayKeyOf(actionRecord.actionDate ?? actionRecord.action_date ?? actionRecord.date);
    return day !== null && day >= firstDay && day <= lastDay;
  };
  const actions = actionsOf(bill);
  if (actions.some((action) => isFailedOverrideAction(action) && inWeek(action))) {
    return "Veto override failed this week";
  }

  if (actions.some((action) => isVetoAction(action) && inWeek(action))) {
    return "Vetoed this week";
  }

  return "Vetoed by the President";
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Whitespace collapsed, and cut at a word before `maxChars` with "…" when longer. */
function clip(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) {
    return flat;
  }

  const cut = flat.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** The same sentence, ignoring case, spacing and a closing period. */
function sameText(left: string | undefined, right: string | undefined): boolean {
  const key = (value: string | undefined) =>
    (value ?? "")
      .replace(/\s+/g, " ")
      .replace(/[.…\s]+$/, "")
      .trim()
      .toLowerCase();
  return key(left).length > 0 && key(left) === key(right);
}

interface WeekAction {
  /** The action's calendar day, "yyyy-mm-dd". */
  day: string;
  text: string;
}

/**
 * The bill's latest Congress.gov action dated inside the week (Sunday to Saturday, New York time), as Congress
 * wrote it. Actions come newest first, so on the latest day the first one listed wins. A routine follow-up
 * (billActions.ts isRoutineFollowUpText) is passed over for the latest other action of the week, and used only when
 * the week has nothing else.
 */
function latestActionInWeek(bill: ProcessedBillLike, window: WeeklyDigestPublicationWindow): WeekAction | undefined {
  const firstDay = weeklyDigestDayKey(window.start);
  const lastDay = weeklyDigestDayKey(window.end);
  const actions = Array.isArray(bill.actions) ? bill.actions : [];

  const inWeek = actions
    .map((action, index) => {
      const actionRecord = (action ?? {}) as Record<string, unknown>;
      const day = weeklyDigestDayKeyOf(actionRecord.actionDate ?? actionRecord.action_date ?? actionRecord.date);
      if (!day || day < firstDay || day > lastDay) {
        return null;
      }

      const text = firstNonEmpty(
        typeof actionRecord.text === "string" ? actionRecord.text : undefined,
        typeof actionRecord.actionText === "string" ? actionRecord.actionText : undefined,
        typeof actionRecord.description === "string" ? actionRecord.description : undefined,
      );

      return text ? { day, text, index } : null;
    })
    .filter((value): value is WeekAction & { index: number } => value !== null)
    .sort((left, right) => (left.day === right.day ? left.index - right.index : left.day < right.day ? 1 : -1));

  const chosen = inWeek.find((action) => !isRoutineFollowUpText(action.text)) ?? inWeek[0];
  return chosen ? { day: chosen.day, text: chosen.text } : undefined;
}

/** What the bill does, in the summarizer's words, unless it only repeats the title. */
function whatItDoes(bill: ProcessedBillLike, title: string): string | undefined {
  const text = firstNonEmpty(bill.summary, bill.billBreakdown?.what);
  return text && !sameText(text, title) ? clip(text, CONTEXT_TEXT_MAX_CHARS) : undefined;
}

/**
 * The bill's item text: `summary` for both apps, `detail` for 1.1 (see the module comment). `veto` is the vetoed bill's
 * news of the week (vetoNews), or null for a bill that is not vetoed.
 */
function billItemText(
  bill: ProcessedBillLike,
  title: string,
  status: BillStatusValue,
  window: WeeklyDigestPublicationWindow,
  veto: string | null,
): { summary: string; detail?: string } {
  const action = latestActionInWeek(bill, window);
  const does = whatItDoes(bill, title);
  const bottomLine = firstNonEmpty(bill.soWhat);
  const summary = action
    ? `${formatWeeklyDigestDay(action.day)}: ${clip(action.text, ACTION_TEXT_MAX_CHARS)}`
    : (does ?? defaultChangeLine(status, veto));
  const detail = [action ? does : undefined, bottomLine ? clip(bottomLine, CONTEXT_TEXT_MAX_CHARS) : undefined].find(
    (text): text is string => text !== undefined && !sameText(text, summary) && !sameText(text, title),
  );
  return detail ? { summary, detail } : { summary };
}

/**
 * A bill's item. The eyebrow dates it by when the bill was stored, except that a Your bills item passes
 * `weekActionDay`, the day of the bill's latest action in the week, which dates it instead when the bill was stored
 * after the week (a row rewritten before the build), so the item shows no date outside the brief's week.
 */
function makeBillItem(
  candidate: RankedCandidate,
  window: WeeklyDigestPublicationWindow,
  memberNameById: Map<string, string>,
  accent: WeeklyDigestAccent,
  weekActionDay?: string,
): WeeklyDigestItem {
  const bill = candidate.bill;
  const status = normalizeBillStatus(bill.billStatus ?? candidate.status);
  const guid = bill.guid ?? candidate.manifest.guid;
  const updatedAt = parseDate(bill.storedAt) ?? candidate.updatedAt;
  const storedAfterWeek = weekActionDay !== undefined && weeklyDigestDayKey(updatedAt) > weeklyDigestDayKey(window.end);
  const eyebrowDate = storedAfterWeek
    ? formatWeeklyDigestDay(weekActionDay)
    : updatedAt
      ? formatWeeklyDigestShortDate(updatedAt)
      : undefined;
  const eyebrow = [statusLabel(status), eyebrowDate]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ");
  const title = firstNonEmpty(bill.title, candidate.manifest.title, guid) ?? guid;
  // REL-46 A4: the first followed member the members table names; one who left Congress is not there.
  const namedMemberId = candidate.matchingMemberIds.find((memberId) => memberNameById.has(memberId));
  const vetoed = billIsVetoed(bill, candidate.manifest, status);
  const veto = vetoed ? vetoNews(bill, window) : null;
  const { summary, detail } = billItemText(bill, title, status, window, veto);

  const reason = (() => {
    if (candidate.hasWatchRow) {
      return "You're watching this";
    }

    if (candidate.userPreviouslyVoted && status === "Updated") {
      return "You voted on this before";
    }

    // `watched` here is the vote's Bill row, which is why a New bill is in the brief.
    if (candidate.userPreviouslyVoted && (hasOutcome(status) || candidate.watched)) {
      return "You voted on this";
    }

    if (namedMemberId) {
      return `Backed by ${memberNameById.get(namedMemberId)}`;
    }

    if (candidate.topicMatches[0]) {
      return `Matches your topic: ${candidate.topicMatches[0]}`;
    }

    if (candidate.lifeAreaMatches[0]) {
      return `Matches your life area: ${candidate.lifeAreaMatches[0]}`;
    }

    if (veto) {
      return veto;
    }

    if (status === "Passed") {
      return "Passed this week";
    }
    if (status === "Failed") {
      return "Failed this week";
    }
    if (status === "Finalized") {
      return "Became law this week";
    }

    return undefined;
  })();

  return {
    id: `bill|${guid}`,
    kind: "bill",
    title,
    eyebrow: eyebrow || undefined,
    summary,
    ...(detail ? { detail } : {}),
    reason,
    accent,
    billState: digestState(status),
    ...(vetoed ? { vetoed: true as const } : {}),
    billGuid: guid,
    primaryMemberBioguideId: namedMemberId,
  };
}

/**
 * Each followed member with the bills they sponsor or cosponsor among `candidates` (all of the week's, S2),
 * busiest first. A companion group counts each of its bills for that bill's own sponsors. A member's bills are
 * ranked as the sections rank them, a group's moving member before its partner, so the first is the one named.
 * A member the members table does not name (one who left Congress, REL-46 A4) gets no row.
 */
function buildMemberActivityRows(candidates: Candidate[], memberNameById: Map<string, string>): MemberActivity[] {
  const grouped = new Map<string, MemberBill[]>();

  for (const candidate of candidates) {
    for (const bill of candidate.companionMembers ?? [candidate]) {
      for (const memberId of bill.matchingMemberIds) {
        if (!memberNameById.has(memberId)) continue;
        const existing = grouped.get(memberId) ?? [];
        existing.push({ candidate, manifest: bill.manifest, sponsored: bill.sponsoringMemberIds.includes(memberId) });
        grouped.set(memberId, existing);
      }
    }
  }

  return Array.from(grouped.entries())
    .map(([memberId, entries]): MemberActivity => {
      const ordered = [...entries].sort(
        (left, right) =>
          compareCandidates(left.candidate, right.candidate) ||
          Number(right.manifest === right.candidate.manifest) - Number(left.manifest === left.candidate.manifest),
      );
      const seen = new Set<string>();
      const bills = ordered.filter((entry) => {
        const key = normalizeBillGuid(plainBillGuid(entry.manifest.guid) ?? entry.manifest.guid);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return { id: memberId, name: memberNameById.get(memberId)!, bills };
    })
    .filter((activity) => activity.bills.length > 0)
    .sort((left, right) => {
      if (left.bills.length !== right.bills.length) {
        return right.bills.length - left.bills.length;
      }

      return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    });
}

function billsWord(count: number): string {
  return count === 1 ? "bill" : "bills";
}

/**
 * "Cosponsored H.R. 77, which moved this week.", "Sponsored S. 12 and 2 more bills that moved this week.",
 * "Sponsored H.R. 5 and cosponsored 1 more bill that moved this week." The first bill is named by its number as
 * the apps show it; the verb says what the member's name is on, which is all the brief knows.
 */
function memberActivitySummary(bills: MemberBill[]): string {
  const [first, ...rest] = bills;
  const number = officialBillNumber(first.manifest);
  if (!number) {
    const what = bills.length === 1 ? "a bill" : `${bills.length} bills`;
    return `${capitalize(roleOf(bills))} ${what} that moved this week.`;
  }

  const firstRole = roleOf([first]);
  if (rest.length === 0) {
    return `${capitalize(firstRole)} ${number}, which moved this week.`;
  }

  const restRole = roleOf(rest);
  const more = `${rest.length} more ${billsWord(rest.length)} that moved this week`;
  return `${capitalize(firstRole)} ${number} and ${restRole === firstRole ? "" : `${restRole} `}${more}.`;
}

/** What the member's name is on across `bills`: "sponsored", "cosponsored" or "sponsored or cosponsored". */
function roleOf(bills: MemberBill[]): string {
  const sponsored = bills.filter((bill) => bill.sponsored).length;
  return sponsored === bills.length ? "sponsored" : sponsored === 0 ? "cosponsored" : "sponsored or cosponsored";
}

function memberItem(activity: MemberActivity): WeeklyDigestItem {
  const named = activity.bills[0];
  const number = officialBillNumber(named.manifest);
  const title = firstNonEmpty(named.manifest.title);
  const count = activity.bills.length;
  const detail = number && title ? `${number}: ${title}` : (number ?? title);

  return {
    id: `member|${activity.id}|${named.manifest.guid}`,
    kind: "member",
    title: activity.name,
    eyebrow: `${count} ${billsWord(count)} this week`,
    summary: memberActivitySummary(activity.bills),
    ...(detail ? { detail } : {}),
    reason: "Member you follow",
    accent: "representative",
    billGuid: named.manifest.guid,
    primaryMemberBioguideId: activity.id,
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The headline's counts: each section's items and, for app 1.3 and later only, the bills under Your bills this week. */
export interface WeeklyDigestHeadlineCounts {
  yourBills?: number;
  attention: number;
  moved: number;
  members: number;
  quickLook: number;
}

/**
 * The headline: what each section holds, in page order. "2 bills need your attention, 3 more moved, 2 members you
 * follow had bills move, and one more is worth a look." A member "had a bill move": their name is on a bill that
 * moved, as sponsor or cosponsor, which is all the brief knows about them; it claims nothing they did.
 *
 * App 1.1 shows this on its Updates card in 16 pt rounded type, cut after three lines (v1.1
 * WeeklyDigestViews.swift:30-33), on a line 295 pt wide on a 375 pt phone. The clauses are kept short so the
 * longest headline (115 characters, every section at one) fits three lines there at the default text size and the
 * next one up; 1.2 shows it whole.
 *
 * With `yourBills` (app 1.3 and later, project decision of 2026-12-19) it starts with the bills the reader voted on, as
 * the page does, and every other bill is one "more": "6 bills you voted on moved, 3 more need your attention, 2 more
 * moved, and 3 members you follow had bills move." 1.3 shows it whole.
 */
export function weeklyDigestHeadline(counts: WeeklyDigestHeadlineCounts): string {
  const { yourBills = 0, attention, moved, members, quickLook } = counts;
  const count = (value: number): string => (value === 1 ? "one" : String(value));
  const clauses: string[] = [];

  if (yourBills > 0) {
    const alone = attention + moved + members + quickLook === 0;
    clauses.push(`${count(yourBills)} ${billsWord(yourBills)} you voted on moved${alone ? " this week" : ""}`);
  }

  if (attention > 0) {
    const bills = yourBills > 0 ? "more" : billsWord(attention);
    clauses.push(`${count(attention)} ${bills} ${attention === 1 ? "needs" : "need"} your attention`);
  }

  if (moved > 0) {
    clauses.push(
      yourBills > 0 || attention > 0
        ? `${count(moved)} more moved`
        : `${count(moved)} ${billsWord(moved)} moved this week`,
    );
  }

  if (members > 0) {
    clauses.push(
      members === 1 ? "one member you follow had a bill move" : `${members} members you follow had bills move`,
    );
  }

  if (quickLook > 0) {
    const verb = quickLook === 1 ? "is" : "are";
    clauses.push(
      yourBills > 0 || attention > 0 || moved > 0
        ? `${count(quickLook)} more ${verb} worth a look`
        : `${count(quickLook)} ${billsWord(quickLook)} ${verb} worth a look`,
    );
  }

  if (clauses.length === 0) {
    return "Here is your week in Congress.";
  }

  const sentence =
    clauses.length === 1
      ? clauses[0]
      : clauses.length === 2
        ? `${clauses[0]}, and ${clauses[1]}`
        : `${clauses.slice(0, -1).join(", ")}, and ${clauses[clauses.length - 1]}`;
  return `${capitalize(sentence)}.`;
}

/** The headline count each section's items go to. */
const HEADLINE_COUNT_OF_SECTION: ReadonlyMap<string, "attention" | "moved" | "members" | "quickLook"> = new Map([
  ["needs_attention", "attention"],
  ["moved_this_week", "moved"],
  ["representatives", "members"],
  ["worth_quick_look", "quickLook"],
] as const);

/**
 * The headline's counts for a stored brief as app 1.3 shows it (project decision of 2026-12-19): each Your bills bill
 * once, and no section counts it again; member items stay. Bills match by plain guid, which is enough for a companion
 * group: the builder gives it one billGuid in both lists (see buildWeeklyDigest). Null, so the stored headline stays,
 * for a brief with no Your bills and for one that does not read as the builder writes it (no sections, a section or
 * item of an unknown kind, a bill with no readable guid).
 */
export function yourBillsHeadlineCounts(digest: WeeklyDigest): WeeklyDigestHeadlineCounts | null {
  if (!Array.isArray(digest.yourBills) || digest.yourBills.length === 0 || !Array.isArray(digest.sections)) return null;
  const guidOf = (item: WeeklyDigestItem | null): string | null =>
    item?.kind === "bill" ? plainBillGuid(item.billGuid) : null;

  const yourGuids = new Set<string>();
  for (const item of digest.yourBills) {
    const guid = guidOf(item);
    if (!guid) return null;
    yourGuids.add(guid);
  }

  const counts = { yourBills: yourGuids.size, attention: 0, moved: 0, members: 0, quickLook: 0 };
  for (const section of digest.sections) {
    const key = HEADLINE_COUNT_OF_SECTION.get(section?.kind);
    if (!key || !Array.isArray(section.items)) return null;
    for (const item of section.items) {
      const guid = guidOf(item);
      if (!guid && item?.kind !== "member") return null;
      if (!guid || !yourGuids.has(guid)) counts[key] += 1;
    }
  }
  return counts;
}

/** The companion group of a bill (a suffixed guid counts as its plain guid), if any. */
function companionGroupOf(
  guid: string | null | undefined,
  index: ReadonlyMap<string, CompanionGroupV1>,
): CompanionGroupV1 | undefined {
  if (index.size === 0) return undefined;
  const plain = plainBillGuid(guid);
  return plain ? index.get(plain) : undefined;
}

/**
 * A companion group as one candidate (APPF-23): `representative`'s bill, status and billGuid, the best priority
 * bucket of `members` and the union of their matches; watched and voted already cover the whole group. A group is
 * ceremonial when either bill is, and then neither bill's topics or life areas count; it looks ceremonial when
 * either bill's headline does. Null when no member is left.
 */
function companionGroupCandidate(representative: Candidate, members: Candidate[]): Candidate | null {
  const ceremonial = members.some((member) => member.ceremonial);
  const classified = members
    .map((member) => (member.ceremonial === ceremonial ? member : classify({ ...member, ceremonial })))
    .filter((member): member is Candidate => member !== null);
  if (classified.length === 0) return null;

  const union = (values: string[][]): string[] => Array.from(new Set(values.flat()));
  const priorityBucket = classified
    .map((member) => member.priorityBucket)
    .sort((left, right) => bucketRank(left) - bucketRank(right))[0];

  return {
    ...representative,
    watched: classified.some((member) => member.watched),
    hasWatchRow: classified.some((member) => member.hasWatchRow),
    userPreviouslyVoted: classified.some((member) => member.userPreviouslyVoted),
    followedAreas: {
      topics: union(classified.map((member) => member.followedAreas.topics)),
      lifeAreas: union(classified.map((member) => member.followedAreas.lifeAreas)),
    },
    topicMatches: union(classified.map((member) => member.topicMatches)),
    lifeAreaMatches: union(classified.map((member) => member.lifeAreaMatches)),
    matchingMemberIds: union(classified.map((member) => member.matchingMemberIds)).sort(),
    sponsoringMemberIds: union(classified.map((member) => member.sponsoringMemberIds)).sort(),
    ceremonial,
    looksCeremonial: classified.some((member) => member.looksCeremonial),
    inTrackedAreas: classified.some((member) => member.inTrackedAreas),
    priorityBucket,
    companionMembers: classified,
  };
}

/**
 * APPF-23: one candidate per companion group. The member with the highest rank stands for the
 * group (its bill, status and billGuid), as the apps show one card for the pair with that status
 * (shared/companionStatusLead.ts): a law (REL-44) whose twin moved later still reads "Became law",
 * a vetoed bill stands over a twin that only passed, and a Passed bill stands over its Failed twin.
 * Among equal ranks, the member that moved most recently in the window; a tie goes to the primary.
 * The group takes the best priority bucket of its members and the union of their matches; watched
 * and voted already cover the whole group. Ungrouped candidates are unchanged.
 */
function collapseCompanionCandidates(
  candidates: Candidate[],
  index: ReadonlyMap<string, CompanionGroupV1>,
): Candidate[] {
  if (index.size === 0) return candidates;

  // Each ungrouped candidate, and each group's members, in first-seen order.
  const slots: Candidate[][] = [];
  const slotByPrimary = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const primaryGuid = companionGroupOf(candidate.manifest.guid, index)?.primaryGuid;
    const slot = primaryGuid ? slotByPrimary.get(primaryGuid) : undefined;
    if (slot) {
      slot.push(candidate);
      continue;
    }
    const created = [candidate];
    slots.push(created);
    if (primaryGuid) slotByPrimary.set(primaryGuid, created);
  }

  const isPrimary = (candidate: Candidate): boolean =>
    companionGroupOf(candidate.manifest.guid, index)?.primaryGuid === plainBillGuid(candidate.manifest.guid);

  return slots.flatMap((members) => {
    if (members.length === 1) return members;

    const representative =
      companionStatusLead(members, (member) => ({
        status: member.status,
        vetoed: member.manifest.vetoed === true,
        movedAtMs: member.updatedAt.getTime(),
        isPrimary: isPrimary(member),
      })) ?? members[0];
    const group = companionGroupCandidate(representative, members);
    return group ? [group] : [];
  });
}

/**
 * Whether a loaded candidate is a ceremonial resolution (S6). Congress's official title decides; the manifest row
 * does not carry it, which is why the first pass only ranks by the headline. Without an official title, the
 * headlines decide: the loaded bill's, or for a companion group either bill's (`looksCeremonial`). A curated
 * override of a bill, by its guid, stands over both (commemorativeResolutions.ts CURATED_OVERRIDES).
 */
function ceremonialVerdict(candidate: Candidate, bill: ProcessedBillLike): boolean {
  const { guid, billType } = candidate.manifest;
  const officialTitle = firstNonEmpty(bill.officialTitle);
  if (officialTitle) {
    return isCommemorativeResolution({ guid, billType, officialTitle });
  }

  return (
    candidate.looksCeremonial ||
    isCommemorativeResolution({ guid, billType, title: firstNonEmpty(bill.title, candidate.manifest.title) })
  );
}

/**
 * The candidate once its processed bill says whether it is ceremonial: the matches that count follow the verdict,
 * and the headline's guess gives way to it. Null when that leaves it no bucket.
 */
function withCeremonial(candidate: Candidate, ceremonial: boolean): Candidate | null {
  if (candidate.ceremonial === ceremonial && candidate.looksCeremonial === ceremonial) return candidate;
  const settle = (member: Candidate): Candidate | null =>
    classify({ ...member, ceremonial, looksCeremonial: ceremonial });
  if (!candidate.companionMembers) return settle(candidate);

  const members = candidate.companionMembers.map(settle).filter((member): member is Candidate => member !== null);
  return members.length > 0 ? companionGroupCandidate(candidate, members) : null;
}

/** A voted bill nothing else makes the reader's, as Your bills reads it ("voted_moved"; see PriorityBucket). */
function votedOnly(facts: CandidateFacts): Candidate {
  return { ...facts, topicMatches: [], lifeAreaMatches: [], inTrackedAreas: false, priorityBucket: "voted_moved" };
}

/**
 * Your bills this week (UX-41 concept 4): of `voted` (one candidate per voted bill, built apart from the sections), the
 * bills whose latest action is dated in the week, newest action first, at most YOUR_BILLS_MAX, each saying "You voted
 * on this". A companion group is one item, made only from its members that moved in the week, so the bill that stands
 * for it (ranked as collapseCompanionCandidates ranks a group's members) is always one that moved. Made from all its
 * members, the group could be stood for by a twin with no action in the week, such as a Senate bill that passed in
 * February over the House bill that passed this week, and was then left out. A bill is loaded as it is, with no
 * ceremonial verdict: the reader voted on it, so nothing about it leaves it out.
 */
async function buildYourBills(
  voted: Candidate[],
  input: WeeklyDigestBuildInput,
  companions: ReadonlyMap<string, CompanionGroupV1>,
): Promise<WeeklyDigestItem[]> {
  const movedByGuid = new Map<string, { bill: ProcessedBillLike; action: WeekAction }>();
  await Promise.all(
    voted.map(async (candidate) => {
      const bill = (await input.loadProcessedBill(candidate.manifest)) ?? createPlaceholderBill(candidate.manifest);
      const action = latestActionInWeek(bill, input.window);
      if (action) movedByGuid.set(candidate.manifest.guid, { bill, action });
    }),
  );
  const moved = voted.filter((candidate) => movedByGuid.has(candidate.manifest.guid));
  return collapseCompanionCandidates(moved, companions)
    .map((candidate) => {
      const { bill, action } = movedByGuid.get(candidate.manifest.guid)!;
      return { candidate: { ...candidate, bill }, action };
    })
    .sort(
      (left, right) =>
        right.action.day.localeCompare(left.action.day) || compareCandidates(left.candidate, right.candidate),
    )
    .slice(0, YOUR_BILLS_MAX)
    .map(({ candidate, action }) => ({
      ...makeBillItem(candidate, input.window, input.memberNameById, "movement", action.day),
      reason: YOUR_BILLS_REASON,
    }));
}

export async function buildWeeklyDigest(input: WeeklyDigestBuildInput): Promise<WeeklyDigest | null> {
  const companions = input.companionIndex ?? new Map<string, CompanionGroupV1>();
  // The watched, voted and used sets are keyed by bill, except that a companion group's members
  // share the key of its primary: watching or voting on either member counts for the group. A
  // suffixed guid (a watch or vote stored under BILLS-119hr1181rh, REL-42) counts as its plain guid.
  const billKey = (guid: string | null | undefined): string => {
    const group = companionGroupOf(guid, companions);
    return group ? `group|${normalizeBillGuid(group.primaryGuid)}` : normalizeBillGuid(plainBillGuid(guid) ?? guid);
  };
  const watchedBillGuids = new Set(input.preferences.watchedBillGuids.map(billKey));
  const watchRowBillGuids = new Set(input.preferences.watchRowBillGuids.map(billKey));
  const votedBillKeys = new Set(Array.from(input.voteStatesByBillId.values()).map((vote) => billKey(vote.billId)));
  const trackedTopics = new Set(input.preferences.trackedTopics.map(normalizeTopic));
  const trackedLifeAreas = new Set(input.preferences.trackedLifeAreas.map(normalize));
  const followedMembers = new Set(input.preferences.followedMembers.map(normalize));
  const allowedContentTypes =
    input.preferences.selectedBillContentTypes.length > 0 ? new Set(input.preferences.selectedBillContentTypes) : null;
  const dayAfterWeekEnd = addEasternDays(input.window.end, 1);
  const isFollowed = (memberId: string): boolean =>
    followedMembers.has(normalize(memberId)) ||
    followedMembers.has(deterministicUuidFromString(memberId).toLowerCase());
  // REL-46 A4: a followed member the members table does not name (one who left Congress) does not count, unless the
  // table named nobody (see the module comment).
  const countsAsFollowed = (memberId: string): boolean =>
    input.memberNameById.size === 0 || input.memberNameById.has(memberId);
  const followedIds = (memberIds: readonly string[] | undefined): string[] =>
    Array.from(new Set((memberIds ?? []).map((memberId) => memberId.trim())))
      .filter((memberId) => memberId.length > 0 && isFollowed(memberId))
      .map((memberId) => memberId.toUpperCase())
      .filter(countsAsFollowed);

  /**
   * The facts of a manifest row updated since the week began (and before `before`, when given), before its matches
   * count; null for any other row. Without `before`, every row the manifest query read counts: that query stops at the
   * time of the build.
   */
  const factsOf = (item: BillManifestEntry, before?: Date): CandidateFacts | null => {
    const updatedAt = parseDate(item.updatedAt);
    if (!updatedAt || updatedAt < input.window.start || (before !== undefined && updatedAt >= before)) {
      return null;
    }

    const sponsoringMemberIds = Array.from(new Set(followedIds(item.sponsors))).sort();
    return {
      manifest: item,
      status: normalizeBillStatus(item.billStatus),
      updatedAt,
      watched: watchedBillGuids.has(billKey(item.guid)),
      hasWatchRow: watchRowBillGuids.has(billKey(item.guid)),
      userPreviouslyVoted: votedBillKeys.has(billKey(item.guid)),
      followedAreas: {
        topics: currentTopicNames(item.subCategories ?? []).filter((value) => trackedTopics.has(normalizeTopic(value))),
        lifeAreas: (item.lifeAreas ?? []).filter((value) => trackedLifeAreas.has(normalize(value))),
      },
      matchingMemberIds: Array.from(new Set([...sponsoringMemberIds, ...followedIds(item.cosponsors)])).sort(),
      sponsoringMemberIds,
      // The manifest row has only the headline, which may leave out what makes a resolution more than
      // ceremonial. So it only ranks the bill last here; its matches all count until the official title,
      // read once the bill is loaded, says otherwise (ceremonialVerdict).
      ceremonial: false,
      looksCeremonial: isCommemorativeResolution({ guid: item.guid, billType: item.billType, title: item.title }),
    };
  };

  const candidates = input.manifestItems
    .filter((item) => billTypeMatchesContentPreferences(item.billType, allowedContentTypes))
    .map((item) => {
      const facts = factsOf(item, dayAfterWeekEnd);
      return facts ? classify(facts) : null;
    })
    .filter((value): value is Candidate => value !== null);
  const rankedCandidates = collapseCompanionCandidates(candidates, companions).sort(compareCandidates);

  // UX-41 concept 4: Your bills this week is built apart from the sections, from every bill the reader voted on that
  // was updated since the week began, whatever the ranking makes of it: a voted bill that passed, failed, became law or
  // is new has no bucket of its own unless it is watched or matches a member, topic or life area. Nor does the
  // content-type choice or a ceremonial verdict leave it out: the reader voted on it. Each voted bill is a candidate of
  // its own here, the most recently updated loaded first (YOUR_BILLS_HYDRATED); a companion group is made one bill, as
  // in the sections, only once its loaded members show which moved in the week (buildYourBills). Unlike a section
  // candidate, a row rewritten after the week ended, between Sunday 00:00 and the build (weekend ingestion of a Friday
  // or Saturday action), still counts: the loaded bill's actions decide whether it moved in the week
  // (latestActionInWeek). Left out here, that bill would never be listed, since next week its row is in the window but
  // its action is not.
  const votedCandidates = input.manifestItems
    .map((item) => (votedBillKeys.has(billKey(item.guid)) ? factsOf(item) : null))
    .filter((facts): facts is CandidateFacts => facts !== null)
    .map((facts) => classify(facts) ?? votedOnly(facts))
    .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime() || compareCandidates(left, right))
    .slice(0, YOUR_BILLS_HYDRATED);

  if (rankedCandidates.length === 0 && votedCandidates.length === 0) {
    return null;
  }

  const hydrate = async (candidates: Candidate[]): Promise<RankedCandidate[]> =>
    (
      await Promise.all(
        candidates.map(async (candidate): Promise<RankedCandidate | null> => {
          const bill = (await input.loadProcessedBill(candidate.manifest)) ?? createPlaceholderBill(candidate.manifest);
          const settled = withCeremonial(candidate, ceremonialVerdict(candidate, bill));
          return settled ? { ...settled, bill } : null;
        }),
      )
    )
      .filter((candidate): candidate is RankedCandidate => candidate !== null)
      .sort(compareCandidates);

  const [hydratedCandidates, yourBills] = await Promise.all([
    hydrate(rankedCandidates.slice(0, HYDRATED_CANDIDATES)),
    buildYourBills(votedCandidates, input, companions),
  ]);

  const consumed = new Set<string>();
  // A grouped candidate is used under its group's key; otherwise, as before, under its bill's guid.
  const usedKey = (candidate: RankedCandidate): string =>
    companionGroupOf(candidate.manifest.guid, companions)
      ? billKey(candidate.manifest.guid)
      : (candidate.bill.guid ?? candidate.manifest.guid);
  const statusOf = (candidate: RankedCandidate): BillStatusValue =>
    normalizeBillStatus(candidate.bill.billStatus ?? candidate.status);

  const needsAttention = hydratedCandidates
    .filter((candidate) => {
      const status = statusOf(candidate);
      // A decided bill the user already voted on asks nothing more of them (S2); it can show under "Moved".
      if (candidate.userPreviouslyVoted && hasOutcome(status)) {
        return false;
      }

      return (
        candidate.watched ||
        (candidate.userPreviouslyVoted && status === "Updated") ||
        (candidate.inTrackedAreas && hasOutcome(status))
      );
    })
    .slice(0, 3)
    .map((candidate) => {
      consumed.add(usedKey(candidate));
      return makeBillItem(candidate, input.window, input.memberNameById, "attention");
    });

  const movedThisWeek = hydratedCandidates
    .filter((candidate) => !consumed.has(usedKey(candidate)))
    .slice(0, 3)
    .map((candidate) => {
      consumed.add(usedKey(candidate));
      return makeBillItem(candidate, input.window, input.memberNameById, "movement");
    });

  // Every candidate of the week, not only the hydrated dozen: the counts are the members' real ones (S2). None when no
  // loaded candidate is left, as before Your bills: the sections are then empty, and 1.1 and 1.2 get no brief.
  const representatives =
    hydratedCandidates.length === 0
      ? []
      : buildMemberActivityRows(rankedCandidates, input.memberNameById).slice(0, 3).map(memberItem);

  const worthQuickLook = hydratedCandidates
    .filter((candidate) => {
      const status = statusOf(candidate);
      return (
        !consumed.has(usedKey(candidate)) &&
        !candidate.ceremonial &&
        candidate.priorityBucket === "tracked_movement" &&
        !candidate.watched &&
        !candidate.userPreviouslyVoted &&
        candidate.matchingMemberIds.length === 0 &&
        (status === "New" || status === "Updated")
      );
    })
    .slice(0, 2)
    .map((candidate) => {
      consumed.add(usedKey(candidate));
      return makeBillItem(candidate, input.window, input.memberNameById, "discovery");
    });

  // App 1.1 shows these titles and subtitles; 1.2 sets its own section titles and shows no subtitle.
  const sections = [
    {
      kind: "needs_attention" as const,
      title: "Needs Your Attention",
      subtitle:
        needsAttention.length > 0
          ? "Bills you watch, changes since your vote, and outcomes on your topics."
          : undefined,
      items: needsAttention,
    },
    {
      kind: "moved_this_week" as const,
      title: "What Moved This Week",
      subtitle: movedThisWeek.length > 0 ? "Other bills that moved this week." : undefined,
      items: movedThisWeek,
    },
    {
      kind: "representatives" as const,
      title: "Members You Follow",
      subtitle:
        representatives.length > 0
          ? "Members you follow who sponsor or cosponsor a bill that moved this week."
          : undefined,
      items: representatives,
    },
    {
      kind: "worth_quick_look" as const,
      title: "Worth A Quick Look",
      subtitle: worthQuickLook.length > 0 ? "More new or updated bills on your topics." : undefined,
      items: worthQuickLook,
    },
  ].filter((section) => section.items.length > 0);

  if (sections.length === 0 && yourBills.length === 0) {
    return null;
  }

  // A companion group under Your bills and in a bill section gets one billGuid: its Your bills item takes the billGuid
  // and id of the section's item, so the push (weeklyBriefBillTitles), which has no companion index, names the group
  // once by billGuid. App 1.3 matches the two by companion group (project decision 2026-11-25), which the shared
  // billGuid agrees with. The lists can stand for the group by different bills, since a section ranks only the members
  // that have a bucket and Your bills the voted members that moved in the week. For example, a voted House bill that
  // passed, with no other match, stands for its group under Your bills, while Needs attention has only its Senate twin,
  // which changed. The item keeps its own words: the group's news of the week, from the bill that stands for it under
  // Your bills.
  const sectionGuidByGroup = new Map<string, string>();
  for (const item of [...needsAttention, ...movedThisWeek, ...worthQuickLook]) {
    if (item.billGuid && companionGroupOf(item.billGuid, companions)) {
      sectionGuidByGroup.set(billKey(item.billGuid), item.billGuid);
    }
  }
  const yourBillsItems = yourBills.map((item): WeeklyDigestItem => {
    const sectionGuid = item.billGuid ? sectionGuidByGroup.get(billKey(item.billGuid)) : undefined;
    return sectionGuid && sectionGuid !== item.billGuid
      ? { ...item, id: `bill|${sectionGuid}`, billGuid: sectionGuid }
      : item;
  });

  const summary = weeklyDigestHeadline({
    attention: needsAttention.length,
    moved: movedThisWeek.length,
    members: representatives.length,
    quickLook: worthQuickLook.length,
  });

  return {
    id: input.window.id,
    title: formatWeeklyDigestTitle(input.window.start, input.window.end),
    summary,
    weekStart: input.window.start.toISOString(),
    weekEnd: input.window.end.toISOString(),
    publishedAt: input.window.releaseAt.toISOString(),
    isRead: false,
    // App 1.1 shows these labels; 1.2 words the three ids itself ("2 need attention · 1 member active").
    stats: [
      {
        id: "attention",
        label: "Need attention",
        value: String(needsAttention.length),
        accent: "attention",
      },
      {
        id: "representatives",
        label: "Members active",
        value: String(representatives.length),
        accent: "representative",
      },
      {
        id: "quicklook",
        label: "Worth a look",
        value: String(worthQuickLook.length),
        accent: "discovery",
      },
    ],
    sections,
    ...(yourBillsItems.length > 0 ? { yourBills: yourBillsItems } : {}),
  };
}
