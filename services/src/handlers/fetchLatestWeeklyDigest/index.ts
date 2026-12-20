import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { WeeklyDigestSnapshotDao } from "../../adapters/weeklyDigestSnapshotDao";
import type { WeeklyDigest } from "../../models/weeklyDigest";
import { emptyJsonResponse, getAuthenticatedUserId, jsonResponse } from "../../shared/apiGateway";
import { APP_VERSION_HEADER, isBelowMinimumVersion, readHeader } from "../../shared/appAttest/wire";
import { logger } from "../../shared/logger";
import { emitEmbeddedMetrics } from "../../shared/metrics";
import { weeklyDigestHeadline, yourBillsHeadlineCounts } from "../../shared/weeklyDigestBuilder";
import { latestPublishedWindow } from "../../shared/weeklyDigestSchedule";

const TABLE_NAME = process.env.TABLE_NAME;
const PARTITION_KEY = process.env.PARTITION_KEY ?? "userId";
const SORT_KEY = process.env.SORT_KEY ?? "publishedAt";
const METRIC_NAMESPACE = "BillBoard/WeeklyDigest";

const dynamo = new DynamoDBClient({});
const snapshotDao = new WeeklyDigestSnapshotDao(dynamo, {
  tableName: TABLE_NAME,
  partitionKey: PARTITION_KEY,
  sortKey: SORT_KEY,
});

/**
 * UX-28, approved 2026-11-23: app 1.3 adds ?trigger=push to the brief fetch it makes after a tap on the Sunday push. Each
 * such fetch adds 1 to WeeklyBriefOpenedFromPush (BillBoard/WeeklyDigest), a count beside WeeklyBriefPushesSent. The
 * metric line carries no user id, and nothing is stored.
 */
const countPushOpen = (event: APIGatewayProxyEvent): void => {
  if (event?.queryStringParameters?.trigger?.trim() !== "push") return;
  emitEmbeddedMetrics(METRIC_NAMESPACE, [{ name: "WeeklyBriefOpenedFromPush", value: 1 }]);
};

/**
 * UX-41 concept 4: a brief can hold Your bills this week alone, with no section (a bill the reader voted on that no
 * section shows). Apps 1.1 and 1.2 never read `yourBills` and would show it as an empty brief, so they get no brief, as
 * they did before Your bills; app 1.3 and later (X-Billboard-App-Version) get it.
 */
const YOUR_BILLS_MIN_APP_VERSION = "1.3";

const showsYourBills = (event: APIGatewayProxyEvent): boolean =>
  !isBelowMinimumVersion(readHeader(event, APP_VERSION_HEADER), YOUR_BILLS_MIN_APP_VERSION);

const servesTo = (event: APIGatewayProxyEvent, digest: WeeklyDigest): boolean =>
  (digest.sections ?? []).length > 0 || showsYourBills(event);

/**
 * Project decision of 2026-12-19: app 1.3 shows a bill the reader voted on once, under Your bills this week, and takes
 * it out of the sections, so the stored headline, which counts the sections, did not match the page under it. App 1.3
 * and later get a headline that counts what they show. Everything else is as stored, and apps 1.1 and 1.2, which show
 * the sections whole, keep the stored headline.
 */
const withHeadlineFor = (event: APIGatewayProxyEvent, digest: WeeklyDigest): WeeklyDigest => {
  const counts = showsYourBills(event) ? yourBillsHeadlineCounts(digest) : null;
  return counts ? { ...digest, summary: weeklyDigestHeadline(counts) } : digest;
};

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  logger.resetContext();
  try {
    const userId = getAuthenticatedUserId(event);
    if (!userId) {
      return jsonResponse(401, { message: "Unauthorized (missing authorizer claims)" });
    }

    countPushOpen(event);

    const window = latestPublishedWindow(new Date());
    const stored = await snapshotDao.get(userId, window.id);
    if (!stored || !servesTo(event, stored)) {
      return emptyJsonResponse();
    }

    return jsonResponse(200, withHeadlineFor(event, stored));
  } catch (error) {
    console.error("fetchLatestWeeklyDigest failed", error);
    return jsonResponse(500, { error: "Internal server error" });
  }
}

export default { handler };
