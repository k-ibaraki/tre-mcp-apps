import {
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { beforeEach, describe, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { createRecordStore, type WorkRecord } from "./records.js";

const PR: WorkRecord = {
  id: "https://github.com/org-a/app/pull/1",
  project: "org-a/app",
  title: "ログインを直す",
  source: "github",
  startedAt: "2026-12-01T00:00:00Z",
  endedAt: "2026-12-02T00:00:00Z",
  startedAtSubstituted: true,
  changedFiles: 3,
  changedLines: 40,
  issues: ["org-a/app#9"],
  labels: ["bug"],
  bot: "renovate",
};
const SHEET: WorkRecord = {
  id: "sheet-1",
  project: "案件 A",
  title: "画面の設計",
  summary: "一覧の画面を設計した",
  source: "document",
  effortDays: 2.5,
};

let table: string;
let store: ReturnType<typeof createRecordStore>;

beforeEach(async () => {
  table = await useLocalTable();
  store = createRecordStore(table);
});

describe("実績の保存", () => {
  test("保存した項目を、保存した人の ID を付けて、すべて読める", async () => {
    await store.save(1, 42, [PR, SHEET]);

    const records = await store.list(1);
    expect(records).toHaveLength(2);
    expect(records).toEqual(
      expect.arrayContaining([
        { ...PR, savedBy: 42 },
        { ...SHEET, savedBy: 42 },
      ]),
    );
  });

  test("同じ ID は上書きし、新しく保存した件数と分けて返す。前の値は残さない", async () => {
    expect(await store.save(1, 42, [PR])).toEqual({
      created: 1,
      overwritten: 0,
    });
    const { bot, ...withoutBot } = PR;
    expect(bot).toBeDefined();

    expect(
      await store.save(1, 43, [{ ...withoutBot, title: "新" }, SHEET]),
    ).toEqual({ created: 1, overwritten: 1 });
    expect((await store.list(1)).find(({ id }) => id === PR.id)).toEqual({
      ...withoutBot,
      title: "新",
      savedBy: 43,
    });
  });

  test("ほかの org の実績は、同じ ID でも、読めず、上書きもしない", async () => {
    await store.save(1, 42, [PR]);
    // ID の頭が同じ org とも混ざらない
    await store.save(11, 42, [{ ...PR, title: "別の org" }]);

    expect(await store.list(2)).toEqual([]);
    expect((await store.list(1)).map(({ title }) => title)).toEqual([PR.title]);
    expect((await store.list(11)).map(({ title }) => title)).toEqual([
      "別の org",
    ]);
  });

  test("1 回の問い合わせで返る 1 MB を超えても、すべて読む", async () => {
    const summary = "あ".repeat(100_000);
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...SHEET,
      id: `sheet-${i}`,
      summary,
    }));
    await store.save(1, 42, many);

    expect(await store.list(1)).toHaveLength(5);
  });

  test("形の合わないものが入っていたら、読み飛ばさずにエラーにする", async () => {
    const client = new DynamoDBClient();
    const Key = { pk: { S: "ORG#1" }, sk: { S: "RECORD#broken" } };
    await client.send(
      new PutItemCommand({
        TableName: table,
        Item: { ...Key, id: { S: "broken" } },
      }),
    );
    await expect(store.list(1)).rejects.toThrow("title");

    await client.send(new DeleteItemCommand({ TableName: table, Key }));
    expect(await store.list(1)).toEqual([]);
  });
});
