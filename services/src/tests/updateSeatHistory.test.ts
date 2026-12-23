import { readFileSync } from "node:fs";

import {
  buildSeatHistory,
  completenessProblems,
  missingHolders,
  parseArgs,
  readTerms,
  renderSeatHistory,
  runUpdate,
  scheduledEndGaps,
  SEAT_HOLDERS_FILE,
  sourceMismatches,
  whoHeldSeat,
} from "../../scripts/updateSeatHistory";
import { parseSeatHistory, seatName, type SeatHistory } from "../handlers/fetchCongressMembersManifest/seatHistory";
import { SENATE_CLASSES_BY_STATE } from "../shared/senateTerms";

/* `npm run update:seat-history`: made-up legislators in the source's shape, and the checked-in file itself. */

const READ_ON = "2026-12-22";

interface Term {
  type: "rep" | "sen";
  state: string;
  start: string;
  end: string;
  district?: number;
  class?: number;
  "end-type"?: string;
}

const person = (bioguide: string, ...terms: Term[]) => ({
  id: { bioguide },
  name: { first: "Not", last: "Copied" },
  terms: terms.map((term) => ({ party: "Not copied", phone: "Not copied", ...term })),
});
const rep = (state: string, district: number, start: string, end: string): Term => ({
  type: "rep",
  state,
  district,
  start,
  end,
});
const sen = (state: string, senateClass: number, start: string, end: string): Term => ({
  type: "sen",
  state,
  class: senateClass,
  start,
  end,
});

const build = (current: unknown, historical: unknown = [], readOn = READ_ON): SeatHistory =>
  buildSeatHistory([...readTerms(current, "current", readOn), ...readTerms(historical, "historical", readOn)], readOn);

const seatOf = (history: SeatHistory, name: string) => {
  const seat = [...history.house, ...history.senate].find((candidate) => seatName(candidate) === name);
  if (!seat) throw new Error(`no seat ${name}`);
  return seat;
};

