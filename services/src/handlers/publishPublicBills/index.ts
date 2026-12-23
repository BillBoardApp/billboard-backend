import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { gunzipSync, gzipSync } from "node:zlib";
import type { BillsManifestV1, PublicBillsIndexV1 } from "../../contracts";
import { parseHouseWeeklyList, type HouseWeek } from "../../shared/houseWeeklyList";
import { logger, type LambdaContextLike } from "../../shared/logger";
import { emitEmbeddedMetrics } from "../../shared/metrics";
import { planPublicFiles } from "./publicFiles";

// Writes the public bill files, which anyone may read without an account: the app's Browse and the website's Where bills
// stand page (contracts: public-bills-index and public-bills-file). Runs every 30 minutes, reads the finished private
// bill list that PublishBillsManifest writes, and never writes there, so a fault here cannot break the signed-in app.
//
// Three kinds of file, all gzip JSON under v1/ in a bucket of their own:
//   index.json              what there is, the counts per group, and when the list was last checked. Written every run.
//   recent-<hash>.json      the bills of the last 4 weeks. Written when it changed.
//   congress-119-<hash>.json  every bill of a Congress. Written when it changed, at most every 6 hours.
// A name changes with the contents, so readers and CloudFront keep a file for a year and never hold an old copy. The
// index is written last, so it names only files that are there. A file that a newer one replaced is deleted 7 days
// later, when no index a reader may still hold names it.
//
// "Last checked" is the time PublishBillsManifest writes after each good run to a small file beside the list. The list's
// own time will not do: it moves only when a bill changed. While there is no such file, or the list is newer than it
// says, the list's own time is used, which is never too late.
//
// The index also carries the House's weekly lists, from HouseWeeklyListPoller's file in the bill store: the one place
// for every reader, the signed-in app included. They are an extra: whatever is wrong with that file, the bills go out.
//
// Errors are thrown, so the Errors alarm sees them, and the next run is the retry. A reader keeps the files of the last
// good run meanwhile, and its "last checked" shows their age.

export const PUBLIC_BILLS_METRIC_NAMESPACE = "BillBoard/PublicBills";
const PUBLIC_PREFIX = "v1/";
const INDEX_KEY = `${PUBLIC_PREFIX}index.json`;
const INDEX_CACHE_CONTROL = "public, max-age=300";
const FILE_CACHE_CONTROL = "public, max-age=31536000, immutable";
/** The files this job names, with the part that says which file a newer one replaces. */
const FILE_KEY_RE = /^v1\/(recent|congress-\d+)-[0-9a-f]{16}\.json$/;
const OLD_FILE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// DeleteObjects takes at most 1000 keys.
const MAX_DELETES_PER_CALL = 1000;

const s3 = new S3Client({});

const requiredEnv = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
};

const isNotFound = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === "NoSuchKey";

/** The object's text, gunzipped when it is stored so, or null when there is none. Other S3 errors propagate. */
const readText = async (bucket: string, key: string): Promise<string | null> => {
  try {
    const { Body, ContentEncoding } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const bytes = await Body!.transformToByteArray();
    return Buffer.from(ContentEncoding === "gzip" ? gunzipSync(bytes) : bytes).toString("utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
};

/** When the private list was last checked: the later of its own time and the last-run file's. */
const lastCheckedAt = (list: BillsManifestV1, lastRun: string | null): string => {
  let finishedAt: unknown;
  try {
    finishedAt = lastRun === null ? undefined : (JSON.parse(lastRun) as { finishedAt?: unknown }).finishedAt;
  } catch (error) {
    logger.warn("Could not read the bill list's last-run time; using the list's own", { error });
  }
  const finishedMs = typeof finishedAt === "string" ? Date.parse(finishedAt) : NaN;
  const generatedMs = Date.parse(list.generatedAt);
  return new Date(finishedMs > generatedMs ? finishedMs : generatedMs).toISOString();
};

/** The House's weekly lists; none when there is no file or it cannot be read. */
const readHouseWeeks = async (): Promise<HouseWeek[]> => {
  try {
    const text = await readText(requiredEnv("BILL_STORE_BUCKET"), requiredEnv("HOUSE_WEEKLY_LIST_KEY"));
    return text === null ? [] : parseHouseWeeklyList(text).weeks;
  } catch (error) {
    logger.warn("Could not read the House's weekly lists; publishing without them", { error });
    return [];
  }
};

/** The index readers have now, or null when there is none or it cannot be read: every file is then written again. */
const readPreviousIndex = async (bucket: string): Promise<PublicBillsIndexV1 | null> => {
  const text = await readText(bucket, INDEX_KEY);
  if (text === null) return null;
  try {
    const index = JSON.parse(text) as Partial<PublicBillsIndexV1>;
    if (!index.recent || !Array.isArray(index.congresses)) throw new Error("It is not an index");
    return index as PublicBillsIndexV1;
  } catch (error) {
    logger.warn("Could not read the public bills index; writing every file again", { error });
    return null;
  }
};

const writeJson = async (bucket: string, key: string, json: string, cacheControl: string): Promise<number> => {
  const body = gzipSync(json, { level: 9 });
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: "application/json",
      ContentEncoding: "gzip",
      CacheControl: cacheControl,
    }),
  );
  return body.length;
};

