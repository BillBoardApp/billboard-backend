// The clock of a bounded S3 read (adapters/boundedS3Read.ts). createBillsManifest.rawBillRead.test.ts and
// billStorage.readLimit.test.ts show the limit itself with a real S3 client.
import { setTimeout as delay } from "node:timers/promises";
import { boundedS3Read, isCutOffRead, type ReadLimit } from "../adapters/boundedS3Read";

const LIMIT_MS = 100;

describe("boundedS3Read", () => {
  it("does not count an untimed wait, and gives the read its full limit after it", async () => {
    const read = async ({ waitUntimed }: ReadLimit) => {
      await delay(LIMIT_MS / 2);
      const waited = await waitUntimed(() => delay(LIMIT_MS * 2, "waited"));
      // With the half before the wait, this is past one limit.
      await delay(LIMIT_MS * 0.7);
      return waited;
    };

    await expect(boundedS3Read("The raw bill", LIMIT_MS, read)).resolves.toBe("waited");
  });

  it("starts the clock again after an untimed wait", async () => {
    const read = async ({ waitUntimed }: ReadLimit) => {
      await waitUntimed(() => delay(1));
      return delay(LIMIT_MS * 5, "read");
    };

    await expect(boundedS3Read("The raw bill", LIMIT_MS, read)).rejects.toMatchObject({
      name: "TimeoutError",
      message: `The raw bill was not read within ${LIMIT_MS} ms`,
    });
  });

  it("starts no wait for a read that already passed its limit", async () => {
    const wait = jest.fn(async () => undefined);
    let late: Promise<unknown> = Promise.resolve();
    const read = ({ waitUntimed }: ReadLimit) => (late = delay(LIMIT_MS * 2).then(() => waitUntimed(wait)));

    await expect(boundedS3Read("The raw bill", LIMIT_MS, read)).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(late).rejects.toMatchObject({ name: "AbortError" });
    expect(wait).not.toHaveBeenCalled();
  });
});

describe("isCutOffRead", () => {
  it.each([
    ["a passed limit, or a connection lost before the body", { name: "TimeoutError" }, true],
    ["a connection lost in the body", { name: "Error", code: "ECONNRESET" }, true],
    ["an error S3 answered with", { name: "NoSuchKey" }, false],
    ["a document that does not parse", new SyntaxError("Unexpected end of JSON input"), false],
    ["nothing", undefined, false],
  ])("%s", (_label, error, expected) => {
    expect(isCutOffRead(error)).toBe(expected);
  });
});
