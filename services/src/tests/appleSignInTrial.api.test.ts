import { createPublicKey, generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { TrialRequest } from "../trials/appleSignIn/api";
import { FakeTrialTable } from "./fixtures/trialTable";

const APP_ID = "test.app.example";
const EMAIL = "reader@mail.example";
const PERSON = "000001.0123456789abcdef0123456789abcdef.0001";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const identity = { appleId: PERSON, email: EMAIL as string | null, emailIsHidden: false };

// What each check answers is set per test: these tests are about what the routes do with it.
const checks = {
  checkAppleAnswer: jest.fn(),
  verifyIdentityToken: jest.fn(),
  readSignedClaims: jest.fn(),
  answerFor: jest.fn(),
  create: jest.fn(),
};
jest.mock("../trials/appleSignIn/checks", () => ({
  APPLE_ISSUER: "https://appleid.apple.com",
  APPLE_KEYS_URL: "https://appleid.apple.com/auth/keys",
  AppleKeyCache: class {
    constructor(readonly options: { fetchKeys: (signal: AbortSignal) => Promise<unknown> }) {}
  },
  OneTimeCodes: class {
    create = (...input: unknown[]) => checks.create(...input);
  },
  nonceFor: (code: unknown) => `nonce-of-${String(code)}`,
  appleIdKeyFor: (appleId: string) => (appleId === PERSON ? "person" : "somebody"),
  emailHolder: (email: string) => `EMAIL#hash-of-${email}`,
  emailSpellings: (email: string) => [email],
  checkAppleAnswer: (...input: unknown[]) => checks.checkAppleAnswer(...input),
  verifyIdentityToken: (...input: unknown[]) => checks.verifyIdentityToken(...input),
  readSignedClaims: (...input: unknown[]) => checks.readSignedClaims(...input),
  answerFor: (...input: unknown[]) => checks.answerFor(...input),
}));

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

Object.assign(process.env, {
  TRIAL_TABLE_NAME: "AppleSignInTrial",
  TRIAL_SALT: "trial-salt",
  USER_POOL_ID: "us-east-1_Trial",
  APPLE_APP_ID: APP_ID,
  APPLE_KEY_SECRET_NAME: "Billboard/AppleSignInTrialKey",
  NEW_APPLE_ACCOUNTS: "on",
});
const { handler } = require("../trials/appleSignIn/api") as typeof import("../trials/appleSignIn/api");

interface User {
  username: string;
  email: string;
  status: string;
}

let table: FakeTrialTable;
let users: User[];
let apple: { url: string; init: RequestInit }[];
let appleAnswers: (() => Response)[];
/** What Secrets Manager says when asked for Apple's test key; an Error is a refusal. */
let keySecret: string | Error;
let written: string;

const tokens = () => Response.json({ id_token: "second-token", refresh_token: "refresh-1", access_token: "a" });
const revoked = () => new Response(null, { status: 200 });

beforeEach(() => {
  table = new FakeTrialTable();
  users = [];
  apple = [];
  appleAnswers = [];
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  keySecret = JSON.stringify({ keyId: "KID", teamId: "TEAM", privateKeyPem });
  written = "";
  const send = (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const name = command.constructor.name;
    if (name === "GetSecretValueCommand") {
      return keySecret instanceof Error ? Promise.reject(keySecret) : Promise.resolve({ SecretString: keySecret });
    }
    if (name === "AdminGetUserCommand" || name === "AdminDeleteUserCommand") {
      const found = users.find((user) => [user.username, user.email].includes(String(command.input.Username)));
      if (!found) return Promise.reject(Object.assign(new Error("none"), { name: "UserNotFoundException" }));
      if (name === "AdminDeleteUserCommand") users.splice(users.indexOf(found), 1);
      return Promise.resolve({
        Username: found.username,
        UserStatus: found.status,
        UserAttributes: [
          { Name: "sub", Value: found.username },
          { Name: "email_verified", Value: String(found.status === "CONFIRMED") },
        ],
      });
    }
    return table.send(command);
  };
  for (const sdk of [CognitoIdentityProviderClient, DynamoDBClient, SecretsManagerClient]) {
    jest.spyOn(sdk.prototype, "send").mockImplementation(send as never);
  }
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    apple.push({ url: String(url), init: init! });
    const next = appleAnswers.shift();
    if (!next) throw new Error("Apple is down");
    return next();
  });
  for (const level of ["log", "warn", "error"] as const) {
    jest.spyOn(console, level).mockImplementation((...line: unknown[]) => {
      written += `${line.join(" ")}\n`;
    });
  }
  let made = 0;
  checks.create.mockImplementation(async () => ({
    code: `code-${(made += 1)}`,
    expiresAt: new Date(1_800_000_000_000),
  }));
  checks.checkAppleAnswer.mockResolvedValue({ ok: true, identity });
  checks.verifyIdentityToken.mockResolvedValue({ ok: true, identity });
});

