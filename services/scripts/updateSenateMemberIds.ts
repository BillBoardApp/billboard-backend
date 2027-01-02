#!/usr/bin/env node

// Updates the checked-in table from the Senate's roll-call member IDs to Bioguide IDs, by which EnrichOfficialVotes and
// CongressMemberStats credit a Senate vote (src/shared/senateMemberIds.ts).
//
//   npm run update:senate-member-ids -- --current <legislators-current.json> --historical <legislators-historical.json>
//     --as-of <YYYY-MM-DD>
//
// Download the two files yourself from https://unitedstates.github.io/congress-legislators/ (public domain) and give
// their paths; the script makes no network call. --as-of is the day you downloaded them: the files carry no date.
//
// It rewrites src/shared/senateMemberIds.generated.ts: one row per senator the files give a Senate ID, in the order of
// the numbers, IDs only and no names. That is every senator who served since January 1989, where the Senate's numbers
// start, and not only those of the bills stored: a senator who comes back gets the old number again, and only a complete
// table lets EnrichOfficialVotes read a missing number as somebody new.
//
// It writes nothing, and exits with status 1, when:
//   - a file is not the list of people it should be, or a senator's ID has another shape (S and digits for the Senate's,
//     a letter and six digits for the Bioguide ID);
//   - an ID is there twice, either way;
//   - fewer than 100 current senators have a Senate ID (--vacant-seats <n> when n seats are vacant). In the first days
//     after a swearing-in the files may not have the new numbers yet: wait for them;
//   - an ID the checked-in table has is gone or is somebody else's (--allow-removals to accept that after a look);
//   - --as-of is not a day, is still to come, or is before the checked-in table's.
// Prints counts and what was added and removed. Review the diff and ship it with the next deploy: after a swearing-in,
// and before the Senate votes of a new Congress are relied on.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { voteRecordDayOf } from "../src/shared/memberVoteRecord";
import { isBioguideId } from "../src/shared/senateMemberIds";
import { SENATE_MEMBER_IDS, SENATE_MEMBER_IDS_SOURCE } from "../src/shared/senateMemberIds.generated";

export const SOURCE_URL = "https://unitedstates.github.io/congress-legislators/";
export const CURRENT_FILE = "legislators-current.json";
export const HISTORICAL_FILE = "legislators-historical.json";
export const GENERATED_FILE = join(__dirname, "../src/shared/senateMemberIds.generated.ts");
export const SENATE_SEATS = 100;

const USAGE = `Usage: npm run update:senate-member-ids -- --current <path> --historical <path> --as-of <YYYY-MM-DD>

  --current <path>      ${CURRENT_FILE} from ${SOURCE_URL}
  --historical <path>   ${HISTORICAL_FILE} from the same place and day
  --as-of <day>         The day the two files were downloaded
  --vacant-seats <n>    Accept ${SENATE_SEATS} - n current senators with a Senate ID (default 0)
  --allow-removals      Accept that an ID the checked-in table has is gone or belongs to somebody else
  --help                Show this text`;

export interface CliOptions {
  help: boolean;
  currentPath: string;
  historicalPath: string;
  asOf: string;
  vacantSeats: number;
  allowRemovals: boolean;
}

