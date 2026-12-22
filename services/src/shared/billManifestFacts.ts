import type { BillsManifestLatestActionV1 } from "../contracts";
import { isVetoAction } from "./billOutcomes";
import { calendarDay } from "./calendarDay";

// Facts of a bill that CreateBillsManifest copies onto its manifest row from the processed bill (UX-29, UX-38), so the
// apps can rank and label a bill they have not opened: when it was introduced and what Congress did last. Its short
// titles, and congress.gov's own introduced date, come from the raw bill (createBillsManifest/rawBillFacts.ts, UX-39l).
// The chamber passages are billOutcomes.ts chamberPassageDates, and the ceremonial flag is
// commemorativeResolutions.ts. None of them is part of what dates the row (billVersionChange.ts reads the document, not
// the row), so writing them moves no row.

type LooseAction = { actionCode?: unknown; actionDate?: unknown; text?: unknown; type?: unknown };

const asAction = (value: unknown): LooseAction | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as LooseAction) : undefined;

const actionsOf = (actions: unknown): LooseAction[] =>
  Array.isArray(actions) ? actions.map(asAction).filter((action) => action !== undefined) : [];

const trimmedText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * The most actions a processed bill stores: one congress.gov page, the newest first (fetchRawBill's
 * CONGRESS_API_ACTIONS_PAGE_LIMIT, 250 unless set otherwise, which no stack does).
 */
export const STORED_ACTIONS_PAGE = 250;

/**
 * The day the bill was introduced (YYYY-MM-DD): `documentIntroducedDate` (congress.gov's introducedDate) when it is a
 * calendar day, else the earliest calendar day among the actions, else null. No processed bill carries congress.gov's
 * introducedDate (it is on the raw bill only), so this is the earliest action, which the row has only until its raw
 * bill is read (createBillsManifest/rawBillFacts.ts, UX-39l). A bill with a full page of stored actions
 * (STORED_ACTIONS_PAGE) may have older ones that were never stored, and its earliest stored action can be weeks or
 * months after the introduction (a vote-a-rama fills the page in two days): it gets null rather than a day that would
 * make a long-running bill look new (UX-29's NEW).
 */
export const billIntroducedDate = (documentIntroducedDate: unknown, actions: unknown): string | null => {
  const stated = calendarDay(documentIntroducedDate);
  if (stated !== null) return stated;
  if (Array.isArray(actions) && actions.length >= STORED_ACTIONS_PAGE) return null;
  let earliest: string | null = null;
  for (const action of actionsOf(actions)) {
    const day = calendarDay(action.actionDate);
    if (day !== null && (earliest === null || day < earliest)) earliest = day;
  }
  return earliest;
};

// The action types the apps label an action without text by (BillDisplayFormatting.actionTypeLabel in billboard-ios,
// website/app.js ACTION_TYPE_LABELS), as their keys: lowercased, letters only. Only the keys: the labels are the apps'
// words, never sent.
const LABELLED_ACTION_TYPES = new Set([
  "introreferral",
  "committee",
  "calendars",
  "floor",
  "discharge",
  "president",
  "becamelaw",
  "veto",
  "resolvingdifferences",
]);

/** Whether the app lists an action without text by a label: a veto by its code (isVetoAction), else by its type. */
const hasTypeLabel = (action: LooseAction): boolean =>
  isVetoAction(action) ||
  LABELLED_ACTION_TYPES.has(
    trimmedText(action.type)
      .toLowerCase()
      .replace(/[^a-z]/g, ""),
  );

/**
 * The bill's latest action for its manifest row: the one the app's bill page and the website show as Latest action,
 * the last of BillDisplayFormatting.timelineActions (billboard-ios) and of website/app.js timelineActions (UX-43).
 * Of the actions, those of the greatest actionDate (as trimmed text), then the first listed: congress.gov lists the
 * newest first, and the stored order is the only one that holds for a whole day, since many Library of Congress lines
 * have no time ("Presented to President.", "Signed by President.", "Became Public Law ..."). actionTime is not read: by
 * time, the day a bill became law named a House procedural step. An action without text counts only when no action of
 * its date has text and the app has a label for it (hasTypeLabel). A veto line (31000, 30000) of the same date and text
 * (case aside) is taken in its place, as the app takes it over the House's E30000 line.
 *
 * The text is congress.gov's, trimmed, citations included; it is left out when that action has none (the app then shows
 * its type). Null when there is no such action, or when its date is not a calendar day: the row then names no action
 * rather than one the app does not show.
 */
export const latestManifestAction = (actions: unknown): BillsManifestLatestActionV1 | null => {
  const list = actionsOf(actions);
  const dateOf = (action: LooseAction): string => trimmedText(action.actionDate);
  const datesWithText = new Set(list.filter((action) => trimmedText(action.text)).map(dateOf));
  const listed = list.filter((action) =>
    trimmedText(action.text) ? true : !datesWithText.has(dateOf(action)) && hasTypeLabel(action),
  );
  let latest: LooseAction | undefined;
  for (const action of listed) {
    // Only a greater date replaces it, so of one date the first listed stays.
    if (latest === undefined || dateOf(action) > dateOf(latest)) latest = action;
  }
  if (latest === undefined) return null;
  const chosen = latest;
  const line = trimmedText(chosen.text).toLowerCase();
  const veto =
    line && !isVetoAction(chosen)
      ? listed.find(
          (action) =>
            isVetoAction(action) &&
            dateOf(action) === dateOf(chosen) &&
            trimmedText(action.text).toLowerCase() === line,
        )
      : undefined;
  const shown = veto ?? chosen;
  const day = calendarDay(shown.actionDate);
  if (day === null) return null;
  const text = trimmedText(shown.text);
  return { actionDate: day, ...(text ? { text } : {}) };
};
