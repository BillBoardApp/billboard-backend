import type { AttributeValue, BatchGetItemCommandInput, BatchWriteItemCommandInput } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyResult, DynamoDBStreamEvent, SQSBatchResponse, SQSEvent } from "aws-lambda";
import { asApiGatewayEvent, asSqsEvent } from "./awsEvents";
import { applyTestEnv, type EnvOverrides } from "./env";
import { InMemoryDynamo, type Command, type DynamoInput, type Item } from "./resultsWorld";

/**
 * The tables votes live in and the real functions that store, correct, count and serve them, over one in-memory
 * DynamoDB, for the tests that a vote marked not counted is in no result other people see. loadAccountFunctions adds
 * the ones that change the account a vote depends on: the age answer, the district and the deletion.
 *
 * A test file mocks the DynamoDB client itself (jest.mock is per file) with one whose send reaches a VotesDynamo.
 */

export const TABLES = {
  votes: "UserFeedback",
  accounts: "UserPII",
  stats: "BillStats",
  manifest: "BillsManifest",
  claims: "VerifiedAddressClaims",
  preferences: "UserPreferences",
  devices: "UserDevices",
} as const;

/** What every function here reads, at load or at each call. TABLE_NAME, which differs, is set as each one loads. */
export const VOTES_ENV: EnvOverrides = {
  PARTITION_KEY: "userId",
  SORT_KEY: "billId",
  PII_TABLE_NAME: TABLES.accounts,
  PII_PARTITION_KEY: "userId",
  FEEDBACK_TABLE_NAME: TABLES.votes,
  FEEDBACK_PARTITION_KEY: "userId",
  FEEDBACK_SORT_KEY: "billId",
  FEEDBACK_BILL_ID_INDEX_NAME: "GSIBillIdIndex",
  BILL_ID_INDEX_NAME: "GSIBillIdIndex",
  STATS_TABLE_NAME: TABLES.stats,
  STATS_PARTITION_KEY: "billId",
  MANIFEST_TABLE_NAME: TABLES.manifest,
  MANIFEST_PRIMARY_KEY: "pk",
  MANIFEST_SORT_KEY: "sk",
  PRIMARY_KEY: "pk",
  MANIFEST_SNAPSHOT_BUCKET: "bills",
  COMPANION_GROUPS_ENABLED: "true",
  VOTE_DAILY_CAP_MODE: "enforce",
  VOTE_RESTAMP_MODE: "apply",
  ADDRESS_CLAIMS_TABLE_NAME: TABLES.claims,
  VERIFICATION_LIMITS_MODE: "enforce",
  VOTE_RESTAMP_QUEUE_URL: "https://sqs.us-east-1.amazonaws.com/123456789012/RestampUserVotesQueue",
  HASH_SALT_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:Billboard/DistrictVerificationHashSalt",
};

type VoteStreamRecord = {
  eventSource: "aws:dynamodb";
  eventName: "INSERT" | "MODIFY" | "REMOVE";
  dynamodb: { Keys: Item; NewImage?: Item };
};

const voteKeyOf = (item: Item): Item => ({ userId: item.userId, billId: item.billId });

/** The attributes a read asked for, so a function that forgets to ask for one does not get it here either. */
const projected = (item: Item, read: Pick<DynamoInput, "ProjectionExpression" | "ExpressionAttributeNames">): Item => {
  if (!read.ProjectionExpression) return item;
  const names = read.ProjectionExpression.split(",").map((part) => part.trim());
  const asked = new Set(names.map((name) => (name.startsWith("#") ? read.ExpressionAttributeNames![name] : name)));
  return Object.fromEntries(Object.entries(item).filter(([name]) => asked.has(name)));
};

/**
 * The vote tables, with the UserFeedback stream (new images only, as production's), pages of votes and reads that
 * answer only with the attributes they asked for.
 */
export class VotesDynamo extends InMemoryDynamo {
  private stream: VoteStreamRecord[] = [];

  /** `votesPerPage`: how many of an account's votes one Query answers with, as DynamoDB's 1 MB page would. */
  constructor(private readonly votesPerPage = Number.POSITIVE_INFINITY) {
    super();
    this.define(TABLES.votes, { partitionKey: "userId", sortKey: "billId" })
      .define(TABLES.accounts, { partitionKey: "userId" })
      .define(TABLES.stats, { partitionKey: "billId" })
      .define(TABLES.manifest, { partitionKey: "pk", sortKey: "sk" })
      .define(TABLES.claims, { partitionKey: "claimKey", sortKey: "member" })
      .define(TABLES.preferences, { partitionKey: "userId", sortKey: "preference" })
      .define(TABLES.devices, { partitionKey: "userId", sortKey: "deviceId" });
  }

