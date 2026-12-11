import { EventEmitter } from "events";
import type { SQSBatchResponse, SQSEvent, SQSRecord } from "aws-lambda";
import { FakeVersionedS3 } from "./fakeVersionedS3";
import { applyTestEnv } from "./fixtures/env";
import { logLines, type LogLine } from "./logLines";
import {
  coalescedMarkerOf,
  decideCoalesce,
  MAX_COALESCE_SECONDS,
  messageFetchReason,
  parseFetchCoalesceMode,
  storedFetchStartMs,
  storedFetchTimeMs,
  type CoalesceInput,
} from "../handlers/fetchRawBill/coalesce";

export {};

// REL-57: repeat listings of the same bill merged without dropping any (FETCH_COALESCE_MODE): the decision table, the
// real handler against a fake congress.gov and a versioned bucket, and a hot bill's listings replayed on a fake clock.

// The handler is reloaded per test (it reads its settings when it loads); under --coverage that takes seconds.
jest.setTimeout(60_000);

const GUID = "BILLS-119hr77";
const RAW_KEY = `raw-bills/${GUID}.json`;
const QUEUE_ARN = "arn:aws:sqs:us-east-1:123456789012:UpdatedBillsQueue";
const UPDATED_QUEUE = "https://sqs.us-east-1.amazonaws.com/123456789012/UpdatedBillsQueue";
const DIFFER_QUEUE = "https://sqs.us-east-1.amazonaws.com/123456789012/BillDifferQueue";
const ENRICHMENT_QUEUE = "https://sqs.us-east-1.amazonaws.com/123456789012/BillVoteEnrichmentQueue";

const ms = (iso: string): number => Date.parse(iso);
const iso = (time: number): string => new Date(time).toISOString();
const pollerId = (runStart: string): string => `${runStart}:${GUID}`;

// Three poller runs 5 minutes apart, 16 to 17 s past the mark as the poller runs.
const RUN_0 = "2026-12-10T13:10:16.684Z";
const RUN_1 = "2026-12-10T13:15:16.701Z";
const RUN_2 = "2026-12-10T13:20:16.690Z";
// The window that listed RUN_1: its run start in whole seconds, less the 7 minutes back to the run before's overlap.
const WINDOW_1 = "2026-12-10T13:08:16.000Z";

// ─── The rule ────────────────────────────────────────────────────────────────

describe("coalesce: the rule", () => {
  it.each([
    [undefined, "off"],
    ["", "off"],
    ["  ", "off"],
    ["off", "off"],
    ["watch", "watch"],
    ["on", "on"],
    [" ON ", "on"],
    ["Watch", "watch"],
    ["yes", "watch"],
    ["enforce", "watch"],
  ])("FETCH_COALESCE_MODE %p is %p (a value it does not know only watches)", (value, mode) => {
    expect(parseFetchCoalesceMode(value)).toBe(mode);
  });

  it("reads a deferred message's marker, and nothing else as one", () => {
    expect(coalescedMarkerOf({ attempt: 1 })).toEqual({ attempt: 1 });
    expect(coalescedMarkerOf({ attempt: 2 })).toEqual({ attempt: 2 });
    for (const value of [undefined, null, 1, "1", true, {}, { attempt: 0 }, { attempt: 1.5 }, { attempt: "1" }]) {
      expect(coalescedMarkerOf(value)).toBeNull();
    }
  });

  it("dates a stored copy's fetch by fetchStartedAt only (never its listing), and its age by fetchStartedAt, else fetchedAt", () => {
    const both = {
      metadata: { fetchStartedAt: "2026-12-10T13:10:46.000Z", listedAt: RUN_0, fetchedAt: "2026-12-10T13:10:54.000Z" },
    };
    expect(storedFetchStartMs(both)).toBe(ms("2026-12-10T13:10:46.000Z"));
    expect(storedFetchTimeMs(both)).toBe(ms("2026-12-10T13:10:46.000Z"));
    // Stored before the field: its listedAt can be a later listing's than its fetch (REL-58 keeps the newer one).
    const before = { metadata: { listedAt: RUN_0, fetchedAt: "2026-12-10T13:10:54.000Z" } };
    expect(storedFetchStartMs(before)).toBeNull();
    expect(storedFetchTimeMs(before)).toBe(ms("2026-12-10T13:10:54.000Z"));
    for (const rawBill of [{ metadata: { fetchedAt: "2026-12-10" } }, { metadata: {} }, {}, null, undefined, "x"]) {
      expect(storedFetchStartMs(rawBill)).toBeNull();
      expect(storedFetchTimeMs(rawBill)).toBeNull();
    }
  });

  it("is for plain poller messages only: no other message is covered or deferred", () => {
    const plain = {
      messageCorrelationId: pollerId(RUN_1),
      bulk: false,
      textRetryAttempt: 0,
      olderCopyRecheck: false,
      listedAtMs: ms(RUN_1),
    };
    expect(messageFetchReason(plain)).toBeNull();
    expect(messageFetchReason({ ...plain, messageCorrelationId: undefined })).toBe("not_poller_message");
    expect(messageFetchReason({ ...plain, messageCorrelationId: `rel56:${RUN_1}:${GUID}` })).toBe("not_poller_message");
    expect(messageFetchReason({ ...plain, messageCorrelationId: `refetch:${RUN_1}:${GUID}` })).toBe(
      "not_poller_message",
    );
    expect(messageFetchReason({ ...plain, messageCorrelationId: `repair-official-votes-20261020:${GUID}` })).toBe(
      "not_poller_message",
    );
    expect(messageFetchReason({ ...plain, bulk: true })).toBe("bulk_message");
    expect(messageFetchReason({ ...plain, textRetryAttempt: 1 })).toBe("text_retry_message");
    expect(messageFetchReason({ ...plain, olderCopyRecheck: true })).toBe("older_copy_recheck");
    expect(messageFetchReason({ ...plain, listedAtMs: null })).toBe("not_poller_message");
  });
});