describe("buildSeatHistory", () => {
  it("keeps ids and days only, clips the start to the first day and gives no end to a holder still in the seat", () => {
    const history = build([
      person("S000001", sen("SC", 2, "2021-01-03", "2027-01-03")),
      person("H000001", rep("WY", 0, "2023-01-03", "2025-01-03"), rep("WY", 0, "2025-01-03", "2027-01-03")),
    ]);
    expect(history).toEqual({
      source: "https://unitedstates.github.io/congress-legislators/",
      from: "2025-01-03",
      readOn: READ_ON,
      house: [{ state: "WY", district: 0, holders: [{ bioguideId: "H000001", start: "2025-01-03" }] }],
      senate: [{ state: "SC", senateClass: 2, holders: [{ bioguideId: "S000001", start: "2025-01-03" }] }],
    });
  });

  it("puts a seat's holders in order and gives the exact days they left and came", () => {
    const history = build(
      [person("H000002", rep("AZ", 7, "2025-11-12", "2027-01-03"))],
      [person("H000001", rep("AZ", 7, "2025-01-03", "2025-03-13"))],
    );
    expect(history.house[0].holders).toEqual([
      { bioguideId: "H000001", start: "2025-01-03", end: "2025-03-13" },
      { bioguideId: "H000002", start: "2025-11-12" },
    ]);
  });

  it("joins one member's terms that follow on, across an election or a new Congress, but not across a gap", () => {
    const seats = (first: string, second: string) =>
      build(
        [person("S000001", sen("FL", 3, "2025-01-21", first), sen("FL", 3, second, "2029-01-03"))],
        [],
        "2027-02-01",
      ).senate[0].holders;
    expect(seats("2026-11-03", "2026-11-04")).toEqual([{ bioguideId: "S000001", start: "2025-01-21" }]);
    expect(seats("2027-01-03", "2027-01-03")).toEqual([{ bioguideId: "S000001", start: "2025-01-21" }]);
    expect(seats("2026-11-03", "2026-11-05")).toHaveLength(2);
  });

  it("leaves out a term that ended on the first day, which was the Congress before's", () => {
    const history = build(
      [person("H000002", rep("WY", 0, "2025-01-03", "2027-01-03"))],
      [person("H000001", rep("WY", 0, "2023-01-03", "2025-01-03"))],
    );
    expect(history.house[0].holders).toEqual([{ bioguideId: "H000002", start: "2025-01-03" }]);
  });

  it("keeps an end on or before the read day, and leaves out a term that starts after it", () => {
    const terms = [
      person("H000001", rep("WY", 0, "2025-01-03", "2027-01-03")),
      person("H000002", rep("WY", 0, "2027-01-03", "2029-01-03")),
    ];
    expect(build(terms, [], "2027-01-02").house[0].holders).toEqual([{ bioguideId: "H000001", start: "2025-01-03" }]);
    expect(build(terms, [], "2027-01-03").house[0].holders).toEqual([
      { bioguideId: "H000001", start: "2025-01-03", end: "2027-01-03" },
      { bioguideId: "H000002", start: "2027-01-03" },
    ]);
  });

  it("sorts House seats by state and number and Senate seats by state and class", () => {
    const history = build([
      person("H000001", rep("TX", 10, "2025-01-03", "2027-01-03")),
      person("H000002", rep("TX", 9, "2025-01-03", "2027-01-03")),
      person("H000003", rep("AL", 1, "2025-01-03", "2027-01-03")),
      person("S000001", sen("OH", 3, "2025-01-03", "2027-01-03")),
      person("S000002", sen("OH", 1, "2025-01-03", "2031-01-03")),
    ]);
    expect([...history.house, ...history.senate].map(seatName)).toEqual([
      "AL-1",
      "TX-9",
      "TX-10",
      "OH class 1",
      "OH class 3",
    ]);
  });

  it.each<[string, unknown]>([
    ["something other than a list", { legislators: [] }],
    ["a member without a bioguide ID", [{ id: {}, terms: [rep("WY", 0, "2025-01-03", "2027-01-03")] }]],
    ["a member without terms", [{ id: { bioguide: "H000001" } }]],
    ["a term with no end", [{ id: { bioguide: "H000001" }, terms: [{ type: "rep", state: "WY", district: 0 }] }]],
    ["an end that is no day", [person("H000001", rep("WY", 0, "2025-01-03", "2027-02-30"))]],
    [
      "a term of another kind",
      [person("H000001", { ...rep("WY", 0, "2025-01-03", "2027-01-03"), type: "gov" as "rep" })],
    ],
    ["a state's name", [person("H000001", rep("Wyoming", 0, "2025-01-03", "2027-01-03"))]],
    [
      "a House term without a district",
      [person("H000001", { ...rep("WY", 0, "2025-01-03", "2027-01-03"), district: undefined })],
    ],
    ["a Senate class of 4", [person("S000001", sen("WY", 4, "2025-01-03", "2027-01-03"))]],
  ])("refuses %s", (_label, source) => {
    expect(() => readTerms(source, "current", READ_ON)).toThrow(/^current: /);
  });
});

describe("whoHeldSeat", () => {
  const history = build(
    [
      person("S000002", sen("SC", 2, "2026-07-14", "2027-01-03")),
      person("S000004", sen("OK", 2, "2026-11-30", "2027-01-03")),
    ],
    [
      person("S000001", sen("SC", 2, "2021-01-03", "2026-07-11")),
      person("S000003", sen("OK", 2, "2023-01-03", "2026-11-30")),
      person("H000001", rep("TX", 23, "2025-01-03", "2026-04-14")),
    ],
  );
  const holder = (...bioguideIds: string[]) => ({ kind: "holder", bioguideIds });

  it.each<[string, string, unknown]>([
    ["SC class 2", "2025-01-02", { kind: "unknown" }],
    ["SC class 2", "2025-01-03", holder("S000001")],
    ["SC class 2", "2026-07-11", holder("S000001")],
    ["SC class 2", "2026-07-12", { kind: "empty" }],
    ["SC class 2", "2026-07-13", { kind: "empty" }],
    ["SC class 2", "2026-07-14", holder("S000002")],
    ["SC class 2", "2026-12-22", holder("S000002")],
    ["SC class 2", "2026-12-23", { kind: "unknown" }],
    // The seat changed hands within the day: either may have voted.
    ["OK class 2", "2026-11-30", holder("S000003", "S000004")],
    ["TX-23", "2026-04-15", { kind: "empty" }],
    ["TX-23", "2026-12-22", { kind: "empty" }],
    ["TX-23", "2026-12-23", { kind: "unknown" }],
  ])("%s on %s", (name, day, expected) => {
    expect(whoHeldSeat(history, seatOf(history, name), day)).toEqual(expected);
  });

  it("does not know who holds a seat after a term's regular end when the source has no successor yet", () => {
    const later = build([], [person("H000001", rep("TX", 23, "2025-01-03", "2027-01-03"))], "2027-01-20");
    const answer = (day: string) => whoHeldSeat(later, later.house[0], day).kind;
    expect(["2027-01-03", "2027-01-04", "2027-01-20"].map(answer)).toEqual(["holder", "unknown", "unknown"]);
  });
});

