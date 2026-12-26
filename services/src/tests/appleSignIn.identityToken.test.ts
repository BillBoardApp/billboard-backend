import { createHmac, generateKeyPairSync, sign as signBytes, constants } from "node:crypto";
import type { AppleKeySource } from "../shared/appleSignIn/appleKeys";
import {
  APPLE_ISSUER,
  IDENTITY_TOKEN_LIMITS,
  readSignedClaims,
  verifyIdentityToken,
  type IdentityTokenCheck,
} from "../shared/appleSignIn/identityToken";
import {
  APP_ID,
  NOW,
  NOW_SECONDS,
  OTHER_PERSON,
  PERSON,
  appleClaims,
  encodeJson,
  makeAppleKey,
  publishing,
  signToken,
} from "./fixtures/appleSignIn";

const apple = makeAppleKey("APPLEKEY01");
const attacker = makeAppleKey("APPLEKEY01");
const NONCE = "the-nonce-of-this-request";

const check = (token: unknown, changes: Partial<IdentityTokenCheck> = {}, keys: AppleKeySource = publishing(apple)) =>
  verifyIdentityToken({ token, audience: APP_ID, nonce: NONCE, now: NOW, ...changes }, keys);

/** The refusal of a token Apple signed with these claims, or "ok". */
const answerTo = async (claims: Record<string, unknown>, changes: Partial<IdentityTokenCheck> = {}) => {
  const result = await check(signToken(apple, appleClaims(NONCE, claims)), changes);
  return result.ok ? "ok" : result.reason;
};

const goodToken = signToken(apple, appleClaims(NONCE));

describe("a good token", () => {
  it("gives Apple's ID and the verified address, exactly as Apple wrote them", async () => {
    expect(await check(signToken(apple, appleClaims(NONCE, { email: "Reader.Name@mail.example" })))).toEqual({
      ok: true,
      identity: { appleId: PERSON, email: "Reader.Name@mail.example", emailIsHidden: false },
    });
  });

  it.each(["privaterelay.appleid.com", "private.icloud.com"])("accepts a hidden address at %s", async (domain) => {
    const address = ["x7relay", domain].join("@");
    const token = signToken(apple, appleClaims(NONCE, { email: address, is_private_email: "true" }));
    expect(await check(token)).toMatchObject({ ok: true, identity: { email: address, emailIsHidden: true } });
  });

  it("reads Apple's yes and no as true or as text", async () => {
    for (const yes of [true, "true"]) {
      const token = signToken(apple, appleClaims(NONCE, { email_verified: yes, is_private_email: yes }));
      expect(await check(token)).toMatchObject({ ok: true, identity: { emailIsHidden: true } });
    }
    for (const no of [false, "false", undefined]) {
      const token = signToken(apple, appleClaims(NONCE, { is_private_email: no }));
      expect(await check(token)).toMatchObject({ ok: true, identity: { emailIsHidden: false } });
    }
  });
});

describe("an address we cannot rely on", () => {
  // The person may still be known by their Apple ID, so the token passes and only the address is missing.
  it.each([
    ["none", { email: undefined }],
    ["an empty one", { email: "" }],
    ["not text", { email: ["reader@mail.example"] }],
    ["not an address", { email: "reader" }],
    ["one with a space around it", { email: " reader@mail.example" }],
    ["unverified", { email_verified: false }],
    ["unverified, as text", { email_verified: "false" }],
    ["no word on whether it is verified", { email_verified: undefined }],
    ["some other yes", { email_verified: 1 }],
    ["another spelling of true", { email_verified: "TRUE" }],
    ["hidden but unverified", { email_verified: "false", is_private_email: "true" }],
  ])("is left out: %s", async (_name, claims) => {
    expect(await check(signToken(apple, appleClaims(NONCE, claims)))).toEqual({
      ok: true,
      identity: { appleId: PERSON, email: null, emailIsHidden: false },
    });
  });
});

