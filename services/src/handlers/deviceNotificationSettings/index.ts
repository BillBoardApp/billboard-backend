import { type AttributeValue, DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { loadUserEligibility, toForbiddenResponse, writeEligibilityBlockReason } from "../../shared/adultEligibility";

const TABLE_NAME = process.env.TABLE_NAME!;
const PARTITION_KEY = process.env.PARTITION_KEY!;
const SORT_KEY = process.env.SORT_KEY!;
const PII_TABLE_NAME = process.env.PII_TABLE_NAME;
const PII_PARTITION_KEY = process.env.PII_PARTITION_KEY ?? PARTITION_KEY;
const NOTIFICATIONS_ENABLED_ATTRIBUTE = process.env.NOTIFICATIONS_ENABLED_ATTRIBUTE ?? "notificationsEnabled";
const NOTIFY_NEW_ATTRIBUTE = process.env.NOTIFY_NEW_ATTRIBUTE ?? "notifyNew";
const NOTIFY_UPDATED_ATTRIBUTE = process.env.NOTIFY_UPDATED_ATTRIBUTE ?? "notifyUpdated";
const NOTIFY_ALERT_ATTRIBUTE = process.env.NOTIFY_ALERT_ATTRIBUTE ?? "notifyAlert";
const NOTIFY_PASSED_ATTRIBUTE = process.env.NOTIFY_PASSED_ATTRIBUTE ?? "notifyPassed";
const NOTIFY_FAILED_ATTRIBUTE = process.env.NOTIFY_FAILED_ATTRIBUTE ?? "notifyFailed";
/**
 * UX-28: the Sunday Weekly Brief push. Unlike the five bill types it has no default: it is stored only once an app
 * (1.3 or later) writes it, and the push goes only to a device whose row says true (a project decision of 2026-11-23). GET returns it only
 * when stored, and a PUT keeps a stored value, so a 1.1 or 1.2 PUT (which never sends it) neither creates nor drops it.
 */
const NOTIFY_WEEKLY_BRIEF_ATTRIBUTE = process.env.NOTIFY_WEEKLY_BRIEF_ATTRIBUTE ?? "notifyWeeklyBrief";

const db = new DynamoDBClient({});

type DeviceNotificationSettings = {
  notificationsEnabled: boolean;
  notifyNew: boolean;
  notifyUpdated: boolean;
  notifyAlert: boolean;
  notifyPassed: boolean;
  notifyFailed: boolean;
  /** Undefined when the row has never stored it. */
  notifyWeeklyBrief?: boolean;
};

const DEFAULT_SETTINGS: DeviceNotificationSettings = {
  notificationsEnabled: true,
  notifyNew: true,
  notifyUpdated: true,
  notifyAlert: true,
  notifyPassed: true,
  notifyFailed: true,
};

function json(statusCode: number, payload: unknown) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}

function getUserSub(event: APIGatewayProxyEvent): string | undefined {
  return event?.requestContext?.authorizer?.claims?.sub || event?.requestContext?.authorizer?.jwt?.claims?.sub;
}

function attrToBool(attr: AttributeValue | undefined): boolean | null {
  if (!attr) return null;
  if (typeof attr.BOOL === "boolean") return attr.BOOL;
  if (typeof attr.S === "string") {
    const lowered = attr.S.trim().toLowerCase();
    if (lowered === "true") return true;
    if (lowered === "false") return false;
  }
  if (typeof attr.N === "string") {
    if (attr.N === "1") return true;
    if (attr.N === "0") return false;
  }
  return null;
}

