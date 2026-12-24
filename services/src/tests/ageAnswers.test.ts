/**
 * What an age answer does to an account that already holds votes and an address (project decision, 2026-12-23), with
 * the real functions: the answer, the vote, the district, the deletion, and RestampUserVotes handling the message the
 * answer sent. "The app is closed" below means nothing but that message happens after the answer.
 */
import { MAX_ADDRESS_CHANGES_PER_WINDOW, MAX_VERIFIED_ACCOUNTS_PER_ADDRESS } from "../shared/abuseLimits";
import { applyTestEnv } from "./fixtures/env";
import type { Command, Item } from "./fixtures/resultsWorld";
import {
  loadAccountFunctions,
  loadVoteFunctions,
  strings,
  TABLES,
  VotesDynamo,
  VOTES_ENV,
  type AccountFunctions,
  type VoteFunctions,
} from "./fixtures/votesWorld";
import { logLines } from "./logLines";

let mockDb: VotesDynamo;
/** Runs before each database call: what another request does meanwhile. */
let mockBefore: ((command: Command) => void) | undefined;
/** RestampUserVotesQueue: the bodies of its messages, in order. */
let mockQueue: string[];
/** The district layer the geocoder answers with. */
let mockDistricts: Record<string, Array<Record<string, string>>>;

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({
    send: async (command: Command) => {
      mockBefore?.(command);
      return mockDb.send(command);
    },
  })),
}));
jest.mock("@aws-sdk/client-sqs", () => ({
  ...jest.requireActual("@aws-sdk/client-sqs"),
  SQSClient: jest.fn(() => ({
    send: async ({ input }: { input: { MessageBody: string } }) => {
      mockQueue.push(input.MessageBody);
      return {};
    },
  })),
}));
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  ...jest.requireActual("@aws-sdk/client-secrets-manager"),
  SecretsManagerClient: jest.fn(() => ({ send: async () => ({ SecretString: "salt" }) })),
}));

const USER = "u1";
const HOME = "100 Main St";
const NOW = Date.parse("2027-03-01T12:00:00.000Z");
const SAYS_18_PLUS = { isAdult: true, ageGroup: "18_plus" };
const SAYS_13_TO_17 = { isAdult: false, ageGroup: "13_17" };
const SAYS_UNDER_18 = { isAdult: false };
const UNDER_18_ANSWERS: Array<[string, typeof SAYS_UNDER_18]> = [
  ["13 to 17", SAYS_13_TO_17],
  ["under 18", SAYS_UNDER_18],
];
/** What a home address, or the network a request came from, leaves on an account. */
const ADDRESS_TRACES =
  "resolvedState resolvedDistrict districtClaimMatch verificationLimitReason ipHash ipStateObserved verifiedAddressKey verifiedStreetKey".split(
    " ",
  );

let votes: VoteFunctions;
let account: AccountFunctions;
let restoreEnv: () => void;
let now: number;

const ok = async (answer: Promise<{ statusCode: number; body: string }>) => {
  const { statusCode, body } = await answer;
  expect({ statusCode, body }).toMatchObject({ statusCode: 200 });
  return JSON.parse(body);
};
const wait = (ms: number) => {
  now += ms;
  jest.setSystemTime(now);
};
const row = (userId = USER) => mockDb.get(TABLES.accounts, strings({ userId }));
const vote = (billId: string) => mockDb.get(TABLES.votes, strings({ userId: USER, billId }));
const isCounted = (billId: string) => vote(billId)?.adultEligible?.BOOL !== false;
const claims = () => mockDb.rows(TABLES.claims).filter((item) => item.member.S!.startsWith("USER#"));
/** The counters over the address claims, which have to equal the claims there are. */
const counters = () =>
  mockDb
    .rows(TABLES.claims)
    .filter((item) => item.member.S === "#COUNT")
    .map((item) => Number(item.n.N));
/** Delivers every message once; true when none failed. */
const deliver = async () => {
  const results = [];
  for (const body of mockQueue.splice(0)) results.push(await votes.correct(USER, body));
  return results.every(Boolean);
};
/** A message for the account that no answer sent: by hand, or by a change of district. */
const BY_HAND = JSON.stringify({ userId: USER });

