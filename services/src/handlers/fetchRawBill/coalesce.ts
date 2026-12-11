import { correlationIdFromMetadata } from "../../shared/correlation";
import { isOlderThanListing, storedCopyUpdateMs } from "./olderCopy";
import { isBulkRefetchCorrelationId, isPollerCorrelationId } from "./refetchUnchanged";
import type { StoredCopy } from "./retryLadder";

/**
 * REL-57: repeat listings of the same bill, merged without dropping any. Two causes multiply. congress.gov re-stamps a
 * few bills' hidden list time about every 15 minutes for hours (median 9.2 h over 2026-12-04 to 12-10), after floor
 * actions and also on bills with no new action, while the bill's own updateDate moves about once an hour and its
 * content almost never. And it writes those times in batches at fixed points of each 5-minute cycle, one of which
 * falls in the poller's 120 s overlap, so almost every stamp is listed twice. Over that week the poller sent 14,629
 * messages for 1,122 bills, 80% of them for 143 bills, each a full fetch of about 8 congress.gov calls; 81% of the
 * fetches of those bills stored a copy equal to the one before.
 *
 * So a plain poller message (decideCoalesce) is not always fetched at once:
 * - covered: the stored copy is a poller copy (the covering invariant: a rel56: or refetch: copy never covers, as in
 *   refetchUnchanged.ts) that another message stored, its fetch started strictly after this message's listing (its
 *   metadata.fetchStartedAt; on a copy stored before that field, its metadata.listedAt), and its bill answer is not
 *   older than the window that listed this message (olderCopy.ts). That fetch read congress.gov after the listing, so
 *   it holds what the listing announced: no call, no write, no BillDiffer message.
 * - defer: not covered, the stored poller copy was fetched less than FETCH_COALESCE_SECONDS ago, and the message was
 *   never deferred. It is sent back once, delayed until that window has passed since the copy's fetch.
 * - fetch: everything else, as before, including a deferred message that comes back and is not covered.
 * Every listing therefore ends in a fetch that started after it, its own or the one that covered it; nothing reads the
 * list row's updateDate (a date only) or guesses the bill's hidden list time. A bill's first listing, and one more than
 * FETCH_COALESCE_SECONDS after its last fetch, are fetched at once. Text retries, older-copy re-checks, bulk messages
 * (the REL-56 backfill's, refetch:stale-bills', backfill:cosponsors') and messages that came without the poller's id
 * always fetch. Pure: nothing here reads or writes anything.
 */

/**
 * FETCH_COALESCE_MODE. Unset or empty: off (the code default, so a function without the variable is untouched).
 * off, watch, on in any case: that mode. Anything else: watch, which never skips or delays a fetch, so a typo cannot
 * turn coalescing on.
 */
export type FetchCoalesceMode = "off" | "watch" | "on";

export const parseFetchCoalesceMode = (value: string | undefined): FetchCoalesceMode => {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "") return "off";
  if (normalized === "off" || normalized === "watch" || normalized === "on") return normalized;
  return "watch";
};

/** SQS's largest DelaySeconds: a deferred message comes back after at most this long. */
export const MAX_COALESCE_SECONDS = 900;

/** What a deferred message carries (its body's coalesced): it was sent back once already. */
export interface CoalescedMarker {
  attempt: number;
}

/** The body's coalesced marker, or null on every other message. */
export const coalescedMarkerOf = (value: unknown): CoalescedMarker | null => {
  if (!value || typeof value !== "object") return null;
  const attempt = (value as { attempt?: unknown }).attempt;
  return typeof attempt === "number" && Number.isInteger(attempt) && attempt >= 1 ? { attempt } : null;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const isoTimeMs = (value: unknown): number | null => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
};

const storedMetadataTimeMs = (rawBill: unknown, field: string): number | null =>
  isoTimeMs(asRecord(asRecord(rawBill)?.metadata)?.[field]);

/**
 * When the stored copy's fetch started, for the covering test: its metadata.fetchStartedAt; on a copy stored before
 * that field, its metadata.listedAt (the listing it stores, which its fetch followed). Null when it has neither.
 */
