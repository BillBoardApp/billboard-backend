/**
 * `npm run correct:under-18-accounts` (project decision, 2026-12-23), over the real functions: what the accounts, votes
 * and address places are after the script and the messages it sent, that a dry run only reads, and that the output is
 * the same whatever it finds.
 */
import {
  configFromEnv,
  correctAccounts,
  parseArgs,
  type CliOptions,
  type CorrectConfig,
} from "../../scripts/correctUnder18Accounts";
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

let mockDb: VotesDynamo;
/** RestampUserVotesQueue: the bodies of its messages, in order. */
let mockQueue: string[];

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({ send: (command: Command) => mockDb.send(command) })),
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

const QUEUE_URL = VOTES_ENV.VOTE_RESTAMP_QUEUE_URL!;
const CONFIG: CorrectConfig = configFromEnv({});
const START = Date.parse("2027-03-01T12:00:00.000Z");
const MINUTE = 60_000;
const SAYS_18_PLUS = { isAdult: true, ageGroup: "18_plus" };
const SAYS_13_TO_17 = { isAdult: false, ageGroup: "13_17" };
const SAYS_UNDER_18 = { isAdult: false };

let votes: VoteFunctions;
let account: AccountFunctions;
let restoreEnv: () => void;
let now: number;
/** What the script printed, and the calls it made, in the last run. */
let output: string[];
let calls: string[];
/** Runs before each call of the script: what a person does meanwhile, or an error. */
let before: ((command: Command) => void) | undefined;

const ok = async (answer: Promise<{ statusCode: number; body: string }>) => {
  const { statusCode, body } = await answer;
  expect({ statusCode, body }).toMatchObject({ statusCode: 200 });
  return JSON.parse(body);
};
const wait = (ms: number) => {
  now += ms;
  jest.setSystemTime(now);
};
const row = (userId: string) => mockDb.get(TABLES.accounts, strings({ userId }));
const vote = (userId: string, billId: string) => mockDb.get(TABLES.votes, strings({ userId, billId }));
const isCounted = (userId: string, billId: string) => vote(userId, billId)!.adultEligible?.BOOL !== false;
const deliver = async () => {
  for (const body of mockQueue.splice(0)) expect(await votes.correct("", body)).toBe(true);
};

/** The script's own clients. A scan answers with one item a page and an empty page in between, as DynamoDB may. */
const db = {
  send: async (command: Command) => {
    calls.push(command.constructor.name);
    before?.(command);
    if (command.constructor.name !== "ScanCommand") return mockDb.send(command);
    const { ExclusiveStartKey, ConsistentRead, ProjectionExpression } = command.input!;
    expect(ConsistentRead).toBe(true);
    const { Items } = (await mockDb.send(command)) as { Items: Item[] };
    const page = Number(ExclusiveStartKey?.page.N ?? 0);
    const asked = ProjectionExpression!.split(", ");
    const items = page % 2 ? [] : Items.slice(page / 2, page / 2 + 1);
    return {
      Items: items.map((item) => Object.fromEntries(Object.entries(item).filter(([name]) => asked.includes(name)))),
      ...(page < Items.length * 2 ? { LastEvaluatedKey: { page: { N: String(page + 1) } } } : {}),
    };
  },
};
const sqs = {
  send: async (command: Command) => {
    calls.push(command.constructor.name);
    before?.(command);
    const input = command.input as unknown as { QueueName?: string; QueueUrl?: string; MessageBody?: string };
    if (command.constructor.name === "GetQueueUrlCommand") {
      expect(input.QueueName).toBe("RestampUserVotesQueue");
      return { QueueUrl: QUEUE_URL };
    }
    expect(input).toEqual({ QueueUrl: QUEUE_URL, MessageBody: expect.any(String) });
    mockQueue.push(input.MessageBody!);
    return {};
  },
};
const run = async (options: Partial<CliOptions> = {}, config = CONFIG) => {
  output = [];
  calls = [];
  return correctAccounts({
    db: db as never,
    sqs: sqs as never,
    config,
    options: { help: false, apply: false, restoredTo: null, ...options },
    log: (line) => output.push(line),
  });
};