describe("decideCoalesce: the decision table", () => {
  const LISTED = ms(RUN_1);
  const NOW = ms("2026-12-10T13:15:46.000Z");

  /** The list row's fields of RUN_1's message, and of the stored copies unless a test says otherwise. */
  const ROW = { title: "H.R. 77", description: "Passed the House.", pubDate: "2026-12-10T00:00:00.000Z" };
  /** A stored raw bill with these metadata times (and row fields) and this bill answer update. */
  const copy = (metadata: Record<string, string>, updateDate: string | null = "2026-12-10T13:14:02Z") => ({
    metadata: { guid: GUID, ...ROW, ...metadata },
    content: {
      bill: { bill: updateDate === null ? { number: "77" } : { updateDate, updateDateIncludingText: updateDate } },
    },
  });
  /** A stored copy another poller message (RUN_0) stored, with these metadata times. */
  const pollerCopy = (metadata: Record<string, string>, updateDate?: string | null) => ({
    value: copy(metadata, updateDate),
    metadata: { "correlation-id": pollerId(RUN_0) },
  });
  /** RUN_1's message over a copy whose fetch started `startedAt` (and was stored 8 s later). */
  const over = (
    startedAt: string,
    overrides: Partial<CoalesceInput> = {},
    updateDate?: string | null,
  ): CoalesceInput => ({
    messageCorrelationId: pollerId(RUN_1),
    bulk: false,
    textRetryAttempt: 0,
    olderCopyRecheck: false,
    listedAtMs: LISTED,
    listingFields: ROW,
    deferred: false,
    windowStartMs: ms(WINDOW_1),
    stored: pollerCopy({ fetchStartedAt: startedAt, fetchedAt: iso(ms(startedAt) + 8_000) }, updateDate),
    nowMs: NOW,
    windowSeconds: 900,
    ...overrides,
  });

  it("a fetch that started strictly after the listing covers it; one that started at the listing does not", () => {
    expect(decideCoalesce(over("2026-12-10T13:15:16.702Z"))).toEqual({
      action: "covered",
      reason: "covered",
      storedFetchStartMs: ms("2026-12-10T13:15:16.702Z"),
      storedUpdateMs: ms("2026-12-10T13:14:02Z"),
      storedAnswer: "as_new_as_listing",
      // RUN_0's message stored it (no listedAt): dated by its correlation id; its row is the same as RUN_1's.
      storedListedAtMs: ms(RUN_0),
    });
    // Equal: the fetch may have read congress.gov before the row's time, so it is no cover. It is recent: deferred.
    expect(decideCoalesce(over(RUN_1))).toMatchObject({
      action: "defer",
      reason: "recent_copy",
      notCovered: "not_fetched_after_listing",
    });
    expect(decideCoalesce(over("2026-12-10T13:10:46.000Z"))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
    });
  });

  it("a bulk copy never covers or defers, however new: the covering invariant", () => {
    for (const id of [`rel56:2026-12-10T13:15:30.000Z:${GUID}`, `refetch:2026-12-10T13:15:30.000Z:${GUID}`]) {
      const input = over("2026-12-10T13:15:30.000Z");
      expect(
        decideCoalesce({ ...input, stored: { value: input.stored?.value, metadata: { "correlation-id": id } } }),
      ).toEqual({ action: "fetch", reason: "stored_by_bulk_refetch" });
    }
  });

  it("a copy this message stored, or one with no poller id, is fetched again", () => {
    const input = over("2026-12-10T13:15:30.000Z");
    const withId = (metadata: Record<string, string> | undefined) => ({
      ...input,
      stored: { value: input.stored?.value, metadata },
    });
    // A retry after a failed send or a timeout: that copy may never have reached BillDiffer.
    expect(decideCoalesce(withId({ "correlation-id": pollerId(RUN_1) }))).toEqual({
      action: "fetch",
      reason: "stored_by_this_message",
    });
    expect(decideCoalesce(withId({ "correlation-id": `repair-official-votes-20261020:${GUID}` }))).toEqual({
      action: "fetch",
      reason: "stored_by_other_message",
    });
    expect(decideCoalesce(withId(undefined))).toEqual({ action: "fetch", reason: "stored_by_other_message" });
    // A message that came without an id stored it under the id FetchRawBill minted, in the poller's form: it covers.
    expect(decideCoalesce(withId({ "correlation-id": `2026-12-10T13:15:30.000Z:${GUID}` })).action).toBe("covered");
  });

  it("a copy whose bill answer is older than the listing's window does not cover it", () => {
    // congress.gov's answer still showed an update from before the window: the listing's may be missing from it.
    expect(decideCoalesce(over("2026-12-10T13:15:30.000Z", {}, "2026-12-10T13:06:24Z"))).toMatchObject({
      action: "defer",
      notCovered: "stored_copy_older_than_listing",
      storedUpdateMs: ms("2026-12-10T13:06:24Z"),
      storedAnswer: "older_than_listing",
    });
    // On the window's edge it is not older.
    expect(decideCoalesce(over("2026-12-10T13:15:30.000Z", {}, "2026-12-10T13:08:16Z")).action).toBe("covered");
    // No update time: nothing shows it is as new as the listing.
    expect(decideCoalesce(over("2026-12-10T13:15:30.000Z", {}, null))).toMatchObject({
      action: "defer",
      notCovered: "stored_copy_older_than_listing",
      storedUpdateMs: null,
      storedAnswer: "older_than_listing",
    });
    // A copy fetched before the listing says the same of its answer, for the watch metrics' StoredAnswer.
    expect(decideCoalesce(over("2026-12-10T13:10:46.000Z", {}, "2026-12-10T13:06:24Z"))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
      storedAnswer: "older_than_listing",
    });
    expect(decideCoalesce(over("2026-12-10T13:10:46.000Z"))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
      storedAnswer: "as_new_as_listing",
    });
  });

  it("a deferred message is never deferred twice: it is covered or fetched", () => {
    expect(decideCoalesce(over("2026-12-10T13:10:46.000Z", { deferred: true }))).toEqual({
      action: "fetch",
      reason: "already_deferred",
      notCovered: "not_fetched_after_listing",
      storedFetchStartMs: ms("2026-12-10T13:10:46.000Z"),
      storedUpdateMs: ms("2026-12-10T13:14:02Z"),
      storedAnswer: "as_new_as_listing",
      storedListedAtMs: ms(RUN_0),
      storedAgeSeconds: 300,
    });
    expect(
      decideCoalesce(over("2026-12-10T13:20:46.000Z", { deferred: true, nowMs: ms("2026-12-10T13:25:46.000Z") })),
    ).toMatchObject({ action: "covered" });
  });

  it("defers until the window has passed since the copy's fetch: a copy 900 s old or older means fetch", () => {
    const at = (ageMs: number) => over(iso(LISTED - 60_000), { nowMs: LISTED - 60_000 + ageMs });
    expect(decideCoalesce(at(900_000))).toMatchObject({ action: "fetch", reason: "stored_copy_not_recent" });
    expect(decideCoalesce(at(3_600_000))).toMatchObject({ action: "fetch", storedAgeSeconds: 3600 });
    expect(decideCoalesce(at(899_999))).toMatchObject({ action: "defer", delaySeconds: 1 });
    expect(decideCoalesce(at(300_000))).toMatchObject({ action: "defer", delaySeconds: 600, storedAgeSeconds: 300 });
    // Rounded up, so the message comes back after the window has passed.
    expect(decideCoalesce(at(300_500))).toMatchObject({ action: "defer", delaySeconds: 600 });
    expect(decideCoalesce(at(0))).toMatchObject({ action: "defer", delaySeconds: 900 });
    // A copy dated in the future (clock skew) is held at SQS's longest delay.
    expect(decideCoalesce(at(-5_000))).toMatchObject({ action: "defer", delaySeconds: MAX_COALESCE_SECONDS });
  });

  it("measures the age from fetchedAt on a copy stored before fetchStartedAt, and fetches a copy with neither", () => {
    const stored = (metadata: Record<string, string>) => ({ ...over(RUN_0), stored: pollerCopy(metadata) });
    expect(decideCoalesce(stored({ listedAt: RUN_0, fetchedAt: "2026-12-10T13:10:54.000Z" }))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
      storedFetchStartMs: null,
      storedAgeSeconds: 292,
      delaySeconds: 608,
    });
    expect(decideCoalesce(stored({}))).toEqual({
      action: "fetch",
      reason: "stored_copy_not_recent",
      notCovered: "not_fetched_after_listing",
      storedFetchStartMs: null,
      storedUpdateMs: ms("2026-12-10T13:14:02Z"),
      storedAnswer: "as_new_as_listing",
      storedListedAtMs: ms(RUN_0),
    });
  });

  it("never covers by a copy stored before fetchStartedAt, whatever listing it keeps: it only defers", () => {
    // An older message's fetch that started at 13:15:00, before RUN_1's listing, kept RUN_2's stored listing (REL-58):
    // its listedAt is later than RUN_1, but what it read was not.
    const stored = (metadata: Record<string, string>) => ({
      ...over(RUN_0),
      stored: pollerCopy({ fetchedAt: "2026-12-10T13:20:54.000Z", ...metadata }),
      nowMs: ms("2026-12-10T13:21:00.000Z"),
    });
    expect(decideCoalesce(stored({ listedAt: RUN_2 }))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
      storedFetchStartMs: null,
      storedListedAtMs: ms(RUN_2),
      delaySeconds: 894,
    });
    expect(decideCoalesce(stored({ listedAt: RUN_2, fetchStartedAt: "2026-12-10T13:15:00.000Z" }))).toMatchObject({
      action: "defer",
      notCovered: "not_fetched_after_listing",
      storedFetchStartMs: ms("2026-12-10T13:15:00.000Z"),
    });
    expect(decideCoalesce(stored({ listedAt: RUN_2, fetchStartedAt: "2026-12-10T13:20:46.000Z" })).action).toBe(
      "covered",
    );
  });

  describe("the list row's fields: a covered listing's own are never dropped", () => {
    // A copy RUN_0's message stored from a fetch after RUN_1's listing (13:25:46, its answer as new as RUN_1's window),
    // keeping `listedAt`'s row (its own, or a later stored one, REL-58); null: no listedAt.
    const keeping = (listedAt: string | null, row: Record<string, string>) => ({
      ...over("2026-12-10T13:25:46.000Z", { nowMs: ms("2026-12-10T13:25:56.000Z") }),
      stored: {
        value: copy({ ...row, ...(listedAt ? { listedAt } : {}), fetchStartedAt: "2026-12-10T13:25:46.000Z" }),
        metadata: { "correlation-id": pollerId(RUN_0) },
      },
    });

    it("an earlier listing's copy with another description does not cover: the listing is fetched, or deferred", () => {
      // RUN_0's message came back with RUN_1's and was fetched first: its row is older than RUN_1's.
      const older = keeping(RUN_0, { description: "Reported by committee." });
      expect(decideCoalesce(older)).toMatchObject({
        action: "defer",
        notCovered: "stored_listing_older",
        changedListingFields: ["description"],
        storedListedAtMs: ms(RUN_0),
        storedAnswer: "as_new_as_listing",
      });
      expect(decideCoalesce({ ...older, deferred: true })).toMatchObject({
        action: "fetch",
        reason: "already_deferred",
        notCovered: "stored_listing_older",
      });
      expect(
        decideCoalesce(keeping(RUN_0, { title: "H.R. 77 (renamed)", pubDate: "2026-12-09T00:00:00.000Z" })),
      ).toMatchObject({ notCovered: "stored_listing_older", changedListingFields: ["title", "pubDate"] });
    });

    it("an earlier listing's copy with the same row covers: a fetch of this listing would store the same fields", () => {
      expect(decideCoalesce({ ...keeping(RUN_0, {}), deferred: true })).toMatchObject({
        action: "covered",
        storedListedAtMs: ms(RUN_0),
      });
      // No listedAt (stored under FETCH_RETRY_BACKOFF off): dated by its correlation id's run start.
      expect(decideCoalesce(keeping(null, { description: "Reported by committee." }))).toMatchObject({
        action: "defer",
        notCovered: "stored_listing_older",
        storedListedAtMs: ms(RUN_0),
      });
      expect(decideCoalesce(keeping(null, {})).action).toBe("covered");
    });

    it("a copy that keeps this listing's row or a later one's covers, whatever its fields", () => {
      // RUN_2's row is newer: a fetch of RUN_1's listing would have kept it (REL-58's keepNewerListing).
      expect(decideCoalesce(keeping(RUN_2, { description: "Received in the Senate." })).action).toBe("covered");
      expect(decideCoalesce(keeping(RUN_1, { description: "Received in the Senate." })).action).toBe("covered");
    });
  });

  it("never defers with a window of 0, and caps a longer window at SQS's 900 s", () => {
    expect(decideCoalesce(over(RUN_0, { windowSeconds: 0 }))).toMatchObject({
      action: "fetch",
      reason: "stored_copy_not_recent",
    });
    const old = over(RUN_0, { windowSeconds: 1800, nowMs: ms(RUN_0) + 1_000_000 });
    expect(decideCoalesce(old)).toMatchObject({ action: "fetch", reason: "stored_copy_not_recent" });
    // A covering copy covers whatever the window.
    expect(decideCoalesce(over("2026-12-10T13:15:30.000Z", { windowSeconds: 0 })).action).toBe("covered");
  });

  it("fetches when there is no stored copy, or it cannot be read", () => {
    expect(decideCoalesce(over(RUN_0, { stored: undefined }))).toEqual({
      action: "fetch",
      reason: "stored_copy_unreadable",
    });
    expect(decideCoalesce(over(RUN_0, { stored: { value: null } }))).toEqual({
      action: "fetch",
      reason: "no_stored_copy",
    });
  });

  it("always fetches a message that is not a plain poller message, even over a covering copy", () => {
    const covering = over("2026-12-10T13:15:30.000Z");
    expect(decideCoalesce(covering).action).toBe("covered");
    for (const [overrides, reason] of [
      [{ messageCorrelationId: undefined }, "not_poller_message"],
      [{ messageCorrelationId: `rel56:${RUN_1}:${GUID}` }, "not_poller_message"],
      [{ bulk: true }, "bulk_message"],
      [{ textRetryAttempt: 2 }, "text_retry_message"],
      [{ olderCopyRecheck: true }, "older_copy_recheck"],
      [{ listedAtMs: null }, "not_poller_message"],
    ] as Array<[Partial<CoalesceInput>, string]>) {
      expect(decideCoalesce({ ...covering, ...overrides })).toEqual({ action: "fetch", reason });
    }
  });
});

