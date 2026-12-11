import { correlationIdFromMetadata } from "../../shared/correlation";
import { isOlderThanListing, storedCopyUpdateMs } from "./olderCopy";
import { isBulkRefetchCorrelationId, isPollerCorrelationId } from "./refetchUnchanged";
import { LISTING_FIELDS, storedListingTimeMs, type StoredCopy } from "./retryLadder";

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
 *   metadata.fetchStartedAt; a copy stored before that field never covers), its bill answer is not older than the
 *   window that listed this message (olderCopy.ts), and it keeps this listing's title, description and pubDate or a
 *   later listing's (listingFieldsNotHeld). That fetch read congress.gov after the listing, so it holds what the
 *   listing announced: no call, no write, no BillDiffer message.
 * - defer: not covered, the stored poller copy was fetched less than FETCH_COALESCE_SECONDS ago, and the message was
 *   never deferred. It is sent back once, delayed until that window has passed since the copy's fetch: up to about 15
 *   minutes after the listing, when that fetch started just before it.
 * - fetch: everything else, as before, including a deferred message that comes back and is not covered.
 * Every listing therefore ends in a fetch that started after it, its own or the one that covered it, and its list-row
 * fields are stored unless a later listing's are; nothing reads the list row's updateDate (a date only) or guesses the
 * bill's hidden list time. A bill's first listing, and one more than FETCH_COALESCE_SECONDS after its last fetch, are
 * fetched at once. Text retries, older-copy re-checks, bulk messages (the REL-56 backfill's, refetch:stale-bills',
 * backfill:cosponsors') and messages that came without the poller's id always fetch. Pure: nothing here reads or writes
 * anything.
 *
 * Only a copy whose bill answer is as new as the listing can cover it, and on the bills this targets congress.gov's
 * answer moves about once an hour while their listings come every 5 to 10 minutes: most of their listings find an
 * answer older than their window, and a deferred one then comes back to a full fetch. So each decision on a poller copy
 * says whether its answer was older than the listing's window (storedAnswer), and the metrics carry it as a dimension:
 * a deferral whose stored answer was older mostly saves nothing.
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
 * When the stored copy's fetch started, for the covering test: its metadata.fetchStartedAt, or null on a copy stored
 * before that field. Its metadata.listedAt is no stand-in: an older message's fetch that kept a newer stored listing
 * (REL-58's keepNewerListing) stores that listing's time, which can be later than the fetch.
 */
export const storedFetchStartMs = (rawBill: unknown): number | null => storedMetadataTimeMs(rawBill, "fetchStartedAt");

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

/** A list-row field a message carries and a store keeps (LISTING_FIELDS: title, description, pubDate). */
export type ListingField = (typeof LISTING_FIELDS)[number];

/**
 * The list-row fields a covering copy would drop: none when the stored copy keeps this listing's title, description
 * and pubDate or a later listing's, that is when its listing (storedListingTimeMs: metadata.listedAt, else its
 * correlation id's run start, else its fetchedAt) is not older than this one, or those fields are the same as the
 * message's. A fetch of this listing would then have stored the same fields (or kept the later ones, REL-58's
 * keepNewerListing), so covering it loses none. Otherwise the fields that differ from the message's.
 */
export const listingFieldsNotHeld = (
  stored: StoredCopy,
  listedAtMs: number,
  messageFields: Partial<Record<ListingField, unknown>>,
): ListingField[] => {
  const storedListedAtMs = storedListingTimeMs(stored);
  if (storedListedAtMs !== null && storedListedAtMs >= listedAtMs) return [];
  const storedMetadata = asRecord(asRecord(stored.value)?.metadata) ?? {};
  return LISTING_FIELDS.filter((field) => storedMetadata[field] !== messageFields[field]);
};

/** Whether the stored poller copy's bill answer was older than the listing's window: such a copy cannot cover it. */
export type StoredAnswer = "older_than_listing" | "as_new_as_listing";

export interface CoalesceInput extends CoalesceMessage {
  /** The message's title, description and pubDate: the list row's fields it would store. */
  listingFields: Partial<Record<ListingField, unknown>>;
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

/**
 * Why a poller copy does not cover the listing, in the order checked: its fetch did not start after the listing (or it
 * records no fetchStartedAt); its bill answer is older than the listing's window; it keeps an earlier listing's title,
 * description or pubDate, which differ from this message's (a covered listing would have dropped them).
 */
export type NotCoveredReason = "not_fetched_after_listing" | "stored_copy_older_than_listing" | "stored_listing_older";

export interface CoalesceDecision {
  action: "fetch" | "covered" | "defer";
  reason: CoalesceReason;
  /** For a poller copy that does not cover the listing: why. */
  notCovered?: NotCoveredReason;
  /** For a poller copy: when its fetch started (storedFetchStartMs), in ms, or null when it records none. */
  storedFetchStartMs?: number | null;
  /** For a poller copy: its bill answer's update time (storedCopyUpdateMs), in ms, or null. */
  storedUpdateMs?: number | null;
  /**
   * For a poller copy: whether its bill answer was older than the listing's window (a copy with no update time counts
   * as older, as the covering test takes it). A deferred listing whose stored answer was older mostly comes back to a
   * full fetch: the answer of the bills this targets moves about once an hour.
   */
  storedAnswer?: StoredAnswer;
  /** For a poller copy: when the title, description and pubDate it keeps were listed (storedListingTimeMs), or null. */
  storedListedAtMs?: number | null;
  /** For stored_listing_older: the listing fields the stored copy has differently. */
  changedListingFields?: ListingField[];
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
 * is as new as the listing, so it does not cover. A copy that keeps an earlier listing's title, description or pubDate
 * where this message's differ does not cover either: two listings deferred from the same fetch come back together, in
 * either order, and the earlier one's fetch must not make the later one's fields be dropped. The delay is rounded up,
 * so the message comes back after the window has passed since the copy's fetch, and kept within 1 to
 * MAX_COALESCE_SECONDS.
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

  const startMs = storedFetchStartMs(storedValue);
  const storedUpdateMs = storedCopyUpdateMs(storedValue);
  const olderThanListing = storedUpdateMs === null || isOlderThanListing(storedUpdateMs, input.windowStartMs);
  const copy: Partial<CoalesceDecision> = {
    storedFetchStartMs: startMs,
    storedUpdateMs,
    storedAnswer: olderThanListing ? "older_than_listing" : "as_new_as_listing",
    storedListedAtMs: storedListingTimeMs(input.stored),
  };
  const fetchedAfterListing = startMs !== null && startMs > listedAtMs;
  const changedListingFields =
    fetchedAfterListing && !olderThanListing ? listingFieldsNotHeld(input.stored, listedAtMs, input.listingFields) : [];
  if (fetchedAfterListing && !olderThanListing && changedListingFields.length === 0) {
    return { action: "covered", reason: "covered", ...copy };
  }

  const notCovered: NotCoveredReason = !fetchedAfterListing
    ? "not_fetched_after_listing"
    : olderThanListing
      ? "stored_copy_older_than_listing"
      : "stored_listing_older";
  const fetchedMs = storedFetchTimeMs(storedValue);
  const ageMs = fetchedMs === null ? null : input.nowMs - fetchedMs;
  const aged = {
    ...copy,
    notCovered,
    ...(changedListingFields.length > 0 ? { changedListingFields } : {}),
    ...(ageMs === null ? {} : { storedAgeSeconds: Math.floor(ageMs / 1000) }),
  };
  if (input.deferred) return fetchNow("already_deferred", aged);
  const windowMs = Math.min(input.windowSeconds, MAX_COALESCE_SECONDS) * 1000;
  if (ageMs === null || windowMs <= 0 || ageMs >= windowMs) return fetchNow("stored_copy_not_recent", aged);
  const delaySeconds = Math.min(MAX_COALESCE_SECONDS, Math.max(1, Math.ceil((windowMs - ageMs) / 1000)));
  return { action: "defer", reason: "recent_copy", ...aged, delaySeconds };
};
