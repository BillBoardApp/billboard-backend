#!/usr/bin/env node

// Rewrites src/handlers/fetchCongressMembersManifest/seatHolders.json: who held each House and Senate seat since the
// 119th Congress began. GET /congress-members-manifest sends part of it, so the app can say how a seat voted on a past day.
//
//   npm run update:seat-history -- --current <file> --historical <file> --read-on <YYYY-MM-DD>
//
// The files are legislators-current.json and legislators-historical.json, public-domain data from
// https://unitedstates.github.io/congress-legislators/. Download both first, on the same day, and give that day as
// --read-on: this script makes no network call. The file keeps bioguide IDs and days only, never a name. It lists the
// House's 435 seats, the 6 seats of DC and the territories (whose delegates are in the members list too) and the
// Senate's 100.
//
// Run it when a seat changes hands or falls empty, and in the first days of a new Congress. A file that is out of date
// leaves something out; it does not make a seat look empty (seatHistory.ts says why).
//
// It writes nothing, and exits with status 1, when:
//   - --read-on is after today: an empty seat would be counted past what the source knows;
//   - a file is not in the expected shape, or two members hold one seat at once;
//   - a member is in both files: the two downloads are of different days, and the older one has a term that is out of date;
//   - a seat is missing: each state needs its two Senate classes and its House seats without a hole, 441 in all;
//   - a holder the file has now for a seat would be gone from it. When the two downloads are of different days, a member
//     who left can also be in neither, and their days would read as empty. If the source has corrected a mistake, make the
//     same correction in seatHolders.json by hand first;
//   - a seat would be empty from the day after a special election the source had scheduled as an appointed senator's end.
//     The senator may serve past it before the source says so. Check the Senate's list, and wait for the source;
//   - the new file and the source disagree about who held any seat on any day.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  addDays,
  emptyStretches,
  type HouseSeat,
  parseSeatHistory,
  type Seat,
  type SeatHistory,
  type SeatHolder,
  seatName,
  type SenateSeat,
} from "../src/handlers/fetchCongressMembersManifest/seatHistory";
import { calendarDay } from "../src/shared/calendarDay";
import { SENATE_CLASSES_BY_STATE, type SenateClass } from "../src/shared/senateTerms";

/** Not seatHistory.json: beside seatHistory.ts, Node would load that name in place of the module. */
export const SEAT_HOLDERS_FILE = join(__dirname, "../src/handlers/fetchCongressMembersManifest/seatHolders.json");
const SOURCE = "https://unitedstates.github.io/congress-legislators/";
/** The day the 119th Congress began. A term that ended that day belongs to the 118th. */
const FIRST_DAY = "2025-01-03";
/** 435 for the states, and one each for DC, American Samoa, Guam, the Northern Marianas, Puerto Rico and the Virgin Islands. */
const HOUSE_SEATS = 441;

const USAGE = `Usage: npm run update:seat-history -- --current <file> --historical <file> --read-on <YYYY-MM-DD>

  --current <file>      legislators-current.json, already downloaded
  --historical <file>   legislators-historical.json, already downloaded
  --read-on <day>       The day both were downloaded
  --help                Show this text

Source: ${SOURCE}`;

export interface CliOptions {
  help: boolean;
  current: string | null;
  historical: string | null;
  readOn: string | null;
}

const isDay = (value: unknown): value is string => typeof value === "string" && calendarDay(value) === value;

export const parseArgs = (argv: readonly string[]): CliOptions => {
  const options: CliOptions = { help: false, current: null, historical: null, readOn: null };
  const names = { "--current": "current", "--historical": "historical", "--read-on": "readOn" } as const;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    const [flag, inline] = arg.split(/=(.*)/s);
    if (!Object.hasOwn(names, flag)) throw new Error(`Unknown argument: ${arg}`);
    const value = inline ?? argv[(index += 1)];
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    options[names[flag as keyof typeof names]] = value;
  }
  if (options.readOn !== null && !isDay(options.readOn)) {
    throw new Error(`--read-on needs a day as YYYY-MM-DD, not ${options.readOn}`);
  }
  return options;
};

type SeatPlace = Omit<HouseSeat, "holders"> | Omit<SenateSeat, "holders">;

