// CON-15: the resolver also reads the GDELT Project's search and logs which bills it and today's feed each find. It is
// off unless GDELT_COMPARISON is "on", the picks never use it, and nothing it does can fail or change a run. Every reply
// here is made up.
import type { GetItemCommandInput, PutItemCommandInput, QueryCommandInput } from "@aws-sdk/client-dynamodb";
import { compareFinds, fetchGdeltArticles } from "../handlers/billPriorityResolver/gdelt";
import { applyTestEnv, type EnvOverrides } from "./fixtures/env";
import { logLines, type LogLine } from "./logLines";

type DynamoInput = Partial<QueryCommandInput & GetItemCommandInput & PutItemCommandInput>;
interface DynamoCommand {
  input?: DynamoInput;
}

const HAIKU_45_PROFILE_ARN =
  "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-haiku-4-5-20251001-v1:0";
const QUERY = "(domain:wire.example OR domain:radio.example) (congress OR house OR senate) bill";
const HOUR_MS = 60 * 60 * 1000;

const mockDynamoSend = jest.fn();
const mockBedrockSend = jest.fn();
const mockS3Send = jest.fn();

jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn(() => ({ send: mockDynamoSend })),
  QueryCommand: jest.fn().mockImplementation((input) => ({ input })),
  PutItemCommand: jest.fn().mockImplementation((input) => ({ input })),
  GetItemCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  GetObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

jest.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: jest.fn(() => ({ send: mockBedrockSend })),
  InvokeModelCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

/** GDELT's seendate, `20261222T143000Z`, this many hours ago. */
const seendate = (hoursAgo: number): string =>
  new Date(Date.now() - hoursAgo * HOUR_MS).toISOString().replace(/[-:]|\.\d{3}/g, "");
const article = (title: string, hoursAgo = 1) => ({
  url: "https://wire.example/story",
  title,
  seendate: seendate(hoursAgo),
  socialimage: "https://wire.example/picture.jpg",
  domain: "wire.example",
  language: "English",
  sourcecountry: "United States",
});
const gdeltReply = (...titles: string[]) => new Response(JSON.stringify({ articles: titles.map((t) => article(t)) }));