// ─── The handler ─────────────────────────────────────────────────────────────

const mockS3Send = jest.fn();
const mockSecretsManagerSend = jest.fn();
const mockCloudWatchSend = jest.fn();
const mockSqsSend = jest.fn();

const PASSAGE = {
  actionCode: "8000",
  actionDate: "2026-12-10",
  text: "On passage Passed by the Yeas and Nays: 220 - 210 (Roll no. 123).",
};

/** The fake congress.gov. Each request moves the clock on a second, as a real fetch takes time. */
const congress = {
  /** The bill answer's update time at a moment (the latest of congress.gov's stamps by then). */
  updateAt: (_now: number): string => "2026-12-10T13:09:00Z",
  actions: [] as unknown[],
  requests: [] as Array<{ path: string; at: number }>,
};

const answerFor = (url: string): { statusCode: number; body: string } => {
  const path = new URL(url).pathname.replace(/^\/v3\/bill\/119\/hr\/77/, "");
  if (path === "") {
    const updateDate = congress.updateAt(Date.now());
    return {
      statusCode: 200,
      body: JSON.stringify({
        bill: {
          number: "77",
          type: "HR",
          congress: 119,
          title: "Detail title",
          updateDate,
          updateDateIncludingText: updateDate,
        },
      }),
    };
  }
  const bodies: Record<string, unknown> = {
    "/actions": { actions: congress.actions },
    "/subjects": { subjects: [] },
    "/titles": { titles: [] },
    "/cosponsors": { cosponsors: [] },
    "/committees": { committees: [] },
    "/relatedbills": { relatedBills: [] },
    "/text": { textVersions: [] },
  };
  return { statusCode: 200, body: JSON.stringify(bodies[path] ?? {}) };
};

