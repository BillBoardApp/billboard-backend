import { createHash } from "node:crypto";
import {
  BILL_STAGE_TABLE_V1,
  type BillsManifestItemV1,
  type BillsManifestV1,
  type CompanionGroupV1,
  type PublicBillsCongressV1,
  type PublicBillsFileV1,
  type PublicBillsGroupCountV1,
  type PublicBillsIndexV1,
  type PublicBillV1,
  type PublicHouseListV1,
} from "../../contracts";
import { canonicalSubCategory } from "../../models/categories";
import { parseBillGuid } from "../../shared/billCompanions";
import { billStageGroup } from "../../shared/billStages";
import type { HouseWeek } from "../../shared/houseWeeklyList";
import { congressInSessionAt } from "../../shared/memberCounters";

// What the public bill files hold (contracts: public-bills-index and public-bills-file). Everything here is pure; the
// reading and writing is in index.ts.

/** The first Congress whose bills the project covers in full; one stray bill of the 115th is in the private list. */
export const FIRST_PUBLIC_CONGRESS = 119;
/** The recent file holds the bills something happened to in the last 4 weeks, counted in whole UTC days. */
const RECENT_DAYS = 28;
/** A Congress's file is large, so it is written again at most this often. The recent file carries what is new. */
const CONGRESS_FILE_MIN_AGE_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const congressEnded = (congress: number, atMs: number): boolean => congress < congressInSessionAt(atMs);

/**
 * A row of the private list as a public bill, or null for one that is not published: an unknown guid, or a Congress
 * before FIRST_PUBLIC_CONGRESS. Each field is copied by name, so one that is added to the list stays private until it
 * is named here and in the contract. The number comes from the guid, because some rows spell the type as a slug.
 */
export const toPublicBill = (row: BillsManifestItemV1, atMs: number): PublicBillV1 | null => {
  const parsed = parseBillGuid(row.guid);
  const congress = Number(parsed?.congress);
  if (!parsed || congress < FIRST_PUBLIC_CONGRESS) return null;
  const { latestAction, stage } = row;
  return {
    guid: row.guid,
    congress: parsed.congress,
    billType: parsed.billType,
    billNumber: parsed.billNumber,
    title: row.title ?? "",
    ...(row.shortTitles?.length ? { shortTitles: row.shortTitles } : {}),
    subCategories: [...new Set((row.subCategories ?? []).map((name) => canonicalSubCategory(name)))],
    lifeAreas: row.lifeAreas ?? [],
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    ...(row.introducedDate ? { introducedDate: row.introducedDate } : {}),
    ...(latestAction
      ? {
          latestAction: {
            actionDate: latestAction.actionDate,
            ...(latestAction.text ? { text: latestAction.text } : {}),
          },
        }
      : {}),
    ...(row.billStatus ? { billStatus: row.billStatus } : {}),
    ...(row.vetoed ? { vetoed: true } : {}),
    ...(row.isCommemorative ? { isCommemorative: true } : {}),
    ...(row.passedHouseOn ? { passedHouseOn: row.passedHouseOn } : {}),
    ...(row.passedSenateOn ? { passedSenateOn: row.passedSenateOn } : {}),
    ...(stage ? { stage } : {}),
    ...(row.stageOn ? { stageOn: row.stageOn } : {}),
    ...(row.lastFloorOn ? { lastFloorOn: row.lastFloorOn } : {}),
    ...(stage ? { group: billStageGroup(stage, congressEnded(congress, atMs)) } : {}),
  };
};

/**
 * The newest first, then by guid. The private list puts the In the news bills first, so its order must not be kept: it
 * would show which bills those are.
 */
const newestFirst = (left: PublicBillV1, right: PublicBillV1): number =>
  (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "") || left.guid.localeCompare(right.guid);

