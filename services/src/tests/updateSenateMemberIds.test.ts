import {
  buildSenateMemberIds,
  GENERATED_FILE,
  parseArgs,
  parseSenators,
  runUpdate,
  type CliOptions,
  type UpdateDeps,
} from "../../scripts/updateSenateMemberIds";

interface PersonFixture {
  id: { lis?: string; bioguide: string };
  name: { last: string };
  terms: Array<{ type: string; state: string; start: string; end: string }>;
}

const senator = (number: number, overrides: Partial<PersonFixture["id"]> = {}): PersonFixture => ({
  id: { lis: `S${String(number).padStart(3, "0")}`, bioguide: `A${String(number).padStart(6, "0")}`, ...overrides },
  name: { last: `Surname${number}` },
  terms: [{ type: "sen", state: "MD", start: "2025-01-03", end: "2031-01-03" }],
});
const representative: PersonFixture = {
  id: { bioguide: "R000001" },
  name: { last: "House" },
  terms: [{ type: "rep", state: "MD", start: "2025-01-03", end: "2027-01-03" }],
};
const seats = (count: number, first = 401) => Array.from({ length: count }, (_, index) => senator(first + index));

const options = (overrides: Partial<CliOptions> = {}): CliOptions => ({
  help: false,
  currentPath: "current",
  historicalPath: "historical",
  asOf: "2027-02-01",
  vacantSeats: 0,
  allowRemovals: false,
  ...overrides,
});

const run = (
  current: PersonFixture[],
  historical: PersonFixture[],
  {
    checkedIn = { ids: {}, asOf: "2026-12-22" },
    ...overrides
  }: Partial<CliOptions> & Pick<UpdateDeps, "checkedIn"> = {},
) => {
  const written: Array<{ path: string; text: string }> = [];
  const lines: string[] = [];
  const result = runUpdate(options(overrides), {
    readFile: (path) => JSON.stringify(path === "current" ? current : [...historical, representative]),
    writeFile: (path, text) => written.push({ path, text }),
    checkedIn,
    now: () => new Date("2027-02-03T12:00:00.000Z"),
    log: (line) => lines.push(line),
  });
  return { ...result, output: lines.join("\n"), files: written };
};