beforeAll(() => {
  restoreEnv = applyTestEnv(VOTES_ENV);
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  mockDb = new VotesDynamo();
  votes = loadVoteFunctions({ MANIFEST_TABLE_NAME: undefined });
  account = loadAccountFunctions();
});
beforeEach(() => {
  mockDb = new VotesDynamo();
  mockQueue = [];
  before = undefined;
  now = START;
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
            matchedAddress: new URL(url).searchParams.get("street"),
            addressComponents: { state: "IL" },
            geographies: { "119th Congressional Districts": [{ CD119FP: "13" }] },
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

/** An adult with a verified address and a counted vote on b1. */
async function adult(userId: string) {
  await ok(account.answerAge(userId, SAYS_18_PLUS));
  await ok(account.verifyAddress(userId, "100 Main St"));
  await ok(votes.vote(userId, { billId: "b1", feedback: "Yea" }));
  await deliver();
}
const change = (userId: string, values: Record<string, string>) =>
  mockDb.put(TABLES.accounts, { ...row(userId)!, ...strings(values) });

describe("accounts marked under 18", () => {
  /** An adult, two accounts marked under 18 whose answers were never acted on, one without an answer and a deleted one. */
  beforeEach(async () => {
    for (const userId of ["adult", "under-18", "teen"]) await adult(userId);
    // As the answer was saved before it corrected anything, or while the function that corrects was rolled back.
    change("under-18", { adultStatus: "self_reported_under18" });
    change("teen", { adultStatus: "self_reported_under18", ageGroup: "13_17" });
    await ok(votes.vote("no-answer", { billId: "b1", feedback: "Nay" }));
    mockDb.put(TABLES.accounts, strings({ userId: "deleted", deletionStatus: "completed" }));
  });

  it("with --apply, their votes leave the results and their address leaves the account; nobody else changes", async () => {
    const others = () => ["adult", "no-answer"].map((userId) => [row(userId), vote(userId, "b1")]);
    const untouched = others();

    expect(await run({ apply: true })).toBe(0);
    // Only for an account that is still under 18 when its message is handled.
    expect(mockQueue.map((body) => JSON.parse(body)).sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: "teen", onlyIfUnder18: true },
      { userId: "under-18", onlyIfUnder18: true },
    ]);
    await deliver();

    expect(["teen", "under-18", "adult", "no-answer"].map((userId) => isCounted(userId, "b1"))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    for (const userId of ["teen", "under-18"]) {
      expect(row(userId)).not.toHaveProperty("verifiedAddressKey");
      expect(row(userId)).not.toHaveProperty("ipHash");
    }
    expect(others()).toEqual(untouched);
    const places = mockDb.rows(TABLES.claims).filter(({ member }) => member.S!.startsWith("USER#"));
    expect(places.map(({ member }) => member.S)).toEqual(["USER#adult"]);
  });

  it("changes nothing the second time", async () => {
    await run({ apply: true });
    await deliver();
    const everything = () => Object.values(TABLES).map((table) => mockDb.rows(table));
    const after = everything();

    expect(await run({ apply: true })).toBe(0);
    await deliver();

    expect(everything()).toEqual(after);
  });

  it("puts right the votes a restore of the votes table brought back as counted", async () => {
    await run({ apply: true });
    await deliver();
    const { adultEligible: _mark, ...restored } = vote("teen", "b1")!;
    mockDb.put(TABLES.votes, restored);
    expect(isCounted("teen", "b1")).toBe(true);

    await run({ apply: true });
    await deliver();

    expect(isCounted("teen", "b1")).toBe(false);
  });

  it("without --apply it only reads", async () => {
    expect(await run()).toBe(0);
    expect(new Set(calls)).toEqual(new Set(["ScanCommand", "GetQueueUrlCommand"]));
    expect(mockQueue).toEqual([]);
    expect(output[0]).toBe("Dry run: nothing is sent or changed");
  });

  it("uses the queue URL it is given instead of looking it up", async () => {
    await run({ apply: true }, configFromEnv({ VOTE_RESTAMP_QUEUE_URL: ` ${QUEUE_URL} ` }));
    expect(calls).not.toContain("GetQueueUrlCommand");
    expect(mockQueue).toHaveLength(2);
  });
});

describe("--restored-to, after a restore of UserPII", () => {
  /** The moment the table is restored to, and its rows then. */
  let restoredTo: number;
  let backup: Item[];
  const restore = () => mockDb.define(TABLES.accounts, { partitionKey: "userId" }).put(TABLES.accounts, ...backup);

  /** Two adults. After the backup one answers 13 to 17 and the other stays; then the accounts are restored. */
  beforeEach(async () => {
    await adult("teen");
    await adult("adult");
    wait(MINUTE);
    backup = mockDb.rows(TABLES.accounts);
    restoredTo = now;
    wait(MINUTE);
    await ok(account.answerAge("teen", SAYS_13_TO_17));
    await deliver();
    await ok(votes.vote("teen", { billId: "b2", feedback: "Yea" }));
    wait(MINUTE);
    restore();
    expect(await ok(account.me("teen"))).toMatchObject({ adultStatus: "attested_adult" });
  });

  it("with --apply, the person is asked again, and answering 13 to 17 puts everything right", async () => {
    const adultBefore = [row("adult"), vote("adult", "b1")];

    expect(await run({ apply: true, restoredTo })).toBe(0);

    const me = await ok(account.me("teen"));
    expect(me).toMatchObject({ adultStatus: "unknown", adultMethod: null, adultStatusSetAt: null, canWrite: false });
    expect([row("adult"), vote("adult", "b1")]).toEqual(adultBefore);
    // Only the answer goes: the script does not decide it for them.
    const { adultStatus: _status, adultMethod: _method, adultStatusSetAt: _at, ...rest } = backup[0];
    expect(row("teen")).toEqual({ ...rest, updatedAt: { S: new Date(now).toISOString() } });
    expect(mockQueue).toEqual([]);

    await ok(account.answerAge("teen", SAYS_13_TO_17));
    await deliver();
    expect(["b1", "b2"].map((billId) => isCounted("teen", billId))).toEqual([false, false]);
    expect(row("teen")).not.toHaveProperty("verifiedAddressKey");
  });

  it("finds an account that said under 18 and never voted again, by the votes that were taken out", async () => {
    await adult("under-18");
    wait(MINUTE);
    await ok(votes.vote("under-18", { billId: "b2", feedback: "Yea" }));
    backup = mockDb.rows(TABLES.accounts);
    wait(MINUTE);
    await ok(account.answerAge("under-18", SAYS_UNDER_18));
    await deliver();
    restore();

    await run({ apply: true, restoredTo: now });

    expect(row("under-18")).not.toHaveProperty("adultStatus");
  });

  describe("an account back at an under-18 answer", () => {
    /** Its answer in the backup, and what the person did after it; then the accounts are restored. */
    const backAt = async (answer: { isAdult: boolean; ageGroup?: string }, afterwards: () => Promise<unknown>) => {
      await adult("grown");
      wait(MINUTE);
      await ok(account.answerAge("grown", answer));
      wait(30_000);
      await deliver();
      backup = mockDb.rows(TABLES.accounts);
      restoredTo = now;
      wait(MINUTE);
      await afterwards();
      await deliver();
      wait(MINUTE);
      restore();
    };
    const votesOnBoth = async () => {
      for (const billId of ["b1", "b2"]) await ok(votes.vote("grown", { billId, feedback: "Nay" }));
    };
    const counted = () => ["b1", "b2"].map((billId) => isCounted("grown", billId));

    it.each([
      ["13 to 17", SAYS_13_TO_17],
      ["under 18", SAYS_UNDER_18],
    ])("%s, that voted as 18 or older since: asked again, and those votes stay counted", async (_label, answer) => {
      await backAt(answer, async () => {
        await ok(account.answerAge("grown", SAYS_18_PLUS));
        await votesOnBoth();
      });
      expect(row("grown")).toMatchObject(strings({ adultStatus: "self_reported_under18" }));

      expect(await run({ apply: true, restoredTo })).toBe(0);
      expect(row("grown")).not.toHaveProperty("adultStatus");
      expect(row("grown")).not.toHaveProperty("ageGroup");
      // The run that follows a restore, for the accounts it left marked under 18.
      expect(await run({ apply: true })).toBe(0);
      await deliver();

      expect(counted()).toEqual([true, true]);
    });

    it("that is right stays, and its votes stay out", async () => {
      await backAt(SAYS_13_TO_17, votesOnBoth);
      const saved = row("grown");

      await run({ apply: true, restoredTo });
      expect(row("grown")).toEqual(saved);
      await run({ apply: true });
      await deliver();

      expect(counted()).toEqual([false, false]);
    });

    it.each<[string, Item]>([
      // As before an answer corrected anything: the plain run takes these out.
      ["are older than the answer", strings({ votedAt: new Date(START - MINUTE).toISOString() })],
      // Decided before the answer and stored after it.
      ["are from the moment of the answer", strings({ votedAt: new Date(START + 5_000).toISOString() })],
      ["have no time", {}],
    ])("stays when its counted votes %s", async (_label, votedAt) => {
      mockDb.put(TABLES.accounts, {
        ...strings({ userId: "marked", adultStatus: "self_reported_under18" }),
        ...strings({ adultStatusSetAt: new Date(START).toISOString() }),
      });
      mockDb.put(TABLES.votes, { ...strings({ userId: "marked", billId: "b1", feedback: "Yea" }), ...votedAt });
      const saved = row("marked");

      await run({ apply: true, restoredTo: now });

      expect(row("marked")).toEqual(saved);
    });

    it("without a date stays: nothing says which votes are newer", async () => {
      await adult("undated");
      const { adultStatusSetAt: _at, ...undated } = row("undated")!;
      mockDb.put(TABLES.accounts, { ...undated, ...strings({ adultStatus: "self_reported_under18" }) });
      const saved = row("undated");
      wait(MINUTE);

      await run({ apply: true, restoredTo: now });

      expect(row("undated")).toEqual(saved);
    });
  });

  it("an adult's answer without a date counts as older than any vote", async () => {
    const { adultStatusSetAt: _at, ...undated } = row("teen")!;
    mockDb.put(TABLES.accounts, undated);
    await run({ apply: true, restoredTo });
    expect(row("teen")).not.toHaveProperty("adultStatus");
  });

  it("without --apply it only reads", async () => {
    expect(await run({ restoredTo })).toBe(0);
    expect(new Set(calls)).toEqual(new Set(["ScanCommand", "GetItemCommand"]));
    expect(row("teen")).toEqual(backup[0]);
  });

  it.each<[string, () => unknown]>([
    // Their next answer says so itself.
    ["who answered again since the restore", () => ok(account.answerAge("teen", SAYS_18_PLUS))],
    ["marked under 18", () => ok(account.answerAge("teen", SAYS_UNDER_18))],
    ["being deleted", () => change("teen", { deletionStatus: "in_progress" })],
  ])("leaves an account %s alone", async (_label, happens) => {
    await happens();
    // Newer than any answer, so only the account decides.
    wait(MINUTE);
    mockDb.put(TABLES.votes, { ...vote("teen", "b2")!, votedAt: { S: new Date(now).toISOString() } });
    const saved = row("teen");

    await run({ apply: true, restoredTo });

    expect(row("teen")).toEqual(saved);
  });

  it("leaves an adult alone whose votes that are not counted are all older than the answer, or have no time", async () => {
    await ok(account.answerAge("teen", SAYS_18_PLUS));
    mockDb.put(TABLES.votes, {
      ...strings({ userId: "teen", billId: "b3", feedback: "Yea" }),
      adultEligible: { BOOL: false },
    });
    const saved = row("teen");
    await run({ apply: true, restoredTo: now });
    expect(row("teen")).toEqual(saved);
  });

  it.each<[string, () => unknown]>([
    ["the person answers", () => change("teen", { adultStatusSetAt: new Date(now).toISOString() })],
    ["a deletion starts", () => change("teen", { deletionStatus: "in_progress" })],
  ])("writes nothing when %s between the read and the write", async (_label, happens) => {
    before = ({ constructor }) => {
      if (constructor.name === "UpdateItemCommand") happens();
    };
    expect(await run({ apply: true, restoredTo })).toBe(0);
    expect(calls).toContain("UpdateItemCommand");
    expect(row("teen")).toMatchObject(strings({ adultStatus: "attested_adult" }));
  });
});

describe("what it prints", () => {
  const MODES: Array<[string, Partial<CliOptions>]> = [
    ["a dry run", {}],
    ["--apply", { apply: true }],
    ["--restored-to", { restoredTo: START + MINUTE }],
    ["--restored-to --apply", { restoredTo: START + MINUTE, apply: true }],
  ];
  /** Accounts for either mode: marked under 18, or set back to 18 or older with a newer vote that is not counted. */
  const seed = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      mockDb.put(TABLES.accounts, strings({ userId: `marked-${index}`, adultStatus: "self_reported_under18" }));
      mockDb.put(TABLES.accounts, {
        ...strings({ userId: `set-back-${index}`, adultStatus: "attested_adult" }),
        ...strings({ adultStatusSetAt: new Date(START).toISOString() }),
      });
      mockDb.put(TABLES.votes, {
        ...strings({ userId: `set-back-${index}`, billId: "b1", votedAt: new Date(START + 1).toISOString() }),
        adultEligible: { BOOL: false },
      });
    }
  };

  it.each(MODES)("%s says the same for no account, one and many", async (_label, options) => {
    const said: string[][] = [];
    for (const count of [0, 1, 12]) {
      seed(count);
      expect(await run(options)).toBe(0);
      said.push(output);
    }
    expect(said[1]).toEqual(said[0]);
    expect(said[2]).toEqual(said[0]);
  });

  it.each([
    ["ScanCommand", {}, "Reading the accounts (UserPII)"],
    ["SendMessageCommand", { apply: true }, "Queueing the correction of every account marked under 18"],
    ["GetItemCommand", { restoredTo: START + MINUTE }, "Reading the accounts they belong to (UserPII)"],
    [
      "UpdateItemCommand",
      { restoredTo: START + MINUTE, apply: true },
      "Removing the answer of every account the restore set back",
    ],
  ])("an error at %s: exit code 1, with its name and not its text", async (name, options, step) => {
    seed(2);
    before = ({ constructor }) => {
      if (constructor.name !== name) return;
      throw Object.assign(new Error("denied for marked-0"), { name: "AccessDeniedException" });
    };

    expect(await run(options)).toBe(1);

    expect(output.at(-1)).toBe(
      `Stopped (AccessDeniedException) at: ${step}. Every step may be repeated: run it again.`,
    );
    expect(output.join("\n")).not.toMatch(/marked-|set-back-/);
  });
});

