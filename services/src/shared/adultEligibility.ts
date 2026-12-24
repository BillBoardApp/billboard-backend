import { DynamoDBClient, GetItemCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";

type AdultStatus = "attested_adult" | "self_reported_under18" | "unknown";

/**
 * The age group stored beside an under-18 answer (project decision, 2026-12-23). An account for ages 13 to 17 votes and
 * saves, and none of its votes is counted in a result other people see. `adultStatus` keeps its three values, because
 * apps 1.2 and 1.3 cannot decode a fourth; to them, and to every rule about adults, such an account is under 18.
 */
export const AGES_13_TO_17 = "13_17";
type AgeGroup = typeof AGES_13_TO_17;

type DeletionStatus = "not_requested" | "in_progress" | "completed" | "failed";

export type UserEligibility = {
  adultStatus: AdultStatus;
  adultMethod: string | null;
  adultStatusSetAt: string | null;
  /** Set only for ages 13 to 17. */
  ageGroup?: AgeGroup;
  deletionStatus: DeletionStatus;
};

/** The subset of eligibility fields the block-reason checks actually read. */
type EligibilityGateInput = Pick<UserEligibility, "adultStatus" | "ageGroup" | "deletionStatus">;

type EligibilityBlockReason = "ADULT_REQUIRED" | "ACCOUNT_INELIGIBLE" | "ACCOUNT_DELETION_IN_PROGRESS";

type LoadEligibilityParams = {
  db: DynamoDBClient;
  piiTableName?: string;
  piiPartitionKey?: string;
  userId: string;
};

export function normalizeAdultStatus(value: string | undefined): AdultStatus {
  if (value === "attested_adult") return "attested_adult";
  if (value === "self_reported_under18") return "self_reported_under18";
  return "unknown";
}

/** The stored group as a field to spread: nothing for every account but one for ages 13 to 17. */
export function ageGroupField(adultStatus: AdultStatus, value: string | undefined): { ageGroup?: AgeGroup } {
  return adultStatus === "self_reported_under18" && value === AGES_13_TO_17 ? { ageGroup: AGES_13_TO_17 } : {};
}

export function normalizeDeletionStatus(value: string | undefined): DeletionStatus {
  if (value === "in_progress") return "in_progress";
  if (value === "completed") return "completed";
  if (value === "failed") return "failed";
  return "not_requested";
}

/**
 * The condition for a UserPII write that must not land on an account being deleted. A deletion sets deletionStatus
 * first, so a request that read the account before it then writes nothing, on the tombstone either.
 */
export const NOT_DELETING_CONDITION =
  "(attribute_not_exists(deletionStatus) OR (deletionStatus <> :deletionInProgress AND deletionStatus <> :deletionCompleted))";
export const NOT_DELETING_VALUES: Record<string, AttributeValue> = {
  ":deletionInProgress": { S: "in_progress" },
  ":deletionCompleted": { S: "completed" },
};

/**
 * Loads the caller's adult-attestation and deletion state from the PII table.
 *
 * This deliberately fails closed: a missing table name or a DynamoDB error is
 * thrown to the caller (every handler wraps this in try/catch and returns 500)
 * rather than being reported as "unknown", because "unknown" means "has not
 * attested yet" and is allowed to write.
 */
export async function loadUserEligibility({
  db,
  piiTableName,
  piiPartitionKey = "userId",
  userId,
}: LoadEligibilityParams): Promise<UserEligibility> {
  if (!piiTableName) {
    throw new Error("PII table name is not configured; cannot evaluate user eligibility.");
  }

  const result = await db.send(
    new GetItemCommand({
      TableName: piiTableName,
      Key: { [piiPartitionKey]: { S: userId } },
      ConsistentRead: true,
      ProjectionExpression: "adultStatus, ageGroup, adultMethod, adultStatusSetAt, deletionStatus",
    }),
  );

  const adultStatus = normalizeAdultStatus(result.Item?.adultStatus?.S);
  return {
    adultStatus,
    adultMethod: result.Item?.adultMethod?.S ?? null,
    adultStatusSetAt: result.Item?.adultStatusSetAt?.S ?? null,
    ...ageGroupField(adultStatus, result.Item?.ageGroup?.S),
    deletionStatus: normalizeDeletionStatus(result.Item?.deletionStatus?.S),
  };
}

/** Why `canWrite` is false in GET /me and GET /account-data/status, or null when it is true. */
export function eligibilityBlockReason(eligibility: EligibilityGateInput): EligibilityBlockReason | null {
  if (eligibility.deletionStatus === "in_progress") {
    return "ACCOUNT_DELETION_IN_PROGRESS";
  }

  if (eligibility.deletionStatus === "completed") {
    return "ACCOUNT_INELIGIBLE";
  }

  if (eligibility.adultStatus === "attested_adult" || eligibility.ageGroup === AGES_13_TO_17) {
    return null;
  }

  if (eligibility.adultStatus === "self_reported_under18") {
    return "ACCOUNT_INELIGIBLE";
  }

  return "ADULT_REQUIRED";
}

/** Why a save is refused, or null when it is allowed. An account with no answer yet can save, as it always could. */
export function writeEligibilityBlockReason(eligibility: EligibilityGateInput): EligibilityBlockReason | null {
  if (eligibility.deletionStatus === "in_progress") {
    return "ACCOUNT_DELETION_IN_PROGRESS";
  }

  if (eligibility.deletionStatus === "completed") {
    return "ACCOUNT_INELIGIBLE";
  }

  if (eligibility.adultStatus === "self_reported_under18" && eligibility.ageGroup !== AGES_13_TO_17) {
    return "ACCOUNT_INELIGIBLE";
  }

  return null;
}

export function toForbiddenResponse(reason: EligibilityBlockReason) {
  if (reason === "ACCOUNT_INELIGIBLE") {
    return {
      statusCode: 403,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "ACCOUNT_INELIGIBLE",
        message: "Account is not eligible for this action.",
      }),
    };
  }

  if (reason === "ACCOUNT_DELETION_IN_PROGRESS") {
    return {
      statusCode: 403,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: "ACCOUNT_DELETION_IN_PROGRESS",
        message: "Account deletion is currently in progress.",
      }),
    };
  }

  return {
    statusCode: 403,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      error: "ADULT_REQUIRED",
      message: "Adult attestation is required before using this action.",
    }),
  };
}
