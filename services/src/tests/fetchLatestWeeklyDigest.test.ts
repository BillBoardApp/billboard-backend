import { applyTestEnv } from "./fixtures/env";
import { logLines } from "./logLines";

jest.mock("@aws-sdk/client-dynamodb", () => {
  const mockSend = jest.fn();
  return {
    DynamoDBClient: jest.fn(() => ({ send: mockSend })),
    __mockSend: mockSend,
    GetItemCommand: jest.fn().mockImplementation((input) => ({ __type: "GetItemCommand", input })),
    PutItemCommand: jest.fn().mockImplementation((input) => ({ __type: "PutItemCommand", input })),
  };
});

describe("fetchLatestWeeklyDigest handler", () => {
  let mockDynamoSend: jest.Mock;
  let restoreEnv: (() => void) | undefined;

  const event = {
    requestContext: { authorizer: { jwt: { claims: { sub: "user-1" } } } },
  };

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();

    ({ __mockSend: mockDynamoSend } = jest.requireMock("@aws-sdk/client-dynamodb"));
    mockDynamoSend.mockReset();

    restoreEnv?.();
    restoreEnv = applyTestEnv(
      {
        TABLE_NAME: "weekly-digests-table",
        PARTITION_KEY: "userId",
        SORT_KEY: "publishedAt",
        CANONICAL_PUBLISH_TIMEZONE: "America/New_York",
        CANONICAL_PUBLISH_HOUR: "10",
        CANONICAL_PUBLISH_MINUTE: "0",
      },
      { replace: true },
    );
  });

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = undefined;
    jest.useRealTimers();
  });

  test("returns unauthorized when auth claims are missing", async () => {
    const { handler } = require("../handlers/fetchLatestWeeklyDigest");

    const response = await handler({});

    expect(response.statusCode).toBe(401);
  });

  test("returns the stored digest for the latest eligible publication window", async () => {
    jest.setSystemTime(new Date("2026-03-22T14:00:00.000Z"));

    const storedDigest = {
      id: "2026-03-22T14:00:00.000Z",
      title: "Your Week in Congress | Mar 15-21, 2026",
      summary: "One bill needs your attention.",
      weekStart: "2026-03-15T04:00:00.000Z",
      weekEnd: "2026-03-21T04:00:00.000Z",
      publishedAt: "2026-03-22T14:00:00.000Z",
      isRead: false,
      stats: [],
      sections: [
        {
          kind: "needs_attention",
          title: "Needs Your Attention",
          items: [
            {
              id: "bill|BILLS-119hr22ih",
              kind: "bill",
              title: "Tracked Passed Bill",
              summary: "Mar 19: Passed the House.",
              accent: "attention",
              billGuid: "BILLS-119hr22ih",
            },
          ],
        },
      ],
    };

    mockDynamoSend.mockResolvedValue({
      Item: {
        payload: { S: JSON.stringify(storedDigest) },
      },
    });

    const { handler } = require("../handlers/fetchLatestWeeklyDigest");
    const response = await handler(event);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(storedDigest);
    expect(mockDynamoSend).toHaveBeenCalledTimes(1);
    expect(mockDynamoSend.mock.calls[0][0].input).toMatchObject({
      TableName: "weekly-digests-table",
      Key: {
        userId: { S: "user-1" },
        publishedAt: { S: "2026-03-22T14:00:00.000Z" },
      },
    });
  });

  // UX-28, approved 2026-11-23: the brief fetch app 1.3 makes after a tap on the Sunday push carries ?trigger=push, and
  // only that fetch adds 1 to WeeklyBriefOpenedFromPush. The metric line holds no user id; the response is the same.
  describe("the push-open count (?trigger=push)", () => {
    const opens = () => logLines(console.log).filter((line) => line._aws && "WeeklyBriefOpenedFromPush" in line);

    beforeEach(() => {
      jest.spyOn(console, "log").mockImplementation();
      jest.setSystemTime(new Date("2026-03-22T15:00:00.000Z"));
      mockDynamoSend.mockResolvedValue({});
      delete process.env.AWS_LAMBDA_LOG_FORMAT;
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test("counts a fetch with trigger=push, without the caller's id", async () => {
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");

      const response = await handler({ ...event, queryStringParameters: { trigger: "push" } });

      expect(response.statusCode).toBe(204);
      expect(opens()).toHaveLength(1);
      expect(opens()[0]).toEqual(
        expect.objectContaining({
          WeeklyBriefOpenedFromPush: 1,
          _aws: expect.objectContaining({
            CloudWatchMetrics: [
              {
                Namespace: "BillBoard/WeeklyDigest",
                Dimensions: [[]],
                Metrics: [{ Name: "WeeklyBriefOpenedFromPush", Unit: "Count" }],
              },
            ],
          }),
        }),
      );
      expect(JSON.stringify(opens())).not.toContain("user-1");
    });

    test.each([undefined, { trigger: "updates" }, { other: "push" }])(
      "counts nothing for the query %p",
      async (queryStringParameters) => {
        const { handler } = require("../handlers/fetchLatestWeeklyDigest");

        await handler({ ...event, queryStringParameters });

        expect(opens()).toEqual([]);
      },
    );

    test("counts nothing for a caller who is not signed in", async () => {
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");

      const response = await handler({ queryStringParameters: { trigger: "push" } });

      expect(response.statusCode).toBe(401);
      expect(opens()).toEqual([]);
    });
  });

  // UX-41 concept 4: app 1.3 gets Your bills this week, and 1.1 and 1.2 ignore it. All but the headline is as stored.
  const yourBills = [
    {
      id: "bill|BILLS-119hr22ih",
      kind: "bill",
      title: "Tracked Passed Bill",
      summary: "Mar 19: Passed the House.",
      reason: "You voted on this",
      accent: "movement",
      billState: "passed",
      billGuid: "BILLS-119hr22ih",
    },
  ];
  const app13 = { ...event, headers: { "X-Billboard-App-Version": "1.3" } };

  test("serves Your bills this week as stored, and never the push claim", async () => {
    jest.setSystemTime(new Date("2026-03-22T14:00:00.000Z"));
    const storedDigest = {
      id: "2026-03-22T14:00:00.000Z",
      title: "Your Week in Congress | Mar 15-21, 2026",
      summary: "One bill moved this week.",
      weekStart: "2026-03-15T04:00:00.000Z",
      weekEnd: "2026-03-21T04:00:00.000Z",
      publishedAt: "2026-03-22T14:00:00.000Z",
      isRead: false,
      stats: [],
      sections: [],
      yourBills,
    };
    mockDynamoSend.mockResolvedValue({
      Item: { payload: { S: JSON.stringify(storedDigest) }, pushClaimedAt: { S: "2026-03-22T15:30:00.000Z" } },
    });

    const { handler } = require("../handlers/fetchLatestWeeklyDigest");
    const response = await handler(app13);

    expect(JSON.parse(response.body)).toEqual({
      ...storedDigest,
      summary: "One bill you voted on moved this week.",
    });
    expect(response.body).not.toContain("pushClaimedAt");
    expect(mockDynamoSend.mock.calls[0][0].input.ProjectionExpression).toBe("payload");
  });

  // UX-28 review: a brief can hold Your bills alone (a voted bill no section shows). 1.1 and 1.2 never read yourBills
  // and would show it empty, so they get no brief, as before Your bills.
  describe("a brief with Your bills and no section", () => {
    const yourBillsOnly = {
      id: "2026-03-22T14:00:00.000Z",
      title: "Your Week in Congress | Mar 15-21, 2026",
      summary: "Here is your week in Congress.",
      weekStart: "2026-03-15T04:00:00.000Z",
      weekEnd: "2026-03-21T04:00:00.000Z",
      publishedAt: "2026-03-22T14:00:00.000Z",
      isRead: false,
      stats: [],
      sections: [],
      yourBills,
    };

    beforeEach(() => {
      jest.setSystemTime(new Date("2026-03-22T14:00:00.000Z"));
      mockDynamoSend.mockResolvedValue({ Item: { payload: { S: JSON.stringify(yourBillsOnly) } } });
    });

    test.each([
      ["app 1.3", { "X-Billboard-App-Version": "1.3" }],
      ["app 1.3.1, header in lower case", { "x-billboard-app-version": "1.3.1" }],
      ["app 1.4", { "X-Billboard-App-Version": "1.4" }],
    ])("is served to %s", async (_label, headers) => {
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");

      const response = await handler({ ...event, headers });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual({
        ...yourBillsOnly,
        summary: "One bill you voted on moved this week.",
      });
    });

    test.each([
      ["app 1.2", { "X-Billboard-App-Version": "1.2" }],
      ["app 1.2.1", { "X-Billboard-App-Version": "1.2.1" }],
      ["an unreadable version", { "X-Billboard-App-Version": "next" }],
      ["apps 1.0 and 1.1 (no version)", undefined],
    ])("is not served to %s, which gets no brief", async (_label, headers) => {
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");

      const response = await handler({ ...event, headers });

      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");
    });

    test("is served to app 1.2 once a section is there, Your bills included (it ignores the key)", async () => {
      const withSection = {
        ...yourBillsOnly,
        sections: [{ kind: "moved_this_week", title: "What Moved This Week", items: yourBills }],
      };
      mockDynamoSend.mockResolvedValue({ Item: { payload: { S: JSON.stringify(withSection) } } });
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");

      const response = await handler({ ...event, headers: { "X-Billboard-App-Version": "1.2" } });

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toEqual(withSection);
    });
  });

  // Project decision of 2026-12-19: app 1.3 takes the bills under Your bills out of the sections, so the stored headline
  // ("3 bills need your attention, 3 more moved, ...") did not match the contents under it (6, 3, 2 and 3).
  describe("the headline of a brief with Your bills", () => {
    const bill = (guid: string) => ({
      id: `bill|${guid}`,
      kind: "bill",
      title: `Title of ${guid}`,
      summary: "Mar 19: Passed the House.",
      accent: "movement",
      billGuid: guid,
    });
    const member = (id: string, billGuid: string) => ({
      id: `member|${id}`,
      kind: "member",
      title: "Rep. Jane Doe",
      summary: "Sponsored H.R. 6, which moved this week.",
      accent: "representative",
      billGuid,
      primaryMemberBioguideId: id,
    });
    const section = (kind: string, items: unknown) => ({ kind, title: kind, items });
    const brief = {
      id: "2026-03-22T14:00:00.000Z",
      title: "Your Week in Congress | Mar 15-21, 2026",
      summary: "3 bills need your attention, 3 more moved, and 3 members you follow had bills move.",
      weekStart: "2026-03-15T04:00:00.000Z",
      weekEnd: "2026-03-21T04:00:00.000Z",
      publishedAt: "2026-03-22T14:00:00.000Z",
      isRead: false,
      stats: [{ id: "attention", label: "Need attention", value: "3", accent: "attention" }],
      sections: [
        section("needs_attention", [bill("BILLS-119hr1"), bill("BILLS-119hr2"), bill("BILLS-119hr3")]),
        section("moved_this_week", [bill("BILLS-119hr4"), bill("BILLS-119hr5"), bill("BILLS-119hr6")]),
        // The members' items stay, the one that names a bill under Your bills included.
        section("representatives", [
          member("D000001", "BILLS-119hr6"),
          member("E000002", "BILLS-119hr4"),
          member("F000003", "BILLS-119hr5"),
        ]),
      ],
      yourBills: [6, 7, 8, 9, 10, 11].map((number) => bill(`BILLS-119hr${number}`)),
    };
    const fetchBrief = async (stored: unknown, version?: string) => {
      mockDynamoSend.mockResolvedValue({ Item: { payload: { S: JSON.stringify(stored) } } });
      const { handler } = require("../handlers/fetchLatestWeeklyDigest");
      const response = await handler({
        ...event,
        ...(version ? { headers: { "X-Billboard-App-Version": version } } : {}),
      });
      expect(response.statusCode).toBe(200);
      return response.body as string;
    };

    beforeEach(() => {
      jest.setSystemTime(new Date("2026-03-22T15:00:00.000Z"));
    });

    test.each(["1.3", "1.3.1", "1.10"])(
      "counts what the page shows for app %s, the rest as stored",
      async (version) => {
        expect(await fetchBrief(brief, version)).toBe(
          JSON.stringify({
            ...brief,
            summary:
              "6 bills you voted on moved, 3 more need your attention, 2 more moved, and 3 members you follow had bills move.",
          }),
        );
      },
    );

    test.each([["1.2"], ["1.2.1"], [undefined]])("is the stored one for app version %p", async (version) => {
      expect(await fetchBrief(brief, version)).toBe(JSON.stringify(brief));
    });

    test.each([[undefined], [[]]])("is the stored one for app 1.3 when Your bills is %j", async (yourBills) => {
      const stored = { ...brief, yourBills };
      expect(await fetchBrief(stored, "1.3")).toBe(JSON.stringify(stored));
    });

    test.each([
      [
        "a section left with no bill is not named",
        {
          sections: [
            section("needs_attention", [bill("BILLS-119hr6")]),
            section("moved_this_week", [bill("BILLS-119hr4")]),
          ],
        },
        "6 bills you voted on moved, and one more moved.",
      ],
      [
        "every section's bills are under Your bills",
        { sections: [section("needs_attention", [bill("BILLS-119hr6"), bill("BILLS-119hr7")])] },
        "6 bills you voted on moved this week.",
      ],
      [
        "a text version's guid is its bill's, and a bill listed twice counts once",
        {
          sections: [section("worth_quick_look", [bill("BILLS-119hr6ih"), bill("BILLS-119hr4ih")])],
          yourBills: [bill("BILLS-119hr6"), bill("BILLS-119hr6eh")],
        },
        "One bill you voted on moved, and one more is worth a look.",
      ],
    ])("%s", async (_label, fields, summary) => {
      expect(JSON.parse(await fetchBrief({ ...brief, ...fields }, "1.3")).summary).toBe(summary);
    });

    const { billGuid: _billGuid, ...noGuid } = bill("BILLS-119hr6");
    test.each([
      ["no sections", { sections: undefined }],
      ["sections that are not a list", { sections: "none" }],
      ["an empty section entry", { sections: [null] }],
      ["a section of an unknown kind", { sections: [section("later_kind", [bill("BILLS-119hr4")])] }],
      ["a section with no items", { sections: [section("needs_attention", undefined)] }],
      ["an empty item", { sections: [section("needs_attention", [null])] }],
      ["an item of an unknown kind", { sections: [section("needs_attention", [{ ...noGuid, kind: "vote" }])] }],
      ["a section bill with no billGuid", { sections: [section("needs_attention", [noGuid])] }],
      ["a billGuid that is not a bill's", { sections: [section("needs_attention", [bill("custom-77")])] }],
      ["a Your bills item with no billGuid", { yourBills: [noGuid] }],
      ["an empty Your bills item", { yourBills: [null] }],
      ["Your bills that is not a list", { yourBills: "BILLS-119hr6" }],
    ])("is the stored one for app 1.3 when the stored brief has %s", async (_label, fields) => {
      const stored = { ...brief, ...fields };
      expect(await fetchBrief(stored, "1.3")).toBe(JSON.stringify(stored));
    });
  });

  test("uses the previous release window before Sunday 10am Eastern", async () => {
    jest.setSystemTime(new Date("2026-03-22T13:59:00.000Z"));
    mockDynamoSend.mockResolvedValue({});

    const { handler } = require("../handlers/fetchLatestWeeklyDigest");
    const response = await handler(event);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(mockDynamoSend.mock.calls[0][0].input).toMatchObject({
      Key: {
        userId: { S: "user-1" },
        publishedAt: { S: "2026-03-15T14:00:00.000Z" },
      },
    });
  });
});
