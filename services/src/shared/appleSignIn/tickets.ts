/**
 * The ticket rules of Sign in with Apple (UX-40): which ticket a checked Apple answer earns, and what each ticket
 * lets someone do. A mistake here could open someone's account, so:
 *
 * - people are found by Apple's ID for them, never by their email address. An account with the same address is never
 *   joined on its own: its password has to be given once;
 * - each ticket has one purpose and one holder. One to sign in opens the account it names. One to sign up confirms the
 *   address Apple verified. One to connect works for the account that already has that address;
 * - with a ticket, anything wrong refuses, a fault of our own included. Without one, sign-up is exactly what it was.
 *
 * The three check functions never throw. The pre-sign-up trigger lets a sign-up through when one of its own checks
 * breaks, and a ticket must not be waved through that way.
 */

import { createHash } from "node:crypto";
import type { AppleIdentity } from "./identityToken";
import { accountHolder, type CodeHolder, type CodePurpose, type CodeRefusal, type OneTimeCodes } from "./oneTimeCodes";

/** The ClientMetadata key a sign-up carries its ticket in. */
export const APPLE_TICKET_METADATA_KEY = "billboardAppleTicket";

const saltedHash = (salt: string, value: string): string => {
  if (!salt) throw new Error("A hash salt is required");
  return createHash("sha256").update(`${salt}:${value}`).digest("hex");
};

/** The form Apple's ID for a person is stored in. Same salt and form as the sign-up filter's email keys. */
export const appleIdKeyFor = (appleId: string, salt: string): string => saltedHash(salt, `apple-id:v1:${appleId}`);

/** A to Z in lower case, and nothing else changed. */
const lowerLetters = (email: string): string => email.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/**
 * How to look for the account that has the address Apple gave: as Apple wrote it, and in lower case. The user pool
 * tells capitals apart, so one lookup can miss the account. An account made with other capitals than these two is
 * still missed. No harm comes of that, but the person is told they are new, so whoever opens this to everyone should
 * also ask the sign-up filter's record of addresses.
 */
export const emailSpellings = (email: string): string[] => [...new Set([email, lowerLetters(email)])];

/**
 * The holder of a sign-up ticket: the address Apple verified, with A to Z in lower case, so capitals make no
 * difference (App Attest's sign-up check and the one-account-per-address rule read addresses the same way). Nothing
 * else is folded. A +tag or a dot makes another address. So does a letter that only becomes a to z when lowered, such
 * as the Kelvin sign: Unicode lowering would let someone with one address confirm somebody else's.
 */
export const emailHolder = (email: string, salt: string): CodeHolder =>
  `EMAIL#${saltedHash(salt, `apple-email:v1:${lowerLetters(email)}`)}`;

export interface AccountsFound {
  /** The account connected to this Apple ID (looked up by appleIdKeyFor), or null. */
  connected: string | null;
  /**
   * The account that already has this email address (look for each of emailSpellings), or null. Only a confirmed one
   * that has shown the address is its own: anyone can type somebody else's address into an account.
   */
  sameEmail: string | null;
}

export type SignInAnswer =
  | { answer: "known"; ticket: { purpose: "sign_in"; boundTo: CodeHolder } }
  | { answer: "new"; ticket: { purpose: "sign_up"; boundTo: CodeHolder } }
  | { answer: "email_in_use"; ticket: { purpose: "connect"; boundTo: CodeHolder } }
  /** A new person Apple gave no verified address for (some work and school accounts). There is no ticket for them. */
  | { answer: "email_needed" };

/** What to tell the app, and the ticket to make (OneTimeCodes.create, with appleIdKeyFor of the same identity). */
export const answerFor = (identity: AppleIdentity, accounts: AccountsFound, salt: string): SignInAnswer => {
  if (accounts.connected !== null) {
    return { answer: "known", ticket: { purpose: "sign_in", boundTo: accountHolder(accounts.connected) } };
  }
  if (identity.email === null) return { answer: "email_needed" };
  if (accounts.sameEmail !== null) {
    return { answer: "email_in_use", ticket: { purpose: "connect", boundTo: accountHolder(accounts.sameEmail) } };
  }
  return { answer: "new", ticket: { purpose: "sign_up", boundTo: emailHolder(identity.email, salt) } };
};