describe("the signature", () => {
  it("must be Apple's: the same key ID on somebody else's key is refused", async () => {
    expect(await check(signToken(attacker, appleClaims(NONCE)))).toEqual({ ok: false, reason: "signature" });
  });

  it("covers the claims and the header", async () => {
    const [header, , signature] = goodToken.split(".");
    const claims = encodeJson(appleClaims(NONCE, { sub: OTHER_PERSON }));
    expect(await check(`${header}.${claims}.${signature}`)).toEqual({ ok: false, reason: "signature" });
    const otherHeader = encodeJson({ kid: "APPLEKEY01", alg: "RS256", typ: "JWT" });
    expect(await check([otherHeader, ...goodToken.split(".").slice(1)].join("."))).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  it("is refused when empty, cut short or too long", async () => {
    const [header, claims, signature] = goodToken.split(".");
    for (const bad of ["", signature.slice(0, -4), `${signature}AAAA`]) {
      expect(await check(`${header}.${claims}.${bad}`)).toEqual({ ok: false, reason: "signature" });
    }
  });

  it("follows Apple's keys: a new one works, and one Apple no longer publishes does not", async () => {
    const next = makeAppleKey("APPLEKEY02");
    const byNext = signToken(next, appleClaims(NONCE));
    expect(await check(byNext)).toEqual({ ok: false, reason: "unknown_key" });
    expect(await check(byNext, {}, publishing(apple, next))).toMatchObject({ ok: true });
    expect(await check(goodToken, {}, publishing(next))).toEqual({ ok: false, reason: "unknown_key" });
  });

  it("says so when Apple's keys did not arrive, which is not the token's fault", async () => {
    const down: AppleKeySource = { keyFor: async () => ({ status: "unavailable" }) };
    expect(await check(goodToken, {}, down)).toEqual({ ok: false, reason: "keys_unavailable" });
  });
});

describe("the algorithm is ours to choose, not the token's", () => {
  const unsigned = (header: Record<string, unknown>): string =>
    `${encodeJson({ kid: "APPLEKEY01", ...header })}.${encodeJson(appleClaims(NONCE))}`;

  it.each(["none", "None", "NONE", "", "rs256", "RS384", "RS512", "PS256", "ES256", "HS256", null, 7, ["RS256"]])(
    "refuses %j, even with a good RS256 signature",
    async (alg) => {
      const token = signToken(apple, appleClaims(NONCE), { alg });
      expect(await check(token)).toEqual({ ok: false, reason: "algorithm" });
    },
  );

  it("refuses an unsigned token", async () => {
    expect(await check(`${unsigned({ alg: "none" })}.`)).toEqual({ ok: false, reason: "algorithm" });
  });

  it("refuses an HMAC made with Apple's public key as its secret, whatever the header says", async () => {
    const pem = apple.publicKey.export({ type: "spki", format: "pem" });
    for (const [alg, reason] of [
      ["HS256", "algorithm"],
      ["RS256", "signature"],
    ]) {
      const signed = unsigned({ alg });
      const mac = createHmac("sha256", pem).update(signed).digest("base64url");
      expect(await check(`${signed}.${mac}`)).toEqual({ ok: false, reason });
    }
  });

  it("refuses the right key with another padding, and an elliptic-curve signature", async () => {
    const signed = unsigned({ alg: "RS256" });
    const pss = signBytes("sha256", Buffer.from(signed), {
      key: apple.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
    });
    const curve = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecdsa = signBytes("sha256", Buffer.from(signed), curve.privateKey);
    for (const signature of [pss, ecdsa]) {
      expect(await check(`${signed}.${signature.toString("base64url")}`)).toEqual({ ok: false, reason: "signature" });
    }
  });

  it("never uses a key the token brings along", async () => {
    const header = { jwk: attacker.published, jku: "https://keys.example/auth/keys", x5c: ["AAAA"] };
    expect(await check(signToken(attacker, appleClaims(NONCE), header))).toEqual({ ok: false, reason: "signature" });
    const unknown = { ...header, kid: "THEIRKEY01" };
    expect(await check(signToken(attacker, appleClaims(NONCE), unknown))).toEqual({ ok: false, reason: "unknown_key" });
  });

  it("refuses a header that says it must be understood", async () => {
    expect(await check(signToken(apple, appleClaims(NONCE), { crit: ["exp"] }))).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("text that is not a token", () => {
  const [header, claims, signature] = goodToken.split(".");

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["an object", { token: goodToken }],
    ["empty", ""],
    ["two parts", `${header}.${claims}`],
    ["four parts", `${goodToken}.${signature}`],
    ["a space after it", `${goodToken} `],
    ["standard base64", `${header}=.${claims}.${signature}`],
    ["a header that is not JSON", `${Buffer.from("no").toString("base64url")}.${claims}.${signature}`],
    ["a header that is a list", `${encodeJson(["RS256"])}.${claims}.${signature}`],
    ["a header that is not UTF-8", `${Buffer.from([0xff, 0xfe]).toString("base64url")}.${claims}.${signature}`],
    ["no key ID", signToken(apple, appleClaims(NONCE), { kid: undefined })],
    ["a key ID that is not text", signToken(apple, appleClaims(NONCE), { kid: 1 })],
    ["far too long", signToken(apple, appleClaims(NONCE, { pad: "x".repeat(IDENTITY_TOKEN_LIMITS.maxLength) }))],
  ])("is refused: %s", async (_name, token) => {
    expect(await check(token)).toEqual({ ok: false, reason: "malformed" });
  });

  it("is refused before Apple is asked for anything", async () => {
    const keys = { keyFor: jest.fn() };
    await check("a.b.c", {}, keys);
    await check(signToken(apple, appleClaims(NONCE), { alg: "none" }), {}, keys);
    expect(keys.keyFor).not.toHaveBeenCalled();
  });

  it("is refused when Apple signed something that is not claims", async () => {
    const list = signToken(apple, ["sub"] as unknown as Record<string, unknown>);
    expect(await check(list)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("who it is from and for", () => {
  it.each([
    "http://appleid.apple.com",
    "https://appleid.apple.com/",
    "https://appleid.apple.com.example",
    "https://account.example",
    undefined,
    [APPLE_ISSUER],
  ])("refuses the issuer %j", async (iss) => {
    expect(await answerTo({ iss })).toBe("issuer");
  });

  it.each([
    "test.app.example.other",
    "test.app",
    "TEST.APP.EXAMPLE",
    "",
    undefined,
    [APP_ID],
    [APP_ID, "another.app.example"],
  ])("refuses a token for %j", async (aud) => {
    expect(await answerTo({ aud })).toBe("audience");
  });

  it("throws rather than compare with a setting that is missing", async () => {
    await expect(check(goodToken, { audience: "" })).rejects.toThrow("Nothing to check");
    await expect(check(goodToken, { nonce: "" })).rejects.toThrow("Nothing to check");
    await expect(check(goodToken, { appleId: "" })).rejects.toThrow("Nothing to check");
  });
});

describe("when", () => {
  const { maxAgeSeconds, clockSkewSeconds } = IDENTITY_TOKEN_LIMITS;

  it("refuses a token from the moment it expires, with no allowance", async () => {
    expect(await answerTo({ exp: NOW_SECONDS + 1 })).toBe("ok");
    expect(await answerTo({ exp: NOW_SECONDS })).toBe("expired");
    expect(await answerTo({ exp: NOW_SECONDS - 1 })).toBe("expired");
  });

  it("allows for a minute between Apple's clock and ours, and no more", async () => {
    expect(await answerTo({ iat: NOW_SECONDS + clockSkewSeconds })).toBe("ok");
    expect(await answerTo({ iat: NOW_SECONDS + clockSkewSeconds + 1 })).toBe("issued_at");
  });

  it("refuses a token that is still valid but was issued a while ago", async () => {
    expect(await answerTo({ iat: NOW_SECONDS - maxAgeSeconds - clockSkewSeconds })).toBe("ok");
    expect(await answerTo({ iat: NOW_SECONDS - maxAgeSeconds - clockSkewSeconds - 1 })).toBe("issued_at");
  });

  it.each([
    ["no expiry", { exp: undefined }],
    ["an expiry as text", { exp: String(NOW_SECONDS + 600) }],
    ["no time of issue", { iat: undefined }],
    ["a time of issue as text", { iat: String(NOW_SECONDS) }],
  ])("refuses %s", async (_name, claims) => {
    expect(await answerTo(claims)).toBe("malformed");
  });
});

describe("which request and which person", () => {
  it.each(["another-nonce", "", null, undefined, [NONCE], `${NONCE} `])("refuses the nonce %j", async (nonce) => {
    expect(await answerTo({ nonce })).toBe("nonce");
  });

  it("refuses a token without a nonce even when Apple says the platform has none", async () => {
    expect(await answerTo({ nonce: undefined, nonce_supported: false })).toBe("nonce");
  });

  it.each([undefined, "", 7, "two words", "x".repeat(256)])("refuses the Apple ID %j", async (sub) => {
    expect(await answerTo({ sub })).toBe("malformed");
  });

  it("holds the token from Apple's one-time code to the person of the first token", async () => {
    expect(await answerTo({}, { appleId: PERSON })).toBe("ok");
    expect(await answerTo({ sub: OTHER_PERSON }, { appleId: PERSON })).toBe("other_person");
  });
});

describe("readSignedClaims", () => {
  it("checks the signature of Apple's other messages too, and nothing about their claims", async () => {
    const claims = { iss: APPLE_ISSUER, aud: APP_ID, events: { type: "consent-revoked", sub: PERSON } };
    expect(await readSignedClaims(signToken(apple, claims), publishing(apple))).toEqual({ ok: true, claims });
    expect(await readSignedClaims(signToken(attacker, claims), publishing(apple))).toEqual({
      ok: false,
      reason: "signature",
    });
  });
});
