import { inspect } from "node:util";
import {
  type AttributeValue,
  DynamoDBClient,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { beforeEach, describe, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import {
  createRecordStore,
  type RecordStore,
  type WorkRecord,
} from "./records.js";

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
let store: RecordStore;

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

  test.each([
    ["足りない項目がある", { title: undefined }, "title"],
    ["知らない項目がある", { effortDay: { N: "1" } }, "effortDay"],
  ])(
    "%s ものが表に入っていたら、読み飛ばさず、どの実績かを付けてエラーにする",
    async (_, change, reason) => {
      const client = new DynamoDBClient();
      const Key = { pk: { S: "ORG#1" }, sk: { S: "RECORD#broken" } };
      const Item = {
        ...Key,
        id: { S: "broken" },
        project: { S: "案件 A" },
        title: { S: "t" },
        summary: { S: "s" },
        source: { S: "document" },
        savedBy: { N: "42" },
      };
      const put = (item: Record<string, AttributeValue>) =>
        client.send(new PutItemCommand({ TableName: table, Item: item }));
      await put(Item);
      expect(await store.list(1)).toHaveLength(1);

      await put(
        Object.fromEntries(
          Object.entries({ ...Item, ...change }).filter(([, value]) => value),
        ) as Record<string, AttributeValue>,
      );
      const error = await store.list(1).catch(inspect);
      expect(error).toContain("RECORD#broken");
      expect(error).toContain(reason);
    },
  );

  test.each([
    ["日付だけの終了日時", { ...SHEET, endedAt: "2026-12-01" }],
    ["概要の無い資料の実績", { ...SHEET, summary: undefined }],
    ["知らない項目", { ...SHEET, effortDay: 1 }],
  ])(
    "%s は、読めなくなるので、一緒に渡したものも含めて保存しない",
    async (_, broken) => {
      await expect(
        store.save(1, 42, [PR, broken as WorkRecord]),
      ).rejects.toThrow();
      expect(await store.list(1)).toEqual([]);
    },
  );

  test("同じ ID が 2 件あれば、片方が消えないよう、ID を示して何も保存しない", async () => {
    await expect(
      store.save(1, 42, [PR, SHEET, { ...SHEET, summary: "別の作業" }]),
    ).rejects.toThrow("sheet-1");
    expect(await store.list(1)).toEqual([]);
  });
});
