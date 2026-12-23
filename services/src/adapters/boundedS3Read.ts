import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { isNetworkError, isTimeoutError, TimeoutError } from "../shared/http";

/**
 * The S3 client to use with boundedS3Read. It does not ask for the answer's checksum: to check one, the SDK hands over
 * a copy of the body's stream that neither ends nor fails when the connection does, so a read cut off midway would wait
 * for its time limit, and a body that is not read would keep its connection.
 */
export const createBoundedReadS3Client = (config: S3ClientConfig = {}): S3Client =>
  new S3Client({ ...config, responseChecksumValidation: "WHEN_REQUIRED" });

/** What a bounded read gets of its limit. */
export interface ReadLimit {
  /** Aborted at the limit. The SDK call takes it, so that the abort closes the connection. */
  signal: AbortSignal;
  /** Waits for something other than S3 with the clock stopped; the read then has the full limit again. */
  waitUntimed: <T>(wait: () => Promise<T>) => Promise<T>;
}

/**
 * Runs `read`, a request to S3 with the reading of its body, for at most `timeoutMs`, then throws a TimeoutError that
 * names `what` was read. A read that fails sooner throws its own error.
 */
export const boundedS3Read = async <T>(
  what: string,
  timeoutMs: number,
  read: (limit: ReadLimit) => Promise<T>,
): Promise<T> => {
  const controller = new AbortController();
  const { signal } = controller;
  let clock: NodeJS.Timeout | undefined;
  let startClock: () => void = () => undefined;
  // The abort closes the connection, but the limit does not wait for the read to notice: whatever the body's stream
  // does, the race ends here, and a read that fails later is ignored.
  const timeLimit = new Promise<never>((_resolve, reject) => {
    startClock = () => {
      clock = setTimeout(() => {
        reject(new TimeoutError(`${what} was not read within ${timeoutMs} ms`, timeoutMs));
        controller.abort();
      }, timeoutMs);
    };
  });
  const waitUntimed = async <W>(wait: () => Promise<W>): Promise<W> => {
    // A read that outlived its limit must not start a wait, whose end nobody would see.
    signal.throwIfAborted();
    clearTimeout(clock);
    const waited = await wait();
    startClock();
    return waited;
  };
  startClock();
  try {
    return await Promise.race([read({ signal, waitUntimed }), timeLimit]);
  } finally {
    clearTimeout(clock);
  }
};

/**
 * Whether a read failed because S3's answer never came or stopped partway: it passed its time limit, or the connection
 * was lost. An error S3 answered with is not one, nor is a document that does not parse. Reading again can succeed.
 */
export const isCutOffRead = (error: unknown): boolean => isTimeoutError(error) || isNetworkError(error);