interface FakeResponse extends EventEmitter {
  statusCode?: number;
  headers?: Record<string, string>;
}
interface FakeRequest extends EventEmitter {
  setTimeout?: jest.Mock;
  destroy?: jest.Mock;
  end?: jest.Mock;
}

const mockHttpsRequest = jest.fn((url: unknown, _options?: unknown, callback?: (res: FakeResponse) => void) => {
  const target = String(url);
  congress.requests.push({ path: new URL(target).pathname, at: Date.now() });
  const answer = answerFor(target);
  jest.setSystemTime(Date.now() + 1_000);
  const res = new EventEmitter() as FakeResponse;
  res.statusCode = answer.statusCode;
  res.headers = {};
  const req = new EventEmitter() as FakeRequest;
  req.setTimeout = jest.fn(() => req);
  req.destroy = jest.fn((error?: Error) => {
    if (error) req.emit("error", error);
    return req;
  });
  req.end = jest.fn(() => {
    callback?.(res);
    res.emit("data", answer.body);
    res.emit("end");
  });
  return req;
});

jest.mock("@aws-sdk/client-s3", () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  GetObjectCommand: jest.fn().mockImplementation((input) => ({ __cmd: "GetObject", input })),
  PutObjectCommand: jest.fn().mockImplementation((input) => ({ __cmd: "PutObject", input })),
}));
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn(() => ({ send: mockSecretsManagerSend })),
  GetSecretValueCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: jest.fn(() => ({ send: mockCloudWatchSend })),
  PutMetricDataCommand: jest.fn().mockImplementation((input) => ({ input })),
}));
jest.mock("@aws-sdk/client-sqs", () => ({
  SQSClient: jest.fn(() => ({ send: mockSqsSend })),
  SendMessageBatchCommand: jest.fn().mockImplementation((input) => ({ __sqs: "SendMessageBatch", input })),
  ChangeMessageVisibilityCommand: jest
    .fn()
    .mockImplementation((input) => ({ __sqs: "ChangeMessageVisibility", input })),
}));
jest.mock("https", () => ({
  request: (...args: Parameters<typeof mockHttpsRequest>) => mockHttpsRequest(...args),
}));

type Handler = (
  event: SQSEvent,
  context?: { awsRequestId?: string; getRemainingTimeInMillis?: () => number },
) => Promise<SQSBatchResponse>;

const originalEnv = { ...process.env };
let fake: FakeVersionedS3;
let restoreEnv: (() => void) | undefined;
/** When each SendMessageBatch was made (the fake clock), in the order of mockSqsSend's calls. */
let sqsSendTimes: number[] = [];

/** The handler with production's settings and FETCH_COALESCE_MODE = mode (unset when undefined). */
const loadHandler = (mode: string | undefined, env: Record<string, string | undefined> = {}): Handler => {
  restoreEnv?.();
  restoreEnv = applyTestEnv(
    {
      BUCKET_NAME: "test-raw-bills-bucket",
      SECRET_NAME: "CongressAPIKey",
      QUEUE_URL: DIFFER_QUEUE,
      VOTE_ENRICHMENT_QUEUE_URL: ENRICHMENT_QUEUE,
      TEXT_RETRY_QUEUE_URL: UPDATED_QUEUE,
      QUEUE_BATCH_SIZE: "10",
      CONGRESS_API_CALL_DELAY_MS: "0",
      CONGRESS_API_BASE_DELAY_MS: "0",
      CONGRESS_API_MAX_DELAY_MS: "0",
      MEMBER_VOTE_CARRY_MODE: "on",
      REFETCH_UNCHANGED_MODE: "watch",
      OLDER_COPY_RECHECK: "on",
      FETCH_RETRY_BACKOFF: "on",
      FETCH_RETRY_LADDER_SECONDS: "180,300,600,1200,1800,3600,3600,3600,3600,3600",
      FETCH_RETRY_OTHER_SECONDS: "60",
      FETCH_RETRY_NOT_FOUND_RECEIVES: "4",
      FETCH_RETRY_MAX_RECEIVES: "11",
      BILL_XML_REFUSED_HOST_COOLDOWN_MS: "0",
      FETCH_COALESCE_MODE: mode,
      FETCH_COALESCE_SECONDS: "900",
      ...env,
    },
    { replace: true, base: originalEnv },
  );
  jest.resetModules();
  return require("../handlers/fetchRawBill").handler as Handler;
};

const freshBucket = (): void => {
  fake = new FakeVersionedS3("2026-12-10T13:00:00.000Z");
  mockS3Send.mockImplementation((cmd) => fake.send(cmd));
};

beforeEach(() => {
  mockS3Send.mockReset();
  mockSecretsManagerSend.mockReset();
  mockCloudWatchSend.mockReset();
  mockSqsSend.mockReset();
  mockHttpsRequest.mockClear();
  Object.assign(congress, { updateAt: () => "2026-12-10T13:09:00Z", actions: [], requests: [] });
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
  jest.spyOn(Math, "random").mockReturnValue(0);
  // Only the clock is fake: every timer runs as usual.
  jest.useFakeTimers({
    now: new Date("2026-12-10T13:00:00.000Z"),
    doNotFake: [
      "nextTick",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "queueMicrotask",
    ],
  });
  freshBucket();
  mockSecretsManagerSend.mockResolvedValue({ SecretString: JSON.stringify({ congressApiKey: "test-api-key-123" }) });
  mockCloudWatchSend.mockResolvedValue({});
  sqsSendTimes = [];
  mockSqsSend.mockImplementation(async () => {
    sqsSendTimes.push(Date.now());
    return {};
  });
});

afterEach(() => {
  restoreEnv?.();
  restoreEnv = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env = originalEnv as NodeJS.ProcessEnv;
});

const BODY = {
  guid: GUID,
  title: "H.R. 77: Message title",
  description: "Message action",
  pubDate: "2026-12-10T00:00:00.000Z",
  congress: "119",
  billType: "hr",
  billNumber: "77",
};

/** The poller's message for the run that started at `runStart`: its window started 7 minutes before. */
const listingBody = (runStart: string): Record<string, unknown> => ({
  ...BODY,
  listedFrom: iso(Math.floor(ms(runStart) / 1000) * 1000 - 420_000),
});

const record = (body: Record<string, unknown>, correlationId: string | null, messageId = "msg-0"): SQSRecord =>
  ({
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body: JSON.stringify(body),
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: String(Date.now()),
      SenderId: "poller",
      ApproximateFirstReceiveTimestamp: String(Date.now()),
    },
    messageAttributes: correlationId ? { correlationId: { stringValue: correlationId, dataType: "String" } } : {},
    md5OfBody: "md5",
    eventSource: "aws:sqs",
    eventSourceARN: QUEUE_ARN,
    awsRegion: "us-east-1",
  }) as SQSRecord;

/** Runs one message at `at` on the fake clock. */
const runAt = (
  handler: Handler,
  at: string,
  body: Record<string, unknown>,
  correlationId: string | null,
): Promise<SQSBatchResponse> => {
  jest.setSystemTime(new Date(at));
  return handler({ Records: [record(body, correlationId)] });
};

/** The poller's listing of RUN `runStart`, received at `at`. */
const listing = (handler: Handler, runStart: string, at: string, fields: Record<string, unknown> = {}) =>
  runAt(handler, at, { ...listingBody(runStart), ...fields }, pollerId(runStart));

