import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type {
  CreateAuthChallengeTriggerEvent,
  DefineAuthChallengeTriggerEvent,
  PreSignUpTriggerEvent,
  VerifyAuthChallengeResponseTriggerEvent,
} from "aws-lambda";
import { FakeTrialTable } from "./fixtures/trialTable";

const checkSignUpTicket = jest.fn();
const checkSignInTicket = jest.fn();
jest.mock("../trials/appleSignIn/checks", () => ({
  OneTimeCodes: class {},
  checkSignUpTicket: (...input: unknown[]) => checkSignUpTicket(...input),
  checkSignInTicket: (...input: unknown[]) => checkSignInTicket(...input),
  emailHolder: (email: string) => `EMAIL#hash-of-${email.toLowerCase()}`,
}));

process.env.TRIAL_TABLE_NAME = "AppleSignInTrial";
process.env.TRIAL_SALT = "trial-salt";
const { handler } = require("../trials/appleSignIn/steps") as typeof import("../trials/appleSignIn/steps");

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const EMAIL = "reader@mail.example";

let table: FakeTrialTable;
let written: string;

beforeEach(() => {
  table = new FakeTrialTable();
  jest.spyOn(DynamoDBClient.prototype, "send").mockImplementation((command: unknown) => table.send(command));
  written = "";
  for (const level of ["log", "warn", "error"] as const) {
    jest.spyOn(console, level).mockImplementation((...line: unknown[]) => {
      written += `${line.join(" ")}\n`;
    });
  }
});

afterEach(() => {
  expect(written).not.toContain(EMAIL);
  expect(written).not.toContain("the-ticket");
  jest.restoreAllMocks();
  checkSignUpTicket.mockReset();
  checkSignInTicket.mockReset();
});

const common = {
  version: "1",
  region: "us-east-1",
  userPoolId: "us-east-1_Trial",
  userName: ACCOUNT,
  callerContext: { awsSdkVersion: "3", clientId: "client" },
};

const signUpEvent = (clientMetadata?: Record<string, string>): PreSignUpTriggerEvent => ({
  ...common,
  triggerSource: "PreSignUp_SignUp",
  request: { userAttributes: { email: EMAIL }, clientMetadata },
  response: { autoConfirmUser: false, autoVerifyEmail: false, autoVerifyPhone: false },
});

describe("sign-up", () => {
  it("without a ticket goes on untouched and writes nothing", async () => {
    checkSignUpTicket.mockResolvedValue({ result: "no_ticket" });
    const event = signUpEvent();
    expect(await handler(event)).toEqual(signUpEvent());
    expect(table.keys()).toEqual([]);
  });

  it("with a good ticket is confirmed with its email verified, and connected", async () => {
    checkSignUpTicket.mockResolvedValue({ result: "accept", appleIdKey: "person" });
    const clientMetadata = { billboardAppleTicket: "the-ticket" };
    const { response } = await handler(signUpEvent(clientMetadata));
    expect(response).toEqual({ autoConfirmUser: true, autoVerifyEmail: true, autoVerifyPhone: false });
    expect(checkSignUpTicket.mock.calls[0][0]).toEqual({
      clientMetadata,
      email: EMAIL,
      accountId: ACCOUNT,
      salt: "trial-salt",
      now: expect.any(Date),
    });
    expect(table.rows.get("APPLE#person")).toMatchObject({
      accountId: { S: ACCOUNT },
      emailHolder: { S: `EMAIL#hash-of-${EMAIL}` },
    });
    expect(table.rows.get(`ACCOUNT#${ACCOUNT}`)).toMatchObject({ appleIdKey: { S: "person" } });
    // Cognito calling again for the same account.
    expect((await handler(signUpEvent(clientMetadata))).response.autoConfirmUser).toBe(true);
  });

  it("is refused with a bad ticket, and never falls back to an ordinary one", async () => {
    checkSignUpTicket.mockResolvedValue({ result: "refuse", reason: "used" });
    await expect(handler(signUpEvent())).rejects.toThrow("APPLE_TICKET_REFUSED");
    expect(table.keys()).toEqual([]);
    expect(written).toContain('"reason":"used"');
  });

  it("is refused when that Apple Account already has another account, or the table fails", async () => {
    checkSignUpTicket.mockResolvedValue({ result: "accept", appleIdKey: "person" });
    table.rows.set("APPLE#person", { pk: { S: "APPLE#person" }, accountId: { S: "somebody-else" } });
    await expect(handler(signUpEvent())).rejects.toThrow("Transaction cancelled");
    expect(table.keys()).toEqual(["APPLE#person"]);
    table.failure = new Error("throttled");
    await expect(handler(signUpEvent())).rejects.toThrow("throttled");
  });

  it("by an administrator passes untouched and unchecked", async () => {
    const event = { ...signUpEvent(), triggerSource: "PreSignUp_AdminCreateUser" } as const;
    expect((await handler(event)).response.autoConfirmUser).toBe(false);
    expect(checkSignUpTicket).not.toHaveBeenCalled();
  });
});

