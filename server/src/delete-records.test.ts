import { beforeEach, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { createRecordApp, pullRequest } from "../test/record-app.js";
import {
  createRecordStore,
  type RecordStore,
  type WorkRecord,
} from "./records.js";

const ELICITATION = { elicitation: { form: {} } };
const ARGS = { pullRequests: [{ repository: "org-a/app", numbers: [1, 2] }] };
const SHEET: WorkRecord = {
  source: "document",
  project: "案件 A",
  title: "設計",
  summary: "設計した",
};

let store: RecordStore;
let app: ReturnType<typeof createRecordApp>;

beforeEach(async () => {
  store = createRecordStore(await useLocalTable());
  app = createRecordApp(store);
  const records = [pullRequest(1), pullRequest(2), pullRequest(3), SHEET];
  await store.save(orgId(1), 43, records);
  await store.save(orgId(2), 43, records);
});

const count = async (id = 1) => (await store.list(orgId(id))).length;

test("消す前に、件数を示して確認を求める。認められたら、渡したものだけを消す", async () => {
  const asked = await app.callModern("delete_records", ARGS, ELICITATION);
  expect(asked.resultType).toBe("input_required");
  expect(asked.inputRequests.confirm).toMatchObject({
    method: "elicitation/create",
    params: {
      message: expect.stringMatching(
        /^TRE に保存した実績 2 件を消します。TRE を使う org-a のメンバー全員が見られなくなります。\n消す実績: org-a\/app#\d「PR \d」、org-a\/app#\d「PR \d」。\nよろしいですか？$/,
      ),
    },
  });
  expect(await count()).toBe(4);

  const done = await app.callModern(
    "delete_records",
    ARGS,
    ELICITATION,
    "accept",
  );
  expect(done.content[0].text).toContain("実績 2 件を消した");
  expect(done.content[0].text).toContain("消した実績がもう一度保存される");
  expect((await store.list(orgId(1))).map(({ title }) => title).sort()).toEqual(
    ["PR 3", "設計"],
  );
  expect(await count(2)).toBe(4);
});

test.each(["decline", "cancel"])(
  "認められなければ（%s）、消さずに終える",
  async (answer) => {
    const { content } = await app.callModern(
      "delete_records",
      ARGS,
      ELICITATION,
      answer,
    );
    expect(content[0].text).toContain("何も消していない");
    expect(await count()).toBe(4);
  },
);

test("形の指定が無くても、確認に対応しているとみなす", async () => {
  const { resultType } = await app.callModern("delete_records", ARGS, {
    elicitation: {},
  });
  expect(resultType).toBe("input_required");
});

test.each([
  ["対応なし", {}],
  ["URL を開く形だけ", { elicitation: { url: {} } }],
])(
  "確認に対応していないアプリ（%s）からは、答えが付いていても消さず、理由を返す",
  async (_, capabilities) => {
    const { isError, content } = await app.callModern(
      "delete_records",
      ARGS,
      capabilities,
      "accept",
    );
    expect(isError).toBe(true);
    expect(content[0].text).toContain("対応していないので、消せません");
    expect(await count()).toBe(4);
  },
);

test("古い版のアプリからも、消さずに理由を返す", async () => {
  const { isError, text } = await app.call("delete_records", ARGS);
  expect(isError).toBe(true);
  expect(text).toContain("対応していないので、消せません");
  expect(await count()).toBe(4);
});

test("どれも保存されていなければ、確認を求めずにエラーにする", async () => {
  const { isError, content } = await app.callModern(
    "delete_records",
    { pullRequests: [{ repository: "org-a/app", numbers: [9] }] },
    ELICITATION,
  );
  expect(isError).toBe(true);
  expect(content[0].text).toContain("org-a/app#9");
});

test("途中で失敗しても、同じ引数でやり直せる。無かったものは、確認と結果で伝える", async () => {
  const [first] = (await store.list(orgId(1))).filter(
    ({ title }) => title === "PR 1",
  );
  app = createRecordApp({
    ...store,
    delete: async (id) => {
      await store.delete(id, [first?.id as string]);
      throw new Error("123456789012");
    },
  });
  const run = (answer?: string) =>
    app.callModern("delete_records", ARGS, ELICITATION, answer);
  const failed = await run("accept");
  expect(failed.isError).toBe(true);
  expect(failed.content[0].text).toContain("もう消えているかもしれません");
  expect(failed.content[0].text).not.toContain("123456789012");

  app = createRecordApp(store);
  const missing = "保存されていないので、対象外にしたもの: org-a/app#1。";
  expect((await run()).inputRequests.confirm.params.message).toContain(missing);
  const { content } = await run("accept");
  expect(content[0].text).toContain("実績 1 件を消した");
  expect(content[0].text).toContain(missing);
  expect(await count()).toBe(2);
});

test("作り直したリポジトリの実績が同じ名前と番号で 2 件あれば、どちらも消す", async () => {
  await store.save(orgId(1), 43, [pullRequest(1, { repositoryId: 99 })]);
  const { content } = await app.callModern(
    "delete_records",
    ARGS,
    ELICITATION,
    "accept",
  );
  expect(content[0].text).toContain("実績 3 件を消した");
  expect(await count()).toBe(2);
});