afterEach(() => {
  for (const secret of [EMAIL, PERSON, "refresh-1", "second-token", "code-1", "BEGIN PRIVATE"]) {
    expect(written).not.toContain(secret);
  }
  process.env.NEW_APPLE_ACCOUNTS = "on";
  jest.restoreAllMocks();
  Object.values(checks).forEach((check) => check.mockReset());
});

const call = async (routeKey: string, body?: unknown, sub?: string) => {
  const request: TrialRequest = {
    routeKey,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    ...(sub === undefined ? {} : { requestContext: { authorizer: { jwt: { claims: { sub } } } } }),
  };
  const result = await handler(request);
  expect(result.headers).toMatchObject({ "cache-control": "no-store" });
  return { status: result.statusCode, body: JSON.parse(result.body ?? "{}") };
};

const ANSWER = { requestCode: "request-1", identityToken: "first-token", authorizationCode: "apple-code" };
const connect = (accountId: string, more: Record<string, { S: string }> = {}) => {
  const emailHolder = { S: `EMAIL#hash-of-${EMAIL}` };
  table.rows.set("APPLE#person", { pk: { S: "APPLE#person" }, accountId: { S: accountId }, emailHolder, ...more });
  table.rows.set(`ACCOUNT#${accountId}`, { pk: { S: `ACCOUNT#${accountId}` }, appleIdKey: { S: "person" } });
};

describe("starting", () => {
  it("gives a request code and the nonce for Apple", async () => {
    expect(await call("POST /apple/request")).toEqual({
      status: 200,
      body: { requestCode: "code-1", nonce: "nonce-of-code-1", expiresAt: "2027-01-15T08:00:00.000Z" },
    });
    expect(checks.create.mock.calls[0][0]).toMatchObject({ purpose: "request", boundTo: "ANYONE" });
  });

  it("answers an unknown route with 404", async () => {
    for (const route of ["GET /apple/request", "$default", "constructor"]) {
      expect((await call(route)).status).toBe(404);
    }
  });
});

