import { BILL_STAGE_TABLE_V1, type BillStageGroupV1, type BillStageV1 } from "../contracts";
import { chamberOf, normalizeBillTypeCode, type BillTypeCode } from "./billCompanions";
import {
  deriveBillStatusFromActions,
  isEnactmentAction,
  isVetoAction,
  latestBillOutcomeAction,
  type ChamberPassageDates,
} from "./billOutcomes";
import { MANAGED_BILL_STATUSES } from "./billSourceReconcile";
import { calendarDay } from "./calendarDay";

// How far a bill got (STAGE-VIEW), for the screen that sorts a Congress's bills. CreateBillsManifest writes the stage on
// the bill's manifest row; the shared table (contracts/tables/bill-stages.v1.json) puts each stage in a group, and
// every client reads the group and its words there.
//
// What the server already works out is read, never worked out again: the row's status, veto flag and chamber passage
// days (billOutcomes.ts) decide law, vetoed, failed, adopted and passed, so a stage never disagrees with the stamp of
// the row it is on. Only what no other fact says comes from the actions here: whether a bill both chambers passed is
// one text yet, whether a bill is on a calendar, and whether a committee sent it on.
//
// One text or two. Codes 8000 and 17000 say that both chambers passed a bill, not that they passed the same words. The
// second chamber changed the bill when
//   - its passage line says so: "with an amendment", "with amendments", "an amended preamble" in the Senate, "as
//     amended" or "text of amendment in the nature of a substitute" in the House;
//   - the Senate received the House's changes ("Message on House action received in Senate and at desk: House amendment
//     to Senate bill."). A bill the House changes under a rule can pass as plain "On passage Passed": S. 1383 waited in
//     the Senate from February 2026, and by the Library of Congress's passage line alone it would have counted as
//     approved. The message mostly comes within a day, but around a break it can take two weeks (13 days for
//     H.R. 6644). Until it does, such a bill counts as passed by both, unless a passage line names the new text;
//   - a chamber answered changes (19500, 20500 "Resolving differences").
// Changed bills are one text again once they are presented to the President, which happens to nothing else; once a
// chamber agrees to the other's changes without adding its own, which is how a concurrent resolution ends (H.Con.Res. 14
// of the 119th Congress), as it never goes to the President; or once both agree to a conference report. As in
// billOutcomes.ts, an answer counts only with its code (the Senate's own line for the same vote has none), except the
// House's H1B000, "House agreed to Senate amendment pursuant to H. Res. 590.", which can be the only line there is.

/** What a manifest row says of how far its bill got. A day that is not known is left out. */
export type BillStageFacts = {
  stage: BillStageV1;
  /** The day (YYYY-MM-DD) the bill reached the stage; for "committee", the day it was introduced. */
  stageOn?: string;
  /** The last day a chamber took the bill up or voted on it (isFloorStep), whatever the stage. */
  lastFloorOn?: string;
};

/** The row's facts the stage follows, and the actions they were read from. */
export type BillStageInput = {
  /** The row's billType: hr, sjres, or a slug such as house-bill. */
  billType: unknown;
  /** The row's billStatus. One the server does not work out itself (Updated, or none) is read from the actions instead. */
  billStatus?: string;
  vetoed: boolean;
  passages: ChamberPassageDates;
  introducedDate: string | null;
  actions: unknown;
};

type Chamber = keyof ChamberPassageDates;
type LooseAction = { actionCode?: unknown; actionDate?: unknown; text?: unknown; type?: unknown };

const trimmed = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const codeOf = (action: LooseAction): string => trimmed(action.actionCode);
const textOf = (action: LooseAction): string => trimmed(action.text);

/** The calendar days of the actions that pass `test`, the earliest first. */
const daysOf = (actions: readonly LooseAction[], test: (action: LooseAction) => boolean): string[] =>
  actions
    .filter(test)
    .map((action) => calendarDay(action.actionDate))
    .filter((day) => day !== null)
    .sort();
