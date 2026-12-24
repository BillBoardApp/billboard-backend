import {
  BatchGetItemCommand,
  type AttributeValue,
  type DynamoDBClient,
  type TransactWriteItem,
} from "@aws-sdk/client-dynamodb";
import {
  MAX_OPEN_ACCOUNTS_PER_BLOCK,
  MAX_OPEN_ACCOUNTS_PER_BUILDING,
  OPEN_PLACE_WINDOW_MS,
  OPEN_PLACES_PER_WINDOW_BLOCK,
  OPEN_PLACES_PER_WINDOW_BUILDING,
} from "./abuseLimits";

/**
 * Places for verified accounts at one building and on one side of a block (a project decision of 2026-12-23), beside
 * the limit per unit in addressClaims.ts. A verified account without device proof (appAttest/deviceProof.ts) takes one
 * place at its building and one on its block side; an account with device proof takes none and is never held back by
 * them. The limits and the weekly allowance live in abuseLimits.ts.
 *
 * One row per building and per block side in `VerifiedAddressClaims`, member `#OPEN`:
 * - `S#<streetKey>`, the building: the matched address without its unit;
 * - `B#<blockKey>`, the block side: the street segment and side the Census Bureau matched, as a salted hash.
 * `open` is the places taken now; `over` the places given past the limit in the current window, which began at
 * `overSince` (epoch ms; 0 before the first). A full building or block gives `perWindow` more places in each window.
 *
 * A row is written only as it was read, so parallel requests cannot pass a limit together. The claim row and the
 * account's UserPII row record the place, and every release of the claim gives it back (releaseClaimParts).
 */

/** STREET_LIMITS_MODE. off: no place is read or stored. watch: counted and reported. enforce: refused when full. */
export type StreetLimitsMode = "off" | "watch" | "enforce";

export const streetLimitsMode = (value: string | undefined = process.env.STREET_LIMITS_MODE): StreetLimitsMode => {
  const mode = (value ?? "").trim().toLowerCase();
  return mode === "watch" || mode === "enforce" ? mode : "off";
};

export type PlaceScope = "building" | "block";

export interface PlaceLimit {
  max: number;
  perWindow: number;
}

export const PLACE_LIMITS: Readonly<Record<PlaceScope, PlaceLimit>> = {
  building: { max: MAX_OPEN_ACCOUNTS_PER_BUILDING, perWindow: OPEN_PLACES_PER_WINDOW_BUILDING },
  block: { max: MAX_OPEN_ACCOUNTS_PER_BLOCK, perWindow: OPEN_PLACES_PER_WINDOW_BLOCK },
};

export const PLACE_MEMBER = "#OPEN";

/** The claim key of a block side's place row. */
export const blockPlaceKey = (blockKey: string): string => `B#${blockKey}`;

type Item = Record<string, AttributeValue>;

export interface PlaceState {
  open: number;
  over: number;
  overSince: number;
}

const placeTableKey = (claimKey: string): Item => ({ claimKey: { S: claimKey }, member: { S: PLACE_MEMBER } });

/** The place rows for these claim keys, strongly consistent; a missing row is absent from the map. */
export async function readPlaces(
  db: Pick<DynamoDBClient, "send">,
  tableName: string,
  claimKeys: readonly string[],
): Promise<Map<string, PlaceState>> {
  const places = new Map<string, PlaceState>();
  if (claimKeys.length === 0) return places;
  const result = await db.send(
    new BatchGetItemCommand({
      RequestItems: {
        [tableName]: {
          Keys: claimKeys.map(placeTableKey),
          ProjectionExpression: "#k, #open, #over, #since",
          ExpressionAttributeNames: { "#k": "claimKey", "#open": "open", "#over": "over", "#since": "overSince" },
          ConsistentRead: true,
        },
      },
    }),
  );
  if (result.UnprocessedKeys?.[tableName]?.Keys?.length) throw new Error("The address places could not be read");
  for (const item of result.Responses?.[tableName] ?? []) {
    if (!item.claimKey?.S) continue;
    places.set(item.claimKey.S, {
      open: Number(item.open?.N ?? 0),
      over: Number(item.over?.N ?? 0),
      overSince: Number(item.overSince?.N ?? 0),
    });
  }
  return places;
}

/** The row after one more place, and whether there was none left to give (`full`; watch gives it anyway). */
export function takePlace(
  current: PlaceState | undefined,
  limit: PlaceLimit,
  nowMs: number,
): { next: PlaceState; full: boolean } {
  const { open, over, overSince } = current ?? { open: 0, over: 0, overSince: 0 };
  if (open < limit.max) return { next: { open: open + 1, over, overSince }, full: false };
  if (nowMs - overSince >= OPEN_PLACE_WINDOW_MS) {
    return { next: { open: open + 1, over: 1, overSince: nowMs }, full: limit.perWindow < 1 };
  }
  return { next: { open: open + 1, over: over + 1, overSince }, full: over >= limit.perWindow };
}

/** Writes `next` while the row is still exactly `current`. */
export function takePlaceItem(
  tableName: string,
  claimKey: string,
  current: PlaceState | undefined,
  next: PlaceState,
): TransactWriteItem {
  return {
    Update: {
      TableName: tableName,
      Key: placeTableKey(claimKey),
      UpdateExpression: "SET #open = :open, #over = :over, #since = :since",
      ConditionExpression: current
        ? "#open = :seenOpen AND #over = :seenOver AND #since = :seenSince"
        : "attribute_not_exists(#open)",
      ExpressionAttributeNames: { "#open": "open", "#over": "over", "#since": "overSince" },
      ExpressionAttributeValues: {
        ":open": { N: String(next.open) },
        ":over": { N: String(next.over) },
        ":since": { N: String(next.overSince) },
        ...(current
          ? {
              ":seenOpen": { N: String(current.open) },
              ":seenOver": { N: String(current.over) },
              ":seenSince": { N: String(current.overSince) },
            }
          : {}),
      },
    },
  };
}

/** Gives one place back, only while the row counts any. */
export function releasePlaceItem(tableName: string, claimKey: string): TransactWriteItem {
  return {
    Update: {
      TableName: tableName,
      Key: placeTableKey(claimKey),
      UpdateExpression: "SET #open = #open - :one",
      ConditionExpression: "#open > :zero",
      ExpressionAttributeNames: { "#open": "open" },
      ExpressionAttributeValues: { ":zero": { N: "0" }, ":one": { N: "1" } },
    },
  };
}
