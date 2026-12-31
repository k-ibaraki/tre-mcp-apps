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
    params: { message: expect.stringContaining("実績 2 件を消します") },
  });
  expect(await count()).toBe(4);

  const done = await app.callModern(
    "delete_records",
    ARGS,
    ELICITATION,
    "accept",
  );
  expect(done.content[0].text).toContain("実績 2 件を消した");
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

test("保存されていないものが混じっていれば、確認を求めずにエラーにする", async () => {
  const { isError, content } = await app.callModern(
    "delete_records",
    { pullRequests: [{ repository: "org-a/app", numbers: [1, 9] }] },
    ELICITATION,
    "accept",
  );
  expect(isError).toBe(true);
  expect(content[0].text).toContain("org-a/app#9");
  expect(await count()).toBe(4);
});