describe("the checks before the file is written", () => {
  const SEATS_BY_STATE = { AL: 7, AZ: 9, WY: 0 };
  const current = Object.entries(SEATS_BY_STATE).flatMap(([state, count]) =>
    (count === 0 ? [0] : Array.from({ length: count }, (_, index) => index + 1)).map((district) =>
      person(`H${String(district).padStart(6, "0")}`, rep(state, district, "2025-01-03", "2027-01-03")),
    ),
  );

  it("names a House seat that is missing between two others, and the wrong number of seats", () => {
    const problems = completenessProblems(build(current.filter((_, index) => index !== 2)));
    expect(problems).toContain("AL has House seats 1, 2, 4, 5, 6, 7");
    expect(problems).toContain("16 House seats, not 441");
    expect(completenessProblems(build(current))).not.toContain("AL has House seats 1, 2, 3, 4, 5, 6, 7");
  });

  it("names a state without its two Senate seats", () => {
    const problems = completenessProblems(build([person("S000001", sen("SC", 1, "2025-01-03", "2027-01-03"))]));
    expect(problems).toContain("SC has Senate classes 1, not 2, 3");
    expect(problems).toContain("AL has Senate classes none, not 2, 3");
  });

  it("finds a day the file and the source disagree about", () => {
    const source = [
      person("H000001", rep("WY", 0, "2025-01-03", "2025-03-13")),
      person("H000002", rep("WY", 0, "2025-11-12", "2027-01-03")),
    ];
    const terms = readTerms(source, "current", READ_ON);
    const history = buildSeatHistory(terms, READ_ON);
    expect(sourceMismatches(history, terms)).toEqual([]);

    history.house[0].holders[0].end = "2025-03-12";
    expect(sourceMismatches(history, terms)).toEqual(["WY-0 on 2025-03-13: the file says empty, the source H000001"]);
    history.house[0].holders[0].end = "2025-03-14";
    expect(sourceMismatches(history, terms)).toEqual(["WY-0 on 2025-03-14: the file says H000001, the source empty"]);
  });

  it("names a holder the file before had in a seat and the new one has not, even one now in another seat", () => {
    const before = build([
      person("H000001", rep("WY", 0, "2025-01-03", "2026-03-01")),
      person("H000002", rep("WY", 0, "2026-06-01", "2027-01-03")),
    ]);
    expect(missingHolders(before, before)).toEqual([]);

    const after = build([
      person("H000002", rep("WY", 0, "2026-06-01", "2027-01-03")),
      person("H000003", rep("AK", 0, "2025-01-03", "2027-01-03")),
      person("H000001", sen("WY", 2, "2026-03-01", "2027-01-03")),
    ]);
    expect(missingHolders(before, after)).toEqual([expect.stringMatching(/^WY-0 no longer lists H000001, /)]);
    expect(missingHolders(after, before)).toHaveLength(2);
  });

  // The source gives an appointed senator the special election's day as the end before that day comes.
  describe("a gap after an end that was scheduled for a special election", () => {
    const appointed = (end: string, endType?: string) =>
      person("S000001", { ...sen("OH", 3, "2025-01-21", end), ...(endType ? { "end-type": endType } : {}) });
    const gaps = (source: unknown, readOn = READ_ON) => {
      const terms = readTerms(source, "current", readOn);
      return scheduledEndGaps(buildSeatHistory(terms, readOn), terms);
    };

    it("is named when the source has no one in the seat after it yet", () => {
      const source = [appointed("2026-11-03", "special-election")];
      expect(gaps(source, "2026-11-20")).toEqual([
        expect.stringMatching(/^OH class 3 would be empty from 2026-11-04 to 2026-11-20, /),
      ]);
      // Until the day has passed, the end is not in the file.
      expect(gaps(source, "2026-11-02")).toEqual([]);
    });

    it("is named when a successor came later and the source still has the scheduled end", () => {
      const successor = person("S000002", sen("OH", 3, "2026-12-15", "2029-01-03"));
      expect(gaps([appointed("2026-11-03", "special-election"), successor])).toEqual([
        expect.stringMatching(/^OH class 3 would be empty from 2026-11-04 to 2026-12-14, /),
      ]);
    });

    it("is no problem when the seat was never free, or the end was not a scheduled one", () => {
      const successor = (start: string) => person("S000002", sen("OH", 3, start, "2029-01-03"));
      expect(gaps([appointed("2026-12-15", "special-election"), successor("2026-12-15")])).toEqual([]);
      expect(gaps([appointed("2026-11-03", "special-election"), successor("2026-11-04")])).toEqual([]);
      expect(gaps([appointed("2026-07-11"), successor("2026-07-14")])).toEqual([]);
    });
  });
});

