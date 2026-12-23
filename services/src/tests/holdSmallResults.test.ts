/**
 * UX-34 L5: with HOLD_SMALL_RESULTS on, GET /bill-stats sends no result of a group of voters with 1 to 4 Yea or Nay
 * votes, and no two numbers that give one away. It is the rule apps 1.2 and 1.3 already draw Results by, held by the
 * server too, and for the reasons as well.
 */
jest.mock("@aws-sdk/client-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/client-dynamodb");
  const mockSend = jest.fn();
  return { ...actual, DynamoDBClient: jest.fn(() => ({ send: mockSend })), __mockSend: mockSend };
});

import type {
  AttributeValue,
  BatchGetItemCommandInput,
  GetItemCommandInput,
  QueryCommandInput,
} from "@aws-sdk/client-dynamodb";
import {
  createBillStatsAccumulator,
  createEmptyBillStats,
  holdSmallResults,
  toServedStats,
  type BillStatsResponse,
} from "../shared/billStats";
import { applyTestEnv } from "./fixtures/env";

const FLOOR = 5;
type Choice = "Yea" | "Nay" | "Abstain";
type Place = { state?: string; district?: string; verified?: boolean };
type Vote = Record<string, AttributeValue>;
/** The input of the commands the fake DynamoDB answers. */
type DynamoInput = Partial<GetItemCommandInput & QueryCommandInput & BatchGetItemCommandInput>;

const vote = (
  feedback: Choice,
  { state, district, verified = Boolean(state) }: Place = {},
  reasons: string[] = [],
): Vote => ({
  feedback: { S: feedback },
  constituentVerified: { BOOL: verified },
  ...(state ? { resolvedState: { S: state } } : {}),
  ...(district ? { resolvedDistrict: { S: district } } : {}),
  ...(reasons.length > 0 ? { reasons: { SS: reasons } } : {}),
});
const votes = (yea: number, nay: number, abstain: number, place?: Place): Vote[] => [
  ...Array.from({ length: yea }, () => vote("Yea", place)),
  ...Array.from({ length: nay }, () => vote("Nay", place)),
  ...Array.from({ length: abstain }, () => vote("Abstain", place)),
];
const serve = (rows: Vote[], hold = true): BillStatsResponse => {
  const accumulator = createBillStatsAccumulator("BILLS-119hr1");
  rows.forEach((row) => accumulator.add(row));
  const served = toServedStats(accumulator.result());
  return hold ? holdSmallResults(served) : served;
};
const withoutTime = ({ generatedAt: _generatedAt, ...stats }: BillStatsResponse) => stats;