describe("Apple's answer", () => {
  const newPerson = { answer: "new", ticket: { purpose: "sign_up", boundTo: "EMAIL#x" } };
  const known = { answer: "known", ticket: { purpose: "sign_in", boundTo: `ACCOUNT#${ACCOUNT}` } };

  it("for a new person gives a sign-up ticket and the address to sign up with", async () => {
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue(newPerson);
    expect(await call("POST /apple/answer", ANSWER)).toEqual({
      status: 200,
      body: {
        answer: "new",
        ticket: "code-1",
        expiresAt: "2027-01-15T08:00:00.000Z",
        email: EMAIL,
        emailIsHidden: false,
      },
    });
    expect(checks.checkAppleAnswer.mock.calls[0][0]).toMatchObject({
      requestCode: "request-1",
      identityToken: "first-token",
      audience: APP_ID,
      purpose: "request",
      boundTo: "ANYONE",
    });
    // The second token is held to the same request and the same person.
    expect(checks.verifyIdentityToken.mock.calls[0][0]).toMatchObject({
      token: "second-token",
      audience: APP_ID,
      nonce: "nonce-of-request-1",
      appleId: PERSON,
    });
    expect(checks.answerFor.mock.calls[0]).toEqual([identity, { connected: null, sameEmail: null }, "trial-salt"]);
    expect(checks.create.mock.calls[0][0]).toMatchObject({
      purpose: "sign_up",
      boundTo: "EMAIL#x",
      appleIdKey: "person",
    });
    expect(table.rows.get("TOKEN#person")).toMatchObject({ refreshToken: { S: "refresh-1" } });
  });

  it("proves who we are to Apple with a short-lived signature by our key", async () => {
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue(newPerson);
    await call("POST /apple/answer", ANSWER);
    const [{ url, init }] = apple;
    expect(url).toBe("https://appleid.apple.com/auth/token");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const form = init.body as URLSearchParams;
    expect([form.get("client_id"), form.get("grant_type"), form.get("code")]).toEqual([
      APP_ID,
      "authorization_code",
      "apple-code",
    ]);
    const [header, claims, signature] = form.get("client_secret")!.split(".");
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    expect(read(header)).toEqual({ alg: "ES256", kid: "KID" });
    expect(read(claims)).toMatchObject({ iss: "TEAM", aud: "https://appleid.apple.com", sub: APP_ID });
    expect(read(claims).exp - read(claims).iat).toBe(300);
    const key = createPublicKey(publicKey.export({ type: "spki", format: "pem" }));
    const signed = Buffer.from(`${header}.${claims}`);
    const encoded = Buffer.from(signature, "base64url");
    expect(verifySignature("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, encoded)).toBe(true);
  });

  it("for a connected person gives a sign-in ticket and the name to sign in with, and no address", async () => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    connect(ACCOUNT, { stoppedAt: { S: "2027-01-20T00:00:00.000Z" } });
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue(known);
    const { body } = await call("POST /apple/answer", ANSWER);
    expect(body).toEqual({
      answer: "known",
      ticket: "code-1",
      expiresAt: "2027-01-15T08:00:00.000Z",
      signInName: ACCOUNT,
    });
    expect(checks.answerFor.mock.calls[0][1]).toEqual({ connected: ACCOUNT, sameEmail: null });
    expect(written).toContain('"cameBackAfterStopping":true,"sameAddress":true');
    expect(table.rows.get("APPLE#person")).not.toHaveProperty("stoppedAt");
  });

  it("removes a connection to an account that no longer exists, and starts again", async () => {
    connect("gone");
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue(newPerson);
    expect((await call("POST /apple/answer", ANSWER)).body.answer).toBe("new");
    expect(table.keys()).toEqual(["TOKEN#person"]);
  });

  it("for an address that has an account gives no ticket", async () => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue({ answer: "email_in_use", ticket: { purpose: "connect", boundTo: "ACCOUNT#x" } });
    expect(await call("POST /apple/answer", ANSWER)).toEqual({ status: 200, body: { answer: "email_in_use" } });
    expect(checks.answerFor.mock.calls[0][1]).toEqual({ connected: null, sameEmail: ACCOUNT });
    expect(checks.create).not.toHaveBeenCalled();
    expect(users).toHaveLength(1);
  });

  it("deletes a half-finished sign-up at the same address instead of confirming it", async () => {
    users = [{ username: "half-finished", email: EMAIL, status: "UNCONFIRMED" }];
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue(newPerson);
    expect((await call("POST /apple/answer", ANSWER)).body.answer).toBe("new");
    expect(users).toEqual([]);
    expect(checks.answerFor.mock.calls[0][1]).toEqual({ connected: null, sameEmail: null });
  });

  it("starts no new account while the sign-up step is off, and still signs in people who are connected", async () => {
    process.env.NEW_APPLE_ACCOUNTS = "off";
    appleAnswers = [tokens, revoked, tokens];
    checks.answerFor.mockReturnValueOnce(newPerson);
    expect((await call("POST /apple/answer", ANSWER)).body).toEqual({ answer: "not_available" });
    expect(checks.create).not.toHaveBeenCalled();
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    connect(ACCOUNT);
    checks.answerFor.mockReturnValueOnce(known);
    expect((await call("POST /apple/answer", ANSWER)).body.answer).toBe("known");
  });

  it.each([
    ["email_in_use", { answer: "email_in_use", ticket: { purpose: "connect", boundTo: "ACCOUNT#x" } }, "on"],
    ["email_needed", { answer: "email_needed" }, "on"],
    ["not_available", newPerson, "off"],
  ])("that ends in %s disconnects at Apple at once and keeps no token", async (answer, given, newAccounts) => {
    process.env.NEW_APPLE_ACCOUNTS = newAccounts;
    checks.answerFor.mockReturnValue(given);
    for (const answers of [[tokens, revoked], [tokens]]) {
      // From an earlier try that got a ticket. Apple ends that token with this one.
      table.rows.set("TOKEN#person", { pk: { S: "TOKEN#person" }, refreshToken: { S: "refresh-0" } });
      apple = [];
      appleAnswers = answers;
      expect(await call("POST /apple/answer", ANSWER)).toEqual({ status: 200, body: { answer } });
      expect(apple[1].url).toBe("https://appleid.apple.com/auth/revoke");
      expect((apple[1].init.body as URLSearchParams).get("token")).toBe("refresh-1");
      expect(table.keys()).toEqual([]);
    }
  });

  it("says when Apple gave a new person no address", async () => {
    checks.checkAppleAnswer.mockResolvedValue({ ok: true, identity: { ...identity, email: null } });
    appleAnswers = [tokens];
    checks.answerFor.mockReturnValue({ answer: "email_needed" });
    expect((await call("POST /apple/answer", ANSWER)).body).toEqual({ answer: "email_needed" });
  });

  it("is refused before Apple is called when a check fails", async () => {
    checks.checkAppleAnswer.mockResolvedValue({ ok: false, reason: "request_used" });
    expect(await call("POST /apple/answer", ANSWER)).toEqual({
      status: 401,
      body: { error: "APPLE_SIGN_IN_REFUSED" },
    });
    expect(apple).toEqual([]);
    expect(written).toContain("request_used");
  });

  it("is refused, and nothing is kept, when the one-time code belongs to somebody else", async () => {
    appleAnswers = [tokens];
    checks.verifyIdentityToken.mockResolvedValue({ ok: false, reason: "other_person" });
    expect((await call("POST /apple/answer", ANSWER)).status).toBe(401);
    expect(table.keys()).toEqual([]);
    expect(written).toContain("exchange_other_person");
  });

  it.each<[string, () => Response, number, string]>([
    ["refuses the code", () => Response.json({ error: "invalid_grant" }, { status: 400 }), 401, "apple_invalid_grant"],
    ["says something odd", () => Response.json({ error: `<${EMAIL}>` }, { status: 400 }), 401, "apple_error"],
    ["leaves a token out", () => Response.json({ id_token: "second-token" }), 401, "apple_incomplete"],
    ["does not answer in JSON", () => new Response("busy", { status: 400 }), 503, "apple_unavailable"],
    ["has a fault", () => Response.json({ error: "server_error" }, { status: 503 }), 503, "apple_unavailable"],
    ["is refusing calls", () => Response.json({ error: "slow_down" }, { status: 429 }), 503, "apple_unavailable"],
  ])("is refused when Apple %s", async (_name, response, status, reason) => {
    appleAnswers = [response];
    expect((await call("POST /apple/answer", ANSWER)).status).toBe(status);
    expect(written).toContain(`"reason":"${reason}"`);
  });

  it.each<[string, string | Error, string]>([
    ["is missing", Object.assign(new Error("no"), { name: "ResourceNotFoundException" }), "ResourceNotFoundException"],
    ["is not ours to read", Object.assign(new Error("no"), { name: "AccessDeniedException" }), "AccessDeniedException"],
    ["is not JSON", "keyId=KID", "SyntaxError"],
    ["has a broken key in it", JSON.stringify({ keyId: "KID", privateKeyPem: "PRIVATE KEY: no" }), "Error"],
  ])("is our own fault, not Apple's, when the test key's secret %s", async (_name, secret, errorName) => {
    keySecret = secret;
    expect(await call("POST /apple/answer", ANSWER)).toEqual({ status: 500, body: { error: "TRY_AGAIN" } });
    expect(apple).toEqual([]);
    expect(written).toContain(`"errorName":"${errorName}"`);
    expect(written).toContain('"reason":"our_key"');
    // An error's message can quote the secret.
    expect(written).not.toMatch(/keyId=KID|PRIVATE KEY/);
  });

  it("asks for another try when Apple is down, for its keys or its answer", async () => {
    const down = { status: 503, body: { error: "APPLE_UNAVAILABLE" } };
    expect(await call("POST /apple/answer", ANSWER)).toEqual(down);
    checks.checkAppleAnswer.mockResolvedValue({ ok: false, reason: "keys_unavailable" });
    expect(await call("POST /apple/answer", ANSWER)).toEqual(down);
    // A key Apple added a moment ago looks like a made-up one until we ask for its keys again.
    checks.checkAppleAnswer.mockResolvedValue({ ok: false, reason: "unknown_key" });
    expect(await call("POST /apple/answer", ANSWER)).toEqual(down);
  });

  it("without its one-time code, or with a body that is not JSON, is refused", async () => {
    expect((await call("POST /apple/answer", { ...ANSWER, authorizationCode: "" })).status).toBe(401);
    checks.checkAppleAnswer.mockResolvedValue({ ok: false, reason: "request_unknown" });
    const tooLong = { ...ANSWER, more: "x".repeat(32 * 1024) };
    for (const body of ["{", "null", tooLong, undefined]) {
      expect((await call("POST /apple/answer", body)).status).toBe(401);
      expect(checks.checkAppleAnswer.mock.lastCall![0]).toMatchObject({ requestCode: undefined });
    }
  });

  it("fails closed when our own side breaks", async () => {
    table.failure = new Error("throttled");
    appleAnswers = [tokens];
    expect(await call("POST /apple/answer", ANSWER)).toEqual({ status: 500, body: { error: "TRY_AGAIN" } });
  });
});