describe("runUpdate", () => {
  // Every seat of the checked-in file, back in the source's shape.
  const checkedIn = readFileSync(SEAT_HOLDERS_FILE, "utf8");
  const file = parseSeatHistory(JSON.parse(checkedIn));
  const asSource = [
    ...file.house.flatMap(({ state, district, holders }) =>
      holders.map(({ bioguideId, start, end }) => person(bioguideId, rep(state, district, start, end ?? "2099-01-03"))),
    ),
    ...file.senate.flatMap(({ state, senateClass, holders }) =>
      holders.map(({ bioguideId, start, end }) =>
        person(bioguideId, sen(state, senateClass, start, end ?? "2099-01-03")),
      ),
    ),
  ];
  const options = { help: false, current: "current.json", historical: "historical.json", readOn: file.readOn };
  const run = (current: unknown, readOn = file.readOn, today = file.readOn, historical: unknown = []) => {
    const writeFile = jest.fn();
    const log = jest.fn();
    const readFile = (path: string) =>
      path === SEAT_HOLDERS_FILE ? checkedIn : JSON.stringify(path === "current.json" ? current : historical);
    const written = runUpdate({ ...options, readOn }, { readFile, writeFile, log, today });
    return { written, writeFile, lines: log.mock.calls.map(([line]) => String(line)) };
  };

  it("writes the same file again from the same source", () => {
    const { written, writeFile } = run(asSource);
    expect(written).toBe(true);
    expect(writeFile).toHaveBeenCalledWith(SEAT_HOLDERS_FILE, checkedIn);
  });

  it("writes nothing when a seat is missing", () => {
    const { written, writeFile, lines } = run(asSource.slice(1));
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines).toContain("Refused: 440 House seats, not 441");
  });

  // A read day in the future would stretch an empty seat past what the source knows.
  it("writes nothing when the read day has not come", () => {
    const { written, writeFile, lines } = run(asSource, "2099-01-01");
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(/^Refused: --read-on 2099-01-01 is after today/);
  });

  it("writes nothing when two members hold a seat at once", () => {
    const [first] = asSource;
    const { written, lines } = run([...asSource, { ...first, id: { bioguide: "Z999999" } }]);
    expect(written).toBe(false);
    expect(lines[0]).toMatch(/^Refused: Seat history: \S+ has a holder who came before the seat was free$/);
  });

  // The rest use one member who has held a Senate seat since the first day, with their term given another way.
  const { state, senateClass, holders } = file.senate.find(
    (seat) => seat.holders.length === 1 && seat.holders[0].start === file.from && !seat.holders[0].end,
  )!;
  const [{ bioguideId }] = holders;
  const others = asSource.filter(({ id }) => id.bioguide !== bioguideId);
  const seat = seatName({ state, senateClass });

  // With a newer "current" file than "historical" one, a member who left is in neither, and only the successor is seen.
  it("writes nothing when a member who left is in neither file", () => {
    const successor = person("Z999999", sen(state, senateClass, file.readOn, "2099-01-03"));
    const { written, writeFile, lines } = run([...others, successor]);
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(new RegExp(`^Refused: ${seat} no longer lists ${bioguideId}, `));
  });

  // The other way round, the older "current" file still has the member who left, with the term they did not finish.
  it("writes nothing when a member is in both files", () => {
    const left = person(bioguideId, sen(state, senateClass, file.from, "2026-06-01"));
    const { written, writeFile, lines } = run(asSource, file.readOn, file.readOn, [left]);
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(new RegExp(`^Refused: ${bioguideId} is in both files: `));
  });

  it("writes nothing when a seat would be empty after an end scheduled for a special election", () => {
    const term = { ...sen(state, senateClass, file.from, "2026-11-03"), "end-type": "special-election" };
    const { written, writeFile, lines } = run([...others, person(bioguideId, term)]);
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(new RegExp(`^Refused: ${seat} would be empty from 2026-11-04 to `));
  });

  // One term inside another, which the source should never have: the file would end with the shorter one.
  it("writes nothing when the new file and the source disagree about a day", () => {
    const terms = [
      sen(state, senateClass, file.from, "2026-06-01"),
      sen(state, senateClass, "2025-03-01", "2025-04-01"),
    ];
    const { written, writeFile, lines } = run([...others, person(bioguideId, ...terms)]);
    expect(written).toBe(false);
    expect(writeFile).not.toHaveBeenCalled();
    expect(lines[0]).toBe(`Refused: ${seat} on 2025-04-02: the file says empty, the source ${bioguideId}`);
  });
});