const firstDay = (...args: Parameters<typeof daysOf>): string | null => daysOf(...args)[0] ?? null;

// ─── Both chambers: one text or two ──────────────────────────────────────────

/**
 * A chamber's passage lines: the Library of Congress's, and the House's own for a vote under a rule. For S. 1383 only
 * the House's own line named the new text.
 */
const PASSAGE_CODES: Readonly<Record<Chamber, readonly string[]>> = { house: ["8000", "H37100"], senate: ["17000"] };
/**
 * A passage line that says the chamber changed what it passed. "Without amendment" alone is no change, but the Senate
 * also writes "without amendment and an amended preamble", which is one.
 */
const PASSED_CHANGED =
  /\bwith (?:an )?amend(?:ed|ments?)\b|\ban amended preamble\b|\bas amended\b|\bamendment in the nature of a substitute\b/i;
const HOUSE_CHANGES_RECEIVED = /^message on house action received in senate\b.*\bhouse amendments? to senate\b/i;
/** "Resolving differences", House and Senate actions: a chamber answered the other's changes. */
const ANSWER_CODES = new Set(["19500", "20500"]);
/** The House's own line for changes it agreed to, or made, through a rule; also used for papers it returned. */
const HOUSE_BY_RULE_CODE = "H1B000";
const PRESENTED_CODES = new Set(["28000", "E20000"]);
export const isPresentedAction = (action: LooseAction): boolean => PRESENTED_CODES.has(codeOf(action));

const AGREES_TO_CHANGES = /\b(?:agreed?|concur(?:red)?)\b.*?\b(?:to|in) the (?:House|Senate) amendments?\b/i;
const AGREES_BY_RULE = /^House agreed to (?:the )?Senate amendments?\b/i;
/** What makes such a line no agreement: the vote lost, it was on another motion, or the chamber made more changes. */
const NOT_SETTLED =
  /\bwith (?:an )?amendments?\b|\b(?:not|failed|rejected|withdrawn|disagree[ds]?|insists?|to table|cloture|instruct|conference)\b/i;

const isAnswer = (action: LooseAction): boolean => ANSWER_CODES.has(codeOf(action));

/** True for a chamber's agreement to the other's changes that leaves nothing to vote on. */
const settlesTheText = (action: LooseAction): boolean => {
  const text = textOf(action);
  const agrees = isAnswer(action)
    ? AGREES_TO_CHANGES.test(text)
    : codeOf(action) === HOUSE_BY_RULE_CODE && AGREES_BY_RULE.test(text);
  return agrees && !NOT_SETTLED.test(text);
};

/** The day both chambers had agreed to a conference report (the Library of Congress's coded lines), or null. */
const conferenceReportDay = (actions: readonly LooseAction[]): string | null => {
  const coded = actions.filter((action) => /^\d+$/.test(codeOf(action)));
  const house = firstDay(coded, (action) => /^conference report agreed to in house\b/i.test(textOf(action)));
  const senate = firstDay(coded, (action) => /^conference report agreed to in senate\b/i.test(textOf(action)));
  return house !== null && senate !== null ? (house > senate ? house : senate) : null;
};

/** The day a bill that `second` passed on `secondPassedOn`, after the other chamber, became one text; null for not yet. */
const oneTextDay = (actions: readonly LooseAction[], second: Chamber, secondPassedOn: string): string | null => {
  const changed = actions.some(
    (action) =>
      (PASSAGE_CODES[second].includes(codeOf(action)) && PASSED_CHANGED.test(textOf(action))) ||
      HOUSE_CHANGES_RECEIVED.test(textOf(action)) ||
      isAnswer(action),
  );
  if (!changed) return secondPassedOn;
  const days = [
    firstDay(actions, isPresentedAction),
    firstDay(actions, settlesTheText),
    conferenceReportDay(actions),
  ].filter((day) => day !== null);
  return days.sort()[0] ?? null;
};