describe("holdSmallResults", () => {
  it("gives a bill with 0 to 4 Yea or Nay votes one and the same answer, whatever the votes are", () => {
    const held = withoutTime(serve([]));
    for (const rows of [
      votes(1, 0, 0),
      votes(0, 1, 0),
      votes(0, 0, 1),
      votes(2, 2, 0, { state: "VA", district: "VA-11" }),
      votes(4, 0, 40, { state: "VA" }),
    ]) {
      expect(withoutTime(serve(rows))).toEqual(held);
    }
    expect(held.totalsWithheld).toBe(true);
    // The body every app already gets for a bill without votes, so each of them reads it.
    const { totalsWithheld: _totalsWithheld, ...empty } = held;
    expect(empty).toEqual(withoutTime(toServedStats(createEmptyBillStats("BILLS-119hr1"))));
  });

  it("does not say when the last vote came in under the floor", () => {
    const stored = { ...toServedStats(createEmptyBillStats("BILLS-119hr1")), generatedAt: "2026-02-28T00:00:00.000Z" };
    expect(holdSmallResults(stored).generatedAt).not.toBe(stored.generatedAt);
  });

  it("opens at the 5th Yea or Nay vote, with everyone's abstentions", () => {
    const stats = serve([...votes(3, 1, 2), vote("Nay")]);
    expect(stats.totals).toMatchObject({ votes: 7, yea: 3, nay: 2, abstain: 2, decisionVotes: 5, yeaPct: 60 });
    expect(stats.comparison?.allUsers).toMatchObject({ decisionVotes: 5, abstain: 2 });
    expect(stats).not.toHaveProperty("totalsWithheld");
  });

  it("withholds verified voters when everyone minus them would leave 1 to 4 votes", () => {
    const stats = serve([...votes(6, 2, 0, { verified: true }), ...votes(0, 3, 0)]);
    expect(stats.totals.decisionVotes).toBe(11);
    expect(stats.comparison).toMatchObject({ verifiedWithheld: true, minDecisionVotes: FLOOR });
    expect(stats.comparison).not.toHaveProperty("verified");
    expect(stats.segments.verified.decisionVotes).toBe(0);
    // The other segment is the hidden group itself.
    expect(stats.segments.selfAttested.decisionVotes).toBe(0);
  });

  it("does not say why verified voters are held: the reason would describe the hidden group", () => {
    // 5 yes and 1 no in all, both times. First 1 person is not verified, then 3 are not.
    const tooFewOthers = serve([...votes(5, 0, 0, { verified: true }), ...votes(0, 1, 0)]);
    const tooFewVerified = serve([...votes(3, 0, 0, { verified: true }), ...votes(2, 1, 0)]);
    expect(tooFewOthers.comparison?.verifiedWithheld).toBe(true);
    expect(withoutTime(tooFewOthers)).toEqual(withoutTime(tooFewVerified));
  });

  it("keeps verified voters when nobody else voted, and when 5 or more others did", () => {
    expect(serve(votes(4, 2, 0, { verified: true })).comparison?.verified?.decisionVotes).toBe(6);
    const stats = serve([...votes(4, 2, 0, { verified: true }), ...votes(5, 0, 0)]);
    expect(stats.comparison?.verified?.decisionVotes).toBe(6);
    expect(stats.segments.selfAttested.decisionVotes).toBe(5);
  });

  it("withholds every state and district when everyone minus the states shown would leave 1 to 4 votes", () => {
    const stats = serve([
      ...votes(6, 3, 0, { state: "VA", district: "VA-11" }),
      ...votes(5, 1, 0, { state: "OH", district: "OH-3" }),
      ...votes(1, 1, 0),
    ]);
    expect(stats.totals.decisionVotes).toBe(17);
    expect(stats.rollups).toEqual({ byState: {}, byDistrict: {} });
    expect(stats.comparison?.verifiedWithheld).toBe(true);
  });

  it("withholds a side's reasons when 1 to 4 of its voters did not give one of them", () => {
    const cost = (count: number, feedback: Choice, ...more: string[]) =>
      Array.from({ length: count }, () => vote(feedback, {}, ["cost_savings", ...more]));
    // 7 Yea votes, 5 of them for the cost: 2 people voted Yea without that reason.
    const stats = serve([...cost(5, "Yea"), ...votes(2, 3, 0)]);
    expect(stats.reasonBreakdown.yea).toEqual({ voteCount: 7, reasons: [] });

    // The most common reason is the one that gives a group away, so the next one is not shown as if it were first. The
    // other side keeps its own.
    const both = serve([...cost(6, "Yea", "jobs"), ...cost(3, "Yea"), ...votes(2, 0, 0), ...cost(5, "Nay")]);
    expect(both.reasonBreakdown.yea).toEqual({ voteCount: 11, reasons: [] });
    expect(both.reasonBreakdown.nay).toEqual({
      voteCount: 5,
      reasons: [{ reasonKey: "cost_savings", count: 5, pct: 100 }],
    });

    // 5 without it are enough.
    expect(serve([...cost(5, "Yea"), ...votes(5, 0, 0)]).reasonBreakdown.yea.reasons).toHaveLength(1);
  });

  it("counts abstentions for everyone only: a smaller group's would give away the ones outside it", () => {
    const stats = serve([...votes(6, 3, 2, { state: "VA", district: "VA-11" }), ...votes(4, 4, 1)]);
    expect(stats.totals).toMatchObject({ votes: 20, abstain: 3 });
    const smaller = [
      stats.segments.verified,
      stats.segments.selfAttested,
      ...Object.values(stats.rollups.byState).map((state) => state.totals),
      ...Object.values(stats.rollups.byState).map((state) => state.segments.verified),
      ...Object.values(stats.rollups.byDistrict).map((district) => district.totals),
      ...Object.values(stats.rollups.byDistrict).map((district) => district.segments.verified),
    ];
    expect(smaller).toHaveLength(6);
    for (const group of smaller) {
      expect(group).toMatchObject({ abstain: 0, weightedAbstain: 0, votes: group.decisionVotes });
      expect(group.weightedVotes).toBe(group.decisionVotes);
      expect(group.decisionVotes).toBeGreaterThanOrEqual(FLOOR);
    }
    expect(stats.comparison?.verified).toMatchObject({ votes: 9, yea: 6, nay: 3, abstain: 0 });
  });

  it("changes nothing the second time", () => {
    const once = serve([...votes(6, 3, 2, { state: "VA", district: "VA-11" }), ...votes(1, 1, 1)]);
    expect(holdSmallResults(once)).toEqual(once);
  });

  const isSmall = (group: number) => group > 0 && group < FLOOR;
  /** The voters behind each reason, and the ones on its side who did not give it. */
  const reasonGroupsInReach = ({ reasonBreakdown: { yea, nay } }: BillStatsResponse): number[] =>
    [yea, nay].flatMap((side) => side.reasons.flatMap(({ count }) => [count, side.voteCount - count]));
  /** Every other group of voters a reader can work out from one answer, by its Yea and Nay votes. */
  const groupsInReach = (stats: BillStatsResponse): number[] => {
    const everyone = stats.totals.decisionVotes;
    const states = Object.values(stats.rollups.byState);
    const districts = Object.values(stats.rollups.byDistrict);
    const inStates = states.reduce((sum, state) => sum + state.totals.decisionVotes, 0);
    const verified = stats.segments.verified.decisionVotes;
    return [
      everyone,
      verified,
      stats.segments.selfAttested.decisionVotes,
      ...(verified > 0 ? [everyone - verified, verified - inStates] : []),
      everyone - inStates,
      ...states.flatMap((state) => [
        state.totals.decisionVotes,
        state.totals.decisionVotes -
          districts
            .filter((district) => district.state === state.state)
            .reduce((sum, district) => sum + district.totals.decisionVotes, 0),
      ]),
      ...districts.map((district) => district.totals.decisionVotes),
    ];
  };

  it("leaves no group of 1 to 4 to work out, in 2,000 made-up bills", () => {
    // A fixed sequence (a linear congruential generator), so a failure repeats.
    let seed = 20261223;
    const upTo = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * (max + 1));
    };
    const places: Place[] = [
      {},
      { verified: true },
      { state: "VA" },
      { state: "VA", district: "VA-10" },
      { state: "VA", district: "VA-11" },
      { state: "OH", district: "OH-3" },
      { state: "WY", district: "WY-AL" },
    ];
    const withReasons = (row: Vote): Vote => {
      const reasons = [...(upTo(9) < 8 ? ["cost_savings"] : []), ...(upTo(1) ? ["jobs"] : [])];
      return reasons.length > 0 ? { ...row, reasons: { SS: reasons } } : row;
    };
    const gaveAwayBefore = { voters: 0, reasons: 0 };
    let reasonsShown = 0;
    for (let bill = 0; bill < 2_000; bill += 1) {
      const rows = places.flatMap((place) => votes(upTo(5), upTo(3), upTo(2), place)).map(withReasons);
      const before = serve(rows, false);
      if (groupsInReach(before).some(isSmall)) gaveAwayBefore.voters += 1;
      if (reasonGroupsInReach(before).some(isSmall)) gaveAwayBefore.reasons += 1;
      const held = serve(rows);
      const groups = [...groupsInReach(held), ...reasonGroupsInReach(held)];
      if (groups.some(isSmall)) throw new Error(`Bill ${bill} gives a small group away: ${groups.join(", ")}`);
      if (reasonGroupsInReach(held).length > 0) reasonsShown += 1;
    }
    // The check can fail: without the rule many of the same bills do give one away. And the rule leaves reasons to check.
    expect(gaveAwayBefore.voters).toBeGreaterThan(100);
    expect(gaveAwayBefore.reasons).toBeGreaterThan(100);
    expect(reasonsShown).toBeGreaterThan(100);
  });
});

