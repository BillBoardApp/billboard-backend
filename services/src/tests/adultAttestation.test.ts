import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyResult } from "aws-lambda";
import { asApiGatewayEvent } from "./fixtures/awsEvents";
import { InMemoryDynamo, type Command } from "./fixtures/resultsWorld";

type Item = Record<string, AttributeValue>;

const PII_TABLE = "UserPII";
const QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/RestampUserVotesQueue";

let mockDb: InMemoryDynamo;
/** Runs before each database call, which it can fail or let another request go first. */
let mockBefore: ((command: Command) => void) | undefined;
let mockQueue: jest.Mock;
/** Every call, in order: what comes before what is the point of several tests. */
let mockCalls: string[];

jest.mock("@aws-sdk/client-dynamodb", () => ({
  ...jest.requireActual("@aws-sdk/client-dynamodb"),
  DynamoDBClient: jest.fn(() => ({
    send: async (command: Command) => {
      mockCalls.push(command.constructor.name);
      mockBefore?.(command);
      return mockDb.send(command);
    },
  })),
}));
jest.mock("@aws-sdk/client-sqs", () => ({
  ...jest.requireActual("@aws-sdk/client-sqs"),
  SQSClient: jest.fn(() => ({
    send: async (command: Command) => {
      mockCalls.push(command.constructor.name);
      return mockQueue(command.input);
    },
  })),
}));

process.env.TABLE_NAME = PII_TABLE;
process.env.PARTITION_KEY = "userId";

const { handler } = require("../handlers/adultAttestation") as {
  handler: (event: unknown) => Promise<APIGatewayProxyResult>;
};

const ADULT: Item = { adultStatus: { S: "attested_adult" }, adultStatusSetAt: { S: "2026-05-01T00:00:00.000Z" } };
const UNDER_18: Item = {
  adultStatus: { S: "self_reported_under18" },
  adultStatusSetAt: { S: "2026-06-01T00:00:00.000Z" },
};
const AGES_13_TO_17: Item = { ...UNDER_18, ageGroup: { S: "13_17" } };
const OTHER_FIELDS: Item = { selfAttestedState: { S: "IL" }, voteDayCount: { N: "3" } };
const NOW = "2027-03-01T15:00:00.000Z";

const YES = { isAdult: true };
const NO = { isAdult: false };
const SAYS_18_PLUS = { isAdult: true, ageGroup: "18_plus" };
const SAYS_13_TO_17 = { isAdult: false, ageGroup: "13_17" };