/** One term of one member, as the source gives it. */
export interface SourceTerm {
  place: SeatPlace;
  bioguideId: string;
  start: string;
  end: string;
  /** The end is the day of a special election, which the source gives an appointed senator before it comes. */
  endWasScheduled: boolean;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

const placeOf = ({ type, state, district, class: senateClass }: Record<string, unknown>): SeatPlace | null => {
  if (typeof state !== "string" || !/^[A-Z]{2}$/.test(state)) return null;
  if (type === "rep" && Number.isInteger(district) && Number(district) >= 0) {
    return { state, district: Number(district) };
  }
  if (type === "sen" && [1, 2, 3].includes(Number(senateClass))) {
    return { state, senateClass: Number(senateClass) as SenateClass };
  }
  return null;
};

/** The terms of one source file that touch the period from FIRST_DAY to the read day. Throws on one it cannot read. */
export const readTerms = (legislators: unknown, label: string, readOn: string): SourceTerm[] => {
  if (!Array.isArray(legislators)) throw new Error(`${label}: not a list of legislators`);
  return legislators.flatMap((legislator: unknown, index) => {
    const { id, terms } = asRecord(legislator);
    const bioguideId = asRecord(id).bioguide;
    if (typeof bioguideId !== "string" || !Array.isArray(terms)) {
      throw new Error(`${label}: entry ${index} has no bioguide ID or no terms`);
    }
    return terms.flatMap((value: unknown): SourceTerm[] => {
      const term = asRecord(value);
      const { start, end } = term;
      if (!isDay(start) || !isDay(end)) throw new Error(`${label}: a term of ${bioguideId} has no start or end day`);
      if (end <= FIRST_DAY || start > readOn) return [];
      const place = placeOf(term);
      if (!place) throw new Error(`${label}: a term of ${bioguideId} names no seat`);
      return [{ place, bioguideId, start, end, endWasScheduled: term["end-type"] === "special-election" }];
    });
  });
};

const byCode = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The file's contents from the source's terms, sorted. An end after the read day has not happened yet, so it is left out. */
export const buildSeatHistory = (terms: readonly SourceTerm[], readOn: string): SeatHistory => {
  const seats = new Map<string, Seat>();
  const inOrder = [...terms].sort((a, b) => byCode(a.start, b.start) || byCode(a.end, b.end));
  for (const { place, bioguideId, start, end } of inOrder) {
    const name = seatName(place);
    const seat = seats.get(name) ?? { ...place, holders: [] };
    seats.set(name, seat);

    const stretch: SeatHolder = {
      bioguideId,
      start: start < FIRST_DAY ? FIRST_DAY : start,
      ...(end <= readOn ? { end } : {}),
    };
    const last = seat.holders.at(-1);
    // A member who was elected to the seat they were appointed to, or reelected, never left it.
    if (last?.bioguideId === bioguideId && last.end !== undefined && stretch.start <= addDays(last.end, 1)) {
      seat.holders[seat.holders.length - 1] = { ...stretch, start: last.start };
    } else {
      seat.holders.push(stretch);
    }
  }

  const all = [...seats.values()];
  return {
    source: SOURCE,
    from: FIRST_DAY,
    readOn,
    house: all
      .filter((seat): seat is HouseSeat => "district" in seat)
      .sort((a, b) => byCode(a.state, b.state) || a.district - b.district),
    senate: all
      .filter((seat): seat is SenateSeat => "senateClass" in seat)
      .sort((a, b) => byCode(a.state, b.state) || a.senateClass - b.senateClass),
  };
};

/** One seat a line, so a review of the change shows the seats that changed. */
export const renderSeatHistory = ({ source, from, readOn, house, senate }: SeatHistory): string => {
  const lines = (seats: readonly Seat[]) => seats.map((seat) => `    ${JSON.stringify(seat)}`).join(",\n");
  return `{
  "source": ${JSON.stringify(source)},
  "from": ${JSON.stringify(from)},
  "readOn": ${JSON.stringify(readOn)},
  "house": [
${lines(house)}
  ],
  "senate": [
${lines(senate)}
  ]
}
`;
};

export type SeatAnswer = { kind: "holder"; bioguideIds: string[] } | { kind: "empty" } | { kind: "unknown" };

/**
 * Who held a seat of `history` on `day`, by the rules a client follows on the part it is sent. Two members on a day the
 * seat changed hands: the day one left and the day the next came both count as theirs.
 */
export const whoHeldSeat = (history: SeatHistory, seat: Seat, day: string): SeatAnswer => {
  if (day < history.from || day > history.readOn) return { kind: "unknown" };
  const holders = seat.holders.filter(({ start, end }) => start <= day && (end === undefined || day <= end));
  if (holders.length > 0) return { kind: "holder", bioguideIds: holders.map(({ bioguideId }) => bioguideId) };
  const isEmpty = emptyStretches(seat, history).some(({ from, through }) => from <= day && day <= through);
  return { kind: isEmpty ? "empty" : "unknown" };
};

/** Seats the source should have and does not, or has and should not. */
export const completenessProblems = ({ house, senate }: SeatHistory): string[] => {
  const problems: string[] = [];
  if (house.length !== HOUSE_SEATS) problems.push(`${house.length} House seats, not ${HOUSE_SEATS}`);
  for (const [state, seats] of Map.groupBy(house, (seat) => seat.state)) {
    const districts = seats.map((seat) => seat.district);
    // An at-large seat is 0 and alone; a state's other seats count up from 1.
    const first = districts[0] === 0 ? 0 : 1;
    const hasHole = districts.some((district, index) => district !== first + index);
    if (hasHole || (first === 0 && districts.length > 1))
      problems.push(`${state} has House seats ${districts.join(", ")}`);
  }
  const senateByState = Map.groupBy(senate, (seat) => seat.state);
  for (const state of new Set([...Object.keys(SENATE_CLASSES_BY_STATE), ...senateByState.keys()])) {
    const classes = (senateByState.get(state) ?? []).map((seat) => seat.senateClass).join(", ");
    const expected = (SENATE_CLASSES_BY_STATE[state] ?? []).join(", ");
    if (classes !== expected)
      problems.push(`${state} has Senate classes ${classes || "none"}, not ${expected || "any"}`);
  }
  return problems;
};

/**
 * Every day on which the new file and the source's own terms disagree about a seat. A day no term covers must read as
 * empty when someone took the seat later, and never as held.
 */
export const sourceMismatches = (history: SeatHistory, terms: readonly SourceTerm[]): string[] => {
  const termsBySeat = Map.groupBy(terms, ({ place }) => seatName(place));
  const describe = (answer: SeatAnswer) => (answer.kind === "holder" ? answer.bioguideIds.join(" and ") : answer.kind);
  const mismatches: string[] = [];
  for (const seat of [...history.house, ...history.senate]) {
    const seatTerms = termsBySeat.get(seatName(seat)) ?? [];
    for (let day = history.from; day <= history.readOn; day = addDays(day, 1)) {
      const inFile = whoHeldSeat(history, seat, day);
      const inSource = [
        ...new Set(seatTerms.filter(({ start, end }) => start <= day && day <= end).map((term) => term.bioguideId)),
      ];
      const agrees =
        inSource.length > 0
          ? inFile.kind === "holder" && inFile.bioguideIds.toSorted().join() === inSource.toSorted().join()
          : inFile.kind === "empty" || (inFile.kind === "unknown" && !seatTerms.some(({ start }) => start > day));
      if (!agrees) {
        const expected = inSource.join(" and ") || "empty";
        mismatches.push(`${seatName(seat)} on ${day}: the file says ${describe(inFile)}, the source ${expected}`);
      }
    }
  }
  return mismatches;
};

/** Members with a term in both files. The source moves a member from one to the other, so one of the files is older. */
const inBothFiles = (current: readonly SourceTerm[], historical: readonly SourceTerm[]): string[] => {
  const past = new Set(historical.map((term) => term.bioguideId));
  return [...new Set(current.map((term) => term.bioguideId))].filter((bioguideId) => past.has(bioguideId));
};

/** Holders the file before has for a seat and the new one has not. Who held a seat on a past day does not change. */
export const missingHolders = (before: SeatHistory, after: SeatHistory): string[] => {
  const holderKeys = (seat: Seat) => seat.holders.map(({ bioguideId }) => `${seatName(seat)} ${bioguideId}`);
  const kept = new Set([...after.house, ...after.senate].flatMap(holderKeys));
  return [...before.house, ...before.senate].flatMap((seat) =>
    seat.holders
      .filter(({ bioguideId }) => !kept.has(`${seatName(seat)} ${bioguideId}`))
      .map(
        ({ bioguideId, start }) =>
          `${seatName(seat)} no longer lists ${bioguideId}, who held it from ${start}: ` +
          `were both files downloaded on ${after.readOn}?`,
      ),
  );
};

/** Empty stretches that rest on an end the source had scheduled, which may not be the day the senator left. */
export const scheduledEndGaps = (history: SeatHistory, terms: readonly SourceTerm[]): string[] => {
  const scheduledEnds = new Set(
    terms.filter((term) => term.endWasScheduled).map(({ place, end }) => `${seatName(place)} ${end}`),
  );
  return [...history.house, ...history.senate].flatMap((seat) =>
    emptyStretches(seat, history)
      .filter(({ from }) => scheduledEnds.has(`${seatName(seat)} ${addDays(from, -1)}`))
      .map(
        ({ from, through }) =>
          `${seatName(seat)} would be empty from ${from} to ${through}, after an end scheduled for a special election: ` +
          "check who held it, and wait for the source to say so",
      ),
  );
};

const summary = (history: SeatHistory): string => {
  const seats: Seat[] = [...history.house, ...history.senate];
  const changed = seats.filter((seat) => seat.holders.length > 1).length;
  const emptyNow = seats.filter((seat) => whoHeldSeat(history, seat, history.readOn).kind === "empty");
  const stretches = seats.reduce((sum, seat) => sum + emptyStretches(seat, history).length, 0);
  return (
    `${seats.length} seats (${history.house.length} House, ${history.senate.length} Senate), ${changed} with more than ` +
    `one holder; ${stretches} empty stretches, ${emptyNow.length} not over on ${history.readOn}` +
    (emptyNow.length > 0 ? ` (${emptyNow.map(seatName).join(", ")})` : "")
  );
};

export interface UpdateDeps {
  readFile?: (path: string) => string;
  writeFile?: (path: string, text: string) => void;
  log?: (line: string) => void;
  /** Today in UTC. Only checked against the read day, never written. */
  today?: string;
}

/** Builds, checks and writes the file. Returns false, with nothing written, when it refuses. */
export const runUpdate = (options: CliOptions, deps: UpdateDeps = {}): boolean => {
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const writeFile = deps.writeFile ?? ((path: string, text: string) => writeFileSync(path, text, "utf8"));
  const log = deps.log ?? ((line: string) => console.log(line));
  const today = deps.today ?? new Date().toISOString().slice(0, 10);
  const { current, historical, readOn } = options;

  const refuse = (problems: readonly string[]): false => {
    for (const problem of problems.slice(0, 20)) log(`Refused: ${problem}`);
    if (problems.length > 20) log(`Refused: ${problems.length - 20} more problems`);
    log("Nothing written.");
    return false;
  };

  if (!current || !historical || !readOn) return refuse(["--current, --historical and --read-on are all needed"]);
  if (readOn > today) return refuse([`--read-on ${readOn} is after today, ${today}`]);

  let terms: SourceTerm[];
  let text: string;
  let history: SeatHistory;
  let before: SeatHistory;
  try {
    const currentTerms = readTerms(JSON.parse(readFile(current)), "current", readOn);
    const historicalTerms = readTerms(JSON.parse(readFile(historical)), "historical", readOn);
    const twice = inBothFiles(currentTerms, historicalTerms);
    if (twice.length > 0) {
      return refuse(twice.map((id) => `${id} is in both files: were both downloaded on ${readOn}?`));
    }
    terms = [...currentTerms, ...historicalTerms];
    text = renderSeatHistory(buildSeatHistory(terms, readOn));
    // Read back as the Lambda reads it, so what is checked below is what ships.
    history = parseSeatHistory(JSON.parse(text));
    before = parseSeatHistory(JSON.parse(readFile(SEAT_HOLDERS_FILE)));
  } catch (error) {
    return refuse([error instanceof Error ? error.message : String(error)]);
  }
  // The day-by-day ones come last: a single seat can give hundreds of them.
  const problems = [
    ...missingHolders(before, history),
    ...completenessProblems(history),
    ...scheduledEndGaps(history, terms),
    ...sourceMismatches(history, terms),
  ];
  if (problems.length > 0) return refuse(problems);

  writeFile(SEAT_HOLDERS_FILE, text);
  log(summary(history));
  log(`Wrote ${SEAT_HOLDERS_FILE}. Review the diff and ship it with the next deploy.`);
  return true;
};

if (require.main === module) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log(USAGE);
    else if (!runUpdate(options)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
  }
}
