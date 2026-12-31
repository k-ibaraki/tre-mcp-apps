/** 手元の DynamoDB local。pnpm dev とテストで使う */
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CreateTableCommand,
  DynamoDBClient,
  ResourceInUseException,
} from "@aws-sdk/client-dynamodb";

const ENDPOINT = "http://127.0.0.1:8123";

/** AWS SDK を、本物の代わりに DynamoDB local へつなぐ環境変数 */
export const LOCAL_ENV = {
  AWS_ENDPOINT_URL_DYNAMODB: ENDPOINT,
  AWS_REGION: "ap-northeast-1",
  // あると、ダミーの認証情報より優先され、使っている人の本物の AWS の認証情報が読まれる
  AWS_PROFILE: undefined,
  AWS_ACCESS_KEY_ID: "dummy",
  AWS_SECRET_ACCESS_KEY: "dummy",
};

/** 起動して、答えるまで待つ。次から待たずに済むよう、使い終わっても止めない */
export async function startLocalDynamoDb(): Promise<void> {
  execFileSync("docker", ["compose", "up", "--detach", "--quiet-pull"], {
    cwd: new URL("..", import.meta.url),
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    // 起動の途中はつながらない。答えの中身は問わない
    if (await fetch(ENDPOINT).catch(() => undefined)) return;
    await sleep(100);
  }
  throw new Error("DynamoDB local が答えない");
}

/** AWS と同じキーの表を作る。もうあれば、そのまま使う。キーは infra/src/stack.ts に合わせる */
export async function createLocalTable(name: string): Promise<void> {
  const client = new DynamoDBClient({
    endpoint: ENDPOINT,
    region: LOCAL_ENV.AWS_REGION,
    credentials: { accessKeyId: "dummy", secretAccessKey: "dummy" },
  });
  try {
    await client.send(
      new CreateTableCommand({
        TableName: name,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) throw error;
  } finally {
    client.destroy();
  }
}
