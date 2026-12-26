/**
 * Checks an Apple identity token (UX-40): the signed statement that says which Apple Account just signed in to our
 * app. Pure: the keys, the time and what to expect are passed in. The five checks are the ones Apple lists, and the
 * rest are ours.
 * https://developer.apple.com/documentation/signinwithapple/verifying-a-user
 * https://developer.apple.com/documentation/signinwithapplejs/authorizationi/id_token
 *
 * A token is good only when all of this holds, and any doubt refuses it:
 * - it is signed with RS256 by a key Apple publishes today. RS256 is the only algorithm Apple's own configuration
 *   lists, and the token never gets to choose: "none", an HMAC keyed with Apple's public key and a key carried in the
 *   token's header are all refused;
 * - Apple issued it (`iss`), for our app and no other (`aud`), and it has not expired (`exp`);
 * - it was issued within the last few minutes (`iat`). Apple's tokens last much longer than a sign-in takes;
 * - it answers this request (`nonce`). Apple says a platform without nonce support may leave it out
 *   (`nonce_supported` false). Every iPhone our app runs on has it, so a token without it is refused.
 *
 * On its own this does not stop the same token being used twice: checkAppleAnswer (appleAnswer.ts) does.
 *
 * The result never belongs in a log: it holds Apple's ID for the person and their email address. The reasons are safe
 * to log. The app should be told only that it failed, and whether to try again.
 */

import { verify as verifySignature, constants } from "node:crypto";
import { decodeBase64url, parseClientData as parseJsonObject } from "../appAttest/wire";
import { parseEmailAddress } from "../signUpFilter";
import type { AppleKeySource } from "./appleKeys";

export const APPLE_ISSUER = "https://appleid.apple.com";

export const IDENTITY_TOKEN_LIMITS = {
  /** In characters. Apple's are about 1,000. */
  maxLength: 8192,
  /** As long as the one-time code Apple sends beside the token lasts. */
  maxAgeSeconds: 5 * 60,
  /** How far Apple's clock and ours may differ, for the time of issue only. */
  clockSkewSeconds: 60,
} as const;

/** Apple's IDs look like "000000.<32 hex digits>.0000"; only their use as one opaque word is relied on. */
const APPLE_ID_PATTERN = /^[\x21-\x7e]{1,255}$/;

export interface AppleIdentity {
  /** Apple's ID for the person (`sub`). The only thing people are found by, never the email. */
  appleId: string;
  /** The address Apple verified, exactly as Apple wrote it; null when there is none or Apple did not verify it. */
  email: string | null;
  /** Whether that address is one Apple made to hide the person's own. */
  emailIsHidden: boolean;
}

export type IdentityTokenRefusal =
  | "malformed"
  | "algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "issued_at"
  | "nonce"
  | "other_person"
  /** Apple did not give its keys in time: nothing is wrong with the token itself. */
  | "keys_unavailable";

export type IdentityTokenResult = { ok: true; identity: AppleIdentity } | { ok: false; reason: IdentityTokenRefusal };

export interface IdentityTokenCheck {
  token: unknown;
  /** Our app ID, which Apple calls the client ID. */
  audience: string;
  /** What the app was told to put in Apple's request (nonceFor in oneTimeCodes.ts). */
  nonce: string;
  now: Date;
  /**
   * For the second token of one sign-in, the one Apple's token endpoint gives in exchange for the one-time code: the
   * Apple ID of the first. Without it, someone could send their own token with another person's code.
   */
  appleId?: string;
}

/**
 * Checks the signature alone and returns the signed claims. Apple's account notices are signed the same way, with
 * other claims.
 */
export const readSignedClaims = async (
  token: unknown,
  keys: AppleKeySource,
): Promise<
  | { ok: true; claims: Record<string, unknown> }
  | {
      ok: false;
      reason: Extract<
        IdentityTokenRefusal,
        "malformed" | "algorithm" | "unknown_key" | "signature" | "keys_unavailable"
      >;
    }
> => {
  if (typeof token !== "string" || token.length > IDENTITY_TOKEN_LIMITS.maxLength) {
    return { ok: false, reason: "malformed" };
  }
  const segments = token.split(".");
  if (segments.length !== 3) return { ok: false, reason: "malformed" };
  const [headerBytes, claimsBytes, signature] = segments.map(decodeBase64url);
  const header = headerBytes && parseJsonObject(headerBytes);
  if (!header || !claimsBytes || !signature) return { ok: false, reason: "malformed" };

  if (header.alg !== "RS256") return { ok: false, reason: "algorithm" };
  // `crit` names header fields a reader must understand or refuse (RFC 7515, 4.1.11). We know none.
  if (header.crit !== undefined || typeof header.kid !== "string") return { ok: false, reason: "malformed" };

  const lookup = await keys.keyFor(header.kid);
  if (lookup.status === "unavailable") return { ok: false, reason: "keys_unavailable" };
  if (lookup.status === "unknown") return { ok: false, reason: "unknown_key" };
  const signed = Buffer.from(`${segments[0]}.${segments[1]}`, "ascii");
  const key = { key: lookup.key, padding: constants.RSA_PKCS1_PADDING };
  if (!verifySignature("sha256", signed, key, signature)) return { ok: false, reason: "signature" };

  const claims = parseJsonObject(claimsBytes);
  return claims ? { ok: true, claims } : { ok: false, reason: "malformed" };
};

/** Apple writes these claims as true or as "true". Anything else is false. */
const isTrue = (claim: unknown): boolean => claim === true || claim === "true";

export const verifyIdentityToken = async (
  check: IdentityTokenCheck,
  keys: AppleKeySource,
): Promise<IdentityTokenResult> => {
  const refuse = (reason: IdentityTokenRefusal): IdentityTokenResult => ({ ok: false, reason });
  // An empty expectation is a missing setting, and must never match a claim.
  if (!check.audience || !check.nonce || check.appleId === "") throw new Error("Nothing to check the token against");

  const read = await readSignedClaims(check.token, keys);
  if (!read.ok) return read;
  const { iss, aud, exp, iat, nonce, sub, email, email_verified, is_private_email } = read.claims;

  if (iss !== APPLE_ISSUER) return refuse("issuer");
  // A list of apps is refused too, even one that names ours: Apple sends one app.
  if (aud !== check.audience) return refuse("audience");
  if (typeof exp !== "number" || typeof iat !== "number") return refuse("malformed");
  const nowSeconds = check.now.getTime() / 1000;
  if (!(nowSeconds < exp)) return refuse("expired");
  const { maxAgeSeconds, clockSkewSeconds } = IDENTITY_TOKEN_LIMITS;
  if (!(iat <= nowSeconds + clockSkewSeconds && iat >= nowSeconds - maxAgeSeconds - clockSkewSeconds)) {
    return refuse("issued_at");
  }
  if (nonce !== check.nonce) return refuse("nonce");
  if (typeof sub !== "string" || !APPLE_ID_PATTERN.test(sub)) return refuse("malformed");
  if (check.appleId !== undefined && sub !== check.appleId) return refuse("other_person");

  const verifiedEmail =
    typeof email === "string" && isTrue(email_verified) && email === email.trim() && parseEmailAddress(email) !== null
      ? email
      : null;
  return {
    ok: true,
    identity: {
      appleId: sub,
      email: verifiedEmail,
      emailIsHidden: verifiedEmail !== null && isTrue(is_private_email),
    },
  };
};
