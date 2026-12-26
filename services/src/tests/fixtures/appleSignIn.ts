/**
 * Test helpers for Sign in with Apple: RSA keys made here in the form Apple publishes its own, tokens signed with
 * them, and an in-memory code table that honours the exact expressions the code sends. No key, ID or address is real.
 */

import { constants, generateKeyPairSync, sign as signBytes, type KeyObject } from "node:crypto";
import type { AttributeValue, PutItemCommandInput, UpdateItemCommandInput } from "@aws-sdk/client-dynamodb";
import { AppleKeyCache, type AppleKeySource } from "../../shared/appleSignIn/appleKeys";
import { APPLE_ISSUER } from "../../shared/appleSignIn/identityToken";
import { conditionalCheckFailed, evaluateCondition } from "./dynamoCondition";

export const NOW = new Date("2027-01-21T15:00:00.000Z");
export const NOW_SECONDS = NOW.getTime() / 1000;
export const APP_ID = "test.app.example";
export const SALT = "test-salt";
export const PERSON = "000001.0123456789abcdef0123456789abcdef.0001";
export const OTHER_PERSON = "000002.fedcba9876543210fedcba9876543210.0002";

export interface TestKey {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** As Apple lists it. */
  published: Record<string, unknown>;
}

export const makeAppleKey = (kid: string, modulusLength = 2048): TestKey => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength });
  return {
    privateKey,
    publicKey,
    published: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" },
  };
};

export const encodeJson = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

/** The claims of a good token, as Apple writes them. `undefined` in `changes` removes a claim. */
export const appleClaims = (nonce: string, changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  iss: APPLE_ISSUER,
  aud: APP_ID,
  exp: NOW_SECONDS + 24 * 60 * 60,
  iat: NOW_SECONDS - 5,
  sub: PERSON,
  nonce,
  nonce_supported: true,
  email: "reader@mail.example",
  email_verified: "true",
  auth_time: NOW_SECONDS - 5,
  ...changes,
});

export const signToken = (
  key: TestKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): string => {
  const signed = `${encodeJson({ kid: key.published.kid, alg: "RS256", ...header })}.${encodeJson(claims)}`;
  const signature = signBytes("sha256", Buffer.from(signed), {
    key: key.privateKey,
    padding: constants.RSA_PKCS1_PADDING,
  });
  return `${signed}.${signature.toString("base64url")}`;
};

export const publishing = (...keys: TestKey[]): AppleKeySource =>
  new AppleKeyCache({ fetchKeys: async () => ({ keys: keys.map((key) => key.published) }), now: () => NOW.getTime() });

type Row = Record<string, AttributeValue>;

/**
 * A table with partition key `pk` that answers PutItem and UpdateItem ("SET #a = :a, ...") as DynamoDB does: a row comes
 * back only when the call asks for it.
 */
export class FakeCodeTable {
  readonly rows = new Map<string, Row>();
  readonly inputs: (PutItemCommandInput | UpdateItemCommandInput)[] = [];
  /** Thrown by the next call, once. */
  failWith: Error | null = null;

  async send(command: unknown): Promise<unknown> {
    const { input } = command as { input: PutItemCommandInput & UpdateItemCommandInput };
    this.inputs.push(input);
    if (this.failWith) {
      const error = this.failWith;
      this.failWith = null;
      throw error;
    }
    const pk = (input.Item ?? input.Key)!.pk.S!;
    const existing = this.rows.get(pk);
    if (!evaluateCondition(existing, input)) {
      throw conditionalCheckFailed(input.ReturnValuesOnConditionCheckFailure === "ALL_OLD" ? existing : undefined);
    }
    if (input.Item) {
      this.rows.set(pk, input.Item);
      return {};
    }
    const updated: Row = { ...input.Key, ...existing };
    for (const assignment of input.UpdateExpression!.replace(/^SET /, "").split(", ")) {
      const [name, value] = assignment.split(" = ");
      updated[input.ExpressionAttributeNames![name]] = input.ExpressionAttributeValues![value];
    }
    this.rows.set(pk, updated);
    return input.ReturnValues === "ALL_NEW" ? { Attributes: updated } : {};
  }
}