describe("what Cognito does next", () => {
  type Session = DefineAuthChallengeTriggerEvent["request"]["session"];
  const define = async (session: Session, userNotFound = false) => {
    const event: DefineAuthChallengeTriggerEvent = {
      ...common,
      triggerSource: "DefineAuthChallenge_Authentication",
      request: { userAttributes: {}, session, userNotFound },
      response: { challengeName: "", failAuthentication: false, issueTokens: false },
    };
    return (await handler(event)).response;
  };
  const right = { challengeName: "CUSTOM_CHALLENGE", challengeResult: true } as const;
  const wrong = { challengeName: "CUSTOM_CHALLENGE", challengeResult: false } as const;
  const password = { challengeName: "SRP_A", challengeResult: true } as const;

  it("asks for the ticket first, of an unknown name too", async () => {
    const asked = { challengeName: "CUSTOM_CHALLENGE", failAuthentication: false, issueTokens: false };
    expect(await define([])).toEqual(asked);
    expect(await define([], true)).toEqual(asked);
  });

  it("signs in after one right answer", async () => {
    expect(await define([right])).toMatchObject({ failAuthentication: false, issueTokens: true });
  });

  it.each<[string, Session, boolean]>([
    ["a wrong answer", [wrong], false],
    ["a wrong answer and then a right one", [wrong, right], false],
    ["two right answers", [right, right], false],
    ["a password step first", [password], false],
    ["a password step and then a right answer", [password, right], false],
    ["a right answer for an unknown name", [right], true],
  ])("ends the sign-in after %s", async (_name, session, userNotFound) => {
    expect(await define(session, userNotFound)).toMatchObject({ failAuthentication: true, issueTokens: false });
  });
});

describe("asking and checking", () => {
  const create = async () => {
    const event: CreateAuthChallengeTriggerEvent = {
      ...common,
      triggerSource: "CreateAuthChallenge_Authentication",
      request: { userAttributes: {}, challengeName: "CUSTOM_CHALLENGE", session: [] },
      response: { publicChallengeParameters: {}, privateChallengeParameters: {}, challengeMetadata: "" },
    };
    return (await handler(event)).response;
  };
  const verify = async (changes: Partial<VerifyAuthChallengeResponseTriggerEvent["request"]> = {}) => {
    const event: VerifyAuthChallengeResponseTriggerEvent = {
      ...common,
      triggerSource: "VerifyAuthChallengeResponse_Authentication",
      request: {
        userAttributes: {},
        privateChallengeParameters: { attempt: "attempt-1" },
        challengeAnswer: "the-ticket",
        ...changes,
      },
      response: { answerCorrect: false },
    };
    return (await handler(event)).response.answerCorrect;
  };

  beforeEach(() => {
    checkSignInTicket.mockResolvedValue({ result: "accept", appleIdKey: "person" });
    table.rows.set("APPLE#person", { pk: { S: "APPLE#person" }, accountId: { S: ACCOUNT } });
  });

  it("gives each sign-in its own attempt, which the app never sees", async () => {
    const [first, second] = [await create(), await create()];
    expect(first.privateChallengeParameters.attempt).not.toBe(second.privateChallengeParameters.attempt);
    expect(JSON.stringify(first.publicChallengeParameters)).not.toContain(first.privateChallengeParameters.attempt);
  });

  it("opens the account Cognito names with its own ticket", async () => {
    expect(await verify()).toBe(true);
    expect(checkSignInTicket.mock.calls[0][0]).toEqual({
      ticket: "the-ticket",
      accountId: ACCOUNT,
      attemptId: "attempt-1",
      now: expect.any(Date),
    });
  });

  it("refuses a refused ticket, an unknown name, and any fault of our own", async () => {
    expect(await verify({ userNotFound: true })).toBe(false);
    expect(checkSignInTicket).not.toHaveBeenCalled();
    checkSignInTicket.mockResolvedValueOnce({ result: "refuse", reason: "expired" });
    expect(await verify()).toBe(false);
    checkSignInTicket.mockRejectedValueOnce(new Error("broken"));
    expect(await verify()).toBe(false);
    table.failure = new Error("throttled");
    expect(await verify()).toBe(false);
  });

  it("refuses when the connection is gone or belongs to another account by then", async () => {
    table.rows.set("APPLE#person", { pk: { S: "APPLE#person" }, accountId: { S: "somebody-else" } });
    expect(await verify()).toBe(false);
    table.rows.clear();
    expect(await verify()).toBe(false);
  });
});

describe("before the real checks are joined", () => {
  it("refuses every ticket, and the CDK app is told so", async () => {
    const real = jest.requireActual<typeof import("../trials/appleSignIn/checks")>("../trials/appleSignIn/checks");
    const { CHECKS_JOINED } = require("../trials/appleSignIn/joined") as typeof import("../trials/appleSignIn/joined");
    const codes = new real.OneTimeCodes("AppleSignInTrial", table);
    const now = new Date();
    expect(CHECKS_JOINED).toBe(false);
    await expect(
      real.checkSignInTicket({ ticket: "the-ticket", accountId: ACCOUNT, attemptId: "a", now }, codes),
    ).rejects.toThrow("not joined");
    await expect(
      real.checkSignUpTicket({ clientMetadata: {}, email: EMAIL, accountId: ACCOUNT, salt: "s", now }, codes),
    ).rejects.toThrow("not joined");
  });
});
