import type {
  CongressMemberManifestItemV1,
  CongressSeatEmptyStretchV1,
  CongressSeatHistoryV1,
  CongressSeatHolderV1,
} from "../../contracts";
import { calendarDay } from "../../shared/calendarDay";
import { NEW_MAP_STATES, NEW_MAPS_FROM } from "../../shared/districtLines";
import { congressOfYear, congressPositionInTerm, type SenateClass } from "../../shared/senateTerms";

/**
 * Who held each House and Senate seat since the 119th Congress began, from seatHolders.json (written by
 * `npm run update:seat-history`, scripts/updateSeatHistory.ts), and the part of it the members manifest sends.
 *
 * The file holds bioguide IDs and days only. Two rules keep an out-of-date file honest: a seat is empty only between two
 * days the file gives, and nothing is known after the day the source was read. So an old file can leave a line out, but
 * age does not make a seat look empty. The days themselves are the source's, and only as right as it is; the script
 * refuses a gap that rests on an end the source had only scheduled.
 */

export interface SeatHolder {
  bioguideId: string;
  /** The day they took the seat, or the file's first day for a member already in it. */
  start: string;
  /** Their last day in the seat, which counts as theirs; absent while they held it on the day the source was read. */
  end?: string;
}

export interface HouseSeat {
  /** Two-letter postal code. DC and the territories are listed too, with district 0. */
  state: string;
  /** 0 for an at-large seat. */
  district: number;
  holders: SeatHolder[];
}

export interface SenateSeat {
  state: string;
  senateClass: SenateClass;
  holders: SeatHolder[];
}

export type Seat = HouseSeat | SenateSeat;

export interface SeatHistory {
  source: string;
  /** The first day covered: 2025-01-03, counted from the moment the 119th Congress began. */
  from: string;
  /** The day the source was read. */
  readOn: string;
  house: HouseSeat[];
  senate: SenateSeat[];
}

const DAY_MS = 86_400_000;

export const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The first January 3 on or after `day` on which a term of the seat ends: every two years, or its class's every six. */
const termEndFrom = (seat: Seat, day: string): string => {
  for (let year = Number(day.slice(0, 4)); ; year += 1) {
    const termEnds =
      year % 2 === 1 &&
      (!("senateClass" in seat) || congressPositionInTerm(congressOfYear(year), seat.senateClass) === 0);
    if (termEnds && `${year}-01-03` >= day) return `${year}-01-03`;
  }
};

/**
 * The whole days no one held the seat, first and last included. The day a member left and the day the next one came are
 * theirs, never empty. With no successor in the file, the stretch ends on the day the source was read, or before that
 * when the term ends: someone was elected to the next term, so from January 3 the seat is unknown, not empty.
 */
