/**
 * The trial's routes (an HTTP API of its own):
 *
 *   POST /apple/request    starts a sign-in: a request code, and the nonce the app gives Apple
 *   POST /apple/answer     {requestCode, identityToken, authorizationCode}: checks Apple's answer and gives a ticket
 *   POST /apple/notices    {payload}: Apple's own notices, signed by Apple
 *   GET /account           (signed in) what the trial has to show about the account
 *   DELETE /account        (signed in) tells Apple to disconnect, then deletes the connection and the account
 *
 * A failure tells the app only whether to try again. The log has the reason and never an address, an Apple ID, a
 * ticket or a token.
 *
 * Environment: TRIAL_TABLE_NAME, TRIAL_SALT, USER_POOL_ID, APPLE_APP_ID, APPLE_KEY_SECRET_NAME, NEW_APPLE_ACCOUNTS
 * (on or off: off when the pool's sign-up step is off, because nothing would read a new person's ticket).
 */

import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { logger } from "../../shared/logger";
import { AppleServer } from "./appleServer";
import {
  APPLE_ISSUER,
  AppleKeyCache,
  OneTimeCodes,
  answerFor,
  appleIdKeyFor,
  checkAppleAnswer,
  emailHolder,
  emailSpellings,
  nonceFor,
  readSignedClaims,
  verifyIdentityToken,
} from "./checks";
import { requiredEnv } from "./env";
import { TrialTable, trialTableClient } from "./table";

const tableName = requiredEnv("TRIAL_TABLE_NAME");
const salt = requiredEnv("TRIAL_SALT");
const userPoolId = requiredEnv("USER_POOL_ID");
const appId = requiredEnv("APPLE_APP_ID");

const cognito = new CognitoIdentityProviderClient({ maxAttempts: 2 });
const client = trialTableClient();
const table = new TrialTable(tableName, client);
const codes = new OneTimeCodes(tableName, client);
const apple = new AppleServer({
  appId,
  secretName: requiredEnv("APPLE_KEY_SECRET_NAME"),
  secrets: new SecretsManagerClient({ maxAttempts: 2 }),
});
const keys = new AppleKeyCache({ fetchKeys: (signal) => apple.fetchKeys(signal) });

/** What is read of an HTTP API event (payload format 2.0). */
export interface TrialRequest {
  routeKey: string;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: { authorizer?: { jwt?: { claims?: Record<string, unknown> } } };
}

type Reply = APIGatewayProxyStructuredResultV2;

const MAX_BODY_LENGTH = 32 * 1024;

const reply = (statusCode: number, body: Record<string, unknown>): Reply => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

/**
 * A fault in our own key is a 500 and everything the app may try again is a 503: Apple being slow or down, or a key
 * Apple added a moment ago, which we may not have yet. Everything else is a refusal.
 */
const refuse = (what: string, reason: string): Reply => {
  logger.warn(`Trial ${what} refused`, { reason });
  if (reason === "our_key") return reply(500, { error: "TRY_AGAIN" });
  return /(^|_)(keys_unavailable|apple_unavailable|unknown_key)$/.test(reason)
    ? reply(503, { error: "APPLE_UNAVAILABLE" })
    : reply(401, { error: "APPLE_SIGN_IN_REFUSED" });
};

const readBody = (request: TrialRequest): Record<string, unknown> => {
  const { body = "", isBase64Encoded } = request;
  if (body.length > MAX_BODY_LENGTH) return {};
  try {
    const parsed: unknown = JSON.parse(isBase64Encoded ? Buffer.from(body, "base64").toString("utf8") : body);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

interface Account {
  accountId: string;
  signInName: string;
  confirmed: boolean;
  emailVerified: boolean;
}

/** An account by its ID or its email address; null when there is none. */
const findAccount = async (username: string): Promise<Account | null> => {
  try {
    const user = await cognito.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }));
    const attribute = (name: string) => user.UserAttributes?.find((candidate) => candidate.Name === name)?.Value;
    return {
      accountId: attribute("sub") ?? "",
      signInName: user.Username ?? "",
      confirmed: user.UserStatus !== "UNCONFIRMED",
      emailVerified: attribute("email_verified") === "true",
    };
  } catch (error) {
    if ((error as { name?: unknown }).name === "UserNotFoundException") return null;
    throw error;
  }
};

