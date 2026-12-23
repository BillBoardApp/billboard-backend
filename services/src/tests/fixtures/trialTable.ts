import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { conditionalCheckFailed, evaluateCondition, type ConditionInput } from "./dynamoCondition";

type Row = Record<string, AttributeValue>;
type Write = ConditionInput & { Item?: Row; Key?: Row; UpdateExpression?: string; ConsistentRead?: boolean };

/** The Sign in with Apple trial's table in memory: partition key `pk`, and the commands and expressions it uses. */
export class FakeTrialTable {
  readonly rows = new Map<string, Row>();
  /** Thrown by every call while set. */
  failure: Error | null = null;

  keys(): string[] {
    return [...this.rows.keys()].sort();
  }

  private check(write: Write): void {
    const existing = this.rows.get((write.Item ?? write.Key)!.pk.S!);
    if (!evaluateCondition(existing, write)) throw conditionalCheckFailed(existing);
  }

  async send(command: unknown): Promise<unknown> {
    if (this.failure) throw this.failure;
    const { input } = command as { input: Write & { TransactItems?: { Put: Write }[] } };
    const name = (command as object).constructor.name;
    const pk = (input.Item ?? input.Key)?.pk.S ?? "";
    switch (name) {
      case "GetItemCommand":
        // A removed connection must not open an account, so no read may be a moment old.
        if (!input.ConsistentRead) throw new Error("The trial reads its table with ConsistentRead");
        return { Item: this.rows.get(pk) };
      case "PutItemCommand":
        this.check(input);
        this.rows.set(pk, input.Item!);
        return {};
      case "DeleteItemCommand":
        this.check(input);
        this.rows.delete(pk);
        return {};
      case "UpdateItemCommand": {
        this.check(input);
        const { stoppedAt: _stoppedAt, ...row } = this.rows.get(pk) ?? {};
        const stoppedAt = input.ExpressionAttributeValues?.[":stoppedAt"];
        this.rows.set(pk, { ...row, ...(stoppedAt ? { stoppedAt } : {}) });
        return {};
      }
      case "TransactWriteItemsCommand": {
        const puts = input.TransactItems!.map(({ Put }) => Put);
        try {
          puts.forEach((put) => this.check(put));
        } catch {
          throw Object.assign(new Error("Transaction cancelled"), { name: "TransactionCanceledException" });
        }
        puts.forEach((put) => this.rows.set(put.Item!.pk.S!, put.Item!));
        return {};
      }
      default:
        throw new Error(`FakeTrialTable does not support ${name}`);
    }
  }
}