  /** The stream records since the last call. */
  takeStream(): VoteStreamRecord[] {
    const records = this.stream;
    this.stream = [];
    return records;
  }

  override async send(command: Command): Promise<unknown> {
    const input = command.input ?? {};
    switch (command.constructor.name) {
      case "GetItemCommand": {
        const { Item: item } = (await super.send(command)) as { Item?: Item };
        return item ? { Item: projected(item, input) } : {};
      }
      case "BatchGetItemCommand": {
        const { Responses } = (await super.send(command)) as { Responses: Record<string, Item[]> };
        const { RequestItems } = input as BatchGetItemCommandInput;
        const answers = Object.entries(Responses).map(([table, items]) => [
          table,
          items.map((item) => projected(item, RequestItems![table])),
        ]);
        return { Responses: Object.fromEntries(answers), UnprocessedKeys: {} };
      }
      case "QueryCommand": {
        const { Items } = (await super.send(command)) as { Items: Item[] };
        if (input.TableName !== TABLES.votes || input.IndexName) {
          return { Items: Items.map((item) => projected(item, input)) };
        }
        const start = input.ExclusiveStartKey;
        const from = start ? Items.findIndex((item) => item.billId.S! > start.billId.S!) : 0;
        const rest = from < 0 ? [] : Items.slice(from);
        const page = rest.slice(0, this.votesPerPage);
        return {
          Items: page.map((item) => projected(item, input)),
          ...(page.length < rest.length ? { LastEvaluatedKey: voteKeyOf(page.at(-1)!) } : {}),
        };
      }
    }

    const written = this.votesWritten(command);
    const before = written.map((key) => this.get(TABLES.votes, key));
    const answer = await super.send(command);
    written.forEach((Keys, index) => {
      const NewImage = this.get(TABLES.votes, Keys);
      if (!before[index] && !NewImage) return;
      const eventName = !before[index] ? "INSERT" : NewImage ? "MODIFY" : "REMOVE";
      this.stream.push({ eventSource: "aws:dynamodb", eventName, dynamodb: { Keys, ...(NewImage && { NewImage }) } });
    });
    return answer;
  }

  /** The keys of the votes a command writes. */
  private votesWritten({ constructor: { name }, input = {} }: Command): Item[] {
    if (name === "BatchWriteItemCommand") {
      const { RequestItems } = input as BatchWriteItemCommandInput;
      return (RequestItems?.[TABLES.votes] ?? []).map(({ PutRequest, DeleteRequest }) =>
        voteKeyOf((PutRequest?.Item ?? DeleteRequest!.Key)!),
      );
    }
    if (input.TableName !== TABLES.votes || !/^(Put|Update|Delete)Item/.test(name)) return [];
    return [voteKeyOf((input.Item ?? input.Key)!)];
  }
}

type ApiHandler = (event: unknown) => Promise<APIGatewayProxyResult>;

const HANDLERS = {
  setFeedback: TABLES.votes,
  fetchFeedback: TABLES.votes,
  fetchBillStats: TABLES.votes,
  billStatsAggregator: TABLES.votes,
  restampUserVotes: TABLES.votes,
  fetchBillsManifest: TABLES.manifest,
  publishBillsManifest: TABLES.manifest,
  adultAttestation: TABLES.accounts,
  districtVerification: TABLES.accounts,
  accountData: undefined,
  fetchMe: TABLES.accounts,
} as const;

/** One real function, freshly loaded with VOTES_ENV and `env`. */
function load<T>(name: keyof typeof HANDLERS, env: EnvOverrides): T {
  const restore = applyTestEnv({ ...VOTES_ENV, TABLE_NAME: HANDLERS[name], ...env });
  try {
    let handler: T | undefined;
    jest.isolateModules(() => {
      handler = require(`../../handlers/${name}`).handler as T;
    });
    return handler!;
  } finally {
    restore();
  }
}

const as = (userId: string) => ({ requestContext: { authorizer: { claims: { sub: userId } } } });

/**
 * The real functions, freshly loaded, so none keeps what it cached for another world. The stats function answers from
 * its own memory for up to a minute, and a test compares worlds. `env` changes what they load with.
 */