export const storedFetchStart = (rawBill: unknown): { atMs: number; source: "fetchStartedAt" | "listedAt" } | null => {
  const fetchStartedAt = storedMetadataTimeMs(rawBill, "fetchStartedAt");
  if (fetchStartedAt !== null) return { atMs: fetchStartedAt, source: "fetchStartedAt" };
  const listedAt = storedMetadataTimeMs(rawBill, "listedAt");
  return listedAt === null ? null : { atMs: listedAt, source: "listedAt" };
};

/** When the stored copy was fetched, for its age: metadata.fetchStartedAt, else metadata.fetchedAt; null for neither. */
export const storedFetchTimeMs = (rawBill: unknown): number | null =>
  storedMetadataTimeMs(rawBill, "fetchStartedAt") ?? storedMetadataTimeMs(rawBill, "fetchedAt");

/** What FetchRawBill knows of a message before it reads anything. */
export interface CoalesceMessage {
  /** The record's correlationId attribute as it came, or undefined when it carried none (never a minted id). */
  messageCorrelationId: string | undefined;
  /** isBulkMessage: noTextRetry, bulk, or a rel56: or refetch: id. */
  bulk: boolean;
  /** The body's textRetryAttempt as FetchRawBill reads it: 0 on the poller's messages. */
  textRetryAttempt: number;
  /** The body carries olderCopyRecheck (FetchRawBill's own re-check). */
  olderCopyRecheck: boolean;
  /** When the poller listed the bill (pollerListingTimeMs), in ms; null for every other message. */
  listedAtMs: number | null;
}

/** Why a message is fetched before its stored copy is even read: it is not a plain poller message. */
export type CoalesceMessageReason = "not_poller_message" | "bulk_message" | "text_retry_message" | "older_copy_recheck";

/** The reason a message is not one this rule may cover or defer, or null for a plain poller message. */
export const messageFetchReason = (message: CoalesceMessage): CoalesceMessageReason | null => {
  if (!isPollerCorrelationId(message.messageCorrelationId)) return "not_poller_message";
  if (message.bulk) return "bulk_message";
  if (message.textRetryAttempt > 0) return "text_retry_message";
  if (message.olderCopyRecheck) return "older_copy_recheck";
  if (message.listedAtMs === null) return "not_poller_message";
  return null;
};

export interface CoalesceInput extends CoalesceMessage {
  /** The body's coalesced marker is set: the message was deferred once already. */
  deferred: boolean;
  /** The start of the window that listed the bill (listingWindowStart), in ms. */
  windowStartMs: number;
  /**
   * The stored raw bill as read, with its S3 user metadata: value null when there is none; undefined when it could
   * not be read.
   */
  stored: StoredCopy | undefined;
  /** Now, in ms. */
  nowMs: number;
  /** FETCH_COALESCE_SECONDS: how long after a poller copy's fetch a listing is deferred (0: never). */
  windowSeconds: number;
}

/**
 * Why a message is fetched, covered or deferred. In the order they are checked: the message, the stored copy, the
 * covering test, the deferral.
 */
export type CoalesceReason =
  | CoalesceMessageReason
  | "stored_copy_unreadable"
  | "no_stored_copy"
  | "stored_by_this_message"
  | "stored_by_bulk_refetch"
  | "stored_by_other_message"
  | "covered"
  | "recent_copy"
  | "already_deferred"
  | "stored_copy_not_recent";

/** Why a poller copy does not cover the listing. */
export type NotCoveredReason = "not_fetched_after_listing" | "stored_copy_older_than_listing";

