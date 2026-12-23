/**
 * The trial's one table (partition key `pk`, TTL attribute `ttl`). Beside the one-time codes (checks.ts), it holds:
 *
 *   APPLE#<appleIdKey>    accountId, emailHolder, connectedAt, stoppedAt?   one Apple Account, one trial account
 *   ACCOUNT#<accountId>   appleIdKey                                        the same, found from the account
 *   TOKEN#<appleIdKey>    refreshToken, savedAt, ttl                        what Apple needs to disconnect the app
 *
 * The Apple ID and the address are here only as salted hashes. The refresh token is not sealed again on top of
 * DynamoDB's own encryption: the trial has no real accounts and its table is deleted. The real service has to seal it.
 */

import {
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import { isConditionalCheckFailed, type DynamoSender } from "../../shared/appAttest/store";

/**
 * Short limits: Cognito waits five seconds for a step, and calls it again after that. Without throwOnRequestTimeout the
 * SDK only logs a warning when a call is late, and goes on waiting.
 */
export const trialTableClient = (): DynamoDBClient =>
  new DynamoDBClient({
    maxAttempts: 2,
    requestHandler: { requestTimeout: 800, connectionTimeout: 800, throwOnRequestTimeout: true },
  });

const REFRESH_TOKEN_DAYS = 30;

export interface Connection {
  accountId: string;
  emailHolder: string | null;
  stoppedAt: string | null;
}

export class TrialTable {
  constructor(
    private readonly tableName: string,
    private readonly client: DynamoSender,
  ) {}

  private async read(pk: string): Promise<Record<string, AttributeValue> | undefined> {
    const command = new GetItemCommand({ TableName: this.tableName, Key: { pk: { S: pk } }, ConsistentRead: true });
    return ((await this.client.send(command)) as { Item?: Record<string, AttributeValue> }).Item;
  }

  async connectionOf(appleIdKey: string): Promise<Connection | null> {
    const row = await this.read(`APPLE#${appleIdKey}`);
    if (!row?.accountId?.S) return null;
    return {
      accountId: row.accountId.S,
      emailHolder: row.emailHolder?.S ?? null,
      stoppedAt: row.stoppedAt?.S ?? null,
    };
  }

  async appleIdKeyOf(accountId: string): Promise<string | null> {
    return (await this.read(`ACCOUNT#${accountId}`))?.appleIdKey?.S ?? null;
  }

  /** Throws when the Apple Account is connected to another account. Repeating it for the same one changes nothing. */
  async connect(input: { appleIdKey: string; accountId: string; emailHolder: string; now: Date }): Promise<void> {
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: {
                pk: { S: `APPLE#${input.appleIdKey}` },
                accountId: { S: input.accountId },
                emailHolder: { S: input.emailHolder },
                connectedAt: { S: input.now.toISOString() },
              },
              ConditionExpression: "attribute_not_exists(pk) OR accountId = :accountId",
              ExpressionAttributeValues: { ":accountId": { S: input.accountId } },
            },
          },
          {
            Put: {
              TableName: this.tableName,
              Item: { pk: { S: `ACCOUNT#${input.accountId}` }, appleIdKey: { S: input.appleIdKey } },
            },
          },
        ],
      }),
    );
  }

  /** Removes the connection to this account only: one made since to another account stays. */
  async disconnect(appleIdKey: string, accountId: string): Promise<void> {
    await this.client
      .send(
        new DeleteItemCommand({
          TableName: this.tableName,
          Key: { pk: { S: `APPLE#${appleIdKey}` } },
          ConditionExpression: "accountId = :accountId",
          ExpressionAttributeValues: { ":accountId": { S: accountId } },
        }),
      )
      .catch((error: unknown) => {
        if (!isConditionalCheckFailed(error)) throw error;
      });
    await this.client.send(
      new DeleteItemCommand({ TableName: this.tableName, Key: { pk: { S: `ACCOUNT#${accountId}` } } }),
    );
  }

  /** Notes when the person stopped using Apple with the app, or came back (null). False when nobody is connected. */
  async setStopped(appleIdKey: string, stoppedAt: Date | null): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: { pk: { S: `APPLE#${appleIdKey}` } },
          UpdateExpression: stoppedAt ? "SET stoppedAt = :stoppedAt" : "REMOVE stoppedAt",
          ConditionExpression: "attribute_exists(pk)",
          ...(stoppedAt ? { ExpressionAttributeValues: { ":stoppedAt": { S: stoppedAt.toISOString() } } } : {}),
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalCheckFailed(error)) return false;
      throw error;
    }
  }

  async saveRefreshToken(appleIdKey: string, refreshToken: string, now: Date): Promise<void> {
    const ttl = Math.floor(now.getTime() / 1000) + REFRESH_TOKEN_DAYS * 24 * 60 * 60;
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: {
          pk: { S: `TOKEN#${appleIdKey}` },
          refreshToken: { S: refreshToken },
          savedAt: { S: now.toISOString() },
          ttl: { N: String(ttl) },
        },
      }),
    );
  }

  async refreshTokenOf(appleIdKey: string): Promise<string | null> {
    return (await this.read(`TOKEN#${appleIdKey}`))?.refreshToken?.S ?? null;
  }

  /** With `stoppedAt`, a token saved since then stays, and the answer is false. */
  async deleteRefreshToken(appleIdKey: string, stoppedAt?: Date): Promise<boolean> {
    try {
      await this.client.send(
        new DeleteItemCommand({
          TableName: this.tableName,
          Key: { pk: { S: `TOKEN#${appleIdKey}` } },
          ...(stoppedAt
            ? {
                ConditionExpression: "attribute_not_exists(savedAt) OR savedAt <= :stoppedAt",
                ExpressionAttributeValues: { ":stoppedAt": { S: stoppedAt.toISOString() } },
              }
            : {}),
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalCheckFailed(error)) return false;
      throw error;
    }
  }
}