export const parseArgs = (argv: readonly string[]): CliOptions => {
  const options: CliOptions = {
    help: false,
    currentPath: "",
    historicalPath: "",
    asOf: "",
    vacantSeats: 0,
    allowRemovals: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const valueOf = (what: string): string => {
      const value = argv[(index += 1)];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs ${what}`);
      return value;
    };
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--current") options.currentPath = valueOf("a file path");
    else if (arg === "--historical") options.historicalPath = valueOf("a file path");
    else if (arg === "--as-of") options.asOf = valueOf("a day (YYYY-MM-DD)");
    else if (arg === "--vacant-seats") {
      const value = valueOf("a whole number");
      if (!/^\d{1,2}$/.test(value)) throw new Error("--vacant-seats needs a whole number from 0 to 99");
      options.vacantSeats = Number(value);
    } else if (arg === "--allow-removals") options.allowRemovals = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.help && (!options.currentPath || !options.historicalPath || !options.asOf)) {
    throw new Error("--current, --historical and --as-of are all needed (--help shows them)");
  }
  return options;
};

// ── The people files ─────────────────────────────────────────────────────────

/** One Senate term: the state, and its first and last day (YYYY-MM-DD). */
export interface SenateTerm {
  state: string;
  start: string;
  end: string;
}

export interface Senator {
  bioguideId: string;
  /** The Senate's member ID, or null (senators who left before 1989). */
  senateId: string | null;
  lastName: string;
  terms: SenateTerm[];
}

type UnknownRecord = Record<string, unknown>;
const asRecord = (value: unknown): UnknownRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as UnknownRecord) : {};
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const isDay = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value) && voteRecordDayOf(value) === value;

/** The people of one file who were ever senators. Throws when the text is not such a list. */
export const parseSenators = (json: string, file: string): Senator[] => {
  const people: unknown = JSON.parse(json);
  if (!Array.isArray(people) || people.length === 0) throw new Error(`${file} is not a list of people`);
  const senators: Senator[] = [];
  for (const entry of people) {
    const person = asRecord(entry);
    const id = asRecord(person.id);
    const terms = (Array.isArray(person.terms) ? person.terms : [])
      .map(asRecord)
      .filter((term) => term.type === "sen")
      .map((term) => ({ state: text(term.state).toUpperCase(), start: text(term.start), end: text(term.end) }));
    if (terms.length === 0) continue;
    const bioguideId = text(id.bioguide);
    if (terms.some((term) => !/^[A-Z]{2}$/.test(term.state) || !isDay(term.start) || !isDay(term.end))) {
      throw new Error(`${file} has a Senate term without a state or its days (${bioguideId || "no Bioguide ID"})`);
    }
    senators.push({
      bioguideId,
      senateId: text(id.lis) || null,
      lastName: text(asRecord(person.name).last),
      terms,
    });
  }
  return senators;
};

// ── The table ────────────────────────────────────────────────────────────────

export type SenateMemberIds = Readonly<Record<string, string>>;

const senateNumber = (senateId: string): number => Number(senateId.slice(1));

/** The table's rows from the two files, in the order of the numbers, and every reason not to use them. */
export const buildSenateMemberIds = (
  current: readonly Senator[],
  historical: readonly Senator[],
  { asOf, vacantSeats }: Pick<CliOptions, "asOf" | "vacantSeats">,
): { ids: Record<string, string>; problems: string[] } => {
  const problems: string[] = [];
  const bySenateId = new Map<string, string>();
  const bioguideIds = new Set<string>();
  for (const { senateId, bioguideId } of [...current, ...historical]) {
    if (!senateId) continue;
    // A Bioguide ID can start with S as well, so one in the wrong field would pass the first test.
    if (!/^S\d+$/.test(senateId) || isBioguideId(senateId)) {
      problems.push(`"${senateId}" (${bioguideId}) is not a Senate member ID`);
    } else if (!isBioguideId(bioguideId)) problems.push(`"${bioguideId}" (${senateId}) is not a Bioguide ID`);
    else if (bySenateId.has(senateId)) problems.push(`${senateId} is there twice`);
    else if (bioguideIds.has(bioguideId)) problems.push(`${bioguideId} is there twice`);
    else {
      bySenateId.set(senateId, bioguideId);
      bioguideIds.add(bioguideId);
    }
  }
  const sitting = current.filter((senator) => senator.terms.some((term) => term.end >= asOf));
  const withId = sitting.filter((senator) => senator.senateId).length;
  if (withId < SENATE_SEATS - vacantSeats) {
    problems.push(
      `${withId} current senators have a Senate ID, ${sitting.length - withId} have none: ` +
        `${SENATE_SEATS - vacantSeats} are needed (--vacant-seats <n> when seats are vacant)`,
    );
  }
  const sorted = [...bySenateId].sort(([a], [b]) => senateNumber(a) - senateNumber(b) || (a < b ? -1 : 1));
  return { ids: Object.fromEntries(sorted), problems };
};

export interface TableSource {
  url: string;
  asOf: string;
  currentSha256: string;
  historicalSha256: string;
}

/** The text of senateMemberIds.generated.ts, as prettier leaves it. Deterministic for a given input. */
export const renderGeneratedModule = ({ source, ids }: { source: TableSource; ids: SenateMemberIds }): string =>
  [
    "// GENERATED by `npm run update:senate-member-ids` (services/scripts/updateSenateMemberIds.ts). Do not edit by hand.",
    "//",
    "// The Senate's roll-call member IDs (lis_member_id) and the Bioguide ID of the senator each belongs to, for every",
    "// senator who served since January 1989. IDs only: src/shared/senateMemberIds.ts says how they are used.",
    "",
    "export const SENATE_MEMBER_IDS_SOURCE = {",
    `  url: ${JSON.stringify(source.url)},`,
    "  /** The day the two files were downloaded: the table knows every senator up to it. */",
    `  asOf: ${JSON.stringify(source.asOf)},`,
    `  currentSha256: ${JSON.stringify(source.currentSha256)},`,
    `  historicalSha256: ${JSON.stringify(source.historicalSha256)},`,
    "};",
    "",
    "export const SENATE_MEMBER_IDS: Readonly<Record<string, string>> = {",
    ...Object.entries(ids).map(([senateId, bioguideId]) => `  ${senateId}: ${JSON.stringify(bioguideId)},`),
    "};",
    "",
  ].join("\n");

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export interface UpdateDeps {
  readFile?: (path: string) => string;
  writeFile?: (path: string, text: string) => void;
  /** The table to compare with (default: the checked-in one). */
  checkedIn?: { ids: SenateMemberIds; asOf: string };
  now?: () => Date;
  log?: (line: string) => void;
}

export interface UpdateResult {
  written: boolean;
  /** Why nothing was written (empty when written). */
  refused: string[];
  rows: number;
  added: string[];
  removed: string[];
}

const sample = (values: readonly string[], limit = 20): string =>
  values.length > limit
    ? `${values.slice(0, limit).join(", ")}, ... (${values.length - limit} more)`
    : values.join(", ");

export const runUpdate = (options: CliOptions, deps: UpdateDeps = {}): UpdateResult => {
  const log = deps.log ?? ((line: string) => console.log(line));
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const writeFile = deps.writeFile ?? ((path: string, value: string) => writeFileSync(path, value, "utf8"));
  const checkedIn = deps.checkedIn ?? { ids: SENATE_MEMBER_IDS, asOf: SENATE_MEMBER_IDS_SOURCE.asOf };
  const today = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);

  const currentText = readFile(options.currentPath);
  const historicalText = readFile(options.historicalPath);
  const { ids, problems } = buildSenateMemberIds(
    parseSenators(currentText, CURRENT_FILE),
    parseSenators(historicalText, HISTORICAL_FILE),
    options,
  );
  const added = Object.keys(ids).filter((senateId) => checkedIn.ids[senateId] === undefined);
  const removed = Object.keys(checkedIn.ids).filter((senateId) => ids[senateId] !== checkedIn.ids[senateId]);
  const refused = [...problems];
  if (!isDay(options.asOf) || options.asOf > today) refused.push(`--as-of ${options.asOf} is not a day up to today`);
  else if (options.asOf < checkedIn.asOf) {
    refused.push(`--as-of ${options.asOf} is before the checked-in table's ${checkedIn.asOf}`);
  }
  if (removed.length > 0 && !options.allowRemovals) {
    refused.push(`the checked-in table has IDs that are gone or somebody else's now: ${sample(removed)}`);
  }

  const result = { rows: Object.keys(ids).length, added, removed };
  log(
    `Senate member IDs ${Object.keys(checkedIn.ids).length} -> ${result.rows} (added ${added.length}, ` +
      `removed or changed ${removed.length}); as of ${checkedIn.asOf} -> ${options.asOf}`,
  );
  if (added.length > 0) log(`Added: ${sample(added)}`);
  if (removed.length > 0) log(`Removed or changed: ${sample(removed)}`);
  if (refused.length > 0) {
    for (const reason of refused) log(`Refused: ${reason}`);
    log("Nothing written.");
    return { written: false, refused, ...result };
  }

  const source = {
    url: SOURCE_URL,
    asOf: options.asOf,
    currentSha256: sha256Hex(currentText),
    historicalSha256: sha256Hex(historicalText),
  };
  writeFile(GENERATED_FILE, renderGeneratedModule({ source, ids }));
  log(`Wrote ${GENERATED_FILE}. Review the diff and ship it with the next deploy.`);
  return { written: true, refused: [], ...result };
};

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return;
  }
  if (!runUpdate(options).written) process.exitCode = 1;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Senate member ID update failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
