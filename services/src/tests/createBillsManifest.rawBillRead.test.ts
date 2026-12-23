// The raw bill read (handlers/createBillsManifest/rawBillFacts.ts) with a real S3 client, against a local server that
// answers as S3 does for an object the SDK wrote: with a checksum the client may check (localS3.ts).
import type { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { S3Client } from "@aws-sdk/client-s3";
import { createBoundedReadS3Client } from "../adapters/boundedS3Read";
import { readRawBillFacts } from "../handlers/createBillsManifest/rawBillFacts";
import { RAW_BILL_MAX_BODY_BYTES } from "../shared/rawBillBody";
import { LocalS3 } from "./localS3";

const GUID = "BILLS-119hr2207";
const RAW_BILL = JSON.stringify({
  content: {
    bill: { bill: { introducedDate: "2025-03-18" } },
    titles: { titles: [{ title: "WELLS Act", titleType: "Short Title(s) as Introduced" }] },
  },
});
const FACTS = { shortTitles: ["WELLS Act"], introducedDate: "2025-03-18" };

/** A read that should fail sooner has this long, so one that waits for its limit shows. */
const LONG_LIMIT_MS = 2_000;
const SHORT_LIMIT_MS = 200;
/** What a read that outlives its limit by this much gives. */
const GRACE_MS = 1_000;
const STILL_WAITING = "still waiting";

const sendWhole = (response: ServerResponse): void => {
  LocalS3.writeHead(response, RAW_BILL);
  response.end(RAW_BILL);
};

/** Sends the headers and the start of the body, and no more. */
const sendStart = (response: ServerResponse, contentLength?: number): void => {
  LocalS3.writeHead(response, RAW_BILL, contentLength);
  response.write(RAW_BILL.slice(0, 20));
};

describe("readRawBillFacts with a real S3 client", () => {
  const server = new LocalS3();
  let s3: S3Client | undefined;
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;

  const read = (client: S3Client, limitMs: number) =>
    Promise.race([
      readRawBillFacts(client, "test-bucket", GUID, limitMs),
      delay(limitMs + GRACE_MS, STILL_WAITING, { ref: false }),
    ]);

  const cutOff = (error: object) => [
    ["The read of a raw bill was cut off; its manifest row waits for the next delivery", { guid: GUID, error }],
  ];

  beforeAll(server.start);
  afterAll(server.stop);

  beforeEach(() => {
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    s3?.destroy();
    await server.closeConnections();
    jest.restoreAllMocks();
  });

  it("reads a whole body", async () => {
    server.answer = sendWhole;
    s3 = createBoundedReadS3Client(server.clientConfig());

    expect(await read(s3, LONG_LIMIT_MS)).toEqual(FACTS);
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives up on a body that stalls at the limit, and closes the connection", async () => {
    server.answer = sendStart;
    s3 = createBoundedReadS3Client(server.clientConfig());

    await expect(read(s3, SHORT_LIMIT_MS)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(warn.mock.calls).toEqual(cutOff(expect.objectContaining({ name: "TimeoutError" })));
    expect(await server.openConnections()).toBe(0);
  });

  it("gives up on a connection lost mid-body at once, not at the limit", async () => {
    server.answer = (response) => {
      sendStart(response);
      setTimeout(() => response.destroy(), 50);
    };
    s3 = createBoundedReadS3Client(server.clientConfig());

    await expect(read(s3, LONG_LIMIT_MS)).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(warn.mock.calls).toEqual(cutOff(expect.objectContaining({ code: "ECONNRESET" })));
    expect(await server.openConnections()).toBe(0);
  });

  it("closes the connection of a body over the size limit without reading it", async () => {
    const bytes = RAW_BILL_MAX_BODY_BYTES + 1;
    server.answer = (response) => sendStart(response, bytes);
    s3 = createBoundedReadS3Client(server.clientConfig());

    expect(await read(s3, LONG_LIMIT_MS)).toBeNull();
    expect(info.mock.calls).toEqual([
      [
        "Skipped a raw bill too large to read; its manifest row keeps the titles and introduced date it has",
        { guid: GUID, bytes },
      ],
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(await server.openConnections()).toBe(0);
  });

  it("keeps to the limit with a body that never ends, whatever happens to its connection", async () => {
    server.answer = sendStart;
    // The SDK's default: the checked copy of the stream, which waits on after the abort has closed the connection.
    s3 = new S3Client({ ...server.clientConfig(), responseChecksumValidation: "WHEN_SUPPORTED" });

    await expect(read(s3, SHORT_LIMIT_MS)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(warn.mock.calls).toEqual(cutOff(expect.objectContaining({ name: "TimeoutError" })));
    expect(await server.openConnections()).toBe(0);
  });

  it("ignores a body that fails after the limit", async () => {
    let failBody: (error: Error) => void = () => undefined;
    const body = { transformToString: () => new Promise<string>((_resolve, reject) => (failBody = reject)) };
    const late = { send: async () => ({ ContentLength: 1000, Body: body }) } as unknown as S3Client;

    await expect(read(late, SHORT_LIMIT_MS)).rejects.toMatchObject({ name: "TimeoutError" });
    failBody(new Error("Failed late"));
    // Jest fails the test for a rejection nothing handles, which Node.js reports a turn later.
    await delay(20);

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