const STAGE_ORDER = new Map(BILL_STAGE_TABLE_V1.stages.map(({ stage }, index) => [stage, index]));
/** How far along a bill is: smaller is further, as in the stage table. A bill without a stage comes last. */
const stageRank = (bill: PublicBillV1): number => (bill.stage && STAGE_ORDER.get(bill.stage)) ?? STAGE_ORDER.size;

/**
 * How many bills of one Congress are in each group, every group of the table in its order. A pair of identical bills
 * counts once, in the group of the bill that got furthest. Bills (or pairs) without a stage are counted apart.
 */
export const countGroups = (
  bills: readonly PublicBillV1[],
  companionGroups: readonly CompanionGroupV1[],
  ended: boolean,
): { counts: PublicBillsGroupCountV1[]; withoutStage: number } => {
  const primaryOf = new Map(
    companionGroups.flatMap(({ primaryGuid, memberGuids }) => memberGuids.map((guid) => [guid, primaryGuid] as const)),
  );
  const furthest = new Map<string, PublicBillV1>();
  for (const bill of bills) {
    const key = primaryOf.get(bill.guid) ?? bill.guid;
    const kept = furthest.get(key);
    if (!kept || stageRank(bill) < stageRank(kept)) furthest.set(key, bill);
  }
  const totals = new Map<PublicBillV1["group"], number>();
  for (const { group } of furthest.values()) totals.set(group, (totals.get(group) ?? 0) + 1);
  const entries = ended ? BILL_STAGE_TABLE_V1.endedGroups : BILL_STAGE_TABLE_V1.groups;
  return {
    counts: entries.map(({ group }) => ({ group, count: totals.get(group) ?? 0 })),
    withoutStage: totals.get(undefined) ?? 0,
  };
};

/**
 * The House's weekly lists a reader may show at `atMs`, each with the bills that still wait for the House's vote, and the
 * listed bills left out because the files do not hold them. In the index, not on the bills: the index is written every
 * run, so a bill leaves with the next one, while a Congress's file can be 6 hours old. A passage congress.gov dates in
 * the week counts too, for one that the House's record did not name. The list mostly says that a bill came back with
 * changes, and when it does not, the bill's own record does (H.R. 6500 on the list of August 31, 2026).
 */
const publicHouseLists = (
  weeks: readonly HouseWeek[],
  published: ReadonlyMap<string, PublicBillV1>,
  atMs: number,
): { houseLists: PublicHouseListV1[]; leftOut: string[] } => {
  const leftOut: string[] = [];
  const houseLists = weeks
    .filter(({ showUntil }) => Date.parse(showUntil) > atMs)
    .map(
      ({ weekOf, readAt, showUntil, bills }): PublicHouseListV1 => ({
        weekOf,
        readAt,
        showUntil,
        bills: bills.flatMap(({ guid, senateChanges, voted }) => {
          const bill = published.get(guid);
          if (!bill) leftOut.push(guid);
          const passedHouseOn = bill?.passedHouseOn ?? "";
          if (!bill || voted || passedHouseOn >= weekOf) return [];
          const cameBack = senateChanges || (bill.stage === "passed_both_differ" && passedHouseOn !== "");
          return [{ guid: bill.guid, ...(cameBack ? { senateChanges: true as const } : {}) }];
        }),
      }),
    )
    .filter(({ bills }) => bills.length > 0);
  return { houseLists, leftOut };
};

/** A file to write, beside the index. */
export interface PublicFile {
  name: string;
  json: string;
}

/** The file with these bills and the pairs among them, named by its contents. */
const publicFile = (
  prefix: string,
  bills: readonly PublicBillV1[],
  companionGroups: readonly CompanionGroupV1[],
): PublicFile => {
  const held = new Set(bills.map(({ guid }) => guid));
  const file: PublicBillsFileV1 = {
    bills: bills.toSorted(newestFirst),
    companionGroups: companionGroups
      .filter(({ memberGuids }) => memberGuids.some((guid) => held.has(guid)))
      .map(({ primaryGuid, memberGuids, relationship }) => ({ primaryGuid, memberGuids, relationship })),
  };
  const json = JSON.stringify(file);
  return { name: `${prefix}-${createHash("sha256").update(json).digest("hex").slice(0, 16)}.json`, json };
};