interface SentEntry {
  Id: string;
  MessageBody: string;
  DelaySeconds?: number;
  MessageAttributes?: { correlationId?: { StringValue?: string } };
}
const sentTo = (queueUrl: string): SentEntry[] =>
  mockSqsSend.mock.calls
    .filter(([cmd]) => cmd?.__sqs === "SendMessageBatch" && cmd.input.QueueUrl === queueUrl)
    .flatMap(([cmd]) => cmd.input.Entries as SentEntry[]);
const sentBack = () => sentTo(UPDATED_QUEUE).filter((entry) => entry.Id.startsWith("coalesced-"));

const metricValues = (name: string): number[] =>
  mockCloudWatchSend.mock.calls.flatMap(([cmd]) =>
    (cmd?.input?.MetricData ?? [])
      .filter(
        (datum: { MetricName?: string; Dimensions?: unknown[] }) => datum.MetricName === name && !datum.Dimensions,
      )
      .map((datum: { Value?: number }) => datum.Value),
  );
/** The dimensions of each dimensioned datum of a metric (each one counts 1). */
const metricDimensions = (name: string): Array<Record<string, string>> =>
  mockCloudWatchSend.mock.calls.flatMap(([cmd]) =>
    (cmd?.input?.MetricData ?? [])
      .filter((datum: { MetricName?: string; Dimensions?: unknown[] }) => datum.MetricName === name && datum.Dimensions)
      .map((datum: { Dimensions: Array<{ Name: string; Value: string }> }) =>
        Object.fromEntries(datum.Dimensions.map((dimension) => [dimension.Name, dimension.Value])),
      ),
  );
const allLines = (): LogLine[] => [...logLines(console.log), ...logLines(console.warn), ...logLines(console.error)];
const linesWith = (message: string): LogLine[] => allLines().filter((line) => line.message === message);
const coalesceLines = (): LogLine[] => allLines().filter((line) => line.event === "listing_coalesce");
const processedLine = (): LogLine | undefined => linesWith("Successfully processed bill").at(-1);
const completedLine = (): LogLine | undefined =>
  allLines().find((line) => typeof line.message === "string" && line.message.startsWith("Completed processing"));
const storedDoc = () => fake.json<{ metadata: Record<string, string> }>(RAW_KEY);
const versions = () => fake.contentVersions(RAW_KEY).length;
const getObjects = () => fake.commands("GetObject").length;

/** Clears what one invocation left in the mocks, so the next one is read alone. */
const nextInvocation = () => {
  mockSqsSend.mockClear();
  mockCloudWatchSend.mockClear();
  congress.requests = [];
  (console.log as jest.Mock).mockClear();
  (console.warn as jest.Mock).mockClear();
  (console.error as jest.Mock).mockClear();
};

const COVERED = "Listing is covered by a later fetch of the bill; not fetched";
const DEFERRED = "The bill was fetched recently; the listing is sent back to be covered or fetched later";
const WOULD_COVER = "Listing is covered by a later fetch of the bill; it would not be fetched (watch)";
const WOULD_DEFER = "The bill was fetched recently; the listing would be sent back (watch)";

