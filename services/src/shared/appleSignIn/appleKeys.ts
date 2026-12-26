/**
 * Apple's public keys for Sign in with Apple (UX-40): a small cache in front of a fetch the caller passes in, so
 * nothing here opens a connection. Apple signs every identity token and every account notice with one of the keys at
 * APPLE_KEYS_URL. There can be several at once, and Apple changes them without notice.
 * https://developer.apple.com/documentation/signinwithapplerestapi/fetch-apple's-public-key-for-verifying-token-signature
 *
 * The caching rules (Apple's answer says no-store, so they are ours):
 * - A set of keys is used for APPLE_KEYS_TIMING.maxAgeMs. After that a new one is needed: a key Apple has withdrawn
 *   stops working here within that time, even while Apple cannot be reached.
 * - A key ID that is not in the set makes one new fetch, because Apple may have just added it. Not again until
 *   refetchIntervalMs has passed, so tokens with made-up key IDs cannot make us call Apple over and over.
 * - After a failed fetch there is no other for retryAfterFailureMs, so they cannot while Apple is down or refusing us
 *   either. The stored keys stay in use; a lookup that needs a fetch is unavailable until then. The wait is short,
 *   because it also holds up the person who tries again after a moment's fault.
 * - Lookups that need a fetch at the same moment share one. Each has fetchTimeoutMs, whether or not the fetch obeys
 *   its signal.
 */

import { createPublicKey, type KeyObject } from "node:crypto";

export const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";

export const APPLE_KEYS_TIMING = {
  fetchTimeoutMs: 3_000,
  maxAgeMs: 60 * 60 * 1000,
  refetchIntervalMs: 60 * 1000,
  retryAfterFailureMs: 5 * 1000,
} as const;

/** The smallest RSA key accepted. Apple's are 2048 bits. */
const MIN_MODULUS_BITS = 2048;

/** Gets APPLE_KEYS_URL and resolves to its parsed JSON body; rejects on any status but 200. */
export type FetchAppleKeys = (signal: AbortSignal) => Promise<unknown>;

export type AppleKeyLookup =
  | { status: "found"; key: KeyObject }
  /**
   * No key with this ID in the set we have, which may be up to refetchIntervalMs old. Almost always a made-up token. But
   * a key Apple added in that time looks the same, so a caller may let the person try again.
   */
  | { status: "unknown" }
  /** Apple did not give its keys, so nothing can be said about this one. Worth another try. */
  | { status: "unavailable" };

export interface AppleKeySource {
  keyFor(keyId: string): Promise<AppleKeyLookup>;
}

type KeySet = ReadonlyMap<string, KeyObject>;

/** One published key, or null when it is not an RS256 signing key we can use. */
const readKey = (value: unknown): [string, KeyObject] | null => {
  if (typeof value !== "object" || value === null) return null;
  const { kty, use, alg, kid, n, e } = value as Record<string, unknown>;
  if (kty !== "RSA" || use !== "sig" || alg !== "RS256") return null;
  if (typeof kid !== "string" || kid === "" || typeof n !== "string" || typeof e !== "string") return null;
  try {
    const key = createPublicKey({ key: { kty, n, e }, format: "jwk" });
    return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_MODULUS_BITS ? [kid, key] : null;
  } catch {
    return null;
  }
};

/** The usable keys in Apple's answer; null when there are none, which counts as a failed fetch. */
const readKeySet = (body: unknown): KeySet | null => {
  const keys = (body as { keys?: unknown } | null | undefined)?.keys;
  if (!Array.isArray(keys)) return null;
  const usable = new Map(keys.map(readKey).filter((entry) => entry !== null));
  return usable.size > 0 ? usable : null;
};

export interface AppleKeyCacheOptions {
  fetchKeys: FetchAppleKeys;
  now?: () => number;
}

export class AppleKeyCache implements AppleKeySource {
  private keys: KeySet = new Map();
  /** When the fetch behind `keys` started. */
  private fetchedAt = -Infinity;
  /** When the last failed fetch ended. */
  private failedAt = -Infinity;
  private pending: Promise<KeySet | null> | null = null;

  constructor(private readonly options: AppleKeyCacheOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Never throws. */
  async keyFor(keyId: string): Promise<AppleKeyLookup> {
    const now = this.now();
    const age = now - this.fetchedAt;
    const cached = age < APPLE_KEYS_TIMING.maxAgeMs ? this.keys.get(keyId) : undefined;
    if (cached) return { status: "found", key: cached };
    if (age < APPLE_KEYS_TIMING.refetchIntervalMs) return { status: "unknown" };
    if (now - this.failedAt < APPLE_KEYS_TIMING.retryAfterFailureMs) return { status: "unavailable" };

    const keys = await this.refresh();
    if (!keys) return { status: "unavailable" };
    const key = keys.get(keyId);
    return key ? { status: "found", key } : { status: "unknown" };
  }

  private refresh(): Promise<KeySet | null> {
    this.pending ??= this.fetchOnce().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async fetchOnce(): Promise<KeySet | null> {
    const startedAt = this.now();
    const keys = readKeySet(await this.fetchInTime().catch(() => null));
    if (keys) {
      this.keys = keys;
      this.fetchedAt = startedAt;
    } else {
      this.failedAt = this.now();
    }
    return keys;
  }

  private async fetchInTime(): Promise<unknown> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Apple's keys did not arrive in time"));
        controller.abort();
      }, APPLE_KEYS_TIMING.fetchTimeoutMs);
    });
    try {
      return await Promise.race([this.options.fetchKeys(controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
