import { DynamoDBClient, UpdateItemCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { AGE_ANSWER_MESSAGE_DELAY_SECONDS, under18MessageBody } from "../../shared/addressClaims";
import {
  AGES_13_TO_17,
  eligibilityBlockReason,
  loadUserEligibility,
  NOT_DELETING_CONDITION,
  NOT_DELETING_VALUES,
  type UserEligibility,
} from "../../shared/adultEligibility";
import { getAuthenticatedUserId, jsonResponse } from "../../shared/apiGateway";

/**
 * POST /adult-attestation: records the caller's age answer (project decision, 2026-12-23).
 *
 * The answer is 18 or older, 13 to 17 (`ageGroup` 13_17) or under 18 with no group. With `ageGroup` any answer may
 * follow any other. Without it an under-18 answer stays, as apps 1.1 to 1.3 know it. Every saved answer sets or removes
 * the group together with the status.
 *
 * An under-18 answer also takes what the account already holds out of results. RestampUserVotes does that, from a
 * message that leaves BEFORE the answer is saved:
 * - the send fails: 500 and nothing is saved, so the app asks again. The other way round, the answer could be saved
 *   with its votes still counted and nothing left to correct them;
 * - the save fails after the send: the message is for an under-18 account only, finds none and does nothing.
 *
 * Two answers at once: the save lands only on the answer that was read, and never on an account being deleted. The
 * request that lost reads again and answers from what is stored, and saves nothing more.
 */

const TABLE_NAME = process.env.TABLE_NAME!;
const PARTITION_KEY = process.env.PARTITION_KEY ?? "userId";

const db = new DynamoDBClient({});
const sqs = new SQSClient({});

type AgeAnswer = Pick<UserEligibility, "adultStatus" | "ageGroup">;

function parseBody(event: APIGatewayProxyEvent): Record<string, unknown> {
  try {
    if (!event?.body) return {};
    const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf-8") : event.body;
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const loadAccount = (userId: string) =>
  loadUserEligibility({ db, piiTableName: TABLE_NAME, piiPartitionKey: PARTITION_KEY, userId });

/** The 409 for an account that takes no answer, or not this one; null when it does. */
function refusal(account: UserEligibility, answer: AgeAnswer, withGroup: boolean): APIGatewayProxyResult | null {
  if (account.deletionStatus === "in_progress") {
    return jsonResponse(409, {
      error: "ACCOUNT_DELETION_IN_PROGRESS",
      message: "Account deletion is currently in progress.",
    });
  }
  if (account.deletionStatus === "completed") {
    return jsonResponse(409, {
      error: "ACCOUNT_DELETED",
      message: "Account has already been deleted.",
    });
  }
  // Without a group an under-18 self-report is sticky. Without this, a user of an older app who answered "no"
  // could immediately re-post "yes" and the gate would be purely cosmetic.
  if (!withGroup && account.adultStatus === "self_reported_under18" && answer.adultStatus === "attested_adult") {
    return jsonResponse(409, {
      error: "ADULT_STATUS_LOCKED",
      message: "This account has been recorded as under 18 and cannot be changed in the app.",
    });
  }
  return null;
}

/**
 * Queues the correction of the account's votes and address (see the module comment). A missing queue is an error too:
 * without its message an under-18 answer would leave the account's votes counted.
 */
async function queueCorrection(userId: string): Promise<void> {
  const queueUrl = process.env.VOTE_RESTAMP_QUEUE_URL?.trim();
  if (!queueUrl) throw new Error("VOTE_RESTAMP_QUEUE_URL must be configured to save an under-18 answer.");
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: under18MessageBody(userId),
      DelaySeconds: AGE_ANSWER_MESSAGE_DELAY_SECONDS,
    }),
  );
}

/**
 * The condition that the account's answer still reads as `read`. A stored value this code does not know reads as none,
 * so it matches here too: otherwise it would refuse every answer for good.
 */