beforeAll(() => {
  restoreEnv = applyTestEnv(VOTES_ENV);
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  mockDb = new VotesDynamo();
  votes = loadVoteFunctions({ MANIFEST_TABLE_NAME: undefined });
  account = loadAccountFunctions();
});
beforeEach(() => {
  mockDb = new VotesDynamo(2);
  mockBefore = undefined;
  mockQueue = [];
  mockDistricts = { "119th Congressional Districts": [{ CD119FP: "13" }] };
  now = NOW;
  wait(0);
  for (const method of ["log", "warn", "info"] as const) {
    jest.spyOn(console, method).mockImplementation(() => undefined);
  }
  global.fetch = jest.fn(async (url: string) => ({
    ok: true,
    json: async () => ({
      result: {
        addressMatches: [
          {
            matchedAddress: `${new URL(url).searchParams.get("street")}, SPRINGFIELD, IL, 62701`,
            addressComponents: { state: "IL" },
            geographies: mockDistricts,
          },
        ],
      },
    }),
  })) as never;
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => {
  jest.useRealTimers();
  restoreEnv();
});

/** An adult with a verified address, whose votes on b1, b2 and b3 carry its district. */
async function verifiedAdult() {
  await ok(account.answerAge(USER, { isAdult: true }));
  expect(await ok(account.verifyAddress(USER, HOME))).toMatchObject({ verified: true });
  await deliver();
  for (const billId of ["b1", "b2", "b3"]) await ok(votes.vote(USER, { billId, feedback: "Yea" }));
  wait(1_000);
}

describe("votes", () => {
  it.each(UNDER_18_ANSWERS)(
    "no answer yet, then %s, and the app is closed: none counts, old ones without a mark, a time or a stamp included",
    async (_label, answer) => {
      const old = strings({ userId: USER, billId: "old", feedback: "Nay" });
      mockDb.put(TABLES.votes, old);
      await ok(votes.vote(USER, { billId: "b1", feedback: "Yea" }));
      expect([isCounted("old"), isCounted("b1")]).toEqual([true, true]);

      await ok(account.answerAge(USER, answer));
      expect(await deliver()).toBe(true);

      expect(vote("old")).toEqual({ ...old, adultEligible: { BOOL: false } });
      expect(isCounted("b1")).toBe(false);
    },
  );

  it.each(UNDER_18_ANSWERS)(
    "18 or older, then %s, then 18 or older: old votes stay out, new ones count",
    async (_label, answer) => {
      await verifiedAdult();
      await ok(account.answerAge(USER, answer));
      const [message] = mockQueue;
      wait(30_000);
      await deliver();
      await ok(account.answerAge(USER, SAYS_18_PLUS));
      await ok(votes.vote(USER, { billId: "b1", feedback: "Yea" }));
      await ok(votes.vote(USER, { billId: "b4", feedback: "Nay" }));
      // Messages delivered long after find an adult account.
      mockQueue.push(message, BY_HAND);
      await deliver();

      expect(["b1", "b2", "b3", "b4"].map(isCounted)).toEqual([true, false, false, true]);
    },
  );

  it("a vote cast in an account for ages 13 to 17 is kept, and stays out after a change to 18 or older", async () => {
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    expect(await ok(account.me(USER))).toMatchObject({ ageGroup: "13_17", canWrite: true });
    await ok(votes.vote(USER, { billId: "b1", feedback: "Yea", reasons: ["education"] }));
    await ok(account.answerAge(USER, SAYS_18_PLUS));
    await deliver();

    expect(await ok(votes.ownVote(USER, "b1"))).toMatchObject({ feedback: "Yea", counted: false });
  });

  it("an older app's plain under 18 on such an account closes it", async () => {
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    await ok(account.answerAge(USER, SAYS_UNDER_18));

    expect(await ok(account.me(USER))).toMatchObject({ adultStatus: "self_reported_under18", canWrite: false });
    expect((await votes.vote(USER, { billId: "b1", feedback: "Yea" })).statusCode).toBe(403);
  });
});

describe("the home address", () => {
  it.each(UNDER_18_ANSWERS)(
    "%s, and the app is closed: the place is free, the codes and the network hash are gone, the district stays as a picked one",
    async (_label, answer) => {
      await verifiedAdult();
      const before = row()!;
      expect(ADDRESS_TRACES.filter((name) => before[name])).toEqual(
        expect.arrayContaining(["resolvedDistrict", "ipHash", "verifiedAddressKey", "verifiedStreetKey"]),
      );
      expect([claims().length, ...counters()]).toEqual([1, 1, 1]);

      await ok(account.answerAge(USER, answer));
      wait(30_000);
      expect(await deliver()).toBe(true);

      const after = row()!;
      expect(ADDRESS_TRACES.filter((name) => after[name])).toEqual([]);
      expect([claims().length, ...counters()]).toEqual([0, 0, 0]);
      expect(after).toMatchObject({
        constituentVerified: { BOOL: false },
        ...strings({ verificationStatus: "self_attested", verificationMethod: "manual_state_district" }),
        ...strings({ selfAttestedState: "IL", selfAttestedDistrict: "IL-13", claimedDistrict: "IL-13" }),
        // The dates of address changes stay, so going back and forth cannot reset their limit.
        addressChangeLog: before.addressChangeLog,
      });
      // The votes follow the account's district, as after any change of it.
      expect(vote("b1")).toMatchObject({ constituentVerified: { BOOL: false }, adultEligible: { BOOL: false } });
      expect(vote("b1")).not.toHaveProperty("resolvedDistrict");
    },
  );

  it.each(UNDER_18_ANSWERS)("%s, and 18 or older again within 30 seconds: nothing changes", async (_label, answer) => {
    await verifiedAdult();
    const everything = () => [mockDb.rows(TABLES.votes), mockDb.rows(TABLES.claims)];
    const before = [row(), ...everything()];

    await ok(account.answerAge(USER, answer));
    wait(20_000);
    await ok(account.answerAge(USER, SAYS_18_PLUS));
    wait(10_000);
    expect(await deliver()).toBe(true);

    const { adultStatusSetAt, updatedAt } = row()!;
    expect([row(), ...everything()]).toEqual([{ ...before[0], adultStatusSetAt, updatedAt }, ...before.slice(1)]);
  });

  // When the lines move, an account gets its new district and its past votes keep the one they were cast in (approved
  // 2026-11-12). The message of an age answer that does not hold any more must not move them.
  describe.each<[string, () => Promise<unknown>]>([
    [
      "is changed back within 30 seconds",
      async () => {
        await ok(account.answerAge(USER, SAYS_13_TO_17));
        wait(15_000);
        await ok(account.answerAge(USER, SAYS_18_PLUS));
      },
    ],
    [
      "was never saved",
      async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        mockBefore = ({ constructor }) => {
          if (constructor.name === "UpdateItemCommand") throw new Error("The save failed");
        };
        expect((await account.answerAge(USER, SAYS_13_TO_17)).statusCode).toBe(500);
        mockBefore = undefined;
      },
    ],
  ])("an answer of 13 to 17 that %s", (_label, answer) => {
    it("leaves past votes in the district they were cast in", async () => {
      await verifiedAdult();
      mockDistricts = { "120th Congressional Districts": [{ CD120FP: "16" }] };
      expect(await ok(account.verifyAddress(USER, HOME))).toMatchObject({ verified: true });
      expect(mockQueue).toEqual([]);
      expect(row()).toMatchObject(strings({ resolvedDistrict: "IL-16" }));
      const before = mockDb.rows(TABLES.votes);
      expect(before.map(({ resolvedDistrict }) => resolvedDistrict.S)).toEqual(["IL-13", "IL-13", "IL-13"]);

      await answer();
      wait(15_000);
      expect(mockQueue).toHaveLength(1);
      expect(await deliver()).toBe(true);

      expect(mockDb.rows(TABLES.votes)).toEqual(before);
      expect(row()).toMatchObject({ adultStatus: { S: "attested_adult" }, resolvedDistrict: { S: "IL-16" } });
    });
  });

  it("the place it gives back can be taken: an account over the limit at that address is verified", async () => {
    await verifiedAdult();
    for (let index = 1; index < MAX_VERIFIED_ACCOUNTS_PER_ADDRESS; index += 1) {
      expect(await ok(account.verifyAddress(`neighbour-${index}`, HOME))).toMatchObject({ verified: true });
    }
    expect(await ok(account.verifyAddress("next", HOME))).toMatchObject({ limitReason: "address_limit" });

    await ok(account.answerAge(USER, SAYS_13_TO_17));
    await deliver();

    expect(await ok(account.verifyAddress("next", HOME))).toMatchObject({ verified: true });
  });

  it("going back and forth does not reset the limit on address changes", async () => {
    await ok(account.answerAge(USER, SAYS_18_PLUS));
    for (let index = 0; index < MAX_ADDRESS_CHANGES_PER_WINDOW; index += 1) {
      expect((await account.verifyAddress(USER, `${index} Elm St`)).statusCode).toBe(200);
      await ok(account.answerAge(USER, SAYS_13_TO_17));
      await deliver();
      await ok(account.answerAge(USER, SAYS_18_PLUS));
      wait(1_000);
    }
    expect((await account.verifyAddress(USER, HOME)).statusCode).toBe(429);
  });

  const stamp = (verified: boolean, method: string): Item => ({
    constituentVerified: { BOOL: verified },
    ...strings({ verificationStatus: verified ? "likely_constituent" : "self_attested", verificationMethod: method }),
    ...strings({ verifiedAt: "2026-05-01T00:00:00.000Z", ipHash: "hash", ipStateConsistency: "unknown" }),
  });
  it.each<[string, Item]>([
    [
      "refused by the limit on an address",
      {
        ...stamp(false, "address_capped"),
        ...strings({
          selfAttestedState: "IL",
          selfAttestedDistrict: "IL-13",
          verificationLimitReason: "address_limit",
        }),
      },
    ],
    [
      "verified before address places were counted",
      { ...stamp(true, "address_geocode"), ...strings({ resolvedState: "IL", resolvedDistrict: "IL-13" }) },
    ],
    [
      "verified, with a district it picked before still on record",
      {
        ...stamp(true, "address_geocode"),
        ...strings({ resolvedState: "IL", resolvedDistrict: "IL-13" }),
        ...strings({ selfAttestedState: "WI", selfAttestedDistrict: "WI-02", claimedDistrict: "WI-02" }),
      },
    ],
    [
      "with a district it picked itself",
      {
        ...stamp(false, "manual_state_district"),
        ...strings({ selfAttestedState: "IL", selfAttestedDistrict: "IL-13", claimedDistrict: "IL-13" }),
      },
    ],
  ])("an account %s ends as one that picked its district", async (_label, verification) => {
    mockDb.put(TABLES.accounts, { ...strings({ userId: USER, adultStatus: "attested_adult" }), ...verification });

    await ok(account.answerAge(USER, SAYS_13_TO_17));
    await deliver();

    expect(row()).toEqual({
      ...strings({ userId: USER, adultStatus: "self_reported_under18", ageGroup: "13_17", adultMethod: "yes_no" }),
      ...strings({ adultStatusSetAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }),
      constituentVerified: { BOOL: false },
      ...strings({ verificationStatus: "self_attested", verificationMethod: "manual_state_district" }),
      ...strings({ selfAttestedState: "IL", selfAttestedDistrict: "IL-13", claimedDistrict: "IL-13" }),
      ...strings({ verifiedAt: "2026-05-01T00:00:00.000Z", ipStateConsistency: "unknown" }),
    });
  });

  it("an account without a district gets none", async () => {
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    const before = row();
    expect(await deliver()).toBe(true);
    expect(row()).toEqual(before);
  });

  it("does nothing the second time, for a message delivered twice or late", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    await deliver();
    const { length } = mockDb.commands;

    mockQueue.push(BY_HAND);
    expect(await deliver()).toBe(true);

    const names = mockDb.commands.slice(length).map(({ name }) => name);
    expect(names.filter((name) => !["GetItemCommand", "QueryCommand"].includes(name))).toEqual([]);
  });

  it("runs whatever VOTE_RESTAMP_MODE says", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    const restore = applyTestEnv({ VOTE_RESTAMP_MODE: "plan" });
    try {
      expect(await deliver()).toBe(true);
    } finally {
      restore();
    }
    expect(claims()).toEqual([]);
    expect(["b1", "b2", "b3"].map(isCounted)).toEqual([false, false, false]);
  });

  it("an account verified again after a change back to 18 or older holds one place, and its next votes its district", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    await deliver();
    await ok(account.answerAge(USER, SAYS_18_PLUS));
    expect(await ok(account.verifyAddress(USER, HOME))).toMatchObject({ verified: true });
    await deliver();
    await ok(votes.vote(USER, { billId: "b4", feedback: "Nay" }));

    expect([claims().length, ...counters()]).toEqual([1, 1, 1]);
    expect(vote("b4")).toMatchObject({ adultEligible: { BOOL: true }, resolvedDistrict: { S: "IL-13" } });
    expect(isCounted("b1")).toBe(false);
  });
});

