import { beforeEach, describe, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { createRecordApp, pullRequest } from "../test/record-app.js";
import { createRecordStore, type RecordStore } from "./records.js";

const ORG = orgId(1);
const LIB = {
  repositoryId: 8,
  url: "https://github.com/org-a/lib/pull/1",
  title: "lib の PR",
};

let store: RecordStore;
let app: ReturnType<typeof createRecordApp>;
let draftId: string;

beforeEach(async () => {
  store = createRecordStore(await useLocalTable());
  app = createRecordApp(store);
  draftId = await store.createDraft(ORG, 42, [
    pullRequest(1),
    { ...pullRequest(2), containedPullRequests: [1] },
    pullRequest(1, LIB),
  ]);
});

const draft = (args: object = {}, userId?: number) =>
  app.call("draft_records", { draftId, ...args }, userId);
const commit = (args: object = {}, userId?: number) =>
  app.call("commit_records", { draftId, ...args }, userId);
const readDraft = async () =>
  (await store.readDraft(ORG, 42, draftId)).sort((a, b) =>
    a.title.localeCompare(b.title),
  );
const savedTitles = async () =>
  (await store.list(ORG)).map(({ title }) => title).sort();
const checkAll = () =>
  draft({ checkedRepositories: ["org-a/app", "org-a/lib"] });
const APP = "org-a/app";

describe("下書きを確認して直す", () => {
  test("何も渡さなければ、日時を伏せた一覧を返すだけで、変えない", async () => {
    const before = await readDraft();
    const { text, data } = await draft();

    expect(text).toContain("3 件（確認前 3 件、要確認 0 件）");
    expect(data.records).toHaveLength(3);
    expect(data.records).toContainEqual({
      repository: APP,
      number: 2,
      project: APP,
      title: "PR 2",
      labels: ["bug", "顧客 X"],
      containedPullRequests: [1],
      awaitingAgentCheck: true,
    });
    expect(JSON.stringify(data)).not.toContain("2026-12");
    expect(await readDraft()).toEqual(before);
  });

  test("渡した PR だけを直し、見終えたリポジトリだけを確認前から外す", async () => {
    const { text, data } = await draft({
      changes: [
        {
          repository: "Org-A/App",
          number: 1,
          title: "直した",
          summary: "概要",
          removeLabels: ["顧客 X"],
          needsUserDecision: "顧客名がある",
        },
        { repository: APP, number: 2, remove: true },
      ],
      checkedRepositories: [APP],
    });

    expect(await readDraft()).toMatchObject([
      { title: "lib の PR", awaitingAgentCheck: true },
      {
        title: "直した",
        summary: "概要",
        labels: ["bug"],
        needsUserDecision: "顧客名がある",
        awaitingAgentCheck: false,
        // 直していない項目は、そのまま残る
        startedAt: "2026-12-01T00:00:00Z",
      },
    ]);
    expect(text).toContain("2 件（確認前 1 件、要確認 1 件）");
    expect(data.needsUserDecision).toMatchObject([
      { number: 1, needsUserDecision: "顧客名がある" },
    ]);
  });

  test("資料の実績が混じっていても、見終えたリポジトリの PR だけを確認前から外す", async () => {
    draftId = await store.createDraft(ORG, 42, [
      pullRequest(1),
      { source: "document", project: "案件 A", title: "設計", summary: "設計" },
    ]);
    await draft({ checkedRepositories: [APP] });
    expect(await readDraft()).toMatchObject([
      { title: "PR 1", awaitingAgentCheck: false },
      { title: "設計", awaitingAgentCheck: true },
    ]);
  });

  test("ユーザーが決めたら、要確認を外せる", async () => {
    const change = { repository: APP, number: 1 };
    await draft({ changes: [{ ...change, needsUserDecision: "迷う" }] });
    await draft({ changes: [{ ...change, title: "PR 1 改" }] });
    expect((await readDraft())[1]).toMatchObject({ needsUserDecision: "迷う" });

    await draft({ changes: [{ ...change, needsUserDecision: null }] });
    expect((await readDraft())[1]).not.toHaveProperty("needsUserDecision");
  });

  test("すべて見終えたら、ユーザーに確かめるよう案内する。すべて外したら、集め直しを案内する", async () => {
    expect((await checkAll()).text).toContain("commit_records を呼ぶ");

    const numbers = [
      [APP, 1],
      [APP, 2],
      ["org-a/lib", 1],
    ];
    const { text } = await draft({
      changes: numbers.map(([repository, number]) => ({
        repository,
        number,
        remove: true,
      })),
    });
    expect(text).toContain("集め直す");
    expect(await readDraft()).toEqual([]);
  });

  test.each([
    [
      "下書きに無い PR",
      { changes: [{ repository: APP, number: 9 }] },
      "org-a/app#9",
    ],
    [
      "下書きに無いリポジトリ",
      { checkedRepositories: ["org-a/other"] },
      "org-a/other",
    ],
    [
      "付いていないラベル",
      { changes: [{ repository: APP, number: 1, removeLabels: ["x"] }] },
      "org-a/app#1 に無いラベル",
    ],
  ])("%s を渡されたら、何も変えずにエラーにする", async (_, args, message) => {
    const before = await readDraft();
    const { isError, text } = await draft({
      ...args,
      changes: [
        { repository: APP, number: 2, title: "変わらない" },
        ...("changes" in args ? args.changes : []),
      ],
    });
    expect(isError).toBe(true);
    expect(text).toContain(message);
    expect(await readDraft()).toEqual(before);
  });

  test("ほかの人の下書きは、見ることも保存することもできない", async () => {
    await checkAll();
    for (const call of [draft, commit]) {
      const { isError, text } = await call({}, 4);
      expect(isError).toBe(true);
      expect(text).toContain("見つかりません");
    }
    expect(await savedTitles()).toEqual([]);
  });
});

describe("下書きを保存する", () => {
  test("確認前のものが混じっていれば、何も保存しない", async () => {
    await draft({ checkedRepositories: [APP] });
    const { isError, text } = await commit();

    expect(isError).toBe(true);
    expect(text).toContain("「確認前」のものが 1 件");
    expect(await savedTitles()).toEqual([]);
    expect(await readDraft()).toHaveLength(3);

    const drafts = await readDraft();
    await expect(store.commitDraft(ORG, 42, draftId, drafts)).rejects.toThrow(
      "確認前",
    );
  });

  test("下書きだけの項目を除いて保存し、下書きから外す。上書きした件数も返す", async () => {
    await store.save(ORG, 43, [pullRequest(1)]);
    await checkAll();
    const { text } = await commit();

    expect(text).toContain(
      "org-a の全員に共有した。新しく保存したもの 2 件、上書きしたもの 1 件",
    );
    expect(text).toContain("残っているものは無い");
    expect(await store.list(ORG)).toContainEqual({
      ...pullRequest(2),
      id: "PR#7#2",
      type: "RECORD",
      savedBy: 42,
    });
    expect(await savedTitles()).toEqual(["PR 1", "PR 2", "lib の PR"]);
    expect(await readDraft()).toEqual([]);
  });

  test("要確認のものは、名指しされるまで保存しない", async () => {
    await checkAll();
    await draft({
      changes: [{ repository: APP, number: 1, needsUserDecision: "迷う" }],
    });
    expect((await commit()).text).toContain("下書きに 1 件残っている");
    expect(await savedTitles()).toEqual(["PR 2", "lib の PR"]);

    const all = await commit();
    expect(all.isError).toBe(true);
    expect(all.text).toContain("「要確認」のものだけ");

    await commit({ pullRequests: [{ repository: APP, numbers: [1] }] });
    expect(await savedTitles()).toEqual(["PR 1", "PR 2", "lib の PR"]);
    expect((await store.list(ORG)).some((r) => "needsUserDecision" in r)).toBe(
      false,
    );
  });

  test("選ばれたものだけを保存する。下書きに無いものが混じっていれば、何も保存しない", async () => {
    await checkAll();
    const pick = (numbers: number[]) =>
      commit({ pullRequests: [{ repository: APP, numbers }] });

    expect((await pick([1, 9])).text).toContain("org-a/app#9");
    expect(await savedTitles()).toEqual([]);
    await pick([1]);
    expect(await savedTitles()).toEqual(["PR 1"]);
    expect(await readDraft()).toHaveLength(2);
  });
});