describe("updateSenateMemberIds", () => {
  it("writes the senators of both files, sorted by number, without names", () => {
    const former = senator(99, { bioguide: "B000099" });
    const result = run([...seats(100).reverse(), representative], [former]);

    expect(result).toMatchObject({ written: true, refused: [], rows: 101, removed: [] });
    expect(result.files).toHaveLength(1);
    expect(result.files[0].path).toBe(GENERATED_FILE);
    const { text } = result.files[0];
    expect(text).toContain('  S099: "B000099",\n  S401: "A000401",\n  S402: "A000402",\n');
    expect(text).toContain('  asOf: "2027-02-01",');
    expect(text).not.toContain("Surname");
    expect(text).not.toContain("R000001");
  });

  it("skips senators without a Senate ID who left before the numbers start", () => {
    const early = senator(1, { lis: undefined, bioguide: "E000001" });
    expect(run(seats(100), [early])).toMatchObject({ written: true, rows: 100 });
  });

  it.each<[string, PersonFixture[], PersonFixture[], string]>([
    [
      "a Senate ID of another shape",
      [...seats(100), senator(900, { lis: "428" })],
      [],
      '"428" (A000900) is not a Senate',
    ],
    [
      "a Bioguide ID in the Senate ID's place",
      [...seats(100), senator(900, { lis: "S000148" })],
      [],
      '"S000148" (A000900)',
    ],
    [
      "a Bioguide ID of another shape",
      [...seats(100), senator(900, { bioguide: "A9" })],
      [],
      '"A9" (S900) is not a Bioguide',
    ],
    ["a Senate ID that is there twice", seats(100), [senator(401, { bioguide: "B000001" })], "S401 is there twice"],
    [
      "a Bioguide ID that is there twice",
      seats(100),
      [senator(900, { bioguide: "A000401" })],
      "A000401 is there twice",
    ],
    ["fewer than 100 current senators", seats(99), seats(50, 100), "99 current senators have a Senate ID, 0 have none"],
    [
      "a current senator without a number",
      [...seats(99), senator(900, { lis: undefined })],
      [],
      "99 current senators have a Senate ID, 1 have none",
    ],
  ])("refuses %s", (_what, current, historical, reason) => {
    const result = run(current, historical);
    expect(result.written).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.refused).toEqual([expect.stringContaining(reason)]);
    expect(result.output).toContain("Nothing written.");
  });

  it("counts only senators whose term is not over, so the two files cannot be swapped", () => {
    const over = seats(120);
    for (const person of over) person.terms[0].end = "2027-01-03";
    expect(run(over, seats(100, 600)).refused).toEqual([
      expect.stringContaining("0 current senators have a Senate ID"),
    ]);
  });

  it("accepts vacant seats only when told how many", () => {
    expect(run(seats(98), [], { vacantSeats: 2 })).toMatchObject({ written: true, rows: 98 });
    expect(run(seats(97), [], { vacantSeats: 2 }).refused).toEqual([expect.stringContaining("98 are needed")]);
  });

  it("refuses to drop or change an ID of the checked-in table, unless a flag says so", () => {
    const checkedIn = { ids: { S050: "B000050", S401: "B000401", S402: "A000402" }, asOf: "2026-12-22" };
    expect(run(seats(100), [], { checkedIn })).toMatchObject({
      written: false,
      removed: ["S050", "S401"],
      refused: [expect.stringContaining("S050, S401")],
    });
    expect(run(seats(100), [], { checkedIn, allowRemovals: true })).toMatchObject({ written: true, rows: 100 });
  });

  it.each([
    ["2027-02-30", "not a day up to today"],
    ["yesterday", "not a day up to today"],
    ["2027-02-04", "not a day up to today"],
    ["2026-12-21", "before the checked-in table's 2026-12-22"],
  ])("refuses --as-of %s", (asOf, reason) => {
    const result = run(seats(100), [], { asOf });
    expect(result.written).toBe(false);
    expect(result.refused).toContainEqual(expect.stringContaining(reason));
  });

  it("throws on a file that is not a list of people, and on a Senate term without its days", () => {
    expect(() => parseSenators("{}", "file.json")).toThrow("file.json is not a list of people");
    expect(() => parseSenators("[]", "file.json")).toThrow("file.json is not a list of people");
    const undated = senator(1);
    undated.terms[0].end = "";
    expect(() => parseSenators(JSON.stringify([undated]), "file.json")).toThrow(
      "without a state or its days (A000001)",
    );
  });

  it("names every problem at once", () => {
    const { problems } = buildSenateMemberIds([], parseSenators(JSON.stringify([senator(1, { lis: "1" })]), "f"), {
      asOf: "2027-02-01",
      vacantSeats: 0,
    });
    expect(problems).toHaveLength(2);
  });

  it("reads its arguments", () => {
    const args = ["--current", "a.json", "--historical", "b.json", "--as-of", "2027-02-01"];
    expect(parseArgs(args)).toEqual(options({ currentPath: "a.json", historicalPath: "b.json" }));
    expect(parseArgs([...args, "--vacant-seats", "2", "--allow-removals"])).toMatchObject({
      vacantSeats: 2,
      allowRemovals: true,
    });
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs([])).toThrow("--current, --historical and --as-of are all needed");
    expect(() => parseArgs(["--current"])).toThrow("--current needs a file path");
    expect(() => parseArgs([...args, "--vacant-seats", "many"])).toThrow("--vacant-seats needs a whole number");
    expect(() => parseArgs([...args, "--force"])).toThrow("Unknown argument: --force");
  });
});
