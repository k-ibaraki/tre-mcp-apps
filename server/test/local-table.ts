import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { createLocalTable, LOCAL_ENV } from "../scripts/local-dynamodb.js";

/** 空の表を作り、AWS SDK を DynamoDB local へつなぐ。ほかのテストと混ざらないよう、表は毎回分ける */
export async function useLocalTable(): Promise<string> {
  for (const [key, value] of Object.entries(LOCAL_ENV)) vi.stubEnv(key, value);
  const name = `test-${randomUUID()}`;
  await createLocalTable(name);
  return name;
}