describe("Apple's notices", () => {
  const notice = (event: unknown, claims: Record<string, unknown> = {}) =>
    checks.readSignedClaims.mockResolvedValue({
      ok: true,
      claims: { iss: "https://appleid.apple.com", aud: APP_ID, events: event, ...claims },
    });

  it.each(["consent-revoked", "account-deleted"])("%s keeps the account and drops Apple's token", async (type) => {
    connect(ACCOUNT);
    table.rows.set("TOKEN#person", { pk: { S: "TOKEN#person" }, refreshToken: { S: "refresh-1" } });
    for (const event of [{ type, sub: PERSON }, JSON.stringify({ type, sub: PERSON })]) {
      notice(event);
      expect((await call("POST /apple/notices", { payload: "signed" })).status).toBe(200);
    }
    expect(table.keys()).toEqual([`ACCOUNT#${ACCOUNT}`, "APPLE#person"]);
    expect(table.rows.get("APPLE#person")).toHaveProperty("stoppedAt");
    expect(written).toContain(`"type":"${type}","late":false,"known":true`);
  });

  it.each([
    ["seconds, as on its page", 1000],
    ["milliseconds", 1],
  ])("that come after the person is back are ignored, with Apple's time in %s", async (_name, unit) => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    connect(ACCOUNT);
    checks.answerFor.mockReturnValue({ answer: "known", ticket: { purpose: "sign_in", boundTo: "ACCOUNT#x" } });
    appleAnswers = [tokens];
    await call("POST /apple/answer", ANSWER);

    const noticeAt = async (time: number) => {
      notice({ type: "consent-revoked", sub: PERSON, event_time: Math.floor(time / unit) });
      expect((await call("POST /apple/notices", { payload: "signed" })).status).toBe(200);
    };
    await noticeAt(Date.now() - 60_000);
    expect(table.rows.get("TOKEN#person")).toMatchObject({ refreshToken: { S: "refresh-1" } });
    expect(table.rows.get("APPLE#person")).not.toHaveProperty("stoppedAt");
    expect(written).toContain('"type":"consent-revoked","late":true');

    const later = Math.ceil(Date.now() / 1000 + 60) * 1000;
    await noticeAt(later);
    expect(table.rows.has("TOKEN#person")).toBe(false);
    expect(table.rows.get("APPLE#person")).toMatchObject({ stoppedAt: { S: new Date(later).toISOString() } });
  });

  it("for somebody we do not know, or about forwarding, changes nothing", async () => {
    connect(ACCOUNT);
    const before = JSON.stringify([...table.rows]);
    for (const event of [
      { type: "consent-revoked", sub: "somebody" },
      { type: "email-disabled", sub: PERSON, email: EMAIL },
      { type: `<${EMAIL}>`, sub: PERSON },
    ]) {
      notice(event);
      expect((await call("POST /apple/notices", { payload: "signed" })).status).toBe(200);
    }
    expect(JSON.stringify([...table.rows])).toBe(before);
  });

  it("are refused with a bad signature or for another app, and Apple may retry while its keys are late", async () => {
    connect(ACCOUNT);
    checks.readSignedClaims.mockResolvedValue({ ok: false, reason: "signature" });
    expect((await call("POST /apple/notices", { payload: "forged" })).status).toBe(401);
    for (const claims of [{ aud: "another.app.example" }, { iss: "https://account.example" }]) {
      notice({ type: "account-deleted", sub: PERSON }, claims);
      expect((await call("POST /apple/notices", { payload: "signed" })).status).toBe(401);
    }
    checks.readSignedClaims.mockResolvedValue({ ok: false, reason: "keys_unavailable" });
    expect((await call("POST /apple/notices", { payload: "signed" })).status).toBe(503);
    expect(table.rows.get("APPLE#person")).not.toHaveProperty("stoppedAt");
  });
});

