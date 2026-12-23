/**
 * The trial's calls to Apple's server: trade the one-time code for Apple's tokens, revoke them, and read Apple's
 * public keys. Every call has a time limit and follows no redirect, and nothing Apple sends back is logged but its
 * error word. A fault in our own key (`our_key`) is kept apart from Apple being down: waiting does not mend it.
 * https://developer.apple.com/documentation/signinwithapplerestapi/generate-and-validate-tokens
 * https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens
 *
 * The key secret holds {"keyId", "teamId", "privateKeyPem"} for a .p8 key with Sign in with Apple turned on, the same
 * form as the DeviceCheck key's.
 */

import { createPrivateKey, sign as signBytes } from "node:crypto";
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { parseDeviceCheckSecret, type FetchLike, type SecretsReader } from "../../shared/appAttest/deviceCheck";
import { fetchWithTimeout } from "../../shared/http";
import { logger } from "../../shared/logger";
import { APPLE_ISSUER, APPLE_KEYS_URL } from "./checks";

const CALL_TIMEOUT_MS = 3_000;
const CLIENT_SECRET_SECONDS = 5 * 60;

type Failed = { ok: false; reason: string };
export type ExchangeResult = { ok: true; idToken: string; refreshToken: string } | Failed;

const UNAVAILABLE: Failed = { ok: false, reason: "apple_unavailable" };

export interface AppleServerOptions {
  /** The test app ID, which Apple calls the client ID. */
  appId: string;
  secretName: string;
  secrets: SecretsReader;
  fetch?: FetchLike;
}

const base64urlJson = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

export class AppleServer {
  private readonly fetcher: FetchLike;

  constructor(private readonly options: AppleServerOptions) {
    this.fetcher = options.fetch ?? fetchWithTimeout;
  }

  /** The signed statement Apple takes as our password: made for each call, good for five minutes. */
  private async clientSecret(): Promise<string> {
    const { secretName, secrets, appId } = this.options;
    const response = await secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
    const { keyId, teamId, privateKeyPem } = parseDeviceCheckSecret(response.SecretString);
    const iat = Math.floor(Date.now() / 1000);
    const claims = { iss: teamId, iat, exp: iat + CLIENT_SECRET_SECONDS, aud: APPLE_ISSUER, sub: appId };
    const signed = `${base64urlJson({ alg: "ES256", kid: keyId })}.${base64urlJson(claims)}`;
    const key = createPrivateKey(privateKeyPem);
    const signature = signBytes("sha256", Buffer.from(signed, "utf8"), { key, dsaEncoding: "ieee-p1363" });
    return `${signed}.${signature.toString("base64url")}`;
  }

  /** Apple's answer when it is a 200. Never throws. */
  private async post(
    path: "token" | "revoke",
    fields: Record<string, string>,
  ): Promise<{ ok: true; response: Response } | Failed> {
    let clientSecret: string;
    try {
      clientSecret = await this.clientSecret();
    } catch (error) {
      // The name only: the message can quote the secret, as JSON.parse does.
      logger.error("Trial cannot use Apple's test key", { errorName: (error as Error).name });
      return { ok: false, reason: "our_key" };
    }
    const body = new URLSearchParams({ client_id: this.options.appId, client_secret: clientSecret, ...fields });
    const init: RequestInit = { method: "POST", body, redirect: "error" };
    try {
      const response = await this.fetcher(`${APPLE_ISSUER}/auth/${path}`, init, CALL_TIMEOUT_MS);
      if (response.status === 200) return { ok: true, response };
      // Too many calls, or a fault of Apple's: not a refusal, whatever the body says.
      if (response.status === 429 || response.status >= 500) return UNAVAILABLE;
      const answer = (await response.json()) as Record<string, unknown> | null;
      return { ok: false, reason: `apple_${errorWord(answer?.error)}` };
    } catch {
      return UNAVAILABLE;
    }
  }

  /** Never throws. */
  async exchange(code: unknown): Promise<ExchangeResult> {
    if (typeof code !== "string" || code === "") return { ok: false, reason: "code_missing" };
    const sent = await this.post("token", { grant_type: "authorization_code", code });
    if (!sent.ok) return sent;
    try {
      const answer = (await sent.response.json()) as Record<string, unknown> | null;
      const { id_token: idToken, refresh_token: refreshToken } = answer ?? {};
      return typeof idToken === "string" && typeof refreshToken === "string"
        ? { ok: true, idToken, refreshToken }
        : { ok: false, reason: "apple_incomplete" };
    } catch {
      return UNAVAILABLE;
    }
  }

  /** True once Apple says the token no longer works, which it also says for one that already did not. Never throws. */
  async revoke(refreshToken: string): Promise<boolean> {
    const sent = await this.post("revoke", { token: refreshToken, token_type_hint: "refresh_token" });
    if (!sent.ok) logger.warn("Trial could not disconnect at Apple", { reason: sent.reason });
    return sent.ok;
  }

  async fetchKeys(signal: AbortSignal): Promise<unknown> {
    const response = await this.fetcher(APPLE_KEYS_URL, { signal, redirect: "error" }, CALL_TIMEOUT_MS);
    if (response.status !== 200) throw new Error(`Apple's keys: HTTP ${response.status}`);
    return response.json();
  }
}

/** Apple's error code ("invalid_grant"), or "error" for anything that is not one. */
const errorWord = (error: unknown): string =>
  typeof error === "string" && /^[a-z_]{1,40}$/.test(error) ? error : "error";