describe("what happens while the address is being removed", () => {
  /** Runs once, right before the job's write that removes the address. */
  const beforeTheRemoval = (change: () => void) => {
    let done = false;
    mockBefore = ({ constructor, input }) => {
      const update = constructor.name === "UpdateItemCommand" && input?.TableName === TABLES.accounts;
      if (done || !(update || constructor.name === "TransactWriteItemsCommand")) return;
      done = true;
      change();
    };
  };
  const change = (values: Item, removed: string[] = []) => {
    const kept = Object.entries({ ...row()!, ...values }).filter(([name]) => !removed.includes(name));
    mockDb.put(TABLES.accounts, Object.fromEntries(kept));
  };

  it("the answer becomes 18 or older: the address and its place stay", async () => {
    await verifiedAdult();
    const before = [row()!.verifiedAddressKey, mockDb.rows(TABLES.claims)];
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    beforeTheRemoval(() => change(strings({ adultStatus: "attested_adult" }), ["ageGroup"]));

    expect(await deliver()).toBe(true);

    expect([row()!.verifiedAddressKey, mockDb.rows(TABLES.claims)]).toEqual(before);
    expect(row()).toMatchObject({ constituentVerified: { BOOL: true }, resolvedDistrict: { S: "IL-13" } });
  });

  it("the person picks another district: that one stays", async () => {
    mockDb.put(TABLES.accounts, {
      ...strings({ userId: USER, adultStatus: "self_reported_under18", ageGroup: "13_17", ipHash: "hash" }),
      ...strings({ selfAttestedState: "IL", selfAttestedDistrict: "IL-13", verifiedAt: "2026-05-01T00:00:00.000Z" }),
    });
    mockQueue.push(BY_HAND);
    beforeTheRemoval(() =>
      change(
        strings({ selfAttestedDistrict: "IL-16", claimedDistrict: "IL-16", verifiedAt: "2027-03-01T12:00:00.000Z" }),
      ),
    );

    expect(await deliver()).toBe(true);

    expect(row()).toMatchObject(strings({ selfAttestedDistrict: "IL-16", claimedDistrict: "IL-16" }));
    expect(row()).not.toHaveProperty("ipHash");
  });

  it("the account's place is another one by then: that one is given back", async () => {
    await verifiedAdult();
    expect(await ok(account.verifyAddress("other", "9 Elm St"))).toMatchObject({ verified: true });
    const other = row("other")!;
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    // As if both addresses had been verified in the same millisecond.
    beforeTheRemoval(() => {
      change({ verifiedAddressKey: other.verifiedAddressKey, verifiedStreetKey: other.verifiedStreetKey });
      const [mine] = claims().filter(({ member }) => member.S === `USER#${USER}`);
      mockDb.put(TABLES.claims, { ...mine, claimKey: { S: `U#${other.verifiedAddressKey.S}` } });
      const rows = mockDb.rows(TABLES.claims).filter(({ claimKey }) => claimKey.S !== mine.claimKey.S);
      mockDb.define(TABLES.claims, { partitionKey: "claimKey", sortKey: "member" }).put(TABLES.claims, ...rows);
    });

    expect(await deliver()).toBe(true);

    expect(claims().map(({ member }) => member.S)).toEqual(["USER#other"]);
    expect(row()).not.toHaveProperty("verifiedAddressKey");
  });

  it("the account's deletion completes: its tombstone is left alone, and no place is given back twice", async () => {
    await verifiedAdult();
    expect(await ok(account.verifyAddress("neighbour", HOME))).toMatchObject({ verified: true });
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    const tombstone = strings({ userId: USER, deletionStatus: "completed" });
    beforeTheRemoval(() => {
      const [claim] = claims().filter((item) => item.member.S === `USER#${USER}`);
      void mockDb.send({
        constructor: { name: "DeleteItemCommand" },
        input: { TableName: TABLES.claims, Key: { claimKey: claim.claimKey, member: claim.member } },
      });
      for (const item of mockDb.rows(TABLES.claims).filter(({ member }) => member.S === "#COUNT")) {
        mockDb.put(TABLES.claims, { ...item, n: { N: "1" } });
      }
      mockDb.put(TABLES.accounts, tombstone);
    });

    expect(await deliver()).toBe(true);

    expect(row()).toEqual(tombstone);
    expect([claims().length, ...counters()]).toEqual([1, 1, 1]);
  });

  // The deletion would remove both, but one that fails leaves them, and no other message comes.
  it("removes the address and marks the votes while a deletion is in progress", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    change(strings({ deletionStatus: "in_progress" }));

    expect(await deliver()).toBe(true);

    expect(claims()).toEqual([]);
    expect(row()).not.toHaveProperty("verifiedAddressKey");
    expect(isCounted("b1")).toBe(false);
  });

  it("an account deleted afterwards leaves nothing", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    expect((await account.deleteAccount(USER)).statusCode).toBe(202);
    expect(await deliver()).toBe(true);

    expect(Object.keys(row()!).filter((name) => !/^(userId|deletion.*|updatedAt)$/.test(name))).toEqual([]);
    expect(mockDb.rows(TABLES.votes)).toEqual([]);
    expect([claims().length, ...counters()]).toEqual([0, 0, 0]);
  });

  it.each([
    ["the place is not on record any more", (item: Item) => item.member.S !== `USER#${USER}`],
    ["a counter was lost", (item: Item) => item.member.S !== "#COUNT"],
  ])("%s: the account is cleared all the same", async (_label, keeps) => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    const kept = mockDb.rows(TABLES.claims).filter(keeps);
    mockDb.define(TABLES.claims, { partitionKey: "claimKey", sortKey: "member" }).put(TABLES.claims, ...kept);

    expect(await deliver()).toBe(true);

    expect(ADDRESS_TRACES.filter((name) => row()![name])).toEqual([]);
    expect(claims()).toEqual([]);
  });

  it("fails the message when the account keeps changing or the claims table is not named, with the votes already out", async () => {
    await verifiedAdult();
    await ok(account.answerAge(USER, SAYS_13_TO_17));
    let time = 0;
    mockBefore = ({ constructor }) => {
      if (constructor.name === "TransactWriteItemsCommand") change(strings({ verifiedAt: `change ${(time += 1)}` }));
    };
    const failed = jest.spyOn(console, "error").mockImplementation(() => undefined);

    mockQueue.push(BY_HAND);
    expect(await deliver()).toBe(false);
    expect(["b1", "b2", "b3"].map(isCounted)).toEqual([false, false, false]);
    expect(claims()).toHaveLength(1);
    const said = logLines(failed).map(({ message, error }) => [message, (error as Error).message]);
    expect(said.length).toBeGreaterThan(0);
    expect(JSON.stringify(said)).not.toMatch(/adult|13_17|under.?18|\bages?\b/i);

    mockBefore = undefined;
    const restore = applyTestEnv({ ADDRESS_CLAIMS_TABLE_NAME: undefined });
    try {
      expect(await votes.correct(USER)).toBe(false);
    } finally {
      restore();
    }
    // The next delivery finds everything as it left it, and finishes.
    expect(await votes.correct(USER)).toBe(true);
    expect(claims()).toEqual([]);
  });
});