/** `error`: the ticket could not be checked. */
export type TicketRefusal = CodeRefusal | "error";
export type TicketResult = { result: "accept"; appleIdKey: string } | { result: "refuse"; reason: TicketRefusal };

const redeem = async (
  codes: OneTimeCodes,
  use: { ticket: unknown; purpose: CodePurpose; boundTo: () => CodeHolder; appleIdKey?: string; attempt: string },
  now: Date,
): Promise<TicketResult> => {
  try {
    const used = await codes.use({
      code: use.ticket,
      purpose: use.purpose,
      boundTo: use.boundTo(),
      ...(use.appleIdKey === undefined ? {} : { appleIdKey: use.appleIdKey }),
      usedBy: use.attempt,
      now,
    });
    if (!used.ok) return { result: "refuse", reason: used.reason };
    // Every ticket is made with the Apple ID it is for. One without it cannot be connected to anybody.
    return used.appleIdKey ? { result: "accept", appleIdKey: used.appleIdKey } : { result: "refuse", reason: "error" };
  } catch {
    return { result: "refuse", reason: "error" };
  }
};

/**
 * A sign-up, in the pre-sign-up trigger. `no_ticket`: carry on exactly as today. `accept`: confirm the account and mark
 * its email verified. `refuse`: refuse the sign-up, never fall back to an ordinary one, because the person would wait
 * for a code with a password nobody knows. Call it last, after the other sign-up checks, so that a sign-up they refuse
 * keeps its ticket. `accountId` is the user name Cognito gives the new account: the same on each call for one sign-up,
 * and new for every other.
 */
export const checkSignUpTicket = async (
  input: {
    clientMetadata: Record<string, unknown> | null | undefined;
    email: string;
    accountId: string;
    salt: string;
    now: Date;
  },
  codes: OneTimeCodes,
): Promise<TicketResult | { result: "no_ticket" }> => {
  const ticket = input.clientMetadata?.[APPLE_TICKET_METADATA_KEY];
  // Only a missing key is "no ticket". An empty one came from an app that meant to send one.
  if (ticket === undefined) return { result: "no_ticket" };
  return redeem(
    codes,
    {
      ticket,
      purpose: "sign_up",
      boundTo: () => emailHolder(input.email, input.salt),
      attempt: input.accountId && `sign-up:${input.accountId}`,
    },
    input.now,
  );
};

/**
 * A sign-in, in Cognito's custom sign-in steps. `accountId` is the account Cognito is about to open, never one the app
 * names. `attemptId` is a random value the step that asks for the ticket makes and keeps to itself (its private
 * challenge parameters): Cognito repeats it when it calls the checking step again, and a new sign-in gets a new one.
 * After `accept`, read the connection for `appleIdKey` once more: it may have been removed since the ticket was made.
 */
export const checkSignInTicket = (
  input: { ticket: unknown; accountId: string; attemptId: string; now: Date },
  codes: OneTimeCodes,
): Promise<TicketResult> =>
  redeem(
    codes,
    {
      ticket: input.ticket,
      purpose: "sign_in",
      boundTo: () => accountHolder(input.accountId),
      attempt: input.attemptId && `sign-in:${input.attemptId}`,
    },
    input.now,
  );

/**
 * Connecting Apple to an account that already has the same email address. `accountId` is the signed-in caller's, from
 * their Cognito token. `requestId` is the API request's: two taps are two requests, and only one of them connects.
 */
export const checkConnectTicket = (
  input: { ticket: unknown; accountId: string; requestId: string; appleIdKey?: string; now: Date },
  codes: OneTimeCodes,
): Promise<TicketResult> =>
  redeem(
    codes,
    {
      ticket: input.ticket,
      purpose: "connect",
      boundTo: () => accountHolder(input.accountId),
      ...(input.appleIdKey === undefined ? {} : { appleIdKey: input.appleIdKey }),
      attempt: input.requestId && `connect:${input.requestId}`,
    },
    input.now,
  );
