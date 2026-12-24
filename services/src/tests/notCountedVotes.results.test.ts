/**
 * Two worlds (project decision, 2026-12-23: a vote marked not counted is in no result other people see).
 *
 * Both hold the same people, votes and bills. The second also has accounts whose votes are not counted: they vote
 * every way, with every reason, on every bill and on both bills of a companion pair, some with a verified district
 * left from an adult answer. Their votes get there in each way there is: cast in an account for ages 13 to 17, sent
 * with counted: false, or stored as counted ones (old rows without a mark or a time too) and taken out by
 * RestampUserVotes after the account answered under 18. Then everything other people can see is compared, and must
 * be the same byte for byte: GET /bill-stats for a bill and for the pair (totals, verified split, states, districts,
 * reasons), also right after a vote, the stored stats, the bill list and its file in S3. It is compared twice: as
 * soon as the votes were taken out, before anyone else's vote has a bill recounted, and at the end. A third world,
 * where those same votes are counted, shows the comparison would notice.
 *
 * The real functions run over an in-memory DynamoDB with the clock set by the test, so a body's generatedAt (when the
 * bill was last recounted, never how many voted) is the same too.
 */
import { gunzipSync } from "node:zlib";
import { BillCompanionDao } from "../adapters/billCompanionDao";
import { applyTestEnv } from "./fixtures/env";
import type { Item } from "./fixtures/resultsWorld";
import { loadVoteFunctions, strings, TABLES, VotesDynamo, VOTES_ENV, type VoteFunctions } from "./fixtures/votesWorld";

let mockDb: VotesDynamo;
/** The S3 objects: bytes and metadata. */
let mockFiles: Map<string, { Body: Buffer; Metadata?: Record<string, string> }>;

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({ send: (command: never) => mockDb.send(command) })),
}));
jest.mock("@aws-sdk/client-s3", () => ({
  ...jest.requireActual("@aws-sdk/client-s3"),
  S3Client: jest.fn(() => ({
    send: async ({ constructor, input }: { constructor: { name: string }; input: { Key: string; Body: Buffer } }) => {
      if (constructor.name === "PutObjectCommand") mockFiles.set(input.Key, input);
      else if (!mockFiles.has(input.Key)) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
      return { Metadata: mockFiles.get(input.Key)!.Metadata };
    },
  })),
}));
jest.mock("../shared/metrics", () => ({
  ...jest.requireActual("../shared/metrics"),
  putMetrics: jest.fn(async () => undefined),
}));

const HOUSE = "BILLS-119hr1285";
const SENATE = "BILLS-119s570";
const LAW = "BILLS-119hr2207";
const PASSED = "BILLS-119hr44";
const BILLS = [HOUSE, SENATE, LAW, PASSED];
const STATUS: Record<string, string> = { [HOUSE]: "New", [SENATE]: "Updated", [LAW]: "Finalized", [PASSED]: "Passed" };
const CHOICES = ["Yea", "Nay", "Abstain"] as const;
const REASONS = ["economic_impact", "public_safety", "taxes_spending", "privacy_liberty", "need_more_info"];
const DISTRICTS = [
  ["CA", "CA-12"],
  ["CA", "CA-13"],
  ["TX", "TX-07"],
  ["NY", "NY-10"],
];

const START = Date.parse("2027-03-01T12:00:00.000Z");
const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const at = (ms: number) => jest.setSystemTime(START + ms);

const verified = ([state, district]: string[]): Item => ({
  constituentVerified: { BOOL: true },
  ...strings({ verificationStatus: "likely_constituent", resolvedState: state, resolvedDistrict: district }),
});
const ADULT = strings({ adultStatus: "attested_adult" });
const UNDER_18 = strings({ adultStatus: "self_reported_under18" });
const AGES_13_TO_17 = { ...UNDER_18, ...strings({ ageGroup: "13_17" }) };
const account = (userId: string, ...parts: Item[]) =>
  mockDb.put(TABLES.accounts, Object.assign(strings({ userId }), ...parts));