const originalFetch = global.fetch;
const fetchMock = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset();
  global.fetch = fetchMock;
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe("fetchGdeltArticles", () => {
  it("asks the DOC 2.0 API once, for a list of the newest articles of the window as JSON", async () => {
    fetchMock.mockResolvedValue(new Response("{}"));

    await fetchGdeltArticles(QUERY, 48);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe("https://api.gdeltproject.org/api/v2/doc/doc");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      query: QUERY,
      mode: "artlist",
      format: "json",
      timespan: "48h",
      maxrecords: "75",
      sort: "datedesc",
    });
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("takes the title and the time of each article, and nothing else", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          articles: [
            { ...article("House passes H . R . 22 , sending it on"), seendate: "20261222T143000Z" },
            { ...article("Senate debates farm bill"), seendate: "yesterday" },
            { ...article("Senate debates water bill"), seendate: "20261399T143000Z" },
            { ...article(""), url: "https://wire.example/untitled" },
            { url: "https://wire.example/no-title" },
            null,
          ],
        }),
      ),
    );

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual({
      ok: true,
      articles: [
        { title: "House passes H. R. 22, sending it on", seenAt: "2026-12-22T14:30:00.000Z" },
        { title: "Senate debates farm bill" },
        { title: "Senate debates water bill" },
      ],
    });
  });

  it("reads a title with a long run of spaces at once", async () => {
    // The answer is read beside the run's own work, so a slow parse would hold that up.
    fetchMock.mockResolvedValue(gdeltReply(`House${" ".repeat(200_000)}votes , again`));
    const startedAt = performance.now();

    expect(await fetchGdeltArticles(QUERY, 48)).toMatchObject({ articles: [{ title: "House votes, again" }] });
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it.each(["{}", '{"articles":[]}'])("reads %s as no articles", async (body) => {
    fetchMock.mockResolvedValue(new Response(body));

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual({ ok: true, articles: [] });
  });

  /** A body that sends `chunk` for ever, or nothing at all, and says when it was let go. */
  const endless = (chunk: Uint8Array | null, onCancel = () => undefined, signal?: AbortSignal) =>
    new ReadableStream<Uint8Array>({
      start: (controller) => signal?.addEventListener("abort", () => controller.error(signal.reason)),
      pull: (controller) => (chunk ? controller.enqueue(chunk) : new Promise(() => undefined)),
      cancel: onCancel,
    });

  it.each<[string, string, () => Promise<Response>]>([
    ["a refusal", "http_429", async () => new Response("Please limit requests", { status: 429 })],
    ["an error", "http_503", async () => new Response(null, { status: 503 })],
    ["a line of text", "not_json", async () => new Response("Your query was too short.")],
    ["JSON that is not an object", "not_json", async () => new Response("null")],
    [
      "a lost connection",
      "network",
      () =>
        Promise.reject(new TypeError("terminated", { cause: Object.assign(new Error(), { code: "UND_ERR_SOCKET" }) })),
    ],
    ["anything else", "error", () => Promise.reject(new TypeError("Invalid URL"))],
  ])("gives %s as the reason %s, without a second try", async (_label, reason, answer) => {
    fetchMock.mockImplementation(answer);

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual({ ok: false, reason });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops reading an answer over the size cap, and lets the rest go", async () => {
    const cancelled = jest.fn();
    fetchMock.mockResolvedValue(new Response(endless(new Uint8Array(64 * 1024), cancelled)));

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual({ ok: false, reason: "too_large" });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["at the size cap", 256 * 1024, { ok: true, articles: [] }],
    ["one byte over it", 256 * 1024 + 1, { ok: false, reason: "too_large" }],
  ])("an answer %s", async (_label, bytes, expected) => {
    fetchMock.mockResolvedValue(new Response("{}".padEnd(bytes)));

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual(expected);
  });

  it("gives up on an answer that stalls midway at the time limit", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limit = jest.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    fetchMock.mockImplementation(async (_url: string, { signal }: { signal: AbortSignal }) =>
      Promise.resolve(new Response(endless(null, undefined, signal))),
    );

    expect(await fetchGdeltArticles(QUERY, 48)).toEqual({ ok: false, reason: "timeout" });
    expect(limit).toHaveBeenCalledWith(8_000);
  });
});

describe("compareFinds", () => {
  const finds = (named: string[], overlapping: string[] = []) => ({
    named: new Set(named),
    overlapping: new Set(overlapping),
  });

  it("splits the bills by source, and the picks by whether GDELT finds them by name or by words", () => {
    expect(compareFinds(finds(["b", "a"], ["d"]), finds(["c", "b"], ["d", "e"]), ["a", "b", "e", "b"])).toEqual({
      namedByBoth: 1,
      namedByBothGuids: ["b"],
      namedByFeedOnly: 1,
      namedByFeedOnlyGuids: ["a"],
      namedByGdeltOnly: 1,
      namedByGdeltOnlyGuids: ["c"],
      overlapBoth: 1,
      overlapFeedOnly: 0,
      overlapGdeltOnly: 1,
      picksFoundByGdelt: 2,
      picksFoundByGdeltGuids: ["b", "e"],
      picksMissedByGdelt: 1,
      picksMissedByGdeltGuids: ["a"],
    });
  });

  it("counts every bill and lists at most 50", () => {
    const many = Array.from({ length: 60 }, (_, index) => `BILLS-119hr${1000 + index}`);

    const { namedByGdeltOnly, namedByGdeltOnlyGuids } = compareFinds(finds([]), finds(many), []);

    expect(namedByGdeltOnly).toBe(60);
    expect(namedByGdeltOnlyGuids).toEqual(many.slice(0, 50));
  });
});

