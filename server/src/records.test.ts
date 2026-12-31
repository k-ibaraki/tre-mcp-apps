import { createHash } from "node:crypto";
import { inspect } from "node:util";
import {
  type AttributeValue,
  DynamoDBClient,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import {
  createRecordStore,
  type RecordStore,
  type WorkRecord,
} from "./records.js";

const PR: WorkRecord = {
  repositoryId: 7,
  number: 1,
  url: "https://github.com/org-a/app/pull/1",
  project: "org-a/app",
  title: "ログインを直す",
  source: "github",
  startedAt: "2026-12-01T00:00:00Z",
  endedAt: "2026-12-02T00:00:00Z",
  startedAtSubstituted: true,
  changedFiles: 3,
  changedLines: 40,
  closingIssues: ["org-a/app#9"],
  labels: ["bug"],
  bot: "renovate",
};
const SHEET: WorkRecord = {
  project: "案件 A",
  title: "画面の設計",
  summary: "一覧の画面を設計した",
  source: "document",
  effortDays: 2.5,
};

const PR_ID = "PR#7#1";
const hash = createHash("sha256")
  .update('["案件 A","画面の設計"]')
  .digest("hex");
const SHEET_ID = `DOC#${hash}`;

let table: string;
let store: RecordStore;

beforeEach(async () => {
  table = await useLocalTable();
  store = createRecordStore(table);
});

describe("実績の保存", () => {
  test("保存した項目を、保存した人の ID を付けて、すべて読める", async () => {
    await store.save(orgId(1), 42, [PR, SHEET]);

    const records = await store.list(orgId(1));
    expect(records).toHaveLength(2);
    expect(records).toEqual(
      expect.arrayContaining([
        { ...PR, id: PR_ID, type: "RECORD", savedBy: 42 },
        { ...SHEET, id: SHEET_ID, type: "RECORD", savedBy: 42 },
      ]),
    );
  });

  test("同じ ID は上書きし、新しく保存した件数と分けて返す。前の値は残さない", async () => {
    expect(await store.save(orgId(1), 42, [PR])).toEqual({
      created: 1,
      overwritten: 0,
    });
    const { bot, ...withoutBot } = PR;
    expect(bot).toBeDefined();

    expect(
      await store.save(orgId(1), 43, [{ ...withoutBot, title: "新" }, SHEET]),
    ).toEqual({ created: 1, overwritten: 1 });
    expect((await store.list(orgId(1))).find(({ id }) => id === PR_ID)).toEqual(
      {
        ...withoutBot,
        id: PR_ID,
        type: "RECORD",
        title: "新",
        savedBy: 43,
      },
    );
  });

  test("ほかの org の実績は、同じ ID でも、読めず、上書きもしない", async () => {
    await store.save(orgId(1), 42, [PR]);
    // ID の頭が同じ org とも混ざらない
    await store.save(orgId(11), 42, [{ ...PR, title: "別の org" }]);

    expect(await store.list(orgId(2))).toEqual([]);
    expect((await store.list(orgId(1))).map(({ title }) => title)).toEqual([
      PR.title,
    ]);
    expect((await store.list(orgId(11))).map(({ title }) => title)).toEqual([
      "別の org",
    ]);
  });

  test("1 回の問い合わせで返る 1 MB を超えても、すべて読む", async () => {
    const summary = "あ".repeat(100_000);
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...SHEET,
      title: `作業 ${i}`,
      summary,
    }));
    await store.save(orgId(1), 42, many);

    expect(await store.list(orgId(1))).toHaveLength(5);
  });

  test.each([
    ["足りない項目がある", { title: undefined }, "title"],
    ["行の種別が違う", { type: { S: "DRAFT" } }, "type"],
    ["知らない項目がある", { effortDay: { N: "1" } }, "effortDay"],
  ])(
    "%s ものが表に入っていたら、読み飛ばさず、どの実績かを付けてエラーにする",
    async (_, change, reason) => {
      const client = new DynamoDBClient();
      const Key = { pk: { S: "ORG#1" }, sk: { S: "RECORD#broken" } };
      const Item = {
        ...Key,
        type: { S: "RECORD" },
        project: { S: "案件 A" },
        title: { S: "t" },
        summary: { S: "s" },
        source: { S: "document" },
        savedBy: { N: "42" },
      };
      const put = (item: Record<string, AttributeValue>) =>
        client.send(new PutItemCommand({ TableName: table, Item: item }));
      await put(Item);
      expect(await store.list(orgId(1))).toHaveLength(1);

      await put(
        Object.fromEntries(
          Object.entries({ ...Item, ...change }).filter(([, value]) => value),
        ) as Record<string, AttributeValue>,
      );
      const error = await store.list(orgId(1)).catch(inspect);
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
        store.save(orgId(1), 42, [PR, broken as WorkRecord]),
      ).rejects.toMatchObject({
        // どの実績が合わないかを、渡した並びの位置で示す
        issues: [{ path: expect.arrayContaining([1]) }],
      });
      expect(await store.list(orgId(1))).toEqual([]);
    },
  );

  test("同じ ID が重なれば、どの作業かを 1 回ずつ示し、何も保存しない", async () => {
    const other = { ...SHEET, title: "画面の実装" };
    const error = await store
      .save(orgId(1), 42, [PR, SHEET, SHEET, SHEET, other, PR])
      .catch((e: Error) => e.message);
    expect(error).toBe(
      `同じ ID の実績が 2 件以上ある: org-a/app「ログインを直す」（${PR_ID}）、案件 A「画面の設計」（${SHEET_ID}）`,
    );
    expect(await store.list(orgId(1))).toEqual([]);
  });

  test("リポジトリの名前が変わっても、同じ PR は二重に保存しない", async () => {
    await store.save(orgId(1), 42, [PR]);
    const url = "https://github.com/org-a/renamed/pull/1";

    expect(
      await store.save(orgId(1), 42, [{ ...PR, url } as WorkRecord]),
    ).toEqual({
      created: 0,
      overwritten: 1,
    });
    expect(await store.list(orgId(1))).toMatchObject([{ url }]);
  });

  test("リポジトリか番号の違う PR と、案件名とタイトルの区切りだけが違う資料の実績は、別のものとして保存する", async () => {
    const records = [
      PR,
      { ...PR, number: 11 },
      { ...PR, repositoryId: 71 },
      { ...SHEET, project: "案件", title: "A 設計" },
      { ...SHEET, project: "案件A", title: " 設計" },
    ] as WorkRecord[];
    expect(await store.save(orgId(1), 42, records)).toEqual({
      created: 5,
      overwritten: 0,
    });
  });

  test("案件名とタイトルが長くても、資料の実績を保存できる", async () => {
    // そのまま入れると、ソートキーの上限の 1,024 バイトを超える
    await store.save(orgId(1), 42, [{ ...SHEET, title: "あ".repeat(400) }]);
    expect(await store.list(orgId(1))).toHaveLength(1);
  });

  test("保存した直後の実績も出るよう、最新の内容を読む", async () => {
    // DynamoDB local では古い内容が返らないので、頼み方を確かめる
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send");
    await store.list(orgId(1));
    const inputs = send.mock.calls.map(([command]) => command.input);
    send.mockRestore();
    expect(inputs).toMatchObject([{ ConsistentRead: true }]);
  });

  test("ログインで確かめていない数字は、org の ID として渡せない", async () => {
    // @ts-expect-error org の ID と人の ID を取り違えても、型検査で気づける
    await store.save(42, orgId(1), []);
    // @ts-expect-error 同じ
    expect(await store.list(1)).toEqual([]);
  });
});