/** 60 people whose votes count: three in four verified, spread over the districts unevenly, so some rollups are held back. */
const PEOPLE = Array.from({ length: 60 }, (_, index) => ({
  userId: `person-${String(index).padStart(2, "0")}`,
  district: index % 4 === 3 ? undefined : DISTRICTS[index % 7 === 0 ? 3 : index % 3],
  choice: (bill: number) => CHOICES[[0, 1, 0, 1, 0, 0, 1, 2][(index * 3 + bill) % 8]],
  reasons: [REASONS[index % 5], REASONS[(index + 2) % 5]],
}));
const READER = PEOPLE[0].userId;

const AT_13_TO_17 = "cast in an account for ages 13 to 17";
/** One vote each on every bill, for each choice and each way it came to be not counted. */
const NOT_COUNTED = CHOICES.flatMap((choice) =>
  [AT_13_TO_17, "sent with counted: false", "an adult's until the answer", "old, without a mark or a time"].flatMap(
    (way) =>
      [...DISTRICTS, undefined].map((district, index) => ({
        userId: `under-18 ${choice} ${way} ${index}`,
        choice,
        way,
        district,
        reasons: [REASONS[index], REASONS[(index + 1) % 5], REASONS[(index + 2) % 5]],
      })),
  ),
);
/** Who votes on one bill of the pair only, so the other bill's fold and the pair's both meet them alone. */
const votesOn = (index: number, billId: string) =>
  !(index % 5 === 1 && billId === HOUSE) && !(index % 5 === 2 && billId === SENATE);

type World = "without them" | "with them, not counted" | "with them, counted";

const ok = async (answer: Promise<{ statusCode: number; body: string }>) => {
  const { statusCode, body } = await answer;
  expect({ statusCode, body }).toMatchObject({ statusCode: 200 });
  return body;
};

async function seedBills() {
  const updatedAt = "2027-02-20T00:00:00.000Z";
  for (const guid of BILLS) {
    const [, billType, billNumber] = /^BILLS-119([a-z]+)(\d+)$/.exec(guid)!;
    const manifestSk = `${updatedAt}#${guid}`;
    mockDb.put(
      TABLES.manifest,
      strings({ pk: "BILL_GUID", sk: guid, manifestSk }),
      strings({
        ...{ pk: "BILL", sk: manifestSk, guid, congress: "119", billType, billNumber, updatedAt },
        title: `Title of ${guid}`,
        billStatus: STATUS[guid],
      }),
    );
  }
  // The House and the Senate bill name each other as identical; PublishBillsManifest makes them a pair.
  const ref = (guid: string, billType: "hr" | "s", billNumber: string) => ({
    guid,
    congress: "119",
    billType,
    billNumber,
  });
  const [house, senate] = [ref(HOUSE, "hr", "1285"), ref(SENATE, "s", "570")];
  const companions = new BillCompanionDao(mockDb as never);
  const link = { truncated: false, sourceFetchedAt: updatedAt };
  await companions.putDeclaration({ ...house, declared: [senate], ...link });
  await companions.putDeclaration({ ...senate, declared: [house], ...link });
}

/**
 * Plays a world and returns its functions; the clock ends an hour after START. `onceTakenOut` runs in the middle, when
 * the corrections are done and nobody has voted since.
 */