// ─── Before a floor vote ─────────────────────────────────────────────────────

/** Placed on the Union or the House Calendar; the Senate's calendar lines have no code, only the type. */
const CALENDAR_CODES = new Set(["H12410", "H12420"]);
const isCalendarAction = (action: LooseAction): boolean =>
  CALENDAR_CODES.has(codeOf(action)) || trimmed(action.type).toLowerCase() === "calendars";
/**
 * The bill's chamber put it aside for good, so it is on no calendar: the Senate postponed it "indefinitely" (as a rule,
 * once its twin became law), or the House laid it on the table, by a vote, by consent or through a rule. Only for the
 * measure itself. Much else is tabled (motions to reconsider, points of order, messages), and the rule that tabled
 * H. Res. 598 says so in the lists of the bills it brought up, so a line counts only in the forms that open with the
 * act or name a measure as what was tabled.
 */
const PUT_ASIDE = [
  /^indefinitely postponed\b/i,
  /^laid on the table\b/i,
  /^on motion to table agreed to\b/i,
  /^pursuant to the provisions of h\. ?res\. ?\d+, [hs]\.[^,]*\d is laid on the table\b/i,
  /\basked unanimous consent that [hs]\.[^,]*\d be laid on the table\. agreed to\b/i,
];
export const isPutAsideAction = (action: LooseAction): boolean => PUT_ASIDE.some((form) => form.test(textOf(action)));
/**
 * The House voted, by roll call or by voice, to lay the measure itself on the table: that ends it, so it counts with the
 * rejected (project decision 2026-12-22). A measure tabled by consent or through a rule for something else, and one the
 * Senate postponed, had no such vote and stays where it was.
 */
const isTabledByVote = (action: LooseAction): boolean => /^on motion to table agreed to\b/i.test(textOf(action));

/**
 * A committee sent the bill on: 5000 and H12200 in the House, 14000 in the Senate, and 1010 and H12100 for a bill a House
 * committee wrote itself ("... reported an original measure"). The government's guide to this data
 * (github.com/usgpo/bill-status) says its list of codes is not complete, so npm run count:bill-stages lists the bills
 * whose text says a committee reported them without one of these.
 */
const REPORTED_CODES = new Set(["1010", "5000", "14000", "H12100", "H12200"]);
export const isReportedAction = (action: LooseAction): boolean => REPORTED_CODES.has(codeOf(action));

// ─── Floor steps ─────────────────────────────────────────────────────────────

/** The Library of Congress codes of a chamber's vote on the bill, on the other's changes, and over a veto. */
const VOTE_CODES = new Set(["8000", "9000", "17000", "18000", "19500", "20500", "32000", "33000", "34000", "35000"]);
/** The House's own floor lines: consideration and votes (H3), the Senate's changes and vetoes (H4), debate (H8). */
const HOUSE_FLOOR_CODE = /^H[348]/;
/** The Senate's lines without a code that have the type Floor and are paperwork. */
const PAPERWORK =
  /^(?:message|star print|indefinitely postponed|an errata sheet)\b|^by senator .*\bfiled written report\b|\bordered (?:read twice and )?referred\b/i;
/** Of the Senate's lines about a committee's discharge, the motions and votes; not one by petition or by consent. */
const DISCHARGE_VOTE = /^motion to discharge\b|\bdischarged by yea-nay vote\b/i;
/** Of its lines about a veto, the debate and the vote; not the arrival of the President's message. */
const VETO_STEP = /^veto message considered\b|\bover veto\b/i;

/**
 * True when a chamber took the bill up, debated it, or voted on it or on a motion about it. Not for what only moves
 * paper: receiving the bill or a message about it, sending it to a committee, holding it at the desk, a rule for its
 * debate (the House's vote on another measure), presenting it to the President. The Senate's own lines have no code, so
 * there the type decides.
 */
