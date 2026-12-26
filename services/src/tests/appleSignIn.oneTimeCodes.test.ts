import type { PutItemCommandInput } from "@aws-sdk/client-dynamodb";
import { sha256 } from "../shared/appAttest/wire";
import { checkAppleAnswer, type AppleAnswer } from "../shared/appleSignIn/appleAnswer";
import type { AppleKeySource } from "../shared/appleSignIn/appleKeys";
import {
  CODE_LIFETIME_SECONDS,
  OneTimeCodes,
  accountHolder,
  newCode,
  nonceFor,
  type CodeUse,
} from "../shared/appleSignIn/oneTimeCodes";
import {
  APP_ID,
  FakeCodeTable,
  NOW,
  NOW_SECONDS,
  OTHER_PERSON,
  PERSON,
  appleClaims,
  makeAppleKey,
  publishing,
  signToken,
} from "./fixtures/appleSignIn";

let table: FakeCodeTable;
let codes: OneTimeCodes;

beforeEach(() => {
  table = new FakeCodeTable();
  codes = new OneTimeCodes("AppleSignIn", table);
});

const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

describe("a code", () => {
  it("is 32 random bytes, different each time", () => {
    const made = new Set(Array.from({ length: 100 }, newCode));
    expect(made.size).toBe(100);
    for (const code of made) expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Each of the 32 bytes varies: 100 random ones have about 83 different values.
    const bytes = [...made].map((code) => Buffer.from(code, "base64url"));
    for (let at = 0; at < 32; at += 1) expect(new Set(bytes.map((each) => each[at])).size).toBeGreaterThan(40);
  });

  it("is stored as its hash only, with its purpose, its holder and when it ends", async () => {
    const { code, expiresAt } = await codes.create({
      purpose: "sign_in",
      boundTo: accountHolder("account-1"),
      appleIdKey: "key-1",
      now: NOW,
    });
    const hash = sha256(code).toString("base64url");
    const { Item, ConditionExpression } = table.inputs[0] as PutItemCommandInput;
    expect(Item).toEqual({
      pk: { S: `CODE#${hash}` },
      purpose: { S: "sign_in" },
      boundTo: { S: "ACCOUNT#account-1" },
      appleIdKey: { S: "key-1" },
      createdAt: { S: NOW.toISOString() },
      expiresAt: { N: String(NOW_SECONDS + 300) },
      ttl: { N: String(NOW_SECONDS + 300) },
    });
    expect(ConditionExpression).toBe("attribute_not_exists(#pk)");
    expect(expiresAt).toEqual(later(300));
    expect(JSON.stringify(table.inputs)).not.toContain(code);
  });

  it("is made when the table's answer is late and the same write is sent again", async () => {
    const answersLate = {
      send: async (command: unknown) => {
        await table.send(command);
        return table.send(command);
      },
    };
    const made = await new OneTimeCodes("AppleSignIn", answersLate).create({
      purpose: "request",
      boundTo: "ANYONE",
      now: NOW,
    });
    const use = { code: made.code, purpose: "request", boundTo: "ANYONE", now: later(1) } as const;
    expect(await codes.use({ ...use, usedBy: "attempt-1" })).toEqual({ ok: true });
    // A copy of the first write that arrives only now must not make the code new again.
    await expect(table.send({ input: table.inputs[0] })).rejects.toThrow();
    expect(await codes.use({ ...use, usedBy: "attempt-2" })).toEqual({ ok: false, reason: "used" });
  });

  it("is not made when the table refuses the write for any other reason", async () => {
    table.failWith = new Error("throttled");
    await expect(codes.create({ purpose: "request", boundTo: "ANYONE", now: NOW })).rejects.toThrow("throttled");
  });

  it("lasts ten minutes to start a sign-in and five as a ticket", () => {
    expect(CODE_LIFETIME_SECONDS).toEqual({
      request: 600,
      connect_request: 600,
      sign_in: 300,
      sign_up: 300,
      connect: 300,
    });
  });

  it("gives Apple its hash as the nonce, and text that is not a code gives none", () => {
    const code = newCode();
    expect(nonceFor(code)).toBe(sha256(code).toString("base64url"));
    // The last of 43 characters carries two spare bits, so the same bytes have other spellings.
    const spellings = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"]
      .map((last) => code.slice(0, -1) + last)
      .filter((text) => text !== code && Buffer.from(text, "base64url").equals(Buffer.from(code, "base64url")));
    expect(spellings).toHaveLength(3);
    for (const text of [...spellings, code.slice(1), `${code}A`, `${code}=`, ` ${code}`, "", "x".repeat(5000)]) {
      expect(nonceFor(text)).toBeNull();
    }
    for (const value of [undefined, null, 7, {}, [code]]) expect(nonceFor(value)).toBeNull();
  });

  it("cannot be made for an account without an ID", () => {
    expect(() => accountHolder("")).toThrow("account ID");
  });
});

