/**
 * Checks everything the app sends back after Apple's sheet (UX-40): the identity token, and that it answers a request
 * we started and nobody has answered yet. This is what makes a token work once.
 *
 * The token is checked first, so an answer refused because Apple's keys were late does not use the request up. It is
 * used up by the first answer that passes. A second send of the same answer is refused, because Apple's one-time code
 * beside it is spent by then too, and the person taps the button again.
 */

import { randomUUID } from "node:crypto";
import type { AppleKeySource } from "./appleKeys";
import { verifyIdentityToken, type AppleIdentity, type IdentityTokenRefusal } from "./identityToken";
import { nonceFor, type CodeHolder, type CodeRefusal, type OneTimeCodes } from "./oneTimeCodes";

export interface AppleAnswer {
  requestCode: unknown;
  identityToken: unknown;
  /** Our app ID. */
  audience: string;
  /** `request` for someone signing in; `connect_request` for a signed-in person, whose account it is bound to. */
  purpose: "request" | "connect_request";
  boundTo: CodeHolder;
  now: Date;
}

export type AppleAnswerResult =
  | { ok: true; identity: AppleIdentity }
  | { ok: false; reason: IdentityTokenRefusal | `request_${CodeRefusal}` };

/** Throws only when the table cannot be reached; the caller must then refuse. */
export const checkAppleAnswer = async (
  answer: AppleAnswer,
  dependencies: { keys: AppleKeySource; codes: OneTimeCodes },
): Promise<AppleAnswerResult> => {
  const { requestCode, identityToken, audience, purpose, boundTo, now } = answer;
  const nonce = nonceFor(requestCode);
  if (!nonce) return { ok: false, reason: "request_unknown" };

  const checked = await verifyIdentityToken({ token: identityToken, audience, nonce, now }, dependencies.keys);
  if (!checked.ok) return checked;

  const used = await dependencies.codes.use({ code: requestCode, purpose, boundTo, usedBy: randomUUID(), now });
  return used.ok ? checked : { ok: false, reason: `request_${used.reason}` };
};
