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
const { handler } = require("../handlers/accountDataStatus");

describe("accountDataStatus handler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns 401 when unauthenticated", async () => {
    const response = await handler({});
    expect(response.statusCode).toBe(401);
  });

  it("returns 500 without the error's detail, and logs the failure, when a read fails", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockSend.mockRejectedValueOnce(new Error("ProvisionedThroughputExceededException"));

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body)).toEqual({ error: "Internal server error" });
    expect(consoleError).toHaveBeenCalledWith(
      "accountDataStatus: could not read the deletion status or the adult eligibility",
      expect.any(Error),
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain("u1");
    consoleError.mockRestore();
  });

  it("returns not_requested when no status exists", async () => {
    mockSend
      .mockResolvedValueOnce({}) // eligibility lookup
      .mockResolvedValueOnce({}); // status read

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(
      expect.objectContaining({
        deletionStatus: "not_requested",
        deletionRequestedAt: null,
        deletionCompletedAt: null,
      }),
    );
  });

  it("returns in-progress status when present", async () => {
    mockSend
      .mockResolvedValueOnce({
        Item: {
          adultStatus: { S: "attested_adult" },
          deletionStatus: { S: "in_progress" },
        },
      })
      .mockResolvedValueOnce({
        Item: {
          deletionStatus: { S: "in_progress" },
          deletionRequestedAt: { S: "2026-03-01T00:00:00.000Z" },
        },
      });

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(
      expect.objectContaining({
        deletionStatus: "in_progress",
        deletionRequestedAt: "2026-03-01T00:00:00.000Z",
      }),
    );
  });

  it("answers ages 13 to 17 with the contract's sample", async () => {
    mockSend
      .mockResolvedValueOnce({ Item: { adultStatus: { S: "self_reported_under18" }, ageGroup: { S: "13_17" } } })
      .mockResolvedValueOnce({});

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    const sample = require("../../../contracts/fixtures/openapi/AccountDataStatus.valid.json");
    expect(JSON.parse(response.body)).toEqual(sample);
  });

  it.each([
    ["13 to 17", { ageGroup: { S: "13_17" } }, { ageGroup: "13_17", canWrite: true }],
    ["under 18 without a group", {}, { canWrite: false }],
  ])("%s: says so beside the under-18 status", async (_label, group, expected) => {
    mockSend
      .mockResolvedValueOnce({ Item: { adultStatus: { S: "self_reported_under18" }, ...group } })
      .mockResolvedValueOnce({});

    const response = await handler({
      requestContext: { authorizer: { jwt: { claims: { sub: "u1" } } } },
    });

    expect(JSON.parse(response.body)).toEqual({
      deletionStatus: "not_requested",
      deletionRequestedAt: null,
      deletionCompletedAt: null,
      deletionError: null,
      adultStatus: "self_reported_under18",
      ...expected,
    });
  });
});

export {};
