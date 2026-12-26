import { APPLE_KEYS_TIMING, APPLE_KEYS_URL, AppleKeyCache, type FetchAppleKeys } from "../shared/appleSignIn/appleKeys";
import { makeAppleKey } from "./fixtures/appleSignIn";

const first = makeAppleKey("KEYONE0001");
const second = makeAppleKey("KEYTWO0002");
const { fetchTimeoutMs, maxAgeMs, refetchIntervalMs, retryAfterFailureMs } = APPLE_KEYS_TIMING;

let now: number;
/** What Apple publishes at the moment; an Error is an outage. */
let apple: unknown;
let fetchKeys: jest.MockedFunction<FetchAppleKeys>;
let cache: AppleKeyCache;

beforeEach(() => {
  now = Date.parse("2027-01-21T15:00:00.000Z");
  apple = { keys: [first.published] };
  fetchKeys = jest.fn(async (_signal: AbortSignal) => {
    if (apple instanceof Error) throw apple;
    return apple;
  });
  cache = new AppleKeyCache({ fetchKeys, now: () => now });
});

const statusOf = async (kid: string): Promise<string> => (await cache.keyFor(kid)).status;

describe("Apple's keys", () => {
  it("come from Apple's own address", () => {
    expect(APPLE_KEYS_URL).toBe("https://appleid.apple.com/auth/keys");
  });

  it("are fetched once and then used for an hour", async () => {
    const found = await cache.keyFor("KEYONE0001");
    expect(found.status === "found" && found.key.equals(first.publicKey)).toBe(true);
    now += maxAgeMs - 1;
    expect(await statusOf("KEYONE0001")).toBe("found");
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    now += 1;
    expect(await statusOf("KEYONE0001")).toBe("found");
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it("use the real clock when none is given", async () => {
    cache = new AppleKeyCache({ fetchKeys });
    expect(await statusOf("KEYONE0001")).toBe("found");
    expect(await statusOf("KEYONE0001")).toBe("found");
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it("follow a rotation: a new key ID is fetched at once, and the old key goes with the old set", async () => {
    expect(await statusOf("KEYONE0001")).toBe("found");
    apple = { keys: [second.published] };
    now += refetchIntervalMs;
    expect(await statusOf("KEYTWO0002")).toBe("found");
    expect(await statusOf("KEYONE0001")).toBe("unknown");
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });

  it("made-up key IDs reach Apple at most once in each interval", async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) expect(await statusOf(`MADEUP${attempt}`)).toBe("unknown");
    expect(fetchKeys).toHaveBeenCalledTimes(1);
    now += refetchIntervalMs;
    for (let attempt = 0; attempt < 50; attempt += 1) expect(await statusOf(`MADEUP${attempt}`)).toBe("unknown");
    expect(fetchKeys).toHaveBeenCalledTimes(2);
    expect(await statusOf("KEYONE0001")).toBe("found");
  });

  it("are not trusted past their hour while Apple is down, so a withdrawn key cannot live on", async () => {
    expect(await statusOf("KEYONE0001")).toBe("found");
    apple = new Error("down");
    now += maxAgeMs - 1;
    expect(await statusOf("KEYONE0001")).toBe("found");
    now += 1;
    expect(await statusOf("KEYONE0001")).toBe("unavailable");
    apple = { keys: [first.published] };
    now += retryAfterFailureMs;
    expect(await statusOf("KEYONE0001")).toBe("found");
  });

  it("say unavailable, not unknown, for a new key ID while Apple is down, and keep the keys they have", async () => {
    expect(await statusOf("KEYONE0001")).toBe("found");
    apple = new Error("down");
    now += refetchIntervalMs;
    expect(await statusOf("KEYTWO0002")).toBe("unavailable");
    expect(await statusOf("KEYONE0001")).toBe("found");
  });

  it("made-up key IDs do not reach Apple over and over while it is failing, with good keys stored or none", async () => {
    apple = new Error("down");
    for (const stored of [false, true]) {
      if (stored) {
        apple = { keys: [first.published] };
        now += retryAfterFailureMs;
        expect(await statusOf("KEYONE0001")).toBe("found");
        apple = new Error("down");
        now += refetchIntervalMs;
      }
      fetchKeys.mockClear();
      for (let attempt = 0; attempt < 50; attempt += 1) expect(await statusOf(`MADEUP${attempt}`)).toBe("unavailable");
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      now += retryAfterFailureMs - 1;
      expect(await statusOf("MADEUP")).toBe("unavailable");
      expect(fetchKeys).toHaveBeenCalledTimes(1);
      now += 1;
      expect(await statusOf("MADEUP")).toBe("unavailable");
      expect(fetchKeys).toHaveBeenCalledTimes(2);
      expect(await statusOf("KEYONE0001")).toBe(stored ? "found" : "unavailable");
    }
  });

  it("share one fetch between lookups made at the same moment", async () => {
    expect(await Promise.all(["KEYONE0001", "KEYONE0001", "MADEUP"].map(statusOf))).toEqual([
      "found",
      "found",
      "unknown",
    ]);
    expect(fetchKeys).toHaveBeenCalledTimes(1);
  });

  it("give up after the time limit, tell the fetch to stop, and wait from then before the next one", async () => {
    jest.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      // A fetch that ignores its signal, the worst case.
      fetchKeys.mockImplementationOnce((given) => {
        signal = given;
        now += fetchTimeoutMs;
        return new Promise(() => undefined);
      });
      const waiting = statusOf("KEYONE0001");
      await jest.advanceTimersByTimeAsync(fetchTimeoutMs - 1);
      expect(signal?.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(await waiting).toBe("unavailable");
      expect(signal?.aborted).toBe(true);
      now += retryAfterFailureMs - 1;
      expect(await statusOf("KEYONE0001")).toBe("unavailable");
      now += 1;
      expect(await statusOf("KEYONE0001")).toBe("found");
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("survive a fetch that throws before it returns a promise", async () => {
    fetchKeys.mockImplementationOnce(() => {
      throw new Error("no fetch");
    });
    expect(await statusOf("KEYONE0001")).toBe("unavailable");
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["text", "keys"],
    ["no list", { keys: { kid: "KEYONE0001" } }],
    ["an empty list", { keys: [] }],
    ["only entries that are not keys", { keys: [null, 7, "x", {}] }],
  ])("count an answer with %s as a failed fetch", async (_name, body) => {
    apple = body;
    expect(await statusOf("KEYONE0001")).toBe("unavailable");
  });

  it.each([
    ["an HMAC key", { kty: "oct", k: "c2VjcmV0" }],
    ["another algorithm", { alg: "RS512" }],
    ["an encryption key", { use: "enc" }],
    ["no algorithm", { alg: undefined }],
    ["no ID", { kid: undefined }],
    ["an empty ID", { kid: "" }],
    ["no modulus", { n: undefined }],
    ["no exponent", { e: undefined }],
    ["a modulus that is not one", { n: "" }],
    ["a short modulus", makeAppleKey("KEYTWO0002", 1024).published],
  ])("leave out %s and keep the good ones beside it", async (_name, changes) => {
    apple = { keys: [{ ...second.published, ...changes }, first.published] };
    expect(await statusOf("KEYTWO0002")).toBe("unknown");
    expect(await statusOf("")).toBe("unknown");
    expect(await statusOf("KEYONE0001")).toBe("found");
  });
});
