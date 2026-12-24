jest.mock("@aws-sdk/client-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/client-dynamodb");
  const mockSend = jest.fn();
  return {
    ...actual,
    DynamoDBClient: jest.fn(() => ({ send: mockSend })),
    __mockSend: mockSend,
  };
});

process.env.TABLE_NAME = "UserPII";
process.env.PARTITION_KEY = "userId";

const { __mockSend: mockSend } = jest.requireMock("@aws-sdk/client-dynamodb");
const { handler } = require("../handlers/fetchMe");

describe("fetchMe handler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when unauthenticated", async () => {
    const response = await handler({});
    expect(response.statusCode).toBe(401);
  });

  it("returns unknown when no eligibility row exists", async () => {
    mockSend.mockResolvedValueOnce({});

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(
      expect.objectContaining({
        userId: "u1",
        adultStatus: "unknown",
        deletionStatus: "not_requested",
        canWrite: false,
      }),
    );
  });

  it("answers ages 13 to 17 with the contract's sample", async () => {
    const sample = require("../../../contracts/fixtures/openapi/Me.valid.json");
    const { adultStatus, ageGroup, adultMethod, adultStatusSetAt, deletionStatus } = sample;
    mockSend.mockResolvedValueOnce({
      Item: {
        adultStatus: { S: adultStatus },
        ageGroup: { S: ageGroup },
        adultMethod: { S: adultMethod },
        adultStatusSetAt: { S: adultStatusSetAt },
        deletionStatus: { S: deletionStatus },
      },
    });

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: sample.userId } } } },
    });

    expect(JSON.parse(response.body)).toEqual(sample);
  });

  it("returns attested adult status", async () => {
    mockSend.mockResolvedValueOnce({
      Item: {
        adultStatus: { S: "attested_adult" },
        adultMethod: { S: "yes_no" },
        adultStatusSetAt: { S: "2026-03-01T00:00:00.000Z" },
      },
    });

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(
      expect.objectContaining({
        adultStatus: "attested_adult",
        adultMethod: "yes_no",
        adultStatusSetAt: "2026-03-01T00:00:00.000Z",
        canWrite: true,
      }),
    );
  });

  // Apps before 1.4 ignore ageGroup and close such an account by its adultStatus, whatever canWrite says.
  it.each([
    ["13 to 17", { ageGroup: { S: "13_17" } }, { ageGroup: "13_17", canWrite: true }],
    ["under 18 without a group", {}, { canWrite: false }],
  ])("%s: the status stays under 18, and only the group opens the account", async (_label, group, expected) => {
    mockSend.mockResolvedValueOnce({
      Item: {
        adultStatus: { S: "self_reported_under18" },
        adultMethod: { S: "yes_no" },
        adultStatusSetAt: { S: "2027-03-01T15:00:00.000Z" },
        ...group,
      },
    });

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(JSON.parse(response.body)).toEqual({
      userId: "u1",
      adultStatus: "self_reported_under18",
      adultMethod: "yes_no",
      adultStatusSetAt: "2027-03-01T15:00:00.000Z",
      deletionStatus: "not_requested",
      ...expected,
    });
  });
});

export {};
