import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { eligibilityBlockReason, loadUserEligibility, writeEligibilityBlockReason } from "../shared/adultEligibility";
import { InMemoryDynamo } from "./fixtures/resultsWorld";

type Item = Record<string, AttributeValue>;

const ADULT: Item = { adultStatus: { S: "attested_adult" } };
const UNDER_18: Item = { adultStatus: { S: "self_reported_under18" } };
const AGES_13_TO_17: Item = { ...UNDER_18, ageGroup: { S: "13_17" } };

/** What loadUserEligibility answers for this UserPII row, asked for exactly the attributes it asks for. */
const load = async (row: Item | undefined) => {
  const db = new InMemoryDynamo().define("UserPII", { partitionKey: "userId" });
  if (row) db.put("UserPII", { userId: { S: "u1" }, ...row });
  const eligibility = await loadUserEligibility({ db: db as never, piiTableName: "UserPII", userId: "u1" });
  const [{ input }] = db.commands;
  expect(input.ConsistentRead).toBe(true);
  const asked = input.ProjectionExpression!.split(", ");
  expect(Object.keys(row ?? {}).filter((name) => !asked.includes(name))).toEqual([]);
  return eligibility;
};

// Project decision, 2026-12-23: an account for ages 13 to 17 votes and saves; one that only says under 18 does not.
describe("who may save, and what canWrite says", () => {
  it.each<[string, Item | undefined, string | null, string | null]>([
    ["18 or older", ADULT, null, null],
    ["13 to 17", AGES_13_TO_17, null, null],
    ["under 18 without a group", UNDER_18, "ACCOUNT_INELIGIBLE", "ACCOUNT_INELIGIBLE"],
    // As before: such an account can save, and the apps ask it first because canWrite is false.
    ["no answer", {}, null, "ADULT_REQUIRED"],
    ["no account row", undefined, null, "ADULT_REQUIRED"],
  ])("%s", async (_label, row, save, canWrite) => {
    const eligibility = await load(row);
    expect(writeEligibilityBlockReason(eligibility)).toBe(save);
    expect(eligibilityBlockReason(eligibility)).toBe(canWrite);
  });

  it.each([
    ["in_progress", "ACCOUNT_DELETION_IN_PROGRESS"],
    ["completed", "ACCOUNT_INELIGIBLE"],
  ])("an account whose deletion is %s saves nothing, ages 13 to 17 included", async (status, reason) => {
    const eligibility = await load({ ...AGES_13_TO_17, deletionStatus: { S: status } });
    expect(writeEligibilityBlockReason(eligibility)).toBe(reason);
    expect(eligibilityBlockReason(eligibility)).toBe(reason);
  });

  it("reads the group only beside an under-18 answer, and only the value it knows", async () => {
    expect((await load(AGES_13_TO_17)).ageGroup).toBe("13_17");
    for (const row of [{ ...ADULT, ageGroup: { S: "13_17" } }, { ...UNDER_18, ageGroup: { S: "18_plus" } }, UNDER_18]) {
      expect(await load(row)).not.toHaveProperty("ageGroup");
    }
  });
});