export const isFloorStep = (action: LooseAction): boolean => {
  const code = codeOf(action);
  const text = textOf(action);
  if (code === HOUSE_BY_RULE_CODE) return AGREES_BY_RULE.test(text);
  if (code !== "") return VOTE_CODES.has(code) || HOUSE_FLOOR_CODE.test(code);
  const type = trimmed(action.type).toLowerCase();
  if (type === "discharge") return DISCHARGE_VOTE.test(text);
  if (type === "veto") return VETO_STEP.test(text);
  return (type === "floor" || type === "resolvingdifferences") && text !== "" && !PAPERWORK.test(text);
};

// ─── The stage ───────────────────────────────────────────────────────────────

const SIMPLE_RESOLUTIONS: ReadonlySet<BillTypeCode> = new Set(["hres", "sres"]);

const stageAndDay = (input: BillStageInput, actions: LooseAction[]): [BillStageV1, string | null] => {
  const { billStatus, vetoed, passages, introducedDate } = input;
  const status =
    billStatus && MANAGED_BILL_STATUSES.has(billStatus) ? billStatus : deriveBillStatusFromActions(actions);
  if (status === "Finalized") return ["law", firstDay(actions, isEnactmentAction)];
  if (vetoed) return ["vetoed", firstDay(actions, isVetoAction)];
  if (status === "Failed") {
    const outcome = latestBillOutcomeAction(actions);
    return ["failed", outcome?.kind === "failed" ? calendarDay(outcome.actionDate) : null];
  }

  const type = normalizeBillTypeCode(input.billType);
  const [first, second]: Chamber[] =
    type !== null && chamberOf(type) === "Senate" ? ["senate", "house"] : ["house", "senate"];
  const passedFirst = passages[first] ?? null;
  const passedSecond = passages[second] ?? null;
  if (type !== null && SIMPLE_RESOLUTIONS.has(type) && passedFirst !== null) return ["adopted", passedFirst];
  // The second chamber gets a bill only once the first passed it, so its day alone (the first passage is older than the
  // stored actions) means both did.
  if (passedSecond !== null) {
    const oneText = oneTextDay(actions, second, passedSecond);
    return oneText !== null ? ["passed_both", oneText] : ["passed_both_differ", passedSecond];
  }
  if (passedFirst !== null) return [first === "house" ? "passed_house" : "passed_senate", passedFirst];

  if (actions.some(isTabledByVote)) return ["tabled", firstDay(actions, isTabledByVote)];
  if (actions.some(isCalendarAction) && !actions.some(isPutAsideAction)) {
    return ["calendar", firstDay(actions, isCalendarAction)];
  }
  if (actions.some(isReportedAction)) return ["reported", firstDay(actions, isReportedAction)];
  return ["committee", introducedDate];
};

/** How far the bill got, from the facts of its manifest row and its actions (the rules are at the top of this file). */
export const billStageFacts = (input: BillStageInput): BillStageFacts => {
  const actions = Array.isArray(input.actions)
    ? input.actions.filter((action): action is LooseAction => action !== null && typeof action === "object")
    : [];
  const [stage, stageOn] = stageAndDay(input, actions);
  const lastFloorOn = daysOf(actions, isFloorStep).at(-1);
  return { stage, ...(stageOn !== null ? { stageOn } : {}), ...(lastFloorOn !== undefined ? { lastFloorOn } : {}) };
};

const GROUPS_OF_STAGE = new Map(BILL_STAGE_TABLE_V1.stages.map((entry) => [entry.stage, entry]));

/** The stage's group in the shared table, while its Congress sits or once it has ended. */
export const billStageGroup = (stage: BillStageV1, congressEnded: boolean): BillStageGroupV1 => {
  const entry = GROUPS_OF_STAGE.get(stage);
  // check-contracts.mjs fails a table without every stage, and the type allows no other.
  if (!entry) throw new Error(`The stage table has no ${stage}`);
  return congressEnded ? entry.endedGroup : entry.group;
};