describe("using a code", () => {
  const holder = accountHolder("account-1");
  let code: string;

  beforeEach(async () => {
    ({ code } = await codes.create({ purpose: "sign_in", boundTo: holder, appleIdKey: "key-1", now: NOW }));
  });

  const use = (changes: Partial<CodeUse> = {}) =>
    codes.use({ code, purpose: "sign_in", boundTo: holder, usedBy: "attempt-1", now: later(1), ...changes });

  it("works once and says whose Apple ID it was made for", async () => {
    expect(await use()).toEqual({ ok: true, appleIdKey: "key-1" });
    expect(await use({ usedBy: "attempt-2" })).toEqual({ ok: false, reason: "used" });
    expect(await use({ usedBy: "attempt-2", now: later(100) })).toEqual({ ok: false, reason: "used" });
  });

  it("is not a second use when the same attempt comes again, until the code ends", async () => {
    await use();
    expect(await use({ now: later(3) })).toEqual({ ok: true, appleIdKey: "key-1" });
    expect(await use({ now: later(300) })).toEqual({ ok: false, reason: "expired" });
    expect(await use({ usedBy: "attempt-2", now: later(4) })).toEqual({ ok: false, reason: "used" });
  });

  it("lets one of many uses at the same moment pass", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, index) => use({ usedBy: `attempt-${index}` })));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.reason === "used")).toHaveLength(9);
  });

  it("ends on time, although the row may still be there", async () => {
    expect(await use({ now: later(299), usedBy: "a" })).toMatchObject({ ok: true });
    const { code: another } = await codes.create({ purpose: "sign_in", boundTo: holder, now: NOW });
    expect(await use({ code: another, now: later(300) })).toEqual({ ok: false, reason: "expired" });
    expect(table.rows.size).toBe(2);
  });

  it.each<[string, Partial<CodeUse>, string]>([
    ["a made-up code", { code: newCode() }, "unknown"],
    ["text that is not a code", { code: "ticket" }, "unknown"],
    ["no code", { code: undefined }, "unknown"],
    ["another purpose", { purpose: "connect" }, "wrong_purpose"],
    ["another account", { boundTo: accountHolder("account-2") }, "wrong_holder"],
    ["nobody in particular", { boundTo: "ANYONE" }, "wrong_holder"],
    ["another Apple Account", { appleIdKey: "key-2" }, "other_person"],
    ["an empty Apple ID", { appleIdKey: "" }, "other_person"],
  ])("refuses %s and leaves the code unused", async (_name, changes, reason) => {
    expect(await use(changes)).toEqual({ ok: false, reason });
    expect(await use({ appleIdKey: "key-1", usedBy: "attempt-2" })).toMatchObject({ ok: true });
  });

  it("refuses a row that has lost its end or its purpose", async () => {
    const [[pk, row]] = [...table.rows];
    const { expiresAt: _expiresAt, ...endless } = row;
    table.rows.set(pk, endless);
    expect(await use()).toEqual({ ok: false, reason: "expired" });
    const { purpose: _purpose, ...aimless } = row;
    table.rows.set(pk, aimless);
    expect(await use()).toEqual({ ok: false, reason: "wrong_purpose" });
  });

  it("needs the attempt's name, and passes on a table error", async () => {
    await expect(use({ usedBy: "" })).rejects.toThrow("name its attempt");
    table.failWith = new Error("throttled");
    await expect(use()).rejects.toThrow("throttled");
    expect(await use()).toMatchObject({ ok: true });
  });
});

