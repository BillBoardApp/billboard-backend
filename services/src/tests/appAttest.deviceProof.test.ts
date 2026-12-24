import { hasDeviceProof } from "../shared/appAttest/deviceProof";
import { AppAttestStore, type StoredKey } from "../shared/appAttest/store";

const CONFIG = { tableName: "AppAttest", maxAccountsPerKey: 3 };

const storedKey = (overrides: Partial<StoredKey> = {}): StoredKey => ({
  keyId: "key",
  publicKeySpki: Buffer.from([1]),
  signCount: 1,
  environment: "production",
  status: "active",
  accountCount: 1,
  signupCount: 0,
  ...overrides,
});

describe("hasDeviceProof", () => {
  it("is false without the table, and for an account with no key", async () => {
    await expect(hasDeviceProof("u1", { ...CONFIG, tableName: null })).resolves.toBe(false);
    const store = { listBindings: jest.fn(async () => []), getKey: jest.fn() };
    await expect(hasDeviceProof("u1", CONFIG, store)).resolves.toBe(false);
    expect(store.getKey).not.toHaveBeenCalled();
  });

  it("allows the limit of accounts on one key and no more", async () => {
    const withCount = (accountCount: number) => ({
      listBindings: async () => [{ keyId: "key" }],
      getKey: async () => storedKey({ accountCount }),
    });
    await expect(hasDeviceProof("u1", CONFIG, withCount(3))).resolves.toBe(true);
    await expect(hasDeviceProof("u1", CONFIG, withCount(4))).resolves.toBe(false);
  });

  it("looks at the five most recently used keys", async () => {
    const bindings = [1, 7, 3, 5, 2, 6, 4].map((day) => ({ keyId: `key-${day}`, lastSeenAt: `2026-12-0${day}` }));
    const getKey = jest.fn(async (keyId: string) => (keyId === "key-2" ? storedKey() : null));
    await expect(hasDeviceProof("u1", CONFIG, { listBindings: async () => bindings, getKey })).resolves.toBe(false);
    expect(getKey.mock.calls.map(([keyId]) => keyId)).toEqual(["key-7", "key-6", "key-5", "key-4", "key-3"]);
  });

  it("throws when a read fails, for the caller to decide", async () => {
    const store = {
      listBindings: async () => [{ keyId: "key" }],
      getKey: async () => {
        throw new Error("unavailable");
      },
    };
    await expect(hasDeviceProof("u1", CONFIG, store)).rejects.toThrow("unavailable");
  });
});

describe("AppAttestStore.listBindings", () => {
  it("reads every page of the account's own partition", async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const send = jest.fn(async (command: unknown) => {
      inputs.push((command as { input: Record<string, unknown> }).input);
      return inputs.length === 1
        ? { Items: [{ sk: { S: "KEY#a" }, lastSeenAt: { S: "2026-12-01" } }], LastEvaluatedKey: { pk: { S: "x" } } }
        : { Items: [{ sk: { S: "KEY#b" } }] };
    });
    await expect(new AppAttestStore("AppAttest", { send }).listBindings("u1")).resolves.toEqual([
      { keyId: "a", firstSeenAt: undefined, lastSeenAt: "2026-12-01" },
      { keyId: "b", firstSeenAt: undefined, lastSeenAt: undefined },
    ]);
    expect(inputs[0]).toMatchObject({
      ConsistentRead: true,
      ExpressionAttributeValues: { ":pk": { S: "USER#u1" }, ":prefix": { S: "KEY#" } },
    });
    expect(inputs[1].ExclusiveStartKey).toEqual({ pk: { S: "x" } });
  });
});
