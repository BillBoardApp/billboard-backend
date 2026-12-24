import { GetItemCommand } from "@aws-sdk/client-dynamodb";

import { LEFTOVER_SIGN_IN_MAX_DELETIONS_PER_RUN, LEFTOVER_SIGN_IN_MIN_AGE_HOURS } from "../../shared/abuseLimits";
import { deleteCognitoUser, type AccountDeletionContext } from "../../shared/accountDeletion";

/**
 * Finishes account deletions that removed the data but not the sign-in. AccountData deletes the Cognito user last, and
 * only for an app that asks it to; otherwise, or when that call fails, the app deletes it. If neither does, the
 * tombstone says "completed" while the Cognito user, and so the email address, stays in the pool.
 *
 * One step of CleanupOrphanedUsers' daily run, after the orphan path's abort check, under its own switch rather than
 * DRY_RUN:
 *
 *   LEFTOVER_SIGN_IN_CLEANUP_MODE   off (also unset or any value not below), dry_run (counts only), delete
 *
 * A candidate has a "completed" tombstone at least LEFTOVER_SIGN_IN_MIN_AGE_HOURS old and is in the pool's listing.
 * The wait leaves the app time to delete the sign-in itself: app 1.1 shows an error when it is already gone. A
 * tombstone without a readable completion time is kept and counted. Oldest first, at most
 * LEFTOVER_SIGN_IN_MAX_DELETIONS_PER_RUN a run. Right before each deletion the tombstone is read again, strongly
 * consistent, and must still say "completed". Every step is safe to repeat.
 */

export const LEFTOVER_SIGN_IN_MODES = ["off", "dry_run", "delete"] as const;
export type LeftoverSignInMode = (typeof LEFTOVER_SIGN_IN_MODES)[number];

const COMPLETED = "completed";
const MS_PER_HOUR = 60 * 60 * 1000;

export function leftoverSignInModeFromEnv(env: Record<string, string | undefined> = process.env): LeftoverSignInMode {
  const raw = (env.LEFTOVER_SIGN_IN_CLEANUP_MODE ?? "").trim().toLowerCase();
  return LEFTOVER_SIGN_IN_MODES.find((mode) => mode === raw) ?? "off";
}

/** A UserPII row whose deletion is "completed". */
export interface CompletedDeletion {
  userId: string;
  deletionCompletedAt?: string;
}

export interface LeftoverSignInSummary {
  mode: LeftoverSignInMode;
  /** Completed deletions whose Cognito user is still in the pool. */
  found?: number;
  /** Of those, completed too recently: the app may still delete the sign-in. */
  pending?: number;
  /** Of those, without a readable completion time: kept. */
  unknownAge?: number;
  /** Left for the next run by the per-run limit. */
  deferred?: number;
  /** dry_run: what a run in delete mode would try. */
  wouldDelete?: number;
  deleted?: number;
  /** The tombstone no longer said "completed" right before the deletion: kept. */
  changed?: number;
  /** Subs of the users whose deletion failed; the run fails, and the next one tries again. */
  failed?: string[];
}

export async function cleanupLeftoverSignIns(input: {
  mode: LeftoverSignInMode;
  completedDeletions: readonly CompletedDeletion[];
  cognitoUserIds: ReadonlySet<string>;
  deletion: AccountDeletionContext;
  nowMs: number;
}): Promise<LeftoverSignInSummary> {
  const { mode, completedDeletions, cognitoUserIds, deletion, nowMs } = input;
  if (mode === "off") return { mode };

  const found = completedDeletions
    .filter(({ userId }) => cognitoUserIds.has(userId))
    .map(({ userId, deletionCompletedAt }) => ({ userId, completedMs: Date.parse(deletionCompletedAt ?? "") }));
  const dated = found.filter(({ completedMs }) => Number.isFinite(completedMs));
  const candidates = dated
    .filter(({ completedMs }) => nowMs - completedMs >= LEFTOVER_SIGN_IN_MIN_AGE_HOURS * MS_PER_HOUR)
    .sort((a, b) => a.completedMs - b.completedMs || a.userId.localeCompare(b.userId));
  const batch = candidates.slice(0, LEFTOVER_SIGN_IN_MAX_DELETIONS_PER_RUN);
  const counts = {
    mode,
    found: found.length,
    pending: dated.length - candidates.length,
    unknownAge: found.length - dated.length,
    deferred: candidates.length - batch.length,
  };
  if (mode === "dry_run") return { ...counts, wouldDelete: batch.length };

  const { pii } = deletion.config;
  let deleted = 0;
  let changed = 0;
  const failed: string[] = [];
  for (const { userId } of batch) {
    try {
      const row = await deletion.db.send(
        new GetItemCommand({
          TableName: pii.tableName,
          Key: { [pii.partitionKey]: { S: userId } },
          ConsistentRead: true,
          ProjectionExpression: "deletionStatus",
        }),
      );
      if (row.Item?.deletionStatus?.S !== COMPLETED) {
        changed += 1;
        continue;
      }
      await deleteCognitoUser(deletion, userId);
      deleted += 1;
    } catch (error) {
      console.error("cleanupOrphanedUsers: could not delete a sign-in left by a completed deletion", { userId, error });
      failed.push(userId);
    }
  }
  return { ...counts, deleted, changed, failed };
}