describe("billPriorityResolver with the GDELT comparison (CON-15)", () => {
  const originalEnv = { ...process.env };
  let restoreEnv: (() => void) | undefined;
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  const useEnv = (overrides: EnvOverrides) => {
    restoreEnv?.();
    restoreEnv = applyTestEnv(
      {
        MANIFEST_TABLE_NAME: "BillsManifest",
        PRIORITY_TABLE_NAME: "BillPriority",
        PRIORITY_ACTIVE_INDEX_NAME: "PriorityStatusIndex",
        MODEL_ID: HAIKU_45_PROFILE_ARN,
        NEWS_FEED_URLS: "https://news.example/feed.xml",
        AWS_LAMBDA_LOG_FORMAT: undefined,
        LOG_LEVEL: undefined,
        ...overrides,
      },
      { replace: true, base: originalEnv },
    );
  };
  const ON = { GDELT_COMPARISON: "on", GDELT_QUERY: QUERY };

  const row = (billNumber: string, title: string) => {
    const updatedAt = new Date(Date.now() - HOUR_MS).toISOString();
    return {
      guid: { S: `BILLS-119hr${billNumber}` },
      billType: { S: "hr" },
      congress: { S: "119" },
      billNumber: { S: billNumber },
      updatedAt: { S: updatedAt },
      title: { S: title },
      billStatus: { S: "New" },
    };
  };
  const ROWS = [
    row("100", "Requires new water pipes in schools"),
    row("200", "Expands dental coverage for veterans"),
    row("300", "Limits drone flights over stadiums"),
    row("400", "Bans plastic packaging from supermarkets"),
  ];

  const FEED_TITLES = ["House votes on H.R. 100 - Wire Example", "Senate weighs H.R. 200 - Radio Example"];
  const GDELT_TITLES = ["H.R. 200 advances in committee", "H.R. 300 draws a crowd", "Plastic packaging bans spread"];

  /** Answers the feed, and GDELT with `gdelt`. */
  const answer = (gdelt: () => Promise<Response>, feedTitles = FEED_TITLES) =>
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).hostname === "api.gdeltproject.org") return gdelt();
      const published = new Date(Date.now() - HOUR_MS).toUTCString();
      const items = feedTitles.map(
        (title) =>
          `<item><title>${title}</title><link>https://news.example/1</link><pubDate>${published}</pubDate></item>`,
      );
      return new Response(`<rss><channel>${items.join("")}</channel></rss>`);
    });

  const isComparison = (line: LogLine) => line.event === "gdelt_comparison";

  /** What a run may be given besides its settings. */
  interface RunOptions {
    rows?: ReturnType<typeof row>[];
    /** The time left in the invocation once the model has answered; without it the run has no context. */
    remainingMsAfterModel?: number;
    /** Called with the number of records written so far. */
    onRecord?: (written: number) => void;
  }

  /** Runs the resolver: what it wrote and asked the model (without the times), its result and its comparison lines. */
  const run = async (
    overrides: EnvOverrides,
    { rows = ROWS, remainingMsAfterModel, onRecord = () => undefined }: RunOptions = {},
  ) => {
    jest.resetModules();
    jest.clearAllMocks();
    useEnv(overrides);
    let written = 0;
    mockDynamoSend.mockImplementation(async ({ input = {} }: DynamoCommand) => {
      if (input.TableName === "BillsManifest" && input.KeyConditionExpression) return { Items: rows };
      if (input.Item) onRecord((written += 1));
      return input.IndexName ? { Items: [] } : {};
    });
    const bills = ["100", "300"].map((number) => ({
      guid: `BILLS-119hr${number}`,
      isPriority: true,
      score: 90,
      confidence: 0.9,
      reason: "In the news.",
    }));
    let remainingMs = 110_000;
    mockBedrockSend.mockImplementation(async () => {
      remainingMs = remainingMsAfterModel ?? remainingMs;
      return {
        body: new TextEncoder().encode(
          JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ bills }) }], stop_reason: "end_turn" }),
        ),
      };
    });

    const context = remainingMsAfterModel === undefined ? [] : [{}, { getRemainingTimeInMillis: () => remainingMs }];
    const result = await require("../handlers/billPriorityResolver").handler(...context);

    const withoutTimes = (value: unknown) =>
      JSON.parse(
        JSON.stringify(value)
          .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME")
          .replace(/"ttl":\{"N":"\d+"\}/g, '"ttl":0'),
      );
    const lines = [...logLines(logSpy), ...logLines(warnSpy)].filter(isComparison);
    return {
      lines,
      requests: fetchMock.mock.calls.length,
      outcome: withoutTimes({
        result,
        puts: mockDynamoSend.mock.calls.map(([{ input }]) => input).filter((input) => input?.Item),
        model: mockBedrockSend.mock.calls.map(([{ input }]) => input.body),
      }),
    };
  };
  /** What the call logged, without the fields the logger adds to every line. */
  const dataOf = (line: LogLine) =>
    Object.fromEntries(
      Object.entries(line).filter(
        ([field]) => !["timestamp", "level", "message", "service", "fn", "awsRequestId"].includes(field),
      ),
    );

  beforeEach(() => {
    logSpy = jest.spyOn(console, "log").mockImplementation();
    warnSpy = jest.spyOn(console, "warn").mockImplementation();
    jest.spyOn(console, "error").mockImplementation();
  });

  afterEach(() => {
    restoreEnv?.();
    restoreEnv = undefined;
  });

  it.each<[string, EnvOverrides]>([
    ["not set", {}],
    ["off", { ...ON, GDELT_COMPARISON: "off" }],
    ["a word it does not know", { ...ON, GDELT_COMPARISON: "true" }],
    ["on, but without a query", { GDELT_COMPARISON: "on" }],
  ])("never asks GDELT while the switch is %s", async (_label, overrides) => {
    answer(async () => gdeltReply(...GDELT_TITLES));

    const { lines, requests } = await run(overrides);

    expect(requests).toBe(1);
    expect(lines).toEqual([]);
  });

  it("logs which bills each source finds, as counts and guids", async () => {
    answer(async () => gdeltReply(...GDELT_TITLES));

    const { lines } = await run(ON);

    expect(lines.map(dataOf)).toEqual([
      {
        event: "gdelt_comparison",
        compared: true,
        feedHeadlines: 2,
        gdeltArticles: 3,
        gdeltHeadlines: 3,
        // No bill store is set here, so no bill's titles are read.
        feedTitlesSkipped: 4,
        gdeltTitlesSkipped: 4,
        namedByBoth: 1,
        namedByBothGuids: ["BILLS-119hr200"],
        namedByFeedOnly: 1,
        namedByFeedOnlyGuids: ["BILLS-119hr100"],
        namedByGdeltOnly: 1,
        namedByGdeltOnlyGuids: ["BILLS-119hr300"],
        overlapBoth: 0,
        overlapFeedOnly: 0,
        overlapGdeltOnly: 1,
        picksFoundByGdelt: 1,
        picksFoundByGdeltGuids: ["BILLS-119hr300"],
        picksMissedByGdelt: 1,
        picksMissedByGdeltGuids: ["BILLS-119hr100"],
      },
    ]);
    expect(lines[0].level).toBe("INFO");
  });

  it("keeps GDELT's headlines to the feed's rules: each once, and none older than the window", async () => {
    answer(
      async () =>
        new Response(
          JSON.stringify({
            articles: [
              article("H.R. 200 advances in committee"),
              { ...article("H.R. 200 advances in committee"), domain: "radio.example" },
              article("H.R. 300 draws a crowd", 24 * 5),
            ],
          }),
        ),
    );

    const { lines } = await run(ON);

    expect(lines[0]).toMatchObject({ gdeltArticles: 3, gdeltHeadlines: 1, namedByGdeltOnly: 0 });
  });

  it("puts no headline or outlet of GDELT's in any line, record or request to the model", async () => {
    answer(async () => gdeltReply(...GDELT_TITLES));

    const { outcome } = await run(ON);

    const everything = JSON.stringify([outcome, logSpy.mock.calls, warnSpy.mock.calls]);
    for (const text of ["advances in committee", "draws a crowd", "packaging bans spread", "wire.example"]) {
      expect(everything).not.toContain(text);
    }
  });

  it("logs that there was nothing to compare with on a run without feed headlines", async () => {
    answer(async () => gdeltReply(...GDELT_TITLES), []);

    const { lines, outcome } = await run(ON);

    expect(outcome.result).toMatchObject({ status: "ok", modelAnswer: "not_asked" });
    expect(lines.map(dataOf)).toEqual([
      { event: "gdelt_comparison", compared: false, reason: "no_feed_headlines", gdeltArticles: 3, gdeltHeadlines: 3 },
    ]);
  });

  it.each<[string, string[], number]>([
    ["nothing", [], 0],
    ["only headlines older than the window", ["H.R. 300 draws a crowd"], 1],
  ])("counts an answer with %s as no comparison, not as one GDELT lost", async (_label, titles, gdeltArticles) => {
    answer(async () => new Response(JSON.stringify({ articles: titles.map((title) => article(title, 24 * 5)) })));

    const { lines } = await run(ON);

    expect(lines.map(dataOf)).toEqual([
      { event: "gdelt_comparison", compared: false, reason: "no_gdelt_headlines", gdeltArticles, gdeltHeadlines: 0 },
    ]);
  });

  describe("in a window with more bills than titles to read", () => {
    const NAMED = "BILLS-119hr500";
    /** Billboard's headline shares words with the news, which names the bill by the short title in its raw bill. */
    const rows = [...ROWS, row("500", "Shields families from surprise medical costs")];
    const NAMING = "SHIELD Families Act targets surprise medical costs";
    const NEUTRAL = "House votes on H.R. 100";
    const STORE = { ...ON, BILL_STORE_BUCKET_NAME: "bill-store" };
    const titlesReadOf = () => mockS3Send.mock.calls.map(([{ input }]) => input.Key.slice("raw-bills/".length, -5));

    beforeEach(() => {
      mockS3Send.mockReset();
      mockS3Send.mockImplementation(async ({ input: { Key: key } }) => {
        const titles = key.includes(NAMED)
          ? [{ title: "SHIELD Families Act", titleType: "Short Title(s) as Introduced" }]
          : [{ title: `To amend the law of ${key}.`, titleType: "Official Title as Introduced" }];
        const body = JSON.stringify({ content: { titles: { titles } } });
        return { ContentLength: body.length, Body: { transformToString: async () => body } };
      });
    });

    it.each<[string, string, string, object]>([
      ["today's feed", NAMING, NEUTRAL, { namedByFeedOnlyGuids: [NAMED], namedByGdeltOnlyGuids: ["BILLS-119hr100"] }],
      ["GDELT", NEUTRAL, NAMING, { namedByFeedOnlyGuids: ["BILLS-119hr100"], namedByGdeltOnlyGuids: [NAMED] }],
    ])("finds a bill by its short title from %s too", async (_label, feedTitle, gdeltTitle, expected) => {
      answer(async () => gdeltReply(gdeltTitle), [feedTitle]);

      const { lines } = await run({ ...STORE, MAX_TITLE_LOOKUPS: "1" }, { rows });

      expect(lines[0]).toMatchObject({ compared: true, feedTitlesSkipped: 4, gdeltTitlesSkipped: 4, ...expected });
      expect(titlesReadOf().sort()).toEqual(["BILLS-119hr100", NAMED]);
    });

    it("reads no title twice: a bill both sources put first, or any in a window whose titles were all read", async () => {
      answer(async () => gdeltReply(NAMING, NEUTRAL), [NEUTRAL]);

      await run({ ...STORE, MAX_TITLE_LOOKUPS: "2" }, { rows });
      const narrow = titlesReadOf();
      mockS3Send.mockClear();
      const { lines } = await run(STORE, { rows });

      expect(new Set(narrow).size).toBe(narrow.length);
      expect(titlesReadOf()).toHaveLength(rows.length);
      expect(lines[0]).toMatchObject({ feedTitlesSkipped: 0, gdeltTitlesSkipped: 0, namedByGdeltOnlyGuids: [NAMED] });
    });

    it("gives up on titles that do not come while the run still has time to end", async () => {
      answer(async () => gdeltReply(NAMING), [NEUTRAL]);
      const read = mockS3Send.getMockImplementation()!;
      const ended = jest.fn();
      mockS3Send.mockImplementation((command, { abortSignal }: { abortSignal: AbortSignal }) => {
        if (!command.input.Key.includes(NAMED)) return read(command);
        return new Promise((_resolve, reject) =>
          abortSignal.addEventListener("abort", () => {
            ended();
            reject(abortSignal.reason);
          }),
        );
      });

      const { lines, outcome } = await run(
        { ...STORE, MAX_TITLE_LOOKUPS: "1", TITLE_READ_TIMEOUT_MS: "150" },
        { rows, remainingMsAfterModel: 20_030 },
      );

      expect(outcome.result).toMatchObject({ status: "ok", activated: 2 });
      expect(lines.map(dataOf)).toEqual([{ event: "gdelt_comparison", compared: false, reason: "no_time" }]);
      expect(ended).not.toHaveBeenCalled();
      // The read ends by its own limit once the run is over, and what it gives is not logged as a second comparison.
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(ended).toHaveBeenCalledTimes(1);
      expect([...logLines(logSpy), ...logLines(warnSpy)].filter(isComparison)).toHaveLength(1);
    });
  });

  it("compares nothing on a run with little time left", async () => {
    answer(async () => gdeltReply(...GDELT_TITLES));

    const { lines } = await run(ON, { remainingMsAfterModel: 19_000 });

    expect(lines.map(dataOf)).toEqual([{ event: "gdelt_comparison", compared: false, reason: "no_time" }]);
  });

  it("waits for GDELT only once the run's records are written", async () => {
    let send: (reply: Response) => void = () => undefined;
    answer(() => new Promise((resolve) => (send = resolve)));

    // GDELT answers only after the second record, so a run that waited for it sooner would never end.
    const { lines } = await run(ON, {
      onRecord: (written) => {
        if (written === 2) send(gdeltReply(...GDELT_TITLES));
      },
    });

    expect(lines[0]).toMatchObject({ compared: true, gdeltArticles: 3 });
  });

  describe("the run", () => {
    let off: Awaited<ReturnType<typeof run>>;

    beforeEach(async () => {
      answer(async () => gdeltReply(...GDELT_TITLES));
      off = await run({});
      expect(off.outcome.puts).toHaveLength(2);
    });

    it.each<[string, () => Promise<Response>, string | undefined]>([
      ["answers", async () => gdeltReply(...GDELT_TITLES), undefined],
      ["refuses", async () => new Response("Please limit requests", { status: 429 }), "http_429"],
      ["cannot be reached", () => Promise.reject(new TypeError("fetch failed")), "error"],
      ["does not answer in time", () => Promise.reject(new DOMException("Timed out", "TimeoutError")), "timeout"],
      ["answers with something else", async () => new Response("<html></html>"), "not_json"],
    ])("is the same, picks and all, when GDELT %s", async (_label, gdelt, reason) => {
      answer(gdelt);

      const on = await run(ON);

      expect(on.outcome).toEqual(off.outcome);
      expect(on.requests).toBe(2);
      if (reason) {
        expect(on.lines.map(dataOf)).toEqual([{ event: "gdelt_comparison", compared: false, reason }]);
        expect(on.lines[0].level).toBe("WARN");
      }
    });
  });
});
