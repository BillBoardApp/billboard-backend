import { TrialTable } from "../trials/appleSignIn/table";
import { FakeTrialTable } from "./fixtures/trialTable";

describe("the trial's table", () => {
  it("removes a connection to the account named only, and leaves one made since to another account", async () => {
    const fake = new FakeTrialTable();
    const table = new TrialTable("AppleSignInTrial", fake);
    await table.connect({ appleIdKey: "person", accountId: "new", emailHolder: "EMAIL#x", now: new Date() });
    fake.rows.set("ACCOUNT#old", { pk: { S: "ACCOUNT#old" }, appleIdKey: { S: "person" } });
    await table.disconnect("person", "old");
    expect(fake.keys()).toEqual(["ACCOUNT#new", "APPLE#person"]);
    await table.disconnect("person", "new");
    expect(fake.keys()).toEqual([]);
  });

  it("has a client that really gives up on a slow call: without the last setting the SDK only logs a warning", () => {
    jest.isolateModules(() => {
      const DynamoDBClient = jest.fn();
      jest.doMock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient }));
      require("../trials/appleSignIn/table").trialTableClient();
      const requestHandler = { requestTimeout: 800, connectionTimeout: 800, throwOnRequestTimeout: true };
      expect(DynamoDBClient.mock.calls).toEqual([[{ maxAttempts: 2, requestHandler }]]);
    });
  });
});