const deleteAccount = (username: string) =>
  cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));

const start = async (): Promise<Reply> => {
  const { code, expiresAt } = await codes.create({ purpose: "request", boundTo: "ANYONE", now: new Date() });
  return reply(200, { requestCode: code, nonce: nonceFor(code), expiresAt: expiresAt.toISOString() });
};

const answer = async (request: TrialRequest): Promise<Reply> => {
  const { requestCode, identityToken, authorizationCode } = readBody(request);
  const checked = await checkAppleAnswer(
    { requestCode, identityToken, audience: appId, purpose: "request", boundTo: "ANYONE", now: new Date() },
    { keys, codes },
  );
  if (!checked.ok) return refuse("answer", checked.reason);
  const { identity } = checked;

  // Apple's one-time code must belong to the person of the token beside it.
  const exchanged = await apple.exchange(authorizationCode);
  if (!exchanged.ok) return refuse("answer", exchanged.reason);
  const same = await verifyIdentityToken(
    {
      token: exchanged.idToken,
      audience: appId,
      nonce: nonceFor(requestCode) ?? "",
      now: new Date(),
      appleId: identity.appleId,
    },
    keys,
  );
  if (!same.ok) return refuse("answer", `exchange_${same.reason}`);

  const now = new Date();
  const appleIdKey = appleIdKeyFor(identity.appleId, salt);
  const connection = await table.connectionOf(appleIdKey);
  const connected = connection && (await findAccount(connection.accountId));
  if (connection && !connected) await table.disconnect(appleIdKey, connection.accountId);

  let sameEmail: string | null = null;
  if (!connected && identity.email !== null) {
    for (const spelling of emailSpellings(identity.email)) {
      const holder = await findAccount(spelling);
      // A half-finished sign-up is removed, never confirmed: somebody else may have chosen its password.
      if (holder && !holder.confirmed) await deleteAccount(holder.signInName);
      else if (holder?.emailVerified) sameEmail ??= holder.signInName;
    }
  }

  const given = answerFor(identity, { connected: connected?.signInName ?? null, sameEmail }, salt);
  const sameAddress =
    connection && identity.email !== null ? emailHolder(identity.email, salt) === connection.emailHolder : null;
  logger.info("Trial answer", {
    answer: given.answer,
    hidden: identity.emailIsHidden,
    ...(connected ? { cameBackAfterStopping: connection.stoppedAt !== null, sameAddress } : {}),
  });
  if (connected && connection.stoppedAt !== null) await table.setStopped(appleIdKey, null);

  const mayStart = requiredEnv("NEW_APPLE_ACCOUNTS") === "on";
  // Connecting an existing account is not part of the trial, so that answer comes without its ticket.
  if (given.answer === "email_needed" || given.answer === "email_in_use" || (given.answer === "new" && !mayStart)) {
    // No account comes of this, so no deletion would ever disconnect it at Apple. Do it now, and keep no token: Apple
    // ends every one it gave us for this person.
    await apple.revoke(exchanged.refreshToken);
    await table.deleteRefreshToken(appleIdKey);
    return reply(200, { answer: given.answer === "new" ? "not_available" : given.answer });
  }
  await table.saveRefreshToken(appleIdKey, exchanged.refreshToken, now);
  const { code, expiresAt } = await codes.create({ ...given.ticket, appleIdKey, now });
  return reply(200, {
    answer: given.answer,
    ticket: code,
    expiresAt: expiresAt.toISOString(),
    ...(given.answer === "known"
      ? { signInName: connected?.signInName }
      : { email: identity.email, emailIsHidden: identity.emailIsHidden }),
  });
};