export function loadVoteFunctions(env: EnvOverrides = {}) {
  const setFeedback = load<ApiHandler>("setFeedback", env);
  const fetchFeedback = load<ApiHandler>("fetchFeedback", env);
  const fetchBillStats = load<ApiHandler>("fetchBillStats", env);
  const billStatsAggregator = load<(event: DynamoDBStreamEvent) => Promise<unknown>>("billStatsAggregator", env);
  const restampUserVotes = load<(event: SQSEvent) => Promise<SQSBatchResponse>>("restampUserVotes", env);
  const fetchBillsManifest = load<ApiHandler>("fetchBillsManifest", env);
  const publishBillsManifest = load<() => Promise<unknown>>("publishBillsManifest", env);

  return {
    /** POST /feedback as an app from 1.2 on sends it. */
    vote: (userId: string, body: Record<string, unknown>) =>
      setFeedback(
        asApiGatewayEvent({
          ...as(userId),
          headers: { "X-Billboard-App-Version": "1.4" },
          body: JSON.stringify(body),
        }),
      ),
    /** GET /feedback for one bill. */
    ownVote: (userId: string, billId: string) =>
      fetchFeedback(asApiGatewayEvent({ ...as(userId), queryStringParameters: { billId } })),
    /** GET /bill-stats. */
    results: (userId: string, query: Record<string, string>) =>
      fetchBillStats(asApiGatewayEvent({ ...as(userId), queryStringParameters: query })),
    /** Recounts the bills of a batch of the UserFeedback stream. */
    recount: (records: VoteStreamRecord[]) =>
      billStatsAggregator({ Records: records } as unknown as DynamoDBStreamEvent),
    /**
     * Handles one message of RestampUserVotesQueue: the one with this body, or one sent by hand for the account. False
     * when it failed and would be delivered again.
     */
    correct: async (userId: string, body = JSON.stringify({ userId })): Promise<boolean> => {
      const message = { messageId: "m", body };
      return (await restampUserVotes(asSqsEvent({ Records: [message] }))).batchItemFailures.length === 0;
    },
    /** GET /bills-manifest. */
    billList: (query: Record<string, string> = {}) =>
      fetchBillsManifest(asApiGatewayEvent({ queryStringParameters: query })),
    /** Writes the bill list file in S3. */
    publishBillList: () => publishBillsManifest(),
  };
}

export type VoteFunctions = ReturnType<typeof loadVoteFunctions>;

/** The network address every request in a test comes from. */
export const SOURCE_IP = "203.0.113.7";

/**
 * The real functions behind the requests that change an account. The test file also mocks the clients they reach
 * beside DynamoDB (jest.mock is per file): SQS, Secrets Manager (the hash salt) and `fetch` (the Census geocoder).
 */
export function loadAccountFunctions(env: EnvOverrides = {}) {
  const adultAttestation = load<ApiHandler>("adultAttestation", env);
  const districtVerification = load<ApiHandler>("districtVerification", env);
  const fetchMe = load<ApiHandler>("fetchMe", env);
  const accountData = load<ApiHandler>("accountData", {
    PREFERENCES_TABLE_NAME: TABLES.preferences,
    DEVICES_TABLE_NAME: TABLES.devices,
    ...env,
  });
  const district = (userId: string, body: Record<string, string>) =>
    districtVerification(
      asApiGatewayEvent({
        requestContext: { ...as(userId).requestContext, identity: { sourceIp: SOURCE_IP } },
        httpMethod: "POST",
        body: JSON.stringify(body),
      }),
    );
  return {
    /** POST /adult-attestation. */
    answerAge: (userId: string, body: { isAdult: boolean; ageGroup?: string }) =>
      adultAttestation(asApiGatewayEvent({ ...as(userId), body: JSON.stringify(body) })),
    /** POST /district-verification with a home address. */
    verifyAddress: (userId: string, line1: string) =>
      district(userId, { line1, city: "Springfield", state: "IL", zip: "62701" }),
    /** POST /district-verification with a picked district. */
    pickDistrict: (userId: string, picked: string) => district(userId, { state: "IL", district: picked }),
    /** DELETE /account-data. */
    deleteAccount: (userId: string) => accountData(asApiGatewayEvent({ ...as(userId), httpMethod: "DELETE" })),
    /** GET /me. */
    me: (userId: string) => fetchMe(asApiGatewayEvent(as(userId))),
  };
}

export type AccountFunctions = ReturnType<typeof loadAccountFunctions>;

export const text = (value: string): AttributeValue => ({ S: value });

/** A row, or part of one, whose attributes are all strings. */
export const strings = (values: Record<string, string>): Item =>
  Object.fromEntries(Object.entries(values).map(([name, value]) => [name, text(value)]));