describe("the signed-in routes", () => {
  it("show what the trial has to prove about the account", async () => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    connect(ACCOUNT);
    expect(await call("GET /account", undefined, ACCOUNT)).toEqual({
      status: 200,
      body: { signInNameIsAccountId: true, confirmed: true, emailVerified: true, connectedToApple: true },
    });
    expect((await call("GET /account", undefined, "nobody")).status).toBe(404);
  });

  it("delete the account, its connection and its token, and tell Apple", async () => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    connect(ACCOUNT);
    table.rows.set("TOKEN#person", { pk: { S: "TOKEN#person" }, refreshToken: { S: "refresh-1" } });
    appleAnswers = [revoked];
    expect(await call("DELETE /account", undefined, ACCOUNT)).toEqual({
      status: 200,
      body: { deleted: true, disconnectedAtApple: true },
    });
    expect(apple[0].url).toBe("https://appleid.apple.com/auth/revoke");
    const form = apple[0].init.body as URLSearchParams;
    expect([form.get("token"), form.get("token_type_hint")]).toEqual(["refresh-1", "refresh_token"]);
    expect(table.keys()).toEqual([]);
    expect(users).toEqual([]);
  });

  it("delete the account although Apple is down or refuses, or our key is bad, and say so and why", async () => {
    const refused = () => Response.json({ error: "invalid_client" }, { status: 400 });
    for (const [answers, reason] of [
      [[], "apple_unavailable"],
      [[refused], "apple_invalid_client"],
      [[], "our_key"],
    ] as const) {
      if (reason === "our_key") keySecret = "{}";
      users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
      connect(ACCOUNT);
      table.rows.set("TOKEN#person", { pk: { S: "TOKEN#person" }, refreshToken: { S: "refresh-1" } });
      appleAnswers = [...answers];
      const { body } = await call("DELETE /account", undefined, ACCOUNT);
      expect(body).toEqual({ deleted: true, disconnectedAtApple: false });
      expect(written).toContain(`"reason":"${reason}"`);
      expect(table.keys()).toEqual([]);
      expect(users).toEqual([]);
    }
  });

  it("delete an ordinary account without calling Apple", async () => {
    users = [{ username: ACCOUNT, email: EMAIL, status: "CONFIRMED" }];
    expect((await call("DELETE /account", undefined, ACCOUNT)).body).toEqual({
      deleted: true,
      disconnectedAtApple: null,
    });
    expect(apple).toEqual([]);
  });

  it("do nothing without the API's own check of the caller", async () => {
    expect((await call("DELETE /account")).status).toBe(500);
    expect((await call("GET /account")).status).toBe(500);
  });
});

describe("Apple's keys", () => {
  const { AppleServer } =
    require("../trials/appleSignIn/appleServer") as typeof import("../trials/appleSignIn/appleServer");
  const server = () => new AppleServer({ appId: APP_ID, secretName: "unused", secrets: { send: jest.fn() } });
  const { signal } = new AbortController();

  it("are read from Apple with no redirect, and anything but 200 is an error", async () => {
    appleAnswers = [() => Response.json({ keys: [] }), () => new Response("busy", { status: 503 })];
    expect(await server().fetchKeys(signal)).toEqual({ keys: [] });
    expect(apple[0]).toMatchObject({ url: "https://appleid.apple.com/auth/keys", init: { redirect: "error" } });
    await expect(server().fetchKeys(signal)).rejects.toThrow("HTTP 503");
  });
});

it("needs its settings", () => {
  delete process.env.APPLE_APP_ID;
  expect(() => jest.isolateModules(() => require("../trials/appleSignIn/api"))).toThrow("APPLE_APP_ID");
});
