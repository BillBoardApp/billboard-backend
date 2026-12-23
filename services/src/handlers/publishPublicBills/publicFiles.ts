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
} from "../../contracts";
import { canonicalSubCategory } from "../../models/categories";
import { parseBillGuid } from "../../shared/billCompanions";
import { billStageGroup } from "../../shared/billStages";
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
}

/** The index of a run, and the files that have to be written for it. */
export const planPublicFiles = (input: PublicFilesInput): PublicFilesPlan => {
  const { list, lastCheckedAt, browseEnabled, previous, atMs } = input;
  const pairs = list.companionGroups ?? [];
  const byCongress = new Map<number, PublicBillV1[]>();
  for (const row of list.bills) {
    const bill = toPublicBill(row, atMs);
    if (!bill) continue;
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

  return {
    index: {
      lastCheckedAt,
      browseEnabled,
      recent: { file: recent.name, since, count: recentBills.length },
      congresses,
    },
    files,
    withoutStage,
  };
};
