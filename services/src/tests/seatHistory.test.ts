import {
  emptyStretches,
  parseSeatHistory,
  seatHistoryPart,
  type SeatHistory,
  type SeatHolder,
} from "../handlers/fetchCongressMembersManifest/seatHistory";

// Made-up members and seats. A district is the number in the file and two digits in the answer.
const FILE = {
  source: "https://example.com/members/",
  from: "2025-01-03",
  readOn: "2026-12-22",
  house: [
    { state: "AK", district: 0, holders: [{ bioguideId: "A000001", start: "2025-01-03" }] },
    {
      state: "AZ",
      district: 7,
      holders: [
        { bioguideId: "A000002", start: "2025-01-03", end: "2025-03-13" },
        { bioguideId: "A000003", start: "2025-11-12" },
      ],
    },
    { state: "TX", district: 23, holders: [{ bioguideId: "A000004", start: "2025-01-03", end: "2026-04-14" }] },
  ],
  senate: [
    { state: "OK", senateClass: 2, holders: [{ bioguideId: "B000001", start: "2025-01-03" }] },
    { state: "OK", senateClass: 3, holders: [{ bioguideId: "B000002", start: "2025-01-03" }] },
  ],
};

const history = (edit: (file: SeatHistory) => void = () => undefined): SeatHistory => {
  const file = structuredClone(FILE) as SeatHistory;
  edit(file);
  return file;
};

const houseMember = (bioguideId: string, state: string, district: string | null) => ({
  bioguideId,
  chamber: "House of Representatives",
  state,
  district,
});
const senator = (bioguideId: string, state: string) => ({ bioguideId, chamber: "Senate", state, district: null });

const TODAY = [
  houseMember("A000001", "AK", "00"),
  houseMember("A000003", "AZ", "07"),
  senator("B000001", "OK"),
  senator("B000002", "OK"),
];

describe("emptyStretches", () => {
  const stretches = (seat: Partial<SeatHistory["house"][number]>, readOn = "2026-12-22") =>
    emptyStretches(
      { state: "TX", district: 1, holders: [], ...seat },
      history((file) => (file.readOn = readOn)),
    );

  it("counts the whole days between two holders, not the days one left and the other came", () => {
    expect(emptyStretches(FILE.house[1], history())).toEqual([{ from: "2025-03-14", through: "2025-11-11" }]);
  });

  it("finds none when the seat changed hands on one day or from one day to the next", () => {
    for (const start of ["2026-11-30", "2026-12-01"]) {
      expect(
        stretches({
          holders: [
            { bioguideId: "A000001", start: "2025-01-03", end: "2026-11-30" },
            { bioguideId: "A000002", start },
          ],
        }),
      ).toEqual([]);
    }
  });

  it("starts with the Congress when the first member came later", () => {
    expect(stretches({ holders: [{ bioguideId: "A000001", start: "2025-04-02" }] })).toEqual([
      { from: "2025-01-03", through: "2025-04-01" },
    ]);
  });

  it("ends a stretch with no successor on the day the source was read", () => {
    const holders = [{ bioguideId: "A000004", start: "2025-01-03", end: "2026-04-14" }];
    expect(stretches({ holders })).toEqual([{ from: "2026-04-15", through: "2026-12-22" }]);
    expect(stretches({ holders }, "2026-04-15")).toEqual([{ from: "2026-04-15", through: "2026-04-15" }]);
    expect(stretches({ holders }, "2026-04-14")).toEqual([]);
  });

  it("never calls a seat empty after a term's regular end when the source has no successor yet", () => {
    const holders = [{ bioguideId: "A000004", start: "2025-01-03", end: "2027-01-03" }];
    expect(stretches({ holders }, "2027-01-20")).toEqual([]);
  });

  it("ends a stretch with no successor when the term would have ended, since someone was elected to the next one", () => {
    const holders = [{ bioguideId: "A000004", start: "2025-01-03", end: "2026-04-14" }];
    expect(stretches({ holders }, "2027-01-20")).toEqual([{ from: "2026-04-15", through: "2027-01-02" }]);
  });

  it("knows which January each Senate class's term ends in", () => {
    const left = (senateClass: 1 | 2 | 3, end: string) =>
      emptyStretches(
        { state: "OK", senateClass, holders: [{ bioguideId: "B000001", start: "2025-01-03", end }] },
        history((file) => (file.readOn = "2031-02-01")),
      );
    expect(left(1, "2026-06-01")).toEqual([{ from: "2026-06-02", through: "2031-01-02" }]);
    expect(left(2, "2026-06-01")).toEqual([{ from: "2026-06-02", through: "2027-01-02" }]);
    expect(left(3, "2026-06-01")).toEqual([{ from: "2026-06-02", through: "2029-01-02" }]);
    // January 3, 2027 ends a class 2 term only, so a class 3 senator who leaves that day leaves the seat empty.
    expect(left(2, "2027-01-03")).toEqual([]);
    expect(left(3, "2027-01-03")).toEqual([{ from: "2027-01-04", through: "2029-01-02" }]);
  });
});