describe("Apple's answer to a request", () => {
  const apple = makeAppleKey("APPLEKEY01");
  let requestCode: string;

  beforeEach(async () => {
    ({ code: requestCode } = await codes.create({ purpose: "request", boundTo: "ANYONE", now: NOW }));
  });

  const tokenFor = (code: string, claims: Record<string, unknown> = {}): string =>
    signToken(apple, appleClaims(nonceFor(code)!, claims));

  const answer = (changes: Partial<AppleAnswer> = {}, keys: AppleKeySource = publishing(apple)) =>
    checkAppleAnswer(
      {
        requestCode,
        identityToken: tokenFor(requestCode),
        audience: APP_ID,
        purpose: "request",
        boundTo: "ANYONE",
        now: NOW,
        ...changes,
      },
      { keys, codes },
    );

  it("passes once: a copy of the whole answer is refused", async () => {
    expect(await answer()).toMatchObject({ ok: true, identity: { appleId: PERSON } });
    expect(await answer()).toEqual({ ok: false, reason: "request_used" });
  });

  it("passes once when two copies arrive together", async () => {
    const results = await Promise.all([answer(), answer(), answer()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("does not take a token that answers another request", async () => {
    const { code: another } = await codes.create({ purpose: "request", boundTo: "ANYONE", now: NOW });
    expect(await answer({ identityToken: tokenFor(another) })).toEqual({ ok: false, reason: "nonce" });
    // Whoever has only the token knows the nonce, but not the code behind it.
    expect(await answer({ requestCode: nonceFor(requestCode) })).toEqual({ ok: false, reason: "nonce" });
  });

  it("does not take a request we never started, even with a matching token", async () => {
    const own = newCode();
    expect(await answer({ requestCode: own, identityToken: tokenFor(own) })).toEqual({
      ok: false,
      reason: "request_unknown",
    });
    expect(await answer({ requestCode: undefined })).toEqual({ ok: false, reason: "request_unknown" });
  });

  it("does not take a request that has run out", async () => {
    const now = later(CODE_LIFETIME_SECONDS.request);
    const identityToken = tokenFor(requestCode, { iat: now.getTime() / 1000 });
    expect(await answer({ now, identityToken })).toEqual({ ok: false, reason: "request_expired" });
  });

  it("keeps signing in and connecting apart, and a connection with the account that asked", async () => {
    const boundTo = accountHolder("account-1");
    expect(await answer({ purpose: "connect_request", boundTo })).toEqual({
      ok: false,
      reason: "request_wrong_purpose",
    });
    const { code } = await codes.create({ purpose: "connect_request", boundTo, now: NOW });
    const connecting = { requestCode: code, identityToken: tokenFor(code), purpose: "connect_request" } as const;
    expect(await answer({ ...connecting, purpose: "request" })).toEqual({ ok: false, reason: "request_wrong_purpose" });
    expect(await answer({ ...connecting, boundTo: accountHolder("account-2") })).toEqual({
      ok: false,
      reason: "request_wrong_holder",
    });
    expect(await answer({ ...connecting, boundTo })).toMatchObject({ ok: true });
  });

  it("leaves the request open when the token fails, so late keys do not cost the person their tap", async () => {
    const down: AppleKeySource = { keyFor: async () => ({ status: "unavailable" }) };
    expect(await answer({}, down)).toEqual({ ok: false, reason: "keys_unavailable" });
    expect(await answer({ identityToken: tokenFor(requestCode, { aud: "another.app.example" }) })).toEqual({
      ok: false,
      reason: "audience",
    });
    expect(await answer({ identityToken: tokenFor(requestCode, { sub: OTHER_PERSON }) })).toMatchObject({
      ok: true,
      identity: { appleId: OTHER_PERSON },
    });
  });

  it("throws when the table cannot be reached, so nothing passes", async () => {
    table.failWith = new Error("throttled");
    await expect(answer()).rejects.toThrow("throttled");
  });
});
