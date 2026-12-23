// BillStorage with a time limit, as CreateBillsManifest makes it, and a real S3 client: a read that stalls, or whose
// connection is lost, fails instead of waiting for the function's own end.
import type { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { S3Client } from "@aws-sdk/client-s3";
import { BillStorage } from "../adapters/billStorage";
import { createBoundedReadS3Client, isCutOffRead } from "../adapters/boundedS3Read";
import { LocalS3 } from "./localS3";

const KEY = "processed-bills/BILLS-119hr2207.json";
const BODY = JSON.stringify({ guid: "BILLS-119hr2207" });
const LISTING = `<?xml version="1.0"?><ListVersionsResult><Version><Key>${KEY}</Key><VersionId>v1</VersionId></Version></ListVersionsResult>`;

/** A read that should fail sooner has this long, so one that waits for its limit shows. */
const LONG_LIMIT_MS = 2_000;
const SHORT_LIMIT_MS = 200;
const STILL_WAITING = "still waiting";

type Read = (storage: BillStorage) => Promise<unknown>;

const reads: Array<[string, Read, string, unknown]> = [
  [
    "getJsonObject",
    (storage) => storage.getJsonObject(KEY),
    BODY,
    expect.objectContaining({ value: JSON.parse(BODY) }),
  ],
  [
    "getJsonObjectWithVersionId",
    (storage) => storage.getJsonObjectWithVersionId(KEY, "v1"),
    BODY,
    expect.objectContaining({ value: JSON.parse(BODY) }),
  ],
  [
    "listObjectVersionsForKey",
    (storage) => storage.listObjectVersionsForKey(KEY),
    LISTING,
    [expect.objectContaining({ key: KEY, versionId: "v1" })],
  ],
];

describe.each(reads)("BillStorage.%s with a time limit", (_name, read, body, whole) => {
  const server = new LocalS3();
  let s3: S3Client;

  /** What the read gives, or the error it throws, or STILL_WAITING when it outlives its limit. */
  const outcome = (limitMs: number): Promise<unknown> =>
    Promise.race([
      read(new BillStorage(s3, "test-bucket", limitMs)).catch((error: unknown) => error),
      delay(limitMs + 1_000, STILL_WAITING, { ref: false }),
    ]);
  const sendStart = (response: ServerResponse): void => {
    LocalS3.writeHead(response, body);
    response.write(body.slice(0, 10));
  };

  beforeAll(server.start);
  afterAll(server.stop);

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    // One attempt, so that a listing whose connection is lost fails at once instead of after the SDK's retries.
    s3 = createBoundedReadS3Client({ ...server.clientConfig(), maxAttempts: 1 });
  });

  afterEach(async () => {
    s3.destroy();
    await server.closeConnections();
    jest.restoreAllMocks();
  });

  it("reads a whole answer", async () => {
    server.answer = (response) => {
      LocalS3.writeHead(response, body);
      response.end(body);
    };

    expect(await outcome(LONG_LIMIT_MS)).toEqual(whole);
  });

  it("gives up on an answer that stalls at the limit, and closes the connection", async () => {
    server.answer = sendStart;

    const error = await outcome(SHORT_LIMIT_MS);

    expect(error).toMatchObject({ name: "TimeoutError", message: `${KEY} was not read within ${SHORT_LIMIT_MS} ms` });
    expect(isCutOffRead(error)).toBe(true);
    expect(await server.openConnections()).toBe(0);
  });

  // The SDK's reader of a listing does not notice a lost connection, so only the limit ends that read.
  const [lostLimitMs, lostError] =
    body === BODY ? [LONG_LIMIT_MS, { code: "ECONNRESET" }] : [SHORT_LIMIT_MS, { name: "TimeoutError" }];

  it("fails when the connection is lost: an object at once, a listing at the limit", async () => {
    server.answer = (response) => {
      sendStart(response);
      setTimeout(() => response.destroy(), 50);
    };

    const error = await outcome(lostLimitMs);

    expect(error).toMatchObject(lostError);
    expect(isCutOffRead(error)).toBe(true);
  });

  it("does not take an error S3 answers with for a read that was cut off", async () => {
    server.answer = (response) => {
      response.writeHead(503, { "content-type": "application/xml" });
      response.end("<Error><Code>SlowDown</Code><Message>Slow down</Message></Error>");
    };

    const error = await outcome(LONG_LIMIT_MS);

    expect(error).toMatchObject({ name: "SlowDown" });
    expect(isCutOffRead(error)).toBe(false);
  });
});
