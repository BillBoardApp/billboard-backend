/**
 * The whole trial with the real checks: a tap, Apple's answer, and what Cognito then calls, with only Apple, Cognito's
 * list of accounts and the table played by stand-ins. The other tests of the trial replace the checks.
 */

import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { generateKeyPairSync } from "node:crypto";
import type {
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { APP_ID, OTHER_PERSON, PERSON, appleClaims, makeAppleKey, signToken } from "./fixtures/appleSignIn";
import { FakeTrialTable } from "./fixtures/trialTable";

Object.assign(process.env, {
  TRIAL_TABLE_NAME: "AppleSignInTrial",
  TRIAL_SALT: "trial-salt",
  USER_POOL_ID: "us-east-1_Trial",
  APPLE_APP_ID: APP_ID,
  APPLE_KEY_SECRET_NAME: "Billboard/AppleSignInTrialKey",
  NEW_APPLE_ACCOUNTS: "on",
});
const api = require("../trials/appleSignIn/api") as typeof import("../trials/appleSignIn/api");
const steps = require("../trials/appleSignIn/steps") as typeof import("../trials/appleSignIn/steps");

interface User {
  username: string;
  email: string;
  status: "CONFIRMED" | "UNCONFIRMED";
  emailVerified: boolean;
}
interface Person {
  sub: string;
  email: string;
}

const reader: Person = { sub: PERSON, email: "Reader@mail.example" };
const appleKey = makeAppleKey("APPLEKEY01");
const ourKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const privateKeyPem = ourKey.export({ type: "pkcs8", format: "pem" }).toString();

let table: FakeTrialTable;
let users: User[];
/** Whose code Apple is asked about next, and the nonce of that person's request. */
let atApple: { person: Person; nonce: string };
let written: string;

const tokenOf = ({ person, nonce }: typeof atApple): string => {
  const now = Math.floor(Date.now() / 1000);
  return signToken(appleKey, appleClaims(nonce, { ...person, iat: now - 1, auth_time: now - 1, exp: now + 86_400 }));
};

beforeEach(() => {
  table = new FakeTrialTable();
  users = [];
  written = "";
  jest.spyOn(DynamoDBClient.prototype, "send").mockImplementation((command: unknown) => table.send(command));
  jest.spyOn(SecretsManagerClient.prototype, "send").mockImplementation(async () => ({
    SecretString: JSON.stringify({ keyId: "KID", teamId: "TEAM", privateKeyPem }),
  }));
  jest.spyOn(CognitoIdentityProviderClient.prototype, "send").mockImplementation(async (command: unknown) => {
    const { constructor, input } = command as { constructor: { name: string }; input: { Username: string } };
    // The pool tells capitals apart.
    const found = users.find(({ username, email }) => [username, email].includes(input.Username));
    if (!found) throw Object.assign(new Error("none"), { name: "UserNotFoundException" });
    if (constructor.name === "AdminDeleteUserCommand") users = users.filter((user) => user !== found);
    return {
      Username: found.username,
      UserStatus: found.status,
      UserAttributes: [
        { Name: "sub", Value: found.username },
        { Name: "email_verified", Value: String(found.emailVerified) },
      ],
    };
  });
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/auth/keys") return Response.json({ keys: [appleKey.published] });
    if (path === "/auth/token") return Response.json({ id_token: tokenOf(atApple), refresh_token: "apple-refresh" });
    return new Response(null, { status: 200 });
  });
  for (const level of ["log", "warn", "error"] as const) {
    jest.spyOn(console, level).mockImplementation((...line: unknown[]) => {
      written += `${line.join(" ")}\n`;
    });
  }
});

afterEach(() => {
  expect(written).not.toMatch(/mail\.example|0123456789abcdef|fedcba98|apple-refresh|PRIVATE KEY|eyJ/);
  jest.restoreAllMocks();
});

type Answered = { status: number } & Record<string, string>;

const post = async (route: string, body: Record<string, unknown> = {}): Promise<Answered> => {
  const reply = await api.handler({ routeKey: `POST /apple/${route}`, body: JSON.stringify(body) });
  return { status: reply.statusCode, ...JSON.parse(reply.body ?? "{}") };
};

/** A tap on the button and Apple's answer to it, as the app sends it. */
const tap = async (person: Person) => {
  const { requestCode, nonce } = await post("request");
  atApple = { person, nonce };
  const sent = { requestCode, identityToken: tokenOf(atApple), authorizationCode: "apple-code" };
  return { sent, answered: await post("answer", sent) };
};

const common = (userName: string) => ({
  version: "1",
  region: "us-east-1",
  userPoolId: "us-east-1_Trial",
  userName,
  callerContext: { awsSdkVersion: "3", clientId: "client" },
});