describe("every copy records when its fetch started (metadata.fetchStartedAt)", () => {
  it.each([undefined, "watch", "on"])(
    "under %p: before the first congress.gov request, not after the last",
    async (mode) => {
      const handler = loadHandler(mode);

      expect((await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z")).batchItemFailures).toEqual([]);

      expect(congress.requests[0]).toEqual({ path: "/v3/bill/119/hr/77", at: ms("2026-12-10T13:10:46.000Z") });
      expect(congress.requests).toHaveLength(8);
      expect(storedDoc()?.metadata).toMatchObject({
        fetchStartedAt: "2026-12-10T13:10:46.000Z",
        fetchedAt: "2026-12-10T13:10:54.000Z",
        listedAt: RUN_0,
      });
    },
  );
});

describe('FETCH_COALESCE_MODE "on"', () => {
  it("sends a repeat listing of a bill fetched 5 minutes ago back once: no call, no write, no BillDiffer send", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();

    const result = await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(result.batchItemFailures).toEqual([]);
    expect(congress.requests).toEqual([]);
    expect(versions()).toBe(1);
    expect(sentTo(DIFFER_QUEUE)).toEqual([]);
    expect(sentTo(ENRICHMENT_QUEUE)).toEqual([]);
    const [back] = sentBack();
    expect(sentTo(UPDATED_QUEUE)).toHaveLength(1);
    // Until 15 minutes after the stored copy's fetch started (13:10:46).
    expect(back.DelaySeconds).toBe(600);
    expect(back.MessageAttributes?.correlationId?.StringValue).toBe(pollerId(RUN_1));
    expect(JSON.parse(back.MessageBody)).toEqual({ ...listingBody(RUN_1), coalesced: { attempt: 1 } });
    expect(metricValues("RawBillListingDeferred")).toEqual([1]);
    expect(metricDimensions("RawBillListingDeferred")).toEqual([{ StoredAnswer: "as_new_as_listing" }]);
    expect(metricValues("CongressApiCallsCore")).toEqual([]);
    expect(linesWith(DEFERRED)).toEqual([
      expect.objectContaining({
        event: "listing_coalesce",
        fetchCoalesceMode: "on",
        decision: "defer",
        reason: "recent_copy",
        notCovered: "not_fetched_after_listing",
        listedAt: RUN_1,
        windowFrom: WINDOW_1,
        windowFromSource: "message",
        storedFetchStartedAt: "2026-12-10T13:10:46.000Z",
        storedUpdatedAt: "2026-12-10T13:09:00.000Z",
        storedAnswer: "as_new_as_listing",
        storedListedAt: RUN_0,
        storedAgeSeconds: 300,
        delaySeconds: 600,
        storedCorrelationId: pollerId(RUN_0),
        storedVersionId: expect.any(String),
      }),
    ]);
    expect(linesWith("Fetching comprehensive bill data")).toEqual([]);
    expect(completedLine()).toMatchObject({ succeeded: 1, deferred: 1, unchanged: 0, coreCallsUsed: 0 });
  });

  it("covers a listing whose stored copy was fetched after it: no call, no write, no BillDiffer send", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");
    const deferred = sentBack()[0];
    // The next run's listing is fetched 15 minutes after the first fetch (age 900 s: not deferred).
    nextInvocation();
    await listing(handler, RUN_2, "2026-12-10T13:25:46.000Z");
    expect(congress.requests).toHaveLength(8);
    expect(processedLine()).toMatchObject({ listingCoalesce: "stored_copy_not_recent" });
    const before = versions();
    nextInvocation();

    // RUN_1's message comes back at 13:25:46 + 1 s: the copy RUN_2's fetch stored started after RUN_1's listing.
    const result = await runAt(handler, "2026-12-10T13:25:56.000Z", JSON.parse(deferred.MessageBody), pollerId(RUN_1));

    expect(result.batchItemFailures).toEqual([]);
    expect(congress.requests).toEqual([]);
    expect(versions()).toBe(before);
    expect(mockSqsSend).not.toHaveBeenCalled();
    expect(metricValues("RawBillListingCovered")).toEqual([1]);
    expect(linesWith(COVERED)).toEqual([
      expect.objectContaining({
        decision: "covered",
        reason: "covered",
        listedAt: RUN_1,
        storedFetchStartedAt: "2026-12-10T13:25:46.000Z",
        storedCorrelationId: pollerId(RUN_2),
        coalescedAttempt: 1,
      }),
    ]);
    expect(completedLine()).toMatchObject({ succeeded: 1, covered: 1, coreCallsUsed: 0 });
  });

  it("still queues vote enrichment when the covering copy needs it, as an unchanged refetch does", async () => {
    const handler = loadHandler("on");
    congress.actions = [PASSAGE];
    // RUN_2's listing is fetched first; RUN_1's arrives after it (a slow invocation, or a redrive).
    await listing(handler, RUN_2, "2026-12-10T13:20:46.000Z");
    expect(sentTo(ENRICHMENT_QUEUE)).toHaveLength(1);
    nextInvocation();

    await listing(handler, RUN_1, "2026-12-10T13:21:30.000Z");

    expect(congress.requests).toEqual([]);
    expect(sentTo(DIFFER_QUEUE)).toEqual([]);
    const [enrichment] = sentTo(ENRICHMENT_QUEUE);
    expect(sentTo(ENRICHMENT_QUEUE)).toHaveLength(1);
    expect(JSON.parse(enrichment.MessageBody)).toEqual({ guid: GUID });
    expect(enrichment.MessageAttributes?.correlationId?.StringValue).toBe(pollerId(RUN_1));
    expect(metricValues("RawBillListingCovered")).toEqual([1]);
  });

  it("fetches a deferred listing that comes back uncovered, and never sends it back twice", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");
    const deferred = sentBack()[0];
    nextInvocation();

    // Back early (a redelivery): the copy is still 13:10:46's, 554 s old.
    const result = await runAt(handler, "2026-12-10T13:20:00.000Z", JSON.parse(deferred.MessageBody), pollerId(RUN_1));

    expect(result.batchItemFailures).toEqual([]);
    expect(congress.requests).toHaveLength(8);
    expect(sentBack()).toEqual([]);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(storedDoc()?.metadata).toMatchObject({ fetchStartedAt: "2026-12-10T13:20:00.000Z", listedAt: RUN_1 });
    expect(processedLine()).toMatchObject({ listingCoalesce: "already_deferred" });
    expect(metricValues("RawBillListingDeferred")).toEqual([]);
    expect(coalesceLines()).toEqual([]);
  });

  describe("two listings sent back from the same fetch come back together, in either order", () => {
    // RUN_1 and RUN_2 both follow the 13:10:46 fetch, so both come back at 13:25:46 (600 s and 300 s); a standard
    // queue hands them over in any order. congress.gov's answer moved at 13:19, so a fetch after it covers either
    // listing's window: only the list row's fields can tell them apart.
    const ROW_1 = { description: "Reported by the Committee on Rules." };
    const ROW_2 = { description: "Passed the House by recorded vote." };

    const comeBack = async (first: "RUN_1" | "RUN_2", row1: Record<string, string>, row2: Record<string, string>) => {
      const handler = loadHandler("on");
      congress.updateAt = (now) =>
        now >= ms("2026-12-10T13:19:00Z") ? "2026-12-10T13:19:00Z" : "2026-12-10T13:09:00Z";
      await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
      await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z", row1);
      await listing(handler, RUN_2, "2026-12-10T13:20:46.000Z", row2);
      const back = sentBack();
      expect(back.map((entry) => entry.DelaySeconds)).toEqual([600, 300]);
      nextInvocation();
      const [one, two] = first === "RUN_1" ? back : [back[1], back[0]];
      for (const entry of [one, two]) {
        jest.setSystemTime(Math.max(Date.now(), ms("2026-12-10T13:25:46.000Z")));
        const correlationId = entry.MessageAttributes?.correlationId?.StringValue ?? null;
        expect(
          (await handler({ Records: [record(JSON.parse(entry.MessageBody), correlationId)] })).batchItemFailures,
        ).toEqual([]);
      }
      return {
        fetches: congress.requests.filter((request) => request.path === "/v3/bill/119/hr/77").length,
        stored: storedDoc()?.metadata,
      };
    };

    it("RUN_1 first: its fetch does not cover RUN_2, whose newer description is stored", async () => {
      const { fetches, stored } = await comeBack("RUN_1", ROW_1, ROW_2);

      expect(fetches).toBe(2);
      expect(stored).toMatchObject({ description: ROW_2.description, listedAt: RUN_2 });
      expect(metricValues("RawBillListingCovered")).toEqual([]);
      expect(linesWith("Successfully processed bill").map((line) => line.listingNotCovered)).toEqual([
        "not_fetched_after_listing",
        "stored_listing_older",
      ]);
      expect(sentTo(DIFFER_QUEUE)).toHaveLength(2);
    });

    it("RUN_2 first: RUN_1 is covered by it, and RUN_2's description stays", async () => {
      const { fetches, stored } = await comeBack("RUN_2", ROW_1, ROW_2);

      expect(fetches).toBe(1);
      expect(stored).toMatchObject({ description: ROW_2.description, listedAt: RUN_2 });
      expect(linesWith(COVERED)).toEqual([
        expect.objectContaining({ listedAt: RUN_1, storedListedAt: RUN_2, storedCorrelationId: pollerId(RUN_2) }),
      ]);
    });

    it("RUN_1 first with the same row as RUN_2 (an overlap repeat): RUN_2 is still covered", async () => {
      const { fetches, stored } = await comeBack("RUN_1", ROW_2, ROW_2);

      expect(fetches).toBe(1);
      expect(stored).toMatchObject({ description: ROW_2.description, listedAt: RUN_1 });
      expect(linesWith(COVERED)).toEqual([
        expect.objectContaining({ listedAt: RUN_2, storedListedAt: RUN_1, storedCorrelationId: pollerId(RUN_1) }),
      ]);
    });
  });

  it("fetches again over a copy this same message stored (a retry after a failed send)", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();

    await listing(handler, RUN_0, "2026-12-10T13:11:46.000Z");

    expect(congress.requests).toHaveLength(8);
    expect(versions()).toBe(2);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(processedLine()).toMatchObject({ listingCoalesce: "stored_by_this_message" });
  });

  it("never lets a bulk copy cover or defer a poller listing (the covering invariant)", async () => {
    const handler = loadHandler("on");
    // The REL-56 backfill's message, fetched after RUN_1's listing.
    await runAt(handler, "2026-12-10T13:15:30.000Z", { ...BODY, noTextRetry: true }, `rel56:${RUN_1}:${GUID}`);
    expect(storedDoc()?.metadata.fetchStartedAt).toBe("2026-12-10T13:15:30.000Z");
    nextInvocation();

    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(congress.requests).toHaveLength(8);
    expect(sentBack()).toEqual([]);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(processedLine()).toMatchObject({ listingCoalesce: "stored_by_bulk_refetch" });
  });

  it("reads nothing more for a text retry, a bulk message or a message without the poller's id: fetched as before", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    for (const [body, id, reason] of [
      [{ ...listingBody(RUN_1), textRetryAttempt: 1 }, pollerId(RUN_1), "text_retry_message"],
      [{ ...BODY, bulk: true }, null, "not_poller_message"],
      [{ ...listingBody(RUN_1), bulk: true }, pollerId(RUN_1), "bulk_message"],
      [BODY, null, "not_poller_message"],
    ] as Array<[Record<string, unknown>, string | null, string]>) {
      nextInvocation();
      const reads = getObjects();
      await runAt(handler, "2026-12-10T13:12:00.000Z", body, id);
      expect(congress.requests).toHaveLength(8);
      expect(sentBack()).toEqual([]);
      // Only the member vote carry's read.
      expect(getObjects() - reads).toBe(1);
      expect(processedLine()).toMatchObject({ listingCoalesce: reason });
      expect(coalesceLines()).toEqual([]);
    }
  });

  it("fetches when the stored copy cannot be read for the decision", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();
    mockS3Send.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("Slow Down"), { name: "SlowDown" })),
    );

    const result = await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(result.batchItemFailures).toEqual([]);
    expect(congress.requests).toHaveLength(8);
    expect(sentBack()).toEqual([]);
    expect(linesWith("Could not read the stored raw bill to coalesce the listing; fetching the bill")).toHaveLength(1);
    expect(processedLine()).toMatchObject({ listingCoalesce: "stored_copy_unreadable" });
  });

  it("fails the record when the listing cannot be sent back, so SQS retries it", async () => {
    const handler = loadHandler("on");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();
    mockSqsSend.mockImplementation(async (cmd) =>
      cmd?.input?.QueueUrl === UPDATED_QUEUE ? { Failed: [{ Id: "coalesced-1", Message: "throttled" }] } : {},
    );

    const result = await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "msg-0" }]);
    expect(congress.requests).toEqual([]);
    expect(versions()).toBe(1);
  });
});

