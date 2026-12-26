/**
 * The one-time codes behind Sign in with Apple (UX-40). There are two sorts, and both are 32 random bytes that work
 * once, for a few minutes, for one purpose:
 *
 * - a request code starts a sign-in. The app gives Apple its nonce (nonceFor) and sends the code itself back with
 *   Apple's answer, which proves the answer is to this request and not a copy of an older one;
 * - a ticket ends it. It is what the app shows Cognito, instead of a password or an emailed code, once Apple's answer
 *   has passed. tickets.ts has the rules for each kind.
 *
 * The table (partition key `pk`, TTL attribute `ttl`) keeps only a code's SHA-256, so reading the table gives nobody
 * a code that works:
 *
 *   CODE#<sha256>   purpose, boundTo, appleIdKey? (tickets), createdAt, expiresAt (epoch s), ttl, usedAt?, usedBy?
 *
 * Every rule is in the one conditional write that marks a code used, so two uses at the same moment cannot both
 * pass. DynamoDB may delete an expired row late: `expiresAt` decides, never the row being gone.
 *
 * Nothing here opens a connection: the table client is passed in. An error from it is thrown, and callers must refuse.
 */

import { randomBytes } from "node:crypto";
import { PutItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { isConditionalCheckFailed, type DynamoSender } from "../appAttest/store";
import { base64url, decodeBase64url, sha256 } from "../appAttest/wire";

/** What a code is good for. A step accepts only its own purpose, so no code can stand in for another. */
export type CodePurpose = "request" | "connect_request" | "sign_in" | "sign_up" | "connect";

export const CODE_LIFETIME_SECONDS: Readonly<Record<CodePurpose, number>> = {
  // The time a person may spend on Apple's sheet.
  request: 10 * 60,
  connect_request: 10 * 60,
  // Tickets.
  sign_in: 5 * 60,
  sign_up: 5 * 60,
  connect: 5 * 60,
};

/** Who may use a code. A request code from someone not signed in yet has nobody to be bound to. */
export type CodeHolder = "ANYONE" | `ACCOUNT#${string}` | `EMAIL#${string}`;

export const accountHolder = (accountId: string): CodeHolder => {
  if (!accountId) throw new Error("An account ID is required");
  return `ACCOUNT#${accountId}`;
};

const CODE_BYTES = 32;

export const newCode = (): string => base64url(randomBytes(CODE_BYTES));

/** A code's SHA-256, or null for text that newCode cannot have made (another spelling of the same bytes included). */
const codeHash = (code: unknown): string | null => {
  const bytes = typeof code === "string" && code.length <= 64 ? decodeBase64url(code) : null;
  return bytes?.length === CODE_BYTES && base64url(bytes) === code ? base64url(sha256(code)) : null;
};

/**
 * The nonce the app gives Apple for a request code: base64url(SHA-256(code)). Apple copies it into the token, so a
 * token that leaks still does not contain the code that has to come with it. Null for text that is not a code.
 */
export const nonceFor = codeHash;

export interface CodeUse {
  code: unknown;
  purpose: CodePurpose;
  boundTo: CodeHolder;
  /** When the caller also knows whose Apple Account this is: a code made for another one is refused. */
  appleIdKey?: string;
  /**
   * Names this one attempt. The same attempt may come twice, because Cognito calls a step again when an answer is
   * slow: that is not a second use. So it must differ between attempts, and must never be only the account.
   */
  usedBy: string;
  now: Date;
}

export type CodeRefusal = "unknown" | "wrong_purpose" | "wrong_holder" | "other_person" | "expired" | "used";

export type CodeUseResult = { ok: true; appleIdKey?: string } | { ok: false; reason: CodeRefusal };

const epochSeconds = (now: Date): number => Math.floor(now.getTime() / 1000);

export class OneTimeCodes {
  constructor(
    private readonly tableName: string,
    private readonly client: DynamoSender,
  ) {}

  /** Makes a code and stores its hash. `appleIdKey` (appleIdKeyFor) says whose ticket it is. */
  async create(input: {
    purpose: CodePurpose;
    boundTo: CodeHolder;
    appleIdKey?: string;
    now: Date;
  }): Promise<{ code: string; expiresAt: Date }> {
    const code = newCode();
    const expiresAt = epochSeconds(input.now) + CODE_LIFETIME_SECONDS[input.purpose];
    try {
      await this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: {
            pk: { S: `CODE#${codeHash(code)}` },
            purpose: { S: input.purpose },
            boundTo: { S: input.boundTo },
            ...(input.appleIdKey ? { appleIdKey: { S: input.appleIdKey } } : {}),
            createdAt: { S: input.now.toISOString() },
            expiresAt: { N: String(expiresAt) },
            ttl: { N: String(expiresAt) },
          },
          // Without it, a copy of this write that arrives late could make a used code new again.
          ConditionExpression: "attribute_not_exists(#pk)",
          ExpressionAttributeNames: { "#pk": "pk" },
        }),
      );
    } catch (error) {
      // The SDK sends a write again when the answer is late. The row it then finds is this one: a code is 32 random
      // bytes, so nobody else has made it.
      if (!isConditionalCheckFailed(error)) throw error;
    }
    return { code, expiresAt: new Date(expiresAt * 1000) };
  }

  /**
   * Uses a code up. The refusal reasons are for our logs: a caller tells the app one thing for all of them, so that
   * nobody can learn about a code by trying it.
   */
  async use(input: CodeUse): Promise<CodeUseResult> {
    if (!input.usedBy) throw new Error("A code use must name its attempt");
    const hash = codeHash(input.code);
    if (!hash) return { ok: false, reason: "unknown" };
    const nowSeconds = epochSeconds(input.now);
    try {
      const result = (await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: { pk: { S: `CODE#${hash}` } },
          UpdateExpression: "SET #usedAt = :usedAt, #usedBy = :usedBy",
          ConditionExpression:
            "attribute_exists(#pk) AND #purpose = :purpose AND #boundTo = :boundTo AND #expiresAt > :now" +
            (input.appleIdKey === undefined ? "" : " AND #appleIdKey = :appleIdKey") +
            " AND (attribute_not_exists(#usedAt) OR #usedBy = :usedBy)",
          ExpressionAttributeNames: {
            "#pk": "pk",
            "#purpose": "purpose",
            "#boundTo": "boundTo",
            "#expiresAt": "expiresAt",
            "#usedAt": "usedAt",
            "#usedBy": "usedBy",
            ...(input.appleIdKey === undefined ? {} : { "#appleIdKey": "appleIdKey" }),
          },
          ExpressionAttributeValues: {
            ":purpose": { S: input.purpose },
            ":boundTo": { S: input.boundTo },
            ":now": { N: String(nowSeconds) },
            ":usedAt": { S: input.now.toISOString() },
            ":usedBy": { S: input.usedBy },
            ...(input.appleIdKey === undefined ? {} : { ":appleIdKey": { S: input.appleIdKey } }),
          },
          ReturnValues: "ALL_NEW",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      )) as { Attributes?: { appleIdKey?: { S?: string } } };
      const appleIdKey = result.Attributes?.appleIdKey?.S;
      return { ok: true, ...(appleIdKey ? { appleIdKey } : {}) };
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
      const row = error.Item;
      if (!row) return { ok: false, reason: "unknown" };
      if (row.purpose?.S !== input.purpose) return { ok: false, reason: "wrong_purpose" };
      if (row.boundTo?.S !== input.boundTo) return { ok: false, reason: "wrong_holder" };
      if (input.appleIdKey !== undefined && row.appleIdKey?.S !== input.appleIdKey) {
        return { ok: false, reason: "other_person" };
      }
      if (!(Number(row.expiresAt?.N) > nowSeconds)) return { ok: false, reason: "expired" };
      return { ok: false, reason: "used" };
    }
  }
}