describe("the checked-in file", () => {
  const text = readFileSync(SEAT_HOLDERS_FILE, "utf8");
  const file = parseSeatHistory(JSON.parse(text));

  it("is what the script writes, with every seat", () => {
    expect(renderSeatHistory(file)).toBe(text);
    expect(completenessProblems(file)).toEqual([]);
    expect(file.house).toHaveLength(441);
    expect(file.senate).toHaveLength(2 * Object.keys(SENATE_CLASSES_BY_STATE).length);
  });

  it("holds ids and days only", () => {
    const keys = new Set([...file.house, ...file.senate].flatMap((seat) => seat.holders.flatMap(Object.keys)));
    expect([...keys].sort()).toEqual(["bioguideId", "end", "start"]);
  });

  // Past changes, which no later update should move: a seat empty at the start, one filled from one day to the next,
  // one that changed hands within a day, and a successor with the surname of the member before.
  it.each<[string, string, string]>([
    ["FL-1", "2025-01-03", "empty"],
    ["FL-1", "2025-04-02", "P000622"],
    ["FL class 3", "2025-01-20", "R000595"],
    ["FL class 3", "2025-01-21", "M001244"],
    ["OK-1", "2026-11-30", "H001082 T000493"],
    ["OK class 2", "2026-11-30", "A000383 H001082"],
    ["SC class 2", "2026-07-11", "G000359"],
    ["SC class 2", "2026-07-13", "empty"],
    ["SC class 2", "2026-07-14", "G000608"],
  ])("%s on %s: %s", (name, day, expected) => {
    const answer = whoHeldSeat(file, seatOf(file, name), day);
    expect(answer.kind === "holder" ? answer.bioguideIds.join(" ") : answer.kind).toBe(expected);
  });
});

describe("parseArgs", () => {
  it("reads the two files and the read day", () => {
    const args = ["--current", "a.json", "--historical=b.json", "--read-on", "2026-12-22"];
    expect(parseArgs(args)).toEqual({ help: false, current: "a.json", historical: "b.json", readOn: "2026-12-22" });
    expect(parseArgs(["--help"]).help).toBe(true);
  });

  it("refuses an unknown flag, a missing value and a day that does not exist", () => {
    expect(() => parseArgs(["--url", "x"])).toThrow("Unknown argument: --url");
    expect(() => parseArgs(["--current", "--historical"])).toThrow("--current needs a value");
    expect(() => parseArgs(["--read-on", "2026-02-30"])).toThrow("--read-on needs a day as YYYY-MM-DD, not 2026-02-30");
  });
});