function readSettingsFromItem(item?: Record<string, AttributeValue>): DeviceNotificationSettings {
  return {
    notificationsEnabled: attrToBool(item?.[NOTIFICATIONS_ENABLED_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notificationsEnabled,
    notifyNew: attrToBool(item?.[NOTIFY_NEW_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notifyNew,
    notifyUpdated: attrToBool(item?.[NOTIFY_UPDATED_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notifyUpdated,
    notifyAlert: attrToBool(item?.[NOTIFY_ALERT_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notifyAlert,
    notifyPassed: attrToBool(item?.[NOTIFY_PASSED_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notifyPassed,
    notifyFailed: attrToBool(item?.[NOTIFY_FAILED_ATTRIBUTE]) ?? DEFAULT_SETTINGS.notifyFailed,
    ...weeklyBriefSettingOf(item),
  };
}

/** The stored Weekly Brief flag, or nothing when the row has none (or one that is not a boolean). */
function weeklyBriefSettingOf(
  item?: Record<string, AttributeValue>,
): Pick<DeviceNotificationSettings, "notifyWeeklyBrief"> {
  return weeklyBriefSettingOrNone(attrToBool(item?.[NOTIFY_WEEKLY_BRIEF_ATTRIBUTE]) ?? undefined);
}

function weeklyBriefSettingOrNone(value: boolean | undefined): Pick<DeviceNotificationSettings, "notifyWeeklyBrief"> {
  return value === undefined ? {} : { notifyWeeklyBrief: value };
}

/** A switch for `switchesUpdate`: its attribute, the body's value (undefined when left out), and its default if any. */
type SwitchUpdate = [attribute: string, value: boolean | undefined, defaultValue: boolean | undefined];

/**
 * The PUT's UpdateItem parts: each switch the body sends is set; one it leaves out is kept, or set to its default on a
 * row that has none (as the earlier whole-row write stored every default); one with no default (the Weekly Brief flag)
 * is left alone. Every name goes through a placeholder, and only names the expression uses are passed.
 */
function switchesUpdate(switches: readonly SwitchUpdate[], updatedAt: string) {
  const names: Record<string, string> = { "#updatedAt": "updatedAt" };
  const values: Record<string, AttributeValue> = { ":updatedAt": { S: updatedAt } };
  const sets = ["#updatedAt = :updatedAt"];
  switches.forEach(([attribute, value, defaultValue], index) => {
    const name = `#s${index}`;
    if (value !== undefined) {
      values[`:s${index}`] = { BOOL: value };
      sets.push(`${name} = :s${index}`);
    } else if (defaultValue !== undefined) {
      values[`:d${index}`] = { BOOL: defaultValue };
      sets.push(`${name} = if_not_exists(${name}, :d${index})`);
    } else {
      return;
    }
    names[name] = attribute;
  });
  return {
    UpdateExpression: `SET ${sets.join(", ")}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

function responsePayload(deviceId: string, settings: DeviceNotificationSettings) {
  return {
    device_id: deviceId,
    notifications_enabled: settings.notificationsEnabled,
    notify_new: settings.notifyNew,
    notify_updated: settings.notifyUpdated,
    notify_alert: settings.notifyAlert,
    notify_passed: settings.notifyPassed,
    notify_failed: settings.notifyFailed,
    ...(settings.notifyWeeklyBrief === undefined ? {} : { notify_weekly_brief: settings.notifyWeeklyBrief }),
  };
}

function extractDeviceId(event: APIGatewayProxyEvent, body: Record<string, unknown> | undefined): string {
  const fromQuery = event?.queryStringParameters?.device_id;
  const fromBody = body?.device_id;
  const raw = typeof fromBody === "string" && fromBody.trim().length > 0 ? fromBody : fromQuery;
  return typeof raw === "string" ? raw.trim() : "";
}

function parseOptionalBool(value: unknown): boolean | undefined {
  if (typeof value === "undefined") return undefined;
  if (typeof value !== "boolean") {
    throw new Error("Expected boolean");
  }
  return value;
}

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  try {
    const userId = getUserSub(event);
    if (!userId) {
      return json(401, { error: "Unauthorized" });
    }

    const method = String(event?.httpMethod ?? "").toUpperCase();

    if (method === "GET") {
      const deviceId = extractDeviceId(event, undefined);
      if (!deviceId) {
        return json(400, { error: "Missing device_id" });
      }

      const existing = await db.send(
        new GetItemCommand({
          TableName: TABLE_NAME,
          Key: {
            [PARTITION_KEY]: { S: userId },
            [SORT_KEY]: { S: deviceId },
          },
          ConsistentRead: true,
        }),
      );

      const settings = readSettingsFromItem(existing.Item);
      return json(200, responsePayload(deviceId, settings));
    }

    if (method === "PUT") {
      const eligibility = await loadUserEligibility({
        db,
        piiTableName: PII_TABLE_NAME,
        piiPartitionKey: PII_PARTITION_KEY,
        userId,
      });
      const blockedReason = writeEligibilityBlockReason(eligibility);
      if (blockedReason) {
        return toForbiddenResponse(blockedReason);
      }

      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(event?.body ?? "{}");
      } catch {
        return json(400, { error: "Invalid JSON body" });
      }

      const deviceId = extractDeviceId(event, body);
      if (!deviceId) {
        return json(400, { error: "Missing device_id" });
      }

      let notificationsEnabled: boolean | undefined;
      let notifyNew: boolean | undefined;
      let notifyUpdated: boolean | undefined;
      let notifyAlert: boolean | undefined;
      let notifyPassed: boolean | undefined;
      let notifyFailed: boolean | undefined;
      let notifyWeeklyBrief: boolean | undefined;

      try {
        notificationsEnabled = parseOptionalBool(body.notifications_enabled);
        notifyNew = parseOptionalBool(body.notify_new);
        notifyUpdated = parseOptionalBool(body.notify_updated);
        notifyAlert = parseOptionalBool(body.notify_alert);
        notifyPassed = parseOptionalBool(body.notify_passed);
        notifyFailed = parseOptionalBool(body.notify_failed);
        notifyWeeklyBrief = parseOptionalBool(body.notify_weekly_brief);
      } catch {
        return json(400, {
          error:
            "Invalid boolean field. Expected booleans for notifications_enabled/notify_new/notify_updated/notify_alert/notify_passed/notify_failed/notify_weekly_brief",
        });
      }

      // One UpdateItem that sets only the switches, never a whole-row replace: a registerUserDevice call at the same
      // moment (a new token) keeps its endpoint, and this PUT keeps the switches it sends, the Weekly Brief flag
      // included. A switch the body leaves out keeps its stored value, or takes its default on a row without one; the
      // Weekly Brief flag has no default, so a body without it (1.1, 1.2) never creates it.
      const updated = await db.send(
        new UpdateItemCommand({
          TableName: TABLE_NAME,
          Key: {
            [PARTITION_KEY]: { S: userId },
            [SORT_KEY]: { S: deviceId },
          },
          ...switchesUpdate(
            [
              [NOTIFICATIONS_ENABLED_ATTRIBUTE, notificationsEnabled, DEFAULT_SETTINGS.notificationsEnabled],
              [NOTIFY_NEW_ATTRIBUTE, notifyNew, DEFAULT_SETTINGS.notifyNew],
              [NOTIFY_UPDATED_ATTRIBUTE, notifyUpdated, DEFAULT_SETTINGS.notifyUpdated],
              [NOTIFY_ALERT_ATTRIBUTE, notifyAlert, DEFAULT_SETTINGS.notifyAlert],
              [NOTIFY_PASSED_ATTRIBUTE, notifyPassed, DEFAULT_SETTINGS.notifyPassed],
              [NOTIFY_FAILED_ATTRIBUTE, notifyFailed, DEFAULT_SETTINGS.notifyFailed],
              [NOTIFY_WEEKLY_BRIEF_ATTRIBUTE, notifyWeeklyBrief, undefined],
            ],
            new Date().toISOString(),
          ),
          ReturnValues: "ALL_NEW",
        }),
      );

      return json(200, responsePayload(deviceId, readSettingsFromItem(updated.Attributes)));
    }

    return json(405, { error: "Method not allowed" });
  } catch (error) {
    console.error("Error in deviceNotificationSettings:", error);
    return json(500, { error: "Internal server error" });
  }
}