function stillAnswers(read: AgeAnswer): { condition: string; values: Record<string, AttributeValue> } {
  if (read.adultStatus === "unknown") {
    return {
      condition: "(attribute_not_exists(adultStatus) OR NOT adultStatus IN (:adult, :under18))",
      values: { ":adult": { S: "attested_adult" }, ":under18": { S: "self_reported_under18" } },
    };
  }
  const condition = "adultStatus = :readStatus";
  const values = { ":readStatus": { S: read.adultStatus } };
  // The group means something only beside an under-18 answer.
  if (read.adultStatus === "attested_adult") return { condition, values };
  const group = read.ageGroup ? "ageGroup = :group" : "(attribute_not_exists(ageGroup) OR ageGroup <> :group)";
  return { condition: `${condition} AND ${group}`, values: { ...values, ":group": { S: AGES_13_TO_17 } } };
}

/** Saves the answer whole. False when the account's answer is no longer `read`, or the account is being deleted. */
async function saveAnswer(userId: string, answer: AgeAnswer, read: AgeAnswer, nowIso: string): Promise<boolean> {
  const { condition, values } = stillAnswers(read);
  const set =
    "adultStatus = :adultStatus, adultMethod = :adultMethod, adultStatusSetAt = :adultStatusSetAt, updatedAt = :updatedAt";
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: TABLE_NAME,
        Key: { [PARTITION_KEY]: { S: userId } },
        UpdateExpression: answer.ageGroup
          ? `SET ${set}, ageGroup = :ageGroup REMOVE deletionError`
          : `SET ${set} REMOVE deletionError, ageGroup`,
        ConditionExpression: `${condition} AND ${NOT_DELETING_CONDITION}`,
        ExpressionAttributeValues: {
          ":adultStatus": { S: answer.adultStatus },
          ":adultMethod": { S: "yes_no" },
          ":adultStatusSetAt": { S: nowIso },
          ":updatedAt": { S: nowIso },
          ...(answer.ageGroup ? { ":ageGroup": { S: answer.ageGroup } } : {}),
          ...values,
          ...NOT_DELETING_VALUES,
        },
      }),
    );
    return true;
  } catch (error) {
    if ((error as { name?: string })?.name === "ConditionalCheckFailedException") return false;
    throw error;
  }
}

const saved = ({ adultStatus, ageGroup }: AgeAnswer, adultStatusSetAt: string | null) =>
  jsonResponse(200, {
    adultStatus,
    ...(ageGroup ? { ageGroup } : {}),
    adultMethod: "yes_no",
    adultStatusSetAt,
    canWrite: eligibilityBlockReason({ adultStatus, ageGroup, deletionStatus: "not_requested" }) === null,
  });

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  try {
    const userId = getAuthenticatedUserId(event);
    if (!userId) {
      return jsonResponse(401, { message: "Unauthorized (missing authorizer claims)" });
    }

    const { isAdult, ageGroup } = parseBody(event);
    if (typeof isAdult !== "boolean") {
      return jsonResponse(400, { error: "Missing or invalid isAdult boolean" });
    }
    const withGroup = ageGroup !== undefined;
    if (withGroup && ageGroup !== (isAdult ? "18_plus" : AGES_13_TO_17)) {
      return jsonResponse(400, { error: "ageGroup must be 13_17 with isAdult false or 18_plus with isAdult true" });
    }
    const answer: AgeAnswer = isAdult
      ? { adultStatus: "attested_adult" }
      : { adultStatus: "self_reported_under18", ...(withGroup ? { ageGroup: AGES_13_TO_17 } : {}) };

    const account = await loadAccount(userId);
    const refused = refusal(account, answer, withGroup);
    if (refused) return refused;

    if (!isAdult) await queueCorrection(userId);
    const nowIso = new Date().toISOString();
    if (await saveAnswer(userId, answer, account, nowIso)) return saved(answer, nowIso);

    const stored = await loadAccount(userId);
    const refusedNow = refusal(stored, answer, withGroup);
    if (refusedNow) return refusedNow;
    if (stored.adultStatus === answer.adultStatus && stored.ageGroup === answer.ageGroup) {
      return saved(stored, stored.adultStatusSetAt);
    }
    return jsonResponse(409, {
      error: "ADULT_STATUS_CHANGED",
      message: "A different age answer was saved for this account at the same time.",
    });
  } catch (error) {
    console.error("adultAttestation failed", error);
    return jsonResponse(500, { error: "Internal server error" });
  }
}

export default { handler };
