// The raw bill read (handlers/createBillsManifest/rawBillFacts.ts) with a real S3 client, against a local server that
// answers as S3 does for an object the SDK wrote: with an x-amz-checksum-crc32 header. A client that checks it reads a
// copy of the socket's stream, which neither ends nor fails with the connection; no mocked client shows that.
import { createServer, type ServerResponse } from "node:http";
import { Agent } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";
import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { createRawBillS3Client, readRawBillFacts } from "../handlers/createBillsManifest/rawBillFacts";
import { RAW_BILL_MAX_BODY_BYTES } from "../shared/rawBillBody";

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

const checksumOf = (body: string): string => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(crc32(body));
  return bytes.toString("base64");
};

/** The headers of a GetObject answer of this many bytes. */
const s3Headers = (contentLength: number) => ({
  "content-type": "application/json",
  "content-length": String(contentLength),
  "x-amz-checksum-crc32": checksumOf(RAW_BILL),
  "x-amz-checksum-type": "FULL_OBJECT",
});

const sendWhole = (response: ServerResponse): void => {
  response.writeHead(200, s3Headers(Buffer.byteLength(RAW_BILL)));
  response.end(RAW_BILL);
};

/** Sends the headers and the start of the body, and no more. */
const sendStart = (response: ServerResponse, contentLength = Buffer.byteLength(RAW_BILL)): void => {
  response.writeHead(200, s3Headers(contentLength));
  response.write(RAW_BILL.slice(0, 20));
};

describe("readRawBillFacts with a real S3 client", () => {
  let answer: (response: ServerResponse) => void = sendWhole;
  let s3: S3Client | undefined;
  let info: jest.SpyInstance;
  let warn: jest.SpyInstance;
  const connections = new Set<Socket>();
  const server = createServer((_request, response) => answer(response));
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
  });

  const clientConfig = (): S3ClientConfig => {
    const { port } = server.address() as AddressInfo;
    // The SDK's https path, as in Lambda, over a plain local socket: it loads node:http with an import() Jest cannot run.
    const httpsAgent = new Agent({ keepAlive: true });
    httpsAgent.createConnection = () => connect(port, "127.0.0.1");
    return {
      region: "us-east-1",
      endpoint: `https://127.0.0.1:${port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
      requestHandler: { httpsAgent },
    };
  };

  const read = (client: S3Client, limitMs: number) =>
    Promise.race([
      readRawBillFacts(client, "test-bucket", GUID, limitMs),
      delay(limitMs + GRACE_MS, STILL_WAITING, { ref: false }),
    ]);

  /** The server's open connections, once one the client closed has had time to go. */
  const openConnections = async (): Promise<number> => {
    for (let waited = 0; connections.size > 0 && waited < GRACE_MS; waited += 10) await delay(10);
    return connections.size;
  };

  const unread = (error: object) => [
    ["Could not read a raw bill; its manifest row keeps the titles and introduced date it has", { guid: GUID, error }],
  ];

  beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    s3?.destroy();
    server.closeAllConnections();
    await openConnections();
    jest.restoreAllMocks();
  });

  it("reads a whole body", async () => {
    answer = sendWhole;
    s3 = createRawBillS3Client(clientConfig());

    expect(await read(s3, LONG_LIMIT_MS)).toEqual(FACTS);
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives up on a body that stalls at the limit, and closes the connection", async () => {
    answer = sendStart;
    s3 = createRawBillS3Client(clientConfig());

    expect(await read(s3, SHORT_LIMIT_MS)).toBeNull();
    expect(warn.mock.calls).toEqual(unread(expect.objectContaining({ name: "TimeoutError" })));
    expect(await openConnections()).toBe(0);
  });

  it("gives up on a connection lost mid-body at once, not at the limit", async () => {
    answer = (response) => {
      sendStart(response);
      setTimeout(() => response.destroy(), 50);
    };
    s3 = createRawBillS3Client(clientConfig());

    expect(await read(s3, LONG_LIMIT_MS)).toBeNull();
    expect(warn.mock.calls).toEqual(unread(expect.objectContaining({ code: "ECONNRESET" })));
    expect(await openConnections()).toBe(0);
  });

  it("closes the connection of a body over the size limit without reading it", async () => {
    const bytes = RAW_BILL_MAX_BODY_BYTES + 1;
    answer = (response) => sendStart(response, bytes);
    s3 = createRawBillS3Client(clientConfig());

    expect(await read(s3, LONG_LIMIT_MS)).toBeNull();
    expect(info.mock.calls).toEqual([
      [
        "Skipped a raw bill too large to read; its manifest row keeps the titles and introduced date it has",
        { guid: GUID, bytes },
      ],
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(await openConnections()).toBe(0);
  });

  it("keeps to the limit with a body that never ends, whatever happens to its connection", async () => {
    answer = sendStart;
    // The SDK's default: the checked copy of the stream, which waits on after the abort has closed the connection.
    s3 = new S3Client({ ...clientConfig(), responseChecksumValidation: "WHEN_SUPPORTED" });

    expect(await read(s3, SHORT_LIMIT_MS)).toBeNull();
    expect(warn.mock.calls).toEqual(unread(expect.objectContaining({ name: "TimeoutError" })));
    expect(await openConnections()).toBe(0);
  });

  it("ignores a body that fails after the limit", async () => {
    let failBody: (error: Error) => void = () => undefined;
    const body = { transformToString: () => new Promise<string>((_resolve, reject) => (failBody = reject)) };
    const late = { send: async () => ({ ContentLength: 1000, Body: body }) } as unknown as S3Client;

    expect(await read(late, SHORT_LIMIT_MS)).toBeNull();
    failBody(new Error("Failed late"));
    // Jest fails the test for a rejection nothing handles, which Node.js reports a turn later.
    await delay(20);

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
