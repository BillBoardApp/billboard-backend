// A local server that answers as S3 does, for the tests that need a real S3 client: what a client does with a connection
// that stalls or breaks does not show with a mocked one.
import { createServer, type ServerResponse } from "node:http";
import { Agent } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";
import type { S3ClientConfig } from "@aws-sdk/client-s3";

/** How long a closed connection may take to go. */
const CLOSE_GRACE_MS = 1_000;

const checksumOf = (body: string): string => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(crc32(body));
  return bytes.toString("base64");
};

export class LocalS3 {
  /** Answers the next requests. */
  answer: (response: ServerResponse) => void = (response) => response.destroy();
  private readonly connections = new Set<Socket>();
  private readonly server = createServer((_request, response) => this.answer(response));

  constructor() {
    this.server.on("connection", (socket) => {
      this.connections.add(socket);
      socket.on("close", () => this.connections.delete(socket));
    });
  }

  start = (): Promise<void> => new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
  stop = (): Promise<unknown> => new Promise((resolve) => this.server.close(resolve));

  /**
   * Starts a GetObject answer for `body` with the headers of an object the SDK wrote. They hold an x-amz-checksum-crc32:
   * a client that checks it reads a copy of the socket's stream, which neither ends nor fails with the connection.
   */
  static writeHead(response: ServerResponse, body: string, contentLength = Buffer.byteLength(body)): void {
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(contentLength),
      "x-amz-checksum-crc32": checksumOf(body),
      "x-amz-checksum-type": "FULL_OBJECT",
    });
  }

  clientConfig(): S3ClientConfig {
    const { port } = this.server.address() as AddressInfo;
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
  }

  /** The open connections, once one the client closed has had time to go. */
  async openConnections(): Promise<number> {
    for (let waited = 0; this.connections.size > 0 && waited < CLOSE_GRACE_MS; waited += 10) await delay(10);
    return this.connections.size;
  }

  async closeConnections(): Promise<void> {
    this.server.closeAllConnections();
    await this.openConnections();
  }
}
