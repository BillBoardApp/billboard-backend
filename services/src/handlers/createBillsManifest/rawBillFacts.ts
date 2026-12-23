import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { readBodyToString } from "../../adapters/billStorage";
import { boundedS3Read, isCutOffRead } from "../../adapters/boundedS3Read";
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
 * How long each of the function's S3 reads may take. SQS delivers up to 10 records and they are applied one at a time,
 * and a record stops at its first read that is cut off. So ten records with a read that hangs still leave the function a
 * third of its 120 s.
 */
export const MANIFEST_READ_TIMEOUT_MS = 8_000;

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
 * copy is over RAW_BILL_MAX_BODY_BYTES (not read), is missing, is refused by S3 or does not parse: the row is then
 * written without it. Throws, with such a line too, when the read is cut off (isCutOffRead): written now, a new row
 * would have no short titles and its first action's day as the day it was introduced, and the next delivery can read
 * both. `s3` comes from createBoundedReadS3Client.
 */
export const readRawBillFacts = async (
  s3: S3Client,
  bucket: string,
  guid: string,
  timeoutMs = MANIFEST_READ_TIMEOUT_MS,
): Promise<RawBillFacts | null> => {
  try {
    return await boundedS3Read("The raw bill", timeoutMs, ({ signal }) => readFacts(s3, bucket, guid, signal));
  } catch (error) {
    if (isCutOffRead(error)) {
      console.warn("The read of a raw bill was cut off; its manifest row waits for the next delivery", { guid, error });
      throw error;
    }
    console.warn("Could not read a raw bill; its manifest row keeps the titles and introduced date it has", {
      guid,
      error,
    });
    return null;
  }
};