export const emptyStretches = (
  seat: Seat,
  { from, readOn }: Pick<SeatHistory, "from" | "readOn">,
): CongressSeatEmptyStretchV1[] => {
  const stretches: CongressSeatEmptyStretchV1[] = [];
  const add = (first: string, last: string) => {
    if (first <= last) stretches.push({ from: first, through: last });
  };

  let firstFree = from;
  for (const holder of seat.holders) {
    add(firstFree, addDays(holder.start, -1));
    if (!holder.end) return stretches;
    firstFree = addDays(holder.end, 1);
  }
  const lastOfTerm = addDays(termEndFrom(seat, addDays(firstFree, -1)), -1);
  add(firstFree, readOn < lastOfTerm ? readOn : lastOfTerm);
  return stretches;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const check: (condition: boolean, problem: string) => asserts condition = (condition, problem) => {
  if (!condition) throw new Error(`Seat history: ${problem}`);
};

const isDay = (value: unknown): value is string => typeof value === "string" && calendarDay(value) === value;

/** What a seat is called in problems and logs, and its key: "AZ-7", "SC class 2". */
export const seatName = (seat: Pick<HouseSeat, "state" | "district"> | Pick<SenateSeat, "state" | "senateClass">) =>
  "senateClass" in seat ? `${seat.state} class ${seat.senateClass}` : `${seat.state}-${seat.district}`;

/** The file's contents once checked. Throws on anything the answer could not be built from truthfully. */
export const parseSeatHistory = (file: unknown): SeatHistory => {
  check(isRecord(file), "not an object");
  const { from, readOn } = file;
  check(isDay(from) && isDay(readOn) && from <= readOn, "from and readOn must be days, in that order");

  const seen = new Set<string>();
  for (const chamber of ["house", "senate"] as const) {
    const seats = file[chamber];
    check(Array.isArray(seats) && seats.length > 0, `no ${chamber} seats`);
    for (const seat of seats as unknown[]) {
      check(isRecord(seat) && typeof seat.state === "string" && /^[A-Z]{2}$/.test(seat.state), `a bad ${chamber} seat`);
      const number = chamber === "house" ? seat.district : seat.senateClass;
      const [least, most] = chamber === "house" ? [0, 99] : [1, 3];
      check(Number.isInteger(number) && Number(number) >= least && Number(number) <= most, `a bad ${seat.state} seat`);
      const name = seatName(seat as unknown as Seat);
      check(!seen.has(name), `${name} is listed twice`);
      seen.add(name);
      checkHolders(seat.holders, name, from, readOn);
    }
  }
  return file as unknown as SeatHistory;
};

const checkHolders = (holders: unknown, name: string, from: string, readOn: string): void => {
  check(Array.isArray(holders) && holders.length > 0, `${name} has no holder`);
  // The first day the next holder may start: the day the one before left, since a seat can change hands within a day.
  let free: string | undefined = from;
  for (const holder of holders as unknown[]) {
    check(
      isRecord(holder) && typeof holder.bioguideId === "string" && /^[A-Z]\d{6}$/.test(holder.bioguideId),
      `${name} has a holder without a bioguide ID`,
    );
    const { start, end } = holder;
    check(isDay(start) && start <= readOn, `${name} has a holder with a bad start`);
    check(free !== undefined && start >= free, `${name} has a holder who came before the seat was free`);
    check(end === undefined || (isDay(end) && end >= start && end <= readOn), `${name} has a holder with a bad end`);
    free = end;
  }
};

type SeatedMember = Pick<CongressMemberManifestItemV1, "bioguideId" | "chamber" | "state" | "district">;

/** Today's members by seat: a House seat by state and number, and a state's two senators together (no class is stored). */
const membersBySeat = (members: readonly SeatedMember[]): Map<string, Set<string>> => {
  const seated = new Map<string, Set<string>>();
  for (const { bioguideId, chamber, state, district } of members) {
    // An at-large member may be stored with no district, 0 or 00.
    const seat = chamber.toLowerCase().includes("house") ? seatName({ state, district: Number(district ?? 0) }) : state;
    seated.set(seat, (seated.get(seat) ?? new Set()).add(bioguideId));
  }
  return seated;
};

/**
 * The part of the history the members manifest sends: only the seats a client cannot tell from `members`, today's full
 * list. A seat is left out when its one holder since the first day is the one member listed for it today. So a file
 * older than the last change still tells who held a seat before the change. A state's two Senate seats go together:
 * a member has no class, so with one seat listed a newcomer could be taken for the holder of the other.
 */
export const seatHistoryPart = (history: SeatHistory, members: readonly SeatedMember[]): CongressSeatHistoryV1 => {
  const today = membersBySeat(members);
  const isToldByMembers = (key: string, seats: readonly Seat[]): boolean =>
    today.get(key)?.size === seats.length &&
    seats.every(
      ({ holders: [first] }) =>
        first.start === history.from && first.end === undefined && today.get(key)?.has(first.bioguideId),
    );
  const holdersAndEmpty = (seat: Seat) => ({
    holders: seat.holders.map(
      ({ bioguideId, start, end }): CongressSeatHolderV1 => ({
        bioguideId,
        from: start,
        ...(end ? { through: end } : {}),
      }),
    ),
    empty: emptyStretches(seat, history),
  });

  return {
    from: history.from,
    asOf: history.readOn,
    house: history.house
      .filter((seat) => !isToldByMembers(seatName(seat), [seat]))
      .map((seat) => ({
        state: seat.state,
        district: String(seat.district).padStart(2, "0"),
        ...holdersAndEmpty(seat),
      })),
    senate: history.senate
      .filter(({ state }) => {
        const bothSeats = history.senate.filter((seat) => seat.state === state);
        return !isToldByMembers(state, bothSeats);
      })
      .map((seat) => ({ state: seat.state, senateClass: seat.senateClass, ...holdersAndEmpty(seat) })),
    houseMapChanges: [{ from: NEW_MAPS_FROM, states: [...NEW_MAP_STATES] }],
  };
};
