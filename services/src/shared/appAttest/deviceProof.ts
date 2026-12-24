import { TIMING, type AppAttestConfig } from "./config";
import { AppAttestStore } from "./store";

/** Of an account's installs, the most recently used this many are looked at. */
const MAX_KEYS_READ = 5;

/**
 * Whether the account has used the app on a real device: it is bound to an App Attest key that Apple's production
 * environment attested, that is active, and that no more than `maxAccountsPerKey` accounts are bound to. Bindings are
 * written when a request with a valid assertion arrives (evaluate.ts), in watch as in enforce. False without
 * APP_ATTEST_TABLE_NAME. All reads share one time budget (TIMING.requestBudgetMs). Errors are thrown.
 */
export async function hasDeviceProof(
  userId: string,
  config: Pick<AppAttestConfig, "tableName" | "maxAccountsPerKey">,
  store: Pick<AppAttestStore, "listBindings" | "getKey"> | null = config.tableName
    ? new AppAttestStore(config.tableName)
    : null,
): Promise<boolean> {
  if (!store) return false;
  const signal = AbortSignal.timeout(TIMING.requestBudgetMs);
  const bindings = await store.listBindings(userId, { signal });
  const newest = [...bindings].sort((a, b) => (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? ""));
  const keys = await Promise.all(newest.slice(0, MAX_KEYS_READ).map(({ keyId }) => store.getKey(keyId, { signal })));
  return keys.some(
    (key) =>
      key?.environment === "production" && key.status === "active" && key.accountCount <= config.maxAccountsPerKey,
  );
}