async function play(
  world: World,
  onceTakenOut: (functions: VoteFunctions) => Promise<unknown> = async () => undefined,
): Promise<VoteFunctions> {
  mockDb = new VotesDynamo(3);
  mockFiles = new Map();
  const functions = loadVoteFunctions();
  at(-HOUR);
  await seedBills();
  await functions.publishBillList();

  const stays = world !== "with them, counted";
  const others = world === "without them" ? [] : NOT_COUNTED;
  for (const { userId, way, district } of others) {
    const answer = !stays ? ADULT : way === AT_13_TO_17 ? AGES_13_TO_17 : {};
    account(userId, district ? verified(district) : {}, answer);
  }
  for (const { userId, district } of PEOPLE) account(userId, ADULT, district ? verified(district) : {});

  // Half of the people vote, then the others, and the bills are recounted while some of those votes still count.
  const peopleVote = async (from: number, to: number) => {
    for (const [index, { userId, choice, reasons }] of [...PEOPLE.entries()].slice(from, to)) {
      for (const [bill, billId] of BILLS.entries()) {
        if (bill === 1 && index % 3 === 0) continue;
        at(index * SECOND + bill);
        await ok(functions.vote(userId, { billId, feedback: choice(bill), reasons }));
      }
    }
  };
  await peopleVote(0, 30);
  for (const [index, { userId, choice, way, district, reasons }] of others.entries()) {
    for (const billId of BILLS.filter((bill) => votesOn(index, bill))) {
      at(40 * SECOND + index);
      const counted = way === "sent with counted: false" && stays ? { counted: false } : {};
      if (way !== "old, without a mark or a time") {
        await ok(functions.vote(userId, { billId, feedback: choice, reasons, ...counted }));
        continue;
      }
      const stamp = district ? verified(district) : {};
      const old = { ...strings({ userId, billId, feedback: choice }), ...stamp };
      await mockDb.send({ constructor: { name: "PutItemCommand" }, input: { TableName: TABLES.votes, Item: old } });
    }
  }
  at(100 * SECOND);
  await functions.recount(mockDb.takeStream());

  if (stays) {
    for (const { userId, way, district } of others) {
      if (way === AT_13_TO_17 || way === "sent with counted: false") continue;
      account(userId, district ? verified(district) : {}, UNDER_18);
      expect(await functions.correct(userId)).toBe(true);
    }
  }
  // Only the corrections are recounted here, at the moment of the recount before, which a body also says.
  await functions.recount(mockDb.takeStream());
  await onceTakenOut(functions);
  await peopleVote(30, 60);
  at(200 * SECOND);
  await functions.recount(mockDb.takeStream());
  at(HOUR);
  await functions.publishBillList();
  return functions;
}

const QUERIES = BILLS.flatMap((billId) => [
  { billId, scope: "bill" },
  { billId, scope: "companions" },
]);

/** Everything other people can see, as the bytes they get. */
async function everythingOthersSee(functions: VoteFunctions, reader = READER) {
  const results: Record<string, string> = {};
  for (const query of QUERIES) results[`results ${JSON.stringify(query)}`] = await ok(functions.results(reader, query));
  const rows = (table: string) => JSON.stringify(mockDb.rows(table));
  return {
    results,
    stored: { stats: rows(TABLES.stats), manifest: rows(TABLES.manifest) },
    list: {
      list: await ok(functions.billList()),
      "list with facts": await ok(functions.billList({ facts: "1" })),
      file: gunzipSync(mockFiles.get("bills/manifest-v1.json")!.Body).toString(),
      "file metadata": JSON.stringify(mockFiles.get("bills/manifest-v1.json")!.Metadata),
    },
  };
}

let restoreEnv: () => void;

beforeAll(() => {
  restoreEnv = applyTestEnv(VOTES_ENV);
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
});
beforeEach(() => {
  for (const method of ["log", "info", "warn"] as const)
    jest.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  jest.useRealTimers();
  restoreEnv();
});

