/**
 * The seam between the trial and the checks behind Sign in with Apple. Those are written and tested on their own, in
 * src/shared/appleSignIn. This file copies their names and types and none of their code: each one throws, so until the
 * two are joined every Apple answer and every ticket is refused.
 *
 * To join them, once both are on main, set CHECKS_JOINED (joined.ts) to true, replace everything below this comment with
 * these lines, and drop the two tests that say they are not joined (appleSignInTrial.steps.test.ts here, and
 * apple-sign-in-trial.test.ts in infra/test). Nothing else in the trial changes.
 *
 *   export { checkAppleAnswer } from "../../shared/appleSignIn/appleAnswer";
 *   export { APPLE_KEYS_URL, AppleKeyCache } from "../../shared/appleSignIn/appleKeys";
 *   export { APPLE_ISSUER, readSignedClaims, verifyIdentityToken } from "../../shared/appleSignIn/identityToken";
 *   export { OneTimeCodes, nonceFor } from "../../shared/appleSignIn/oneTimeCodes";
 *   export {
 *     answerFor,
 *     appleIdKeyFor,
 *     checkSignInTicket,
 *     checkSignUpTicket,
 *     emailHolder,
 *   } from "../../shared/appleSignIn/tickets";
 */

import type { DynamoSender } from "../../shared/appAttest/store";

const notJoined = (): never => {
  throw new Error("The Sign in with Apple checks are not joined to the trial yet (checks.ts)");
};

export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";

export interface AppleIdentity {
  appleId: string;
  email: string | null;
  emailIsHidden: boolean;
}

type Refused = { ok: false; reason: string };
export type CodeHolder = "ANYONE" | `ACCOUNT#${string}` | `EMAIL#${string}`;
type CodePurpose = "request" | "connect_request" | "sign_in" | "sign_up" | "connect";

export class AppleKeyCache {
  constructor(readonly options: { fetchKeys: (signal: AbortSignal) => Promise<unknown> }) {}
}

export class OneTimeCodes {
  constructor(
    readonly tableName: string,
    readonly client: DynamoSender,
  ) {}

  async create(_input: {
    purpose: CodePurpose;
    boundTo: CodeHolder;
    appleIdKey?: string;
    now: Date;
  }): Promise<{ code: string; expiresAt: Date }> {
    return notJoined();
  }
}

export const nonceFor = (_code: unknown): string | null => notJoined();

export const checkAppleAnswer = async (
  _answer: {
    requestCode: unknown;
    identityToken: unknown;
    audience: string;
    purpose: "request" | "connect_request";
    boundTo: CodeHolder;
    now: Date;
  },
  _dependencies: { keys: AppleKeyCache; codes: OneTimeCodes },
): Promise<{ ok: true; identity: AppleIdentity } | Refused> => notJoined();

export const verifyIdentityToken = async (
  _check: { token: unknown; audience: string; nonce: string; now: Date; appleId?: string },
  _keys: AppleKeyCache,
): Promise<{ ok: true; identity: AppleIdentity } | Refused> => notJoined();

export const readSignedClaims = async (
  _token: unknown,
  _keys: AppleKeyCache,
): Promise<{ ok: true; claims: Record<string, unknown> } | Refused> => notJoined();

export const appleIdKeyFor = (_appleId: string, _salt: string): string => notJoined();

export const emailHolder = (_email: string, _salt: string): CodeHolder => notJoined();

export const answerFor = (
  _identity: AppleIdentity,
  _accounts: { connected: string | null; sameEmail: string | null },
  _salt: string,
):
  | { answer: "known"; ticket: { purpose: "sign_in"; boundTo: CodeHolder } }
  | { answer: "new"; ticket: { purpose: "sign_up"; boundTo: CodeHolder } }
  | { answer: "email_in_use"; ticket: { purpose: "connect"; boundTo: CodeHolder } }
  | { answer: "email_needed" } => notJoined();

type TicketResult = { result: "accept"; appleIdKey: string } | { result: "refuse"; reason: string };

export const checkSignUpTicket = async (
  _input: {
    clientMetadata: Record<string, unknown> | null | undefined;
    email: string;
    accountId: string;
    salt: string;
    now: Date;
  },
  _codes: OneTimeCodes,
): Promise<TicketResult | { result: "no_ticket" }> => notJoined();

export const checkSignInTicket = async (
  _input: { ticket: unknown; accountId: string; attemptId: string; now: Date },
  _codes: OneTimeCodes,
): Promise<TicketResult> => notJoined();