/** When Apple says it happened: in seconds on Apple's page, and read as milliseconds when it is too large for that. */
const timeOf = (event: Record<string, unknown> | null): Date => {
  const time = Number(event?.event_time);
  if (!(time > 0 && time < 1e13)) return new Date();
  return new Date(time < 1e11 ? time * 1000 : time);
};

const notice = async (request: TrialRequest): Promise<Reply> => {
  const read = await readSignedClaims(readBody(request).payload, keys);
  if (!read.ok) return refuse("notice", read.reason);
  const { iss, aud, events } = read.claims;
  if (iss !== APPLE_ISSUER || aud !== appId) return refuse("notice", "not_for_this_app");
  // Apple's page shows an object; its server may send the same object as text.
  const event = (typeof events === "string" ? JSON.parse(events) : events) as Record<string, unknown> | null;
  const type = String(event?.type);
  const appleIdKey = appleIdKeyFor(String(event?.sub), salt);
  let late: boolean | undefined;
  let known: boolean | undefined;
  if (type === "consent-revoked" || type === "account-deleted") {
    const stoppedAt = timeOf(event);
    // A notice can arrive after the person is back. It must not take the new token, which deletion needs.
    late = !(await table.deleteRefreshToken(appleIdKey, stoppedAt));
    if (!late) known = await table.setStopped(appleIdKey, stoppedAt);
  }
  logger.info("Trial notice", { type: /^[a-z-]{1,40}$/.test(type) ? type : "other", late, known });
  return reply(200, {});
};

/** The caller's account ID, from the token the API has already checked. */
const callerOf = (request: TrialRequest): string => {
  const sub = request.requestContext?.authorizer?.jwt?.claims?.sub;
  if (typeof sub !== "string" || sub === "") throw new Error("A signed-in route was called without its authorizer");
  return sub;
};

const showAccount = async (request: TrialRequest): Promise<Reply> => {
  const accountId = callerOf(request);
  const account = await findAccount(accountId);
  if (!account) return reply(404, { error: "NOT_FOUND" });
  return reply(200, {
    signInNameIsAccountId: account.signInName === accountId && account.accountId === accountId,
    confirmed: account.confirmed,
    emailVerified: account.emailVerified,
    connectedToApple: (await table.appleIdKeyOf(accountId)) !== null,
  });
};

const removeAccount = async (request: TrialRequest): Promise<Reply> => {
  const accountId = callerOf(request);
  const appleIdKey = await table.appleIdKeyOf(accountId);
  let disconnectedAtApple: boolean | null = null;
  if (appleIdKey) {
    const refreshToken = await table.refreshTokenOf(appleIdKey);
    // Apple being down never stops a deletion. The real service will retry; the trial says how it went.
    disconnectedAtApple = refreshToken !== null && (await apple.revoke(refreshToken));
    await table.deleteRefreshToken(appleIdKey);
    await table.disconnect(appleIdKey, accountId);
  }
  await deleteAccount(accountId);
  logger.info("Trial account deleted", { disconnectedAtApple });
  return reply(200, { deleted: true, disconnectedAtApple });
};

const ROUTES: Readonly<Record<string, (request: TrialRequest) => Promise<Reply>>> = {
  "POST /apple/request": start,
  "POST /apple/answer": answer,
  "POST /apple/notices": notice,
  "GET /account": showAccount,
  "DELETE /account": removeAccount,
};

export const handler = async (request: TrialRequest, context?: Pick<Context, "awsRequestId">): Promise<Reply> => {
  logger.resetContext(context);
  const route = Object.hasOwn(ROUTES, request.routeKey) ? ROUTES[request.routeKey] : undefined;
  if (!route) return reply(404, { error: "NOT_FOUND" });
  try {
    return await route(request);
  } catch (error) {
    logger.error("Trial request failed", { route: request.routeKey, error });
    return reply(500, { error: "TRY_AGAIN" });
  }
};