describe("votes that are not counted are in nothing other people see", () => {
  it("every answer, stored result and file is the same with them and without them, byte for byte", async () => {
    const seenIn = async (world: World) => {
      const seen: Array<Awaited<ReturnType<typeof everythingOthersSee>>> = [];
      const look = async (functions: VoteFunctions) => seen.push(await everythingOthersSee(functions));
      await look(await play(world, look));
      return { onceTakenOut: seen[0], atTheEnd: seen[1] };
    };
    const expected = await seenIn("without them");

    expect(await seenIn("with them, not counted")).toEqual(expected);
    const { atTheEnd: without } = expected;

    // The worlds are not the same because they are empty: every kind of number is there to be compared.
    const pair = JSON.parse(without.results[`results ${JSON.stringify({ billId: HOUSE, scope: "companions" })}`]);
    expect(pair.companionBillIds).toEqual([HOUSE, SENATE]);
    expect(pair.totals.votes).toBe(PEOPLE.length);
    expect(pair.comparison.verifiedWithheld).toBe(false);
    expect(Object.keys(pair.rollups.byState).sort()).toEqual(["CA", "NY", "TX"]);
    expect(Object.keys(pair.rollups.byDistrict).length).toBeGreaterThan(2);
    expect(pair.reasonBreakdown.yea.reasons.length).toBeGreaterThan(2);
    // And the second world does hold the votes, each marked.
    const extra = mockDb.rows(TABLES.votes).filter((row) => row.userId.S!.startsWith("under-18"));
    expect(extra.length).toBeGreaterThan(3 * NOT_COUNTED.length);
    expect(extra.every((row) => row.adultEligible.BOOL === false)).toBe(true);
  });

  it("the comparison would notice them: counted, they change every result, and still not the bill list", async () => {
    const without = await everythingOthersSee(await play("without them"));
    const counted = await everythingOthersSee(await play("with them, counted"));

    for (const [question, answer] of Object.entries(without.results)) {
      const [before, after] = [answer, counted.results[question]].map((body) => JSON.parse(body));
      expect(after.totals).not.toEqual(before.totals);
      expect(after.comparison.verified).not.toEqual(before.comparison.verified);
      expect(after.rollups.byState).not.toEqual(before.rollups.byState);
      expect(after.rollups.byDistrict).not.toEqual(before.rollups.byDistrict);
      expect(after.reasonBreakdown.yea).not.toEqual(before.reasonBreakdown.yea);
      expect(after.reasonBreakdown.nay).not.toEqual(before.reasonBreakdown.nay);
    }
    expect(counted.stored.stats).not.toEqual(without.stored.stats);
    expect(counted.stored.manifest).not.toEqual(without.stored.manifest);
    expect(counted.list).toEqual(without.list);
  });

  describe("right after a vote, before the bill is recounted", () => {
    const VOTE_AT = HOUR + 10 * SECOND;
    const NEW_ADULT = "person-new";

    /** An adult votes on the pair's primary and on another bill, and asks for the results as the apps do. */
    const adultVotesAndAsks = async (functions: VoteFunctions) => {
      const answers: string[] = [];
      account(NEW_ADULT, ADULT, verified(DISTRICTS[0]));
      for (const billId of [HOUSE, LAW]) {
        at(VOTE_AT);
        await ok(functions.vote(NEW_ADULT, { billId, feedback: "Nay", reasons: ["taxes_spending"] }));
        for (const after of [300, 4_300]) {
          at(VOTE_AT + after);
          for (const scope of ["bill", "companions"]) {
            answers.push(await ok(functions.results(NEW_ADULT, { billId, scope, forceRefresh: "true" })));
          }
        }
      }
      return answers;
    };

    it("an adult sees the same numbers, their own vote included", async () => {
      const without = await play("without them");
      const before = JSON.parse(await ok(without.results(READER, { billId: LAW })));
      const answers = await adultVotesAndAsks(without);
      expect(JSON.parse(answers.at(-1)!).totals.votes).toBe(before.totals.votes + 1);

      expect(await adultVotesAndAsks(await play("with them, not counted"))).toEqual(answers);
    });

    it.each([
      ["in an account for ages 13 to 17", AGES_13_TO_17, {}],
      ["sent with counted: false", {}, { counted: false }],
    ])("someone whose vote is not counted (%s) sees what everyone else sees, without it", async (_, answer, says) => {
      const without = await play("without them");
      at(VOTE_AT + 300);
      const seenByAll = await everythingOthersSee(without);

      const functions = await play("with them, not counted");
      at(VOTE_AT);
      account("under-18 new", verified(DISTRICTS[1]), answer);
      for (const billId of BILLS) {
        await ok(functions.vote("under-18 new", { billId, feedback: "Yea", reasons: ["education"], ...says }));
      }
      at(VOTE_AT + 300);
      for (const query of QUERIES) {
        const everyone = seenByAll.results[`results ${JSON.stringify(query)}`];
        for (const forceRefresh of ["true", "false"]) {
          expect(await ok(functions.results("under-18 new", { ...query, forceRefresh }))).toBe(everyone);
        }
        // Their own record has the vote, and says it is not counted.
        const own = JSON.parse(await ok(functions.ownVote("under-18 new", query.billId)));
        expect(own).toMatchObject({ feedback: "Yea", reasons: ["education"], counted: false });
      }

      // Nor does it show once the bills are recounted (at the moment of the last recount, which a body also says).
      at(200 * SECOND);
      await functions.recount(mockDb.takeStream());
      at(VOTE_AT + 300);
      expect(await everythingOthersSee(functions)).toEqual(seenByAll);
    });
  });
});