describe('FETCH_COALESCE_MODE "watch" (as shipped)', () => {
  it("logs and counts what on would do, then fetches, stores and sends every message as before", async () => {
    const handler = loadHandler("watch");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    expect(processedLine()).toMatchObject({ listingCoalesce: "no_stored_copy" });
    nextInvocation();

    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(congress.requests).toHaveLength(8);
    expect(versions()).toBe(2);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(sentTo(UPDATED_QUEUE)).toEqual([]);
    expect(metricValues("RawBillListingWouldDefer")).toEqual([1]);
    expect(metricDimensions("RawBillListingWouldDefer")).toEqual([{ StoredAnswer: "as_new_as_listing" }]);
    expect(metricValues("RawBillListingDeferred")).toEqual([]);
    expect(linesWith(WOULD_DEFER)).toEqual([
      expect.objectContaining({ fetchCoalesceMode: "watch", decision: "defer", delaySeconds: 600, listedAt: RUN_1 }),
    ]);
    expect(processedLine()).toMatchObject({ listingCoalesce: "recent_copy", rawBillStored: true });

    // RUN_0's listing again, after RUN_1's fetch (13:15:46) stored a copy fetched after it.
    nextInvocation();
    await runAt(handler, "2026-12-10T13:16:30.000Z", listingBody(RUN_0), pollerId(RUN_0));

    expect(congress.requests).toHaveLength(8);
    expect(versions()).toBe(3);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(metricValues("RawBillListingWouldCover")).toEqual([1]);
    expect(metricDimensions("RawBillListingWouldCover")).toEqual([{ StoredAnswer: "as_new_as_listing" }]);
    expect(metricValues("RawBillListingCovered")).toEqual([]);
    expect(linesWith(WOULD_COVER)).toEqual([
      expect.objectContaining({
        decision: "covered",
        listedAt: RUN_0,
        storedFetchStartedAt: "2026-12-10T13:15:46.000Z",
        storedCorrelationId: pollerId(RUN_1),
      }),
    ]);
    expect(processedLine()).toMatchObject({ listingCoalesce: "covered" });
  });

  it("counts a would-be deferral whose stored answer is older than the listing apart (StoredAnswer)", async () => {
    const handler = loadHandler("watch");
    // congress.gov's answer moves about once an hour on a re-stamped bill: 13:06:24 is before RUN_1's window (13:08:16).
    congress.updateAt = () => "2026-12-10T13:06:24Z";
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();

    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z");

    expect(congress.requests).toHaveLength(8);
    expect(metricValues("RawBillListingWouldDefer")).toEqual([1]);
    expect(metricDimensions("RawBillListingWouldDefer")).toEqual([{ StoredAnswer: "older_than_listing" }]);
    expect(linesWith(WOULD_DEFER)).toEqual([
      expect.objectContaining({ storedAnswer: "older_than_listing", storedUpdatedAt: "2026-12-10T13:06:24.000Z" }),
    ]);
    expect(processedLine()).toMatchObject({
      listingCoalesce: "recent_copy",
      listingNotCovered: "not_fetched_after_listing",
      listingStoredAnswer: "older_than_listing",
    });
  });

  it("fetches a message sent back under on (after a rollback to watch)", async () => {
    const handler = loadHandler("watch");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();

    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z", { coalesced: { attempt: 1 } });

    expect(congress.requests).toHaveLength(8);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(processedLine()).toMatchObject({ listingCoalesce: "already_deferred" });
    expect(coalesceLines()).toEqual([]);
  });

  it("changes nothing but one read, its lines and its metrics: the same calls, sends and copies as off", async () => {
    /** One morning of a hot bill: four listings, one of them delivered after a later one. */
    const morning = async (mode: string | undefined) => {
      freshBucket();
      mockSqsSend.mockClear();
      congress.requests = [];
      congress.actions = [PASSAGE];
      const handler = loadHandler(mode);
      const results = [
        await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z"),
        await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z"),
        await listing(handler, RUN_2, "2026-12-10T13:20:46.000Z"),
        await runAt(handler, "2026-12-10T13:21:30.000Z", listingBody(RUN_1), pollerId(RUN_1)),
        await runAt(
          handler,
          "2026-12-10T13:22:00.000Z",
          { ...listingBody(RUN_1), coalesced: { attempt: 1 } },
          pollerId(RUN_1),
        ),
      ];
      return {
        results,
        requests: [...congress.requests],
        sends: mockSqsSend.mock.calls.map(([cmd]) => cmd.input),
        copies: fake.contentVersions(RAW_KEY).map((version) => ({ body: version.body, metadata: version.metadata })),
        reads: getObjects(),
      };
    };

    const off = await morning(undefined);
    const watch = await morning("watch");

    expect(watch.results).toEqual(off.results);
    expect(watch.requests).toEqual(off.requests);
    expect(watch.sends).toEqual(off.sends);
    expect(watch.copies).toEqual(off.copies);
    expect(off.copies).toHaveLength(5);
    // One more read for each of the five plain poller messages.
    expect(watch.reads - off.reads).toBe(5);
  });
});

describe('FETCH_COALESCE_MODE "off" (the code default)', () => {
  it("reads and decides nothing, and fetches a message sent back under on like any other", async () => {
    const handler = loadHandler("off");
    await listing(handler, RUN_0, "2026-12-10T13:10:46.000Z");
    nextInvocation();
    const reads = getObjects();

    await listing(handler, RUN_1, "2026-12-10T13:15:46.000Z", { coalesced: { attempt: 1 } });

    expect(congress.requests).toHaveLength(8);
    expect(sentTo(DIFFER_QUEUE)).toHaveLength(1);
    expect(getObjects() - reads).toBe(1);
    expect(processedLine()).not.toHaveProperty("listingCoalesce");
    expect(coalesceLines()).toEqual([]);
    expect(
      mockCloudWatchSend.mock.calls.flatMap(([cmd]) =>
        (cmd?.input?.MetricData ?? []).map((datum: { MetricName?: string }) => datum.MetricName),
      ),
    ).not.toContainEqual(expect.stringMatching(/^RawBillListing/));
  });
});

// ─── A hot bill on a fake clock ──────────────────────────────────────────────