export interface PublicFilesInput {
  list: BillsManifestV1;
  /** When the private list was last checked (ISO). */
  lastCheckedAt: string;
  browseEnabled: boolean;
  /** The House's weekly lists as HouseWeeklyListPoller last left them; empty for none. */
  houseWeeks: readonly HouseWeek[];
  /** The index readers have now; null for none. */
  previous: PublicBillsIndexV1 | null;
  atMs: number;
}

export interface PublicFilesPlan {
  index: PublicBillsIndexV1;
  /** The files to write before the index names them. */
  files: PublicFile[];
  /** Bills, or pairs, in no group because the server has not worked out their stage. */
  withoutStage: number;
  /** Bills on the House's weekly lists that the files do not hold. */
  houseListsLeftOut: string[];
}

/** The index of a run, and the files that have to be written for it. */
export const planPublicFiles = (input: PublicFilesInput): PublicFilesPlan => {
  const { list, lastCheckedAt, browseEnabled, houseWeeks, previous, atMs } = input;
  const pairs = list.companionGroups ?? [];
  const byCongress = new Map<number, PublicBillV1[]>();
  /** By guid without a text-version suffix, as the House's lists name them. */
  const published = new Map<string, PublicBillV1>();
  for (const row of list.bills) {
    const bill = toPublicBill(row, atMs);
    if (!bill) continue;
    published.set(`BILLS-${bill.congress}${bill.billType}${bill.billNumber}`, bill);
    const congress = Number(bill.congress);
    const bills = byCongress.get(congress);
    if (bills) bills.push(bill);
    else byCongress.set(congress, [bill]);
  }
  // Something is wrong with the list then, and an index without bills would empty every reader's screen.
  if (byCongress.size === 0) {
    throw new Error(`The bill list has no bill of the ${FIRST_PUBLIC_CONGRESS}th Congress or later`);
  }

  const since = new Date(atMs - RECENT_DAYS * DAY_MS).toISOString().slice(0, 10);
  const recentBills = [...byCongress.values()].flat().filter(({ updatedAt }) => (updatedAt ?? "") >= since);
  const recent = publicFile("recent", recentBills, pairs);
  const files = recent.name === previous?.recent.file ? [] : [recent];

  let withoutStage = 0;
  const congresses = [...byCongress]
    .sort(([left], [right]) => right - left)
    .map(([congress, bills]): PublicBillsCongressV1 => {
      const ended = congressEnded(congress, atMs);
      const file = publicFile(`congress-${congress}`, bills, pairs);
      const before = previous?.congresses.find((entry) => entry.congress === congress);
      // The end of a Congress moves its bills to other groups, so the file then follows at once.
      const keep =
        before?.ended === ended &&
        (before.file === file.name || atMs - Date.parse(before.writtenAt) < CONGRESS_FILE_MIN_AGE_MS);
      if (!keep) files.push(file);
      const { counts, withoutStage: uncounted } = countGroups(bills, pairs, ended);
      withoutStage += uncounted;
      return {
        congress,
        ended,
        file: keep ? before.file : file.name,
        writtenAt: keep ? before.writtenAt : new Date(atMs).toISOString(),
        count: bills.length,
        groups: counts,
      };
    });

  const { houseLists, leftOut } = publicHouseLists(houseWeeks, published, atMs);
  return {
    index: {
      lastCheckedAt,
      browseEnabled,
      recent: { file: recent.name, since, count: recentBills.length },
      congresses,
      ...(houseLists.length ? { houseLists } : {}),
    },
    files,
    withoutStage,
    houseListsLeftOut: leftOut,
  };
};