describe("GET /bill-stats with HOLD_SMALL_RESULTS", () => {
  const HOUSE = "BILLS-119hr1285";
  const SENATE = "BILLS-119s570";
  const ALONE = "BILLS-119hr77";
  const { __mockSend: mocked } = jest.requireMock("@aws-sdk/client-dynamodb");
  let send: jest.Mock = mocked;
  let restore: () => void;
  let rowsByBill: Record<string, Vote[]>;
  let callerVotes: Record<string, Choice>;
  let groupsFail: boolean;
  let votesFail: boolean;
  let lines: Record<"error" | "warn" | "log", string[]>;

  const person = (userId: string, feedback: Choice): Vote => ({ ...vote(feedback), userId: { S: userId } });
  const people = (prefix: string, count: number, feedback: Choice) =>
    Array.from({ length: count }, (_, index) => person(`${prefix}${index}`, feedback));

  const load = (hold: string | undefined) => {
    jest.resetModules();
    restore?.();
    restore = applyTestEnv({
      STATS_TABLE_NAME: "BillStats",
      STATS_PARTITION_KEY: "billId",
      MANIFEST_TABLE_NAME: "BillsManifest",
      MANIFEST_PRIMARY_KEY: "pk",
      FEEDBACK_TABLE_NAME: "UserFeedback",
      FEEDBACK_PARTITION_KEY: "userId",
      FEEDBACK_SORT_KEY: "billId",
      FEEDBACK_BILL_ID_INDEX_NAME: "GSIBillIdIndex",
      HOLD_SMALL_RESULTS: hold,
    });
    ({ __mockSend: send } = jest.requireMock("@aws-sdk/client-dynamodb"));
    send.mockReset();
    send.mockImplementation(async ({ input }: { input: DynamoInput }) => {
      if (input.RequestItems) {
        const keys = input.RequestItems.UserFeedback.Keys as Array<{ billId: { S: string } }>;
        const held = keys.filter((key) => callerVotes[key.billId.S]);
        return {
          Responses: {
            UserFeedback: held.map(({ billId }) => ({ billId, feedback: { S: callerVotes[billId.S] } })),
          },
        };
      }
      if (input.Key?.pk) {
        if (groupsFail) throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
        return {
          Item: {
            pairsVersion: { N: "1" },
            enabled: { BOOL: true },
            pairs: { S: JSON.stringify([[HOUSE, SENATE]]) },
          },
        };
      }
      if (input.TableName === "BillStats") {
        const billId = input.Key!.billId.S!;
        const rows = rowsByBill[billId];
        if (!rows) return {};
        const accumulator = createBillStatsAccumulator(billId);
        rows.forEach((row) => accumulator.add(row));
        return { Item: { schemaVersion: { S: "4" }, payload: { S: JSON.stringify(accumulator.result()) } } };
      }
      if (input.IndexName) {
        if (votesFail) throw Object.assign(new Error("throttled"), { name: "ThrottlingException" });
        return { Items: rowsByBill[input.ExpressionAttributeValues![":billId"].S!] ?? [] };
      }
      throw new Error(`Unexpected call: ${JSON.stringify(input)}`);
    });
    const { handler } = require("../handlers/fetchBillStats");
    return async (billId: string, scope?: string) => {
      const response = await handler({
        requestContext: { authorizer: { claims: { sub: "user-1" } } },
        queryStringParameters: { billId, ...(scope ? { scope } : {}) },
      });
      return { statusCode: response.statusCode as number, body: JSON.parse(response.body) };
    };
  };

  beforeEach(() => {
    groupsFail = false;
    votesFail = false;
    callerVotes = { [ALONE]: "Yea", [HOUSE]: "Yea" };
    rowsByBill = {
      [ALONE]: [person("user-1", "Yea"), person("a", "Nay"), person("b", "Abstain")],
      [HOUSE]: [person("user-1", "Yea"), ...people("h", 6, "Yea")],
      // Two people voted on the Senate bill only.
      [SENATE]: [person("h0", "Nay"), person("s0", "Nay"), person("s1", "Yea")],
    };
    lines = { error: [], warn: [], log: [] };
    for (const level of ["error", "warn", "log"] as const) {
      jest.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines[level].push(String(args[0])));
    }
  });
  afterEach(() => {
    restore();
    jest.restoreAllMocks();
  });

  it.each([undefined, "", "false", "on"])("sends what it always did while the switch is %p", async (hold) => {
    const { statusCode, body } = await load(hold)(ALONE);
    expect(statusCode).toBe(200);
    expect(body.totals).toMatchObject({ votes: 3, yea: 1, nay: 1, abstain: 1 });
    expect(body).not.toHaveProperty("totalsWithheld");
  });

  it("answers a bill with 2 votes 200 with no count, every field apps before it need, and never locks a voter out", async () => {
    const { statusCode, body } = await load("true")(ALONE);
    expect(statusCode).toBe(200);
    expect(body.billId).toBe(ALONE);
    expect(body.totalsWithheld).toBe(true);
    expect(body.totals).toEqual({
      votes: 0,
      yea: 0,
      nay: 0,
      abstain: 0,
      decisionVotes: 0,
      yeaPct: null,
      weightedVotes: 0,
      weightedYea: 0,
      weightedNay: 0,
      weightedAbstain: 0,
      weightedDecisionVotes: 0,
      weightedYeaPct: null,
    });
    expect(body.reasonBreakdown).toEqual({
      minCount: 5,
      yea: { voteCount: 0, reasons: [] },
      nay: { voteCount: 0, reasons: [] },
    });
  });

  it("still answers 403 before the caller's own vote", async () => {
    callerVotes = {};
    const { statusCode, body } = await load("true")(ALONE);
    expect(statusCode).toBe(403);
    expect(body.error).toBe("RESULTS_LOCKED");
  });

  it("gives a companion bill its group's result under either bill and scope, so no two answers can be subtracted", async () => {
    const request = load("true");
    const combined = await request(HOUSE, "companions");
    expect(combined.body.totals).toMatchObject({ votes: 9, yea: 8, nay: 1 });
    expect(combined.body.companionBillIds).toEqual([HOUSE, SENATE]);
    for (const [billId, scope] of [
      [HOUSE, "bill"],
      [HOUSE, undefined],
      [SENATE, "companions"],
      [SENATE, "bill"],
      [SENATE, undefined],
    ] as const) {
      const { statusCode, body } = await request(billId, scope);
      expect(statusCode).toBe(200);
      expect({ ...body, billId: HOUSE, generatedAt: "" }).toEqual({ ...combined.body, generatedAt: "" });
      expect(body.billId).toBe(billId);
    }
  });

  it("keeps each companion bill's own result while the switch is off", async () => {
    const request = load("false");
    expect((await request(HOUSE, "bill")).body.totals.votes).toBe(7);
    expect((await request(SENATE, "bill")).body.totals.votes).toBe(3);
  });

  it.each(["the groups", "the group's votes"])(
    "answers 500, not the bill's own votes, and says so when %s cannot be read",
    async (unread) => {
      groupsFail = unread === "the groups";
      votesFail = !groupsFail;
      // An answer, not a thrown error, so the function's Errors alarm misses it: this metric has an alarm.
      const failures = () => lines.log.filter((line) => line.includes('"ResultsGateReadFailed":1'));
      const ownStats = "answering with the bill's own stats";

      expect((await load("true")(HOUSE, "companions")).statusCode).toBe(500);
      expect(failures()).toHaveLength(1);
      expect(lines.error).toHaveLength(1);
      expect(lines.error[0]).toContain("not serving the bill stats");
      expect(lines.warn).toHaveLength(1);
      expect(lines.warn[0]).not.toContain(ownStats);

      // As today while the switch is off.
      lines.warn = [];
      expect((await load("false")(HOUSE, "companions")).statusCode).toBe(200);
      expect(failures()).toHaveLength(1);
      expect(lines.error).toHaveLength(1);
      expect(lines.warn[0]).toContain(ownStats);
    },
  );
});