/** Cognito's sign-up, with the ticket. Its account exists only when our step lets it through. */
const signUp = async (username: string, email: string, ticket: string): Promise<void> => {
  const event: PreSignUpTriggerEvent = {
    ...common(username),
    triggerSource: "PreSignUp_SignUp",
    request: { userAttributes: { email }, clientMetadata: { billboardAppleTicket: ticket } },
    response: { autoConfirmUser: false, autoVerifyEmail: false, autoVerifyPhone: false },
  };
  const { response } = await steps.handler(event);
  users.push({
    username,
    email,
    status: response.autoConfirmUser ? "CONFIRMED" : "UNCONFIRMED",
    emailVerified: response.autoVerifyEmail,
  });
};

/** Cognito's sign-in for the account, answered with the ticket. True when it would give tokens. */
const signIn = async (username: string, ticket: string): Promise<boolean> => {
  const define = async (session: DefineAuthChallengeTriggerEvent["request"]["session"]) => {
    const event: DefineAuthChallengeTriggerEvent = {
      ...common(username),
      triggerSource: "DefineAuthChallenge_Authentication",
      request: { userAttributes: {}, session },
      response: { challengeName: "", failAuthentication: false, issueTokens: false },
    };
    return (await steps.handler(event)).response;
  };
  expect(await define([])).toMatchObject({ challengeName: "CUSTOM_CHALLENGE", issueTokens: false });
  const asked: CreateAuthChallengeTriggerEvent = {
    ...common(username),
    triggerSource: "CreateAuthChallenge_Authentication",
    request: { userAttributes: {}, challengeName: "CUSTOM_CHALLENGE", session: [] },
    response: { publicChallengeParameters: {}, privateChallengeParameters: {}, challengeMetadata: "" },
  };
  const { privateChallengeParameters } = (await steps.handler(asked)).response;
  const answered: VerifyAuthChallengeResponseTriggerEvent = {
    ...common(username),
    triggerSource: "VerifyAuthChallengeResponse_Authentication",
    request: { userAttributes: {}, privateChallengeParameters, challengeAnswer: ticket },
    response: { answerCorrect: false },
  };
  const { answerCorrect: challengeResult } = (await steps.handler(answered)).response;
  return (await define([{ challengeName: "CUSTOM_CHALLENGE", challengeResult }])).issueTokens;
};

const newAccount = async (person: Person, username: string): Promise<void> => {
  const { answer, ticket, email } = (await tap(person)).answered;
  expect(answer).toBe("new");
  await signUp(username, email, ticket);
};

it("makes an account at the first tap and signs in to it at the next", async () => {
  await newAccount(reader, "account-1");
  expect(users).toEqual([
    { username: "account-1", email: "Reader@mail.example", status: "CONFIRMED", emailVerified: true },
  ]);

  const { answer, ticket, signInName } = (await tap(reader)).answered;
  expect([answer, signInName]).toEqual(["known", "account-1"]);
  expect(await signIn("account-1", ticket)).toBe(true);
});

it("takes one answer of Apple's once", async () => {
  const { sent } = await tap(reader);
  expect(await post("answer", sent)).toEqual({ status: 401, error: "APPLE_SIGN_IN_REFUSED" });
});

it("takes a ticket once, for its own account and its own step", async () => {
  await newAccount(reader, "account-1");
  await newAccount({ sub: OTHER_PERSON, email: "someone@mail.example" }, "account-2");

  const { ticket } = (await tap(reader)).answered;
  expect(await signIn("account-2", ticket)).toBe(false);
  await expect(signUp("account-3", reader.email, ticket)).rejects.toThrow("APPLE_TICKET_REFUSED");
  expect(await signIn("account-1", ticket)).toBe(true);
  expect(await signIn("account-1", ticket)).toBe(false);
  expect(users.map((user) => user.username)).toEqual(["account-1", "account-2"]);
});

it("does not let a sign-up ticket confirm another address, or open an account", async () => {
  const { ticket } = (await tap(reader)).answered;
  await expect(signUp("account-1", "someone@mail.example", ticket)).rejects.toThrow("APPLE_TICKET_REFUSED");
  expect(await signIn("account-1", ticket)).toBe(false);
  await signUp("account-1", "Reader@mail.example", ticket);
  expect(users).toHaveLength(1);
});

it("finds the account that has the address in small letters, and gives no ticket for it", async () => {
  users = [{ username: "account-1", email: "reader@mail.example", status: "CONFIRMED", emailVerified: true }];
  expect((await tap(reader)).answered).toEqual({ status: 200, answer: "email_in_use" });
});

it("does not count an account that never showed the address is its own", async () => {
  users = [{ username: "account-1", email: reader.email, status: "CONFIRMED", emailVerified: false }];
  expect((await tap(reader)).answered.answer).toBe("new");
});