describe('a hot bill listed every 5 or 10 minutes for 3 hours, under "on" (fake clock)', () => {
  interface Queued {
    at: number;
    body: Record<string, unknown>;
    correlationId: string;
    seq: number;
  }

  /** congress.gov's bill answer over the replay: its update time at a moment, given the listing runs. */
  type AnswerModel = (listings: number[]) => (now: number) => string;

  /** The answer moves a minute before each listing run: the best case, every later fetch covers. */
  const everyStamp: AnswerModel = (listings) => (now) =>
    iso(Math.max(...listings.map((at) => at - 60_000).filter((stamp) => stamp <= now)));

  /**
   * As observed: the answer moves about once an hour while the bill is listed every 5 to 10 minutes (hres1692 on
   * 2026-12-10: 13:08:21, 14:06:24, 15:06:26; the 16:06 stamp is assumed), so most listings' windows start after it.
   */
  const HOURLY_STAMPS = [
    "2026-12-10T13:08:21Z",
    "2026-12-10T14:06:24Z",
    "2026-12-10T15:06:26Z",
    "2026-12-10T16:06:26Z",
  ];
  const hourly: AnswerModel = () => (now) =>
    HOURLY_STAMPS.filter((stamp) => ms(stamp) <= now).at(-1) ?? HOURLY_STAMPS[0];

  /**
   * Replays the poller's listings of one bill and every message FetchRawBill sends back to UpdatedBillsQueue (listings
   * sent back, and older-copy re-checks), one message at a time in the order they become visible: a listing 30 s after
   * its run (as the investigation's replay), a delayed message once its delay is over. Returns the listings, the full
   * fetches (when each stored copy's fetch started: every fetch is stored under REFETCH_UNCHANGED_MODE watch), the
   * covered and deferred lines and the "Successfully processed bill" lines.
   */
  const replay = async (gapsMinutes: number[], answer: AnswerModel) => {
    const handler = loadHandler("on");
    const start = ms(RUN_0);
    const end = start + 3 * 3600_000;
    const listings: number[] = [];
    for (let at = start, index = 0; at <= end; at += gapsMinutes[index % gapsMinutes.length] * 60_000, index += 1) {
      listings.push(at);
    }
    congress.updateAt = answer(listings);

    let seq = 0;
    const queue: Queued[] = listings.map((at) => ({
      at: at + 30_000,
      body: listingBody(iso(at)),
      correlationId: pollerId(iso(at)),
      seq: seq++,
    }));
    const failures: unknown[] = [];
    let invocations = 0;
    while (queue.length > 0) {
      queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = queue.shift()!;
      expect((invocations += 1)).toBeLessThan(400);
      jest.setSystemTime(Math.max(next.at, Date.now()));
      const sendsBefore = mockSqsSend.mock.calls.length;
      const result = await handler({ Records: [record(next.body, next.correlationId, `msg-${next.seq}`)] });
      failures.push(...result.batchItemFailures);
      mockSqsSend.mock.calls.slice(sendsBefore).forEach(([cmd], offset) => {
        if (cmd?.__sqs !== "SendMessageBatch" || cmd.input.QueueUrl !== UPDATED_QUEUE) return;
        const sentAt = sqsSendTimes[sendsBefore + offset];
        for (const entry of cmd.input.Entries as SentEntry[]) {
          queue.push({
            at: sentAt + (entry.DelaySeconds ?? 0) * 1000,
            body: JSON.parse(entry.MessageBody),
            correlationId: entry.MessageAttributes?.correlationId?.StringValue ?? "",
            seq: seq++,
          });
        }
      });
    }
    const fetches = fake
      .contentVersions(RAW_KEY)
      .map((version) =>
        ms((JSON.parse(version.body) as { metadata: { fetchStartedAt: string } }).metadata.fetchStartedAt),
      )
      .sort((a, b) => a - b);
    return {
      listings,
      fetches,
      failures,
      covered: linesWith(COVERED),
      deferred: linesWith(DEFERRED),
      processed: linesWith("Successfully processed bill"),
    };
  };

  /** What holds whatever congress.gov's answer does: no listing is lost, and each ends once. */
  const expectNothingLost = (outcome: Awaited<ReturnType<typeof replay>>) => {
    const { listings, fetches, failures, covered, processed } = outcome;
    expect(failures).toEqual([]);
    // Every listing ends in a fetch that started after it, within 15 minutes and 30 s (its delay, at most).
    for (const listedAt of listings) {
      expect(fetches.some((startedAt) => startedAt > listedAt && startedAt <= listedAt + 930_000)).toBe(true);
    }
    // Each covered listing names a copy whose fetch started after it and whose answer was as new as its window.
    for (const line of covered) {
      expect(ms(String(line.storedFetchStartedAt))).toBeGreaterThan(ms(String(line.listedAt)));
      expect(line.storedAnswer).toBe("as_new_as_listing");
    }
    // Each listing ended once: fetched, or covered (some after being sent back once).
    expect(processed.length + covered.length).toBe(listings.length);
  };

  it.each([
    ["every 5 minutes", [5]],
    ["every 10 minutes", [10]],
    ["5 and 10 minutes apart in turn, as hres1692 on 2026-12-10", [5, 10]],
  ])(
    "%s, the answer moving before every listing (the best case): fetches are 15 minutes apart",
    async (_name, gaps) => {
      const outcome = await replay(gaps, everyStamp);
      const { listings, fetches, deferred } = outcome;

      expectNothingLost(outcome);
      // At most one fetch per 15 minutes.
      fetches.slice(1).forEach((startedAt, index) => {
        expect(startedAt - fetches[index]).toBeGreaterThanOrEqual(900_000);
      });
      expect(fetches.length).toBeLessThanOrEqual(13);
      expect(fetches.length).toBeLessThan(listings.length);
      expect(deferred.length).toBeLessThanOrEqual(listings.length);
    },
  );

  // The saving "on" gives when the answer moves hourly, as observed. A listing whose stored answer is older than its
  // window cannot be covered; sent back, it mostly meets an answer still older and is fetched in full, later.
  it.each([
    // 37 listings: 30 full fetches (today 37), and 35 listings delayed. Of the 34 deferred over an older answer, 28
    // came back to a full fetch.
    [
      "every 5 minutes",
      [5],
      { listings: 37, fetches: 30, covered: 7, deferred: 35, deferredOlder: 34, deferredOlderFetched: 28 },
    ],
    [
      "every 10 minutes",
      [10],
      { listings: 19, fetches: 16, covered: 3, deferred: 17, deferredOlder: 17, deferredOlderFetched: 14 },
    ],
    [
      "5 and 10 minutes apart in turn",
      [5, 10],
      { listings: 25, fetches: 21, covered: 4, deferred: 22, deferredOlder: 21, deferredOlderFetched: 18 },
    ],
  ])(
    "%s, the answer moving hourly (as observed): most deferred listings come back to a full fetch",
    async (_name, gaps, expected) => {
      const outcome = await replay(gaps, hourly);
      const { listings, fetches, covered, deferred, processed } = outcome;

      expectNothingLost(outcome);
      // Each line carries its message's correlation id: one per listing.
      const fetchedBack = new Set(
        processed.filter((line) => line.listingCoalesce === "already_deferred").map((line) => line.correlationId),
      );
      const deferredOlder = deferred.filter((line) => line.storedAnswer === "older_than_listing");
      expect({
        listings: listings.length,
        fetches: fetches.length,
        covered: covered.length,
        deferred: deferred.length,
        deferredOlder: deferredOlder.length,
        deferredOlderFetched: deferredOlder.filter((line) => fetchedBack.has(line.correlationId)).length,
      }).toEqual(expected);
    },
  );
});