describe("seatHistoryPart", () => {
  it("sends only the seats today's members cannot tell", () => {
    expect(seatHistoryPart(history(), TODAY)).toEqual({
      from: "2025-01-03",
      asOf: "2026-12-22",
      house: [
        {
          state: "AZ",
          district: "07",
          holders: [
            { bioguideId: "A000002", from: "2025-01-03", through: "2025-03-13" },
            { bioguideId: "A000003", from: "2025-11-12" },
          ],
          empty: [{ from: "2025-03-14", through: "2025-11-11" }],
        },
        {
          state: "TX",
          district: "23",
          holders: [{ bioguideId: "A000004", from: "2025-01-03", through: "2026-04-14" }],
          empty: [{ from: "2026-04-15", through: "2026-12-22" }],
        },
      ],
      senate: [],
      houseMapChanges: [{ from: "2027-01-03", states: ["AL", "CA", "FL", "LA", "NC", "OH", "TN", "TX", "UT"] }],
    });
  });

  it("reads an at-large member with no district, or 0, as in the at-large seat", () => {
    for (const district of [null, "0", "00"]) {
      const members = [houseMember("A000001", "AK", district), ...TODAY.slice(1)];
      expect(seatHistoryPart(history(), members).house.map((seat) => seat.state)).toEqual(["AZ", "TX"]);
    }
  });

  // An out-of-date file: the member it has in the seat is gone from the list, or a newcomer is in it too.
  it("sends a seat whose member today is not the one in the file", () => {
    const seat = { state: "AK", district: "00", holders: [{ bioguideId: "A000001", from: "2025-01-03" }], empty: [] };
    const others = TODAY.slice(1);
    expect(seatHistoryPart(history(), others).house[0]).toEqual(seat);
    expect(seatHistoryPart(history(), [houseMember("C000001", "AK", "00"), ...others]).house[0]).toEqual(seat);
    expect(seatHistoryPart(history(), [houseMember("C000001", "AK", "00"), ...TODAY]).house[0]).toEqual(seat);
  });

  // Today's member alone would read as the holder since the first day.
  it("sends a seat whose only holder came later or has an end in the file, although they are in it today", () => {
    const only = (holder: Partial<SeatHolder>) =>
      seatHistoryPart(
        history((file) => Object.assign(file.house[0].holders[0], holder)),
        TODAY,
      ).house[0];
    expect(only({ start: "2025-04-02" })).toEqual({
      state: "AK",
      district: "00",
      holders: [{ bioguideId: "A000001", from: "2025-04-02" }],
      empty: [{ from: "2025-01-03", through: "2025-04-01" }],
    });
    expect(only({ end: "2026-06-01" })).toEqual({
      state: "AK",
      district: "00",
      holders: [{ bioguideId: "A000001", from: "2025-01-03", through: "2026-06-01" }],
      empty: [{ from: "2026-06-02", through: "2026-12-22" }],
    });
  });

  it("does not take a member who moved to the Senate as still in the House seat", () => {
    const members = [senator("A000001", "AK"), ...TODAY.slice(1)];
    expect(seatHistoryPart(history(), members).house[0].state).toBe("AK");
  });

  it("sends both of a state's Senate seats when either changed, so a newcomer is never taken for the other senator", () => {
    const members = [...TODAY.slice(0, 3), senator("C000001", "OK")];
    expect(seatHistoryPart(history(), members).senate).toEqual([
      { state: "OK", senateClass: 2, holders: [{ bioguideId: "B000001", from: "2025-01-03" }], empty: [] },
      { state: "OK", senateClass: 3, holders: [{ bioguideId: "B000002", from: "2025-01-03" }], empty: [] },
    ]);
  });
});

describe("parseSeatHistory", () => {
  it("accepts the file's shape", () => {
    expect(parseSeatHistory(FILE)).toEqual(FILE);
  });

  const holders = (...list: unknown[]) => ({ house: [{ state: "AZ", district: 7, holders: list }] });
  const member = { bioguideId: "A000001", start: "2025-01-03" };
  it.each<[string, unknown]>([
    ["nothing", undefined],
    ["a list", []],
    ["no read day", { ...FILE, readOn: undefined }],
    ["a day that does not exist", { ...FILE, readOn: "2026-02-30" }],
    ["a day with a time", { ...FILE, readOn: "2026-12-22T00:00:00Z" }],
    ["a read day before the first day", { ...FILE, readOn: "2025-01-02" }],
    ["no House seats", { ...FILE, house: [] }],
    ["no Senate seats", { ...FILE, senate: undefined }],
    ["a state's name", { ...FILE, house: [{ state: "Arizona", district: 7, holders: [member] }] }],
    ["a district as text", { ...FILE, house: [{ state: "AZ", district: "7", holders: [member] }] }],
    ["a Senate class of 4", { ...FILE, senate: [{ state: "AZ", senateClass: 4, holders: [member] }] }],
    ["the same seat twice", { ...FILE, house: [FILE.house[0], FILE.house[0]] }],
    ["a seat with no holder", { ...FILE, ...holders() }],
    ["a member id in another form", { ...FILE, ...holders({ ...member, bioguideId: "a1" }) }],
    ["a start before the first day", { ...FILE, ...holders({ ...member, start: "2025-01-02" }) }],
    ["a start after the read day", { ...FILE, ...holders({ ...member, start: "2026-12-23" }) }],
    ["an end before the start", { ...FILE, ...holders({ ...member, start: "2025-02-01", end: "2025-01-31" }) }],
    ["an end after the read day", { ...FILE, ...holders({ ...member, end: "2027-01-03" }) }],
    [
      "two holders at once",
      { ...FILE, ...holders({ ...member, end: "2025-06-02" }, { bioguideId: "A000002", start: "2025-06-01" }) },
    ],
    ["a holder after one still in the seat", { ...FILE, ...holders(member, { ...member, start: "2025-06-01" }) }],
  ])("refuses %s", (_label, file) => {
    expect(() => parseSeatHistory(file)).toThrow(/^Seat history: /);
  });
});