export interface CoalesceDecision {
  action: "fetch" | "covered" | "defer";
  reason: CoalesceReason;
  /** For a poller copy that does not cover the listing: why. */
  notCovered?: NotCoveredReason;
  /** For a poller copy: when its fetch started (storedFetchStart), in ms, or null when it records neither time. */
  storedFetchStartMs?: number | null;
  storedFetchStartSource?: "fetchStartedAt" | "listedAt";
  /** For a poller copy: its bill answer's update time (storedCopyUpdateMs), in ms, or null. */
  storedUpdateMs?: number | null;
  /** For a poller copy that does not cover the listing: its age (now less storedFetchTimeMs) in whole seconds. */
  storedAgeSeconds?: number;
  /** For defer: the message's DelaySeconds, 1 to MAX_COALESCE_SECONDS. */
  delaySeconds?: number;
}

const fetchNow = (reason: CoalesceReason, details: Partial<CoalesceDecision> = {}): CoalesceDecision => ({
  action: "fetch",
  reason,
  ...details,
});

/**
 * The decision for one message (see the module comment). A copy this message stored itself is fetched again, as
 * refetchUnchanged.ts writes it again: the message is being retried after a failed send, a timeout or a redrive, and
 * that copy may never have reached BillDiffer. A copy whose correlation id is not the poller's form (a repair's, or
 * none) is fetched too. A copy stored by a message that came without an id (backfill:cosponsors, a hand-sent message)
 * carries the id FetchRawBill minted, which has the poller's form: it was a full fetch sent to BillDiffer and
 * NotificationType under that id, so it covers as a poller copy does. A copy with no bill update time cannot show it
 * is as new as the listing, so it does not cover. The delay is rounded up, so the message comes back after the
 * window has passed since the copy's fetch, and kept within 1 to MAX_COALESCE_SECONDS.
 */
export const decideCoalesce = (input: CoalesceInput): CoalesceDecision => {
  const messageReason = messageFetchReason(input);
  if (messageReason !== null) return fetchNow(messageReason);
  const listedAtMs = input.listedAtMs as number;
  if (!input.stored) return fetchNow("stored_copy_unreadable");
  const storedValue = input.stored.value;
  if (storedValue === null || storedValue === undefined) return fetchNow("no_stored_copy");
  const storedCorrelationId = correlationIdFromMetadata(input.stored.metadata);
  if (storedCorrelationId === input.messageCorrelationId) return fetchNow("stored_by_this_message");
  if (isBulkRefetchCorrelationId(storedCorrelationId)) return fetchNow("stored_by_bulk_refetch");
  if (!isPollerCorrelationId(storedCorrelationId)) return fetchNow("stored_by_other_message");

  const start = storedFetchStart(storedValue);
  const storedUpdateMs = storedCopyUpdateMs(storedValue);
  const copy: Partial<CoalesceDecision> = {
    storedFetchStartMs: start?.atMs ?? null,
    ...(start ? { storedFetchStartSource: start.source } : {}),
    storedUpdateMs,
  };
  const fetchedAfterListing = start !== null && start.atMs > listedAtMs;
  const olderThanListing = storedUpdateMs === null || isOlderThanListing(storedUpdateMs, input.windowStartMs);
  if (fetchedAfterListing && !olderThanListing) return { action: "covered", reason: "covered", ...copy };

  const notCovered: NotCoveredReason = fetchedAfterListing
    ? "stored_copy_older_than_listing"
    : "not_fetched_after_listing";
  const fetchedMs = storedFetchTimeMs(storedValue);
  const ageMs = fetchedMs === null ? null : input.nowMs - fetchedMs;
  const aged = {
    ...copy,
    notCovered,
    ...(ageMs === null ? {} : { storedAgeSeconds: Math.floor(ageMs / 1000) }),
  };
  if (input.deferred) return fetchNow("already_deferred", aged);
  const windowMs = Math.min(input.windowSeconds, MAX_COALESCE_SECONDS) * 1000;
  if (ageMs === null || windowMs <= 0 || ageMs >= windowMs) return fetchNow("stored_copy_not_recent", aged);
  const delaySeconds = Math.min(MAX_COALESCE_SECONDS, Math.max(1, Math.ceil((windowMs - ageMs) / 1000)));
  return { action: "defer", reason: "recent_copy", ...aged, delaySeconds };
};