/**
 * Deletes the files that a newer one of the same kind replaced at least OLD_FILE_KEEP_MS ago, and returns how many. The
 * time that counts is the newer file's, not the old one's: a Congress's file can be months old when it is replaced, and
 * pages opened a minute before still ask for it.
 */
const deleteOldFiles = async (bucket: string, named: ReadonlySet<string>, atMs: number): Promise<number> => {
  const byKind = new Map<string, { key: string; writtenMs: number }[]>();
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: PUBLIC_PREFIX, ContinuationToken: token }),
    );
    for (const { Key: key = "", LastModified } of page.Contents ?? []) {
      const kind = FILE_KEY_RE.exec(key)?.[1];
      if (!kind || !LastModified) continue;
      byKind.set(kind, [...(byKind.get(kind) ?? []), { key, writtenMs: LastModified.getTime() }]);
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  const old = [...byKind.values()].flatMap((files) =>
    files
      .sort((left, right) => right.writtenMs - left.writtenMs)
      .filter((file, at) => at > 0 && atMs - files[at - 1].writtenMs >= OLD_FILE_KEEP_MS && !named.has(file.key)),
  );
  for (let start = 0; start < old.length; start += MAX_DELETES_PER_CALL) {
    const Objects = old.slice(start, start + MAX_DELETES_PER_CALL).map(({ key }) => ({ Key: key }));
    const { Errors } = await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects, Quiet: true } }));
    if (Errors?.length) throw new Error(`Could not delete ${Errors.length} old public bill files: ${Errors[0].Code}`);
  }
  return old.length;
};

export const handler = async (_event?: unknown, context?: LambdaContextLike): Promise<void> => {
  logger.resetContext(context);
  const privateBucket = requiredEnv("MANIFEST_SNAPSHOT_BUCKET");
  const publicBucket = requiredEnv("PUBLIC_BILLS_BUCKET");
  // The time first: read after the list, it could be of a newer list than the one in the files.
  const lastRun = await readText(privateBucket, requiredEnv("MANIFEST_LAST_RUN_KEY"));
  const listText = await readText(privateBucket, requiredEnv("MANIFEST_SNAPSHOT_KEY"));
  if (listText === null) throw new Error("There is no bill list yet");
  const list = JSON.parse(listText) as BillsManifestV1;
  const checkedAt = lastCheckedAt(list, lastRun);

  const atMs = Date.now();
  const { index, files, withoutStage, houseListsLeftOut } = planPublicFiles({
    list,
    lastCheckedAt: checkedAt,
    browseEnabled: process.env.BROWSE_ENABLED === "true",
    houseWeeks: await readHouseWeeks(),
    previous: await readPreviousIndex(publicBucket),
    atMs,
  });

  const written: Record<string, number> = {};
  for (const { name, json } of files) {
    written[name] = await writeJson(publicBucket, `${PUBLIC_PREFIX}${name}`, json, FILE_CACHE_CONTROL);
  }
  await writeJson(publicBucket, INDEX_KEY, JSON.stringify(index), INDEX_CACHE_CONTROL);
  // The alarm on this also takes a run that never came for a list that is too old.
  emitEmbeddedMetrics(PUBLIC_BILLS_METRIC_NAMESPACE, [
    { name: "LastCheckedAgeMinutes", value: Math.round((atMs - Date.parse(checkedAt)) / 60_000) },
  ]);

  const named = new Set([index.recent, ...index.congresses].map(({ file }) => `${PUBLIC_PREFIX}${file}`));
  const deleted = await deleteOldFiles(publicBucket, named, atMs);
  logger.info("Public bill files written", { written, withoutStage, houseListsLeftOut, deleted, index });
};