describe("the command line", () => {
  it("is a dry run unless --apply is given", () => {
    expect(parseArgs([])).toEqual({ help: false, apply: false, restoredTo: null });
    expect(parseArgs(["--apply"])).toEqual({ help: false, apply: true, restoredTo: null });
    expect(parseArgs(["--help"]).help).toBe(true);
  });

  it("reads --restored-to with its zone", () => {
    const at = (value: string) => parseArgs(["--restored-to", value, "--apply"], START).restoredTo;
    expect(at("2027-03-01T12:00:00Z")).toBe(START);
    expect(at("2027-03-01T07:00-05:00")).toBe(START);
  });

  it.each([
    [["--dry-run"]],
    [["apply"]],
    [["--restored-to"]],
    [["--restored-to", "--apply"]],
    [["--restored-to", "2027-03-01"]],
    [["--restored-to", "2027-03-01T12:00:00"]],
    [["--restored-to", "2027-13-01T12:00:00Z"]],
    // In the future: the table cannot have been restored to it.
    [["--restored-to", "2027-03-01T12:00:01Z"]],
  ])("refuses %j", (argv) => {
    expect(() => parseArgs(argv, START)).toThrow();
  });

  it("takes the stacks' names unless the environment says otherwise", () => {
    expect(configFromEnv({})).toEqual({
      region: "us-east-1",
      accountsTable: "UserPII",
      votesTable: "UserFeedback",
      queueUrl: "",
      queueName: "RestampUserVotesQueue",
    });
    expect(
      configFromEnv({ AWS_REGION: "us-west-2", PII_TABLE_NAME: "Accounts", FEEDBACK_TABLE_NAME: "Votes" }),
    ).toMatchObject({ region: "us-west-2", accountsTable: "Accounts", votesTable: "Votes" });
  });
});