const seed = (...parts: Item[]) => mockDb.put(PII_TABLE, Object.assign({ userId: { S: "u1" } }, ...parts));
const stored = () => mockDb.get(PII_TABLE, { userId: { S: "u1" } });
const answer = async (body: unknown) => {
  const response = await handler(
    asApiGatewayEvent({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
      body: JSON.stringify(body),
    }),
  );
  return { statusCode: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
};
const messages = () => mockQueue.mock.calls.map(([input]) => input);

let errorLog: jest.SpyInstance;

beforeEach(() => {
  mockDb = new InMemoryDynamo().define(PII_TABLE, { partitionKey: "userId" });
  mockBefore = undefined;
  mockQueue = jest.fn(async () => ({}));
  mockCalls = [];
  process.env.VOTE_RESTAMP_QUEUE_URL = QUEUE_URL;
  errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.useFakeTimers({ now: new Date(NOW), doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
});

afterEach(() => {
  jest.useRealTimers();
  errorLog.mockRestore();
});

describe("the request", () => {
  it("returns 401 when unauthenticated", async () => {
    const response = await handler({ body: JSON.stringify({ isAdult: true }) });
    expect(response.statusCode).toBe(401);
  });

  it("returns 400 for invalid payload", async () => {
    expect(await answer({})).toEqual({ statusCode: 400, body: { error: "Missing or invalid isAdult boolean" } });
  });

  it.each([
    [{ isAdult: true, ageGroup: "13_17" }],
    [{ isAdult: false, ageGroup: "18_plus" }],
    [{ isAdult: false, ageGroup: "under_13" }],
    [{ isAdult: false, ageGroup: "" }],
    [{ isAdult: false, ageGroup: null }],
    [{ isAdult: true, ageGroup: 18 }],
  ])("refuses %j: a group goes with its own isAdult or not at all", async (body) => {
    expect(await answer(body)).toEqual({
      statusCode: 400,
      body: { error: "ageGroup must be 13_17 with isAdult false or 18_plus with isAdult true" },
    });
    expect(mockCalls).toEqual([]);
  });
});

describe("what each answer stores and says", () => {
  const TIME = { adultMethod: "yes_no", adultStatusSetAt: NOW };

  it.each([
    ["yes", YES, { adultStatus: "attested_adult", canWrite: true }],
    ["18 or older", SAYS_18_PLUS, { adultStatus: "attested_adult", canWrite: true }],
    ["no", NO, { adultStatus: "self_reported_under18", canWrite: false }],
    ["13 to 17", SAYS_13_TO_17, { adultStatus: "self_reported_under18", ageGroup: "13_17", canWrite: true }],
  ])("%s, on an account without an answer", async (_label, body, result) => {
    seed(OTHER_FIELDS);

    expect(await answer(body)).toEqual({ statusCode: 200, body: { ...result, ...TIME } });

    const row = stored()!;
    expect(row).toMatchObject({
      ...OTHER_FIELDS,
      adultStatus: { S: result.adultStatus },
      adultStatusSetAt: { S: NOW },
    });
    expect(row.ageGroup?.S).toBe((result as { ageGroup?: string }).ageGroup);
  });

  it("answers ages 13 to 17 with the fields of the contract's sample", async () => {
    const sample = require("../../../contracts/fixtures/openapi/AdultAttestationResult.valid.json");
    const { body } = await answer(require("../../../contracts/fixtures/openapi/AdultAttestationRequest.valid.json"));
    expect(body).toEqual({ ...sample, adultStatusSetAt: NOW });
  });

  it("creates the row of an account that has none", async () => {
    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(200);
    expect(stored()).toMatchObject({ adultStatus: { S: "self_reported_under18" }, ageGroup: { S: "13_17" } });
  });

  // Every saved answer replaces the earlier one whole, so an old group can never reopen an account.
  it.each([
    ["no, without a group", NO, "self_reported_under18"],
    ["18 or older", SAYS_18_PLUS, "attested_adult"],
  ])("13 to 17, then %s: the group is gone", async (_label, body, adultStatus) => {
    seed(AGES_13_TO_17, OTHER_FIELDS);

    expect((await answer(body)).body).not.toHaveProperty("ageGroup");

    expect(stored()).toMatchObject({ ...OTHER_FIELDS, adultStatus: { S: adultStatus } });
    expect(stored()).not.toHaveProperty("ageGroup");
  });

  // Before, any stored value was simply overwritten. One that reads as no answer must not refuse every answer for good.
  it.each<[string, Item]>([
    ["a status", { adultStatus: { S: "something_else" } }],
    ["a group", { ...UNDER_18, ageGroup: { S: "something_else" } }],
  ])("%s this code does not know does not stand in the way of an answer", async (_label, row) => {
    seed(row);

    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(200);

    expect(stored()).toMatchObject({ adultStatus: { S: "self_reported_under18" }, ageGroup: { S: "13_17" } });
  });

  it("a group left beside an adult answer never comes back, and does not stand in the way of the next answer", async () => {
    seed(ADULT, { ageGroup: { S: "13_17" } });
    expect((await answer(NO)).statusCode).toBe(200);
    expect(stored()).not.toHaveProperty("ageGroup");
  });
});

describe("which answer may follow which", () => {
  it.each([
    ["under 18", UNDER_18],
    ["13 to 17", AGES_13_TO_17],
  ])("without a group, %s stays: a yes is refused with nothing stored or sent", async (_label, row) => {
    seed(row);
    const before = stored();

    const response = await answer(YES);

    expect(response.statusCode).toBe(409);
    expect(response.body.error).toBe("ADULT_STATUS_LOCKED");
    expect(stored()).toEqual(before);
    expect(mockCalls).toEqual(["GetItemCommand"]);
  });

  it.each([
    ["under 18", UNDER_18, SAYS_13_TO_17],
    ["under 18", UNDER_18, SAYS_18_PLUS],
    ["13 to 17", AGES_13_TO_17, SAYS_18_PLUS],
    ["18 or older", ADULT, SAYS_13_TO_17],
    ["18 or older", ADULT, NO],
    ["18 or older", ADULT, YES],
  ])("%s, then %j %j: saved", async (_label, row, body) => {
    seed(row);
    expect((await answer(body)).statusCode).toBe(200);
    expect(stored()!.adultStatusSetAt).toEqual({ S: NOW });
  });
});

describe("an under-18 answer first queues the correction of what the account already holds", () => {
  it.each([
    ["no", NO],
    ["13 to 17", SAYS_13_TO_17],
  ])("%s: the message leaves before the answer is saved, and waits 30 s", async (_label, body) => {
    seed(ADULT);

    await answer(body);

    expect(mockCalls).toEqual(["GetItemCommand", "SendMessageCommand", "UpdateItemCommand"]);
    expect(messages()).toEqual([
      { QueueUrl: QUEUE_URL, MessageBody: '{"userId":"u1","onlyIfUnder18":true}', DelaySeconds: 30 },
    ]);
  });

  it.each([
    ["yes", YES],
    ["18 or older", SAYS_18_PLUS],
  ])("%s: no message", async (_label, body) => {
    await answer(body);
    expect(messages()).toEqual([]);
  });

  it.each([
    ["is down", () => mockQueue.mockRejectedValue(new Error("SQS unavailable"))],
    ["is not configured", () => delete process.env.VOTE_RESTAMP_QUEUE_URL],
  ])("when the queue %s, nothing is saved, and the app tries again", async (_label, breakQueue) => {
    seed(ADULT);
    const before = stored();
    breakQueue();

    expect(await answer(SAYS_13_TO_17)).toEqual({ statusCode: 500, body: { error: "Internal server error" } });

    expect(stored()).toEqual(before);
  });

  it("an adult answer needs no queue", async () => {
    delete process.env.VOTE_RESTAMP_QUEUE_URL;
    expect((await answer(YES)).statusCode).toBe(200);
  });

  it("when the save fails, the answer is not stored, and trying again sends the message again and saves", async () => {
    seed(ADULT);
    mockBefore = ({ constructor }) => {
      if (constructor.name === "UpdateItemCommand") throw Object.assign(new Error("Throttled"), { name: "Throttling" });
    };
    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(500);
    expect(stored()!.adultStatus).toEqual(ADULT.adultStatus);

    mockBefore = undefined;
    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(200);
    expect(messages()).toHaveLength(2);
    expect(stored()!.ageGroup).toEqual({ S: "13_17" });
  });
});

describe("two answers at once: the account changes between this request's read and its save", () => {
  /** Another request saves `row` just before this one saves. */
  const meanwhile = (...row: Item[]) => {
    let done = false;
    mockBefore = ({ constructor }) => {
      if (done || constructor.name !== "UpdateItemCommand") return;
      done = true;
      seed(...row);
    };
  };

  it.each([
    ["13 to 17", {}, SAYS_13_TO_17, AGES_13_TO_17, { ageGroup: "13_17", canWrite: true }],
    ["under 18", ADULT, NO, UNDER_18, { canWrite: false }],
    ["18 or older", {}, SAYS_18_PLUS, ADULT, { canWrite: true }],
    ["yes", {}, YES, ADULT, { canWrite: true }],
  ])("the same answer, %s: 200 with what is stored", async (_label, before, body, other, result) => {
    seed(before);
    meanwhile(other);

    const response = await answer(body);

    expect(response).toEqual({
      statusCode: 200,
      body: {
        adultStatus: other.adultStatus.S,
        adultMethod: "yes_no",
        adultStatusSetAt: other.adultStatusSetAt.S,
        ...result,
      },
    });
    expect(stored()).toEqual({ userId: { S: "u1" }, ...other });
  });

  it.each([
    ["13 to 17 loses to 18 or older", {}, SAYS_13_TO_17, ADULT],
    ["18 or older loses to 13 to 17", {}, SAYS_18_PLUS, AGES_13_TO_17],
    ["under 18 loses to 13 to 17", {}, NO, AGES_13_TO_17],
    ["13 to 17 loses to under 18", ADULT, SAYS_13_TO_17, UNDER_18],
    ["18 or older loses to 13 to 17 becoming under 18", AGES_13_TO_17, SAYS_18_PLUS, UNDER_18],
    ["18 or older loses to under 18 becoming 13 to 17", UNDER_18, SAYS_18_PLUS, AGES_13_TO_17],
  ])("a different answer: %s, with a 409 and what was saved kept", async (_label, before, body, other) => {
    seed(before);
    meanwhile(other);

    const response = await answer(body);

    expect(response.statusCode).toBe(409);
    expect(response.body.error).toBe("ADULT_STATUS_CHANGED");
    expect(stored()).toEqual({ userId: { S: "u1" }, ...other });
  });

  // An older app knows this code, and it is what a yes sent a moment later would get.
  it.each([
    ["under 18", UNDER_18],
    ["13 to 17", AGES_13_TO_17],
  ])("a yes without a group never lands on %s, whenever that was saved", async (_label, other) => {
    meanwhile(other);

    const response = await answer(YES);

    expect(response.statusCode).toBe(409);
    expect(response.body.error).toBe("ADULT_STATUS_LOCKED");
    expect(stored()).toEqual({ userId: { S: "u1" }, ...other });
  });

  it("the same adult answer saved again meanwhile is no change: a 13 to 17 answer still lands", async () => {
    seed(ADULT);
    meanwhile(ADULT, { adultStatusSetAt: { S: "2027-03-01T14:59:59.999Z" } });

    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(200);
    expect(stored()!.ageGroup).toEqual({ S: "13_17" });
  });
});

describe("an account being deleted", () => {
  const DELETIONS = [
    ["in_progress", "ACCOUNT_DELETION_IN_PROGRESS"],
    ["completed", "ACCOUNT_DELETED"],
  ] as const;

  it.each(DELETIONS)("deletion %s before the request: 409 %s, nothing sent or saved", async (status, error) => {
    seed({ deletionStatus: { S: status } });
    const before = stored();

    const response = await answer(SAYS_13_TO_17);

    expect(response.statusCode).toBe(409);
    expect(response.body.error).toBe(error);
    expect(mockCalls).toEqual(["GetItemCommand"]);
    expect(stored()).toEqual(before);
  });

  it.each([
    // A deletion that starts leaves the answer on the row; the tombstone that replaces the row holds none.
    ["starts", ADULT, { ...ADULT, deletionStatus: { S: "in_progress" } }, "ACCOUNT_DELETION_IN_PROGRESS"],
    ["starts, without an answer before", {}, { deletionStatus: { S: "in_progress" } }, "ACCOUNT_DELETION_IN_PROGRESS"],
    ["completes", ADULT, { deletionStatus: { S: "completed" } }, "ACCOUNT_DELETED"],
    ["completes, without an answer before", {}, { deletionStatus: { S: "completed" } }, "ACCOUNT_DELETED"],
  ])(
    "a deletion that %s between the read and the save: 409, and its row is left alone",
    async (_, row, after, error) => {
      seed(row);
      mockBefore = ({ constructor }) => {
        if (constructor.name === "UpdateItemCommand") seed(after);
      };

      const response = await answer(SAYS_13_TO_17);

      expect(response.statusCode).toBe(409);
      expect(response.body.error).toBe(error);
      expect(stored()).toEqual({ userId: { S: "u1" }, ...after });
    },
  );

  it("a failed deletion does not stop an answer, and its error goes with the answer, as before", async () => {
    seed(ADULT, { deletionStatus: { S: "failed" }, deletionError: { S: "Throttled" } });
    expect((await answer(SAYS_13_TO_17)).statusCode).toBe(200);
    expect(stored()).not.toHaveProperty("deletionError");
  });
});

it("returns 500 instead of writing when the account cannot be read, and logs no answer", async () => {
  mockBefore = () => {
    throw new Error("DynamoDB unavailable");
  };

  expect((await answer(SAYS_13_TO_17)).statusCode).toBe(500);

  expect(mockCalls).toEqual(["GetItemCommand"]);
  expect(errorLog).toHaveBeenCalledWith(
    "adultAttestation failed",
    expect.objectContaining({ message: "DynamoDB unavailable" }),
  );
  expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/13_17|under18|u1/);
});