describe("下書き", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("作った本人だけが、見終える前の状態で読める。保存済みの実績には混ざらない", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01") });
    const draftId = await store.createDraft(orgId(1), 42, [PR, SHEET]);

    const row = {
      type: "DRAFT",
      awaitingAgentCheck: true,
      expiresAt: Date.parse("2026-12-31") / 1000,
    };
    const drafts = await store.readDraft(orgId(1), 42, draftId);
    expect(drafts).toHaveLength(2);
    expect(drafts).toEqual(
      expect.arrayContaining([
        { ...PR, ...row, id: PR_ID },
        { ...SHEET, ...row, id: SHEET_ID },
      ]),
    );
    expect(await store.readDraft(orgId(1), 4, draftId)).toEqual([]);
    expect(await store.readDraft(orgId(2), 42, draftId)).toEqual([]);
    expect(await store.list(orgId(1))).toEqual([]);
  });

  test("作るたびに別の下書きになる", async () => {
    const first = await store.createDraft(orgId(1), 42, [PR]);
    const second = await store.createDraft(orgId(1), 42, [SHEET]);

    expect(second).not.toBe(first);
    expect(await store.readDraft(orgId(1), 42, first)).toMatchObject([PR]);
  });

  test("期限を過ぎたら、表にまだ残っていても返さない", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01") });
    const draftId = await store.createDraft(orgId(1), 42, [PR]);

    vi.setSystemTime(new Date("2026-12-30T23:59:59Z"));
    expect(await store.readDraft(orgId(1), 42, draftId)).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-31"));
    expect(await store.readDraft(orgId(1), 42, draftId)).toEqual([]);
  });

  test("形の合わないものがあれば、1 件も入れない", async () => {
    const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send");
    const broken = { ...PR, endedAt: "2026-12-01" };
    await expect(
      store.createDraft(orgId(1), 42, [SHEET, broken]),
    ).rejects.toThrow("endedAt");
    const calls = send.mock.calls.length;
    send.mockRestore();
    expect(calls).toBe(0);
  });
});
