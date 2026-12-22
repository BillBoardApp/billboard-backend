import { GetObjectCommand, S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { readBodyToString } from "../../adapters/billStorage";
import { buildRawBillRootGuidKey } from "../../adapters/rawBillKeys";
import { titlesFromRawBill } from "../../shared/billTitles";
import { calendarDay } from "../../shared/calendarDay";
import { discardBody, RAW_BILL_MAX_BODY_BYTES } from "../../shared/rawBillBody";

/** The bill facts a manifest row takes from the raw bill (UX-39l): no processed bill carries them. */
export interface RawBillFacts {
  /** Congress's short titles, the latest version's first (shared/billTitles.ts, which caps them); empty for none. */
  shortTitles: string[];
  /** Congress.gov's introducedDate (YYYY-MM-DD), or null when the raw bill has no calendar day there. */
  introducedDate: string | null;
}

/**
 * How long one raw bill's read may take. SQS delivers up to 10 records and they are applied one at a time, so ten reads
 * that hang still leave the function a third of its 120 s to write the rows without them.
 */
export const RAW_BILL_READ_TIMEOUT_MS = 8_000;

/**
 * The S3 client to read raw bills with. It does not ask for the answer's checksum: to check one, the SDK hands over a
 * copy of the body's stream that neither ends nor fails when the connection does, so a read cut off midway would wait
 * for its time limit, and a body that is not read would keep its connection.
 */
export const createRawBillS3Client = (config: S3ClientConfig = {}): S3Client =>
  new S3Client({ ...config, responseChecksumValidation: "WHEN_REQUIRED" });

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const readFacts = async (
  s3: S3Client,
  bucket: string,
  guid: string,
  abortSignal: AbortSignal,
): Promise<RawBillFacts | null> => {
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: buildRawBillRootGuidKey(guid) }), {
    abortSignal,
  });
  const bytes = response.ContentLength ?? 0;
  if (bytes > RAW_BILL_MAX_BODY_BYTES) {
    discardBody(response.Body);
    console.info("Skipped a raw bill too large to read; its manifest row keeps the titles and introduced date it has", {
      guid,
      bytes,
    });
    return null;
  }
  const body = await readBodyToString(response.Body);
  if (!body) throw new Error("The raw bill has no body");
  const raw: unknown = JSON.parse(body);
  const bill = asRecord(asRecord(raw)?.content)?.bill;
  return {
    shortTitles: titlesFromRawBill(raw).shortTitles,
    introducedDate: calendarDay((asRecord(asRecord(bill)?.bill) ?? asRecord(bill))?.introducedDate),
  };
};

/**
 * Reads the bill's current raw copy (raw-bills/<guid>.json) and returns only its facts, so the body, which holds the
 * bill's full text, can be collected before the next is read. Null, with one log line that names the bill, when the
 * copy is over RAW_BILL_MAX_BODY_BYTES (not read), is missing, or cannot be read in time or parsed. Never throws: the
 * row is then written without it. `s3` comes from createRawBillS3Client.
 */
export const readRawBillFacts = async (
  s3: S3Client,
  bucket: string,
  guid: string,
  timeoutMs = RAW_BILL_READ_TIMEOUT_MS,
): Promise<RawBillFacts | null> => {
  const controller = new AbortController();
  let clock: NodeJS.Timeout | undefined;
  // The abort closes the connection, but the limit does not wait for the read to notice: whatever the body's stream
  // does, the race ends here, and a read that fails later is ignored.
  const timeLimit = new Promise<never>((_resolve, reject) => {
    clock = setTimeout(() => {
      reject(Object.assign(new Error(`The raw bill was not read within ${timeoutMs} ms`), { name: "TimeoutError" }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([readFacts(s3, bucket, guid, controller.signal), timeLimit]);
  } catch (error) {
    console.warn("Could not read a raw bill; its manifest row keeps the titles and introduced date it has", {
      guid,
      error,
    });
    return null;
  } finally {
    clearTimeout(clock);
  }
};
