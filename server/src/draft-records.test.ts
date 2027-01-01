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
    // 直した結果を、ユーザーに見せられるように返す
    expect(data.records).toMatchObject([
      {
        number: 1,
        title: "直した",
        summary: "概要",
        labels: ["bug"],
        needsUserDecision: "顧客名がある",
      },
    ]);
  });

  test("同時に直しても、互いの直しを元に戻さない", async () => {
    const change = { repository: APP, number: 1 };
    await Promise.all([
      draft({ changes: [{ ...change, title: "直した" }] }),
      draft({ changes: [{ ...change, needsUserDecision: "迷う" }] }),
      draft({ changes: [{ repository: APP, number: 2, title: "これも" }] }),
      checkAll(),
    ]);
    expect(await readDraft()).toMatchObject([
      { title: "lib の PR", awaitingAgentCheck: false },
      { title: "これも", awaitingAgentCheck: false },
      {
        title: "直した",
        needsUserDecision: "迷う",
        awaitingAgentCheck: false,
      },
    ]);
  });

  test("外した後に届いた直しで、外した行を作り直さない", async () => {
    const drafts = await readDraft();
    const id = drafts[1]?.id as string;
    await store.removeFromDraft(ORG, 42, draftId, [id]);
    await expect(
      store.updateDraft(ORG, 42, draftId, new Map([[id, { title: "x" }]])),
    ).rejects.toThrow();
    expect(await readDraft()).toHaveLength(2);
  });

  test("直すところが書かれていない PR は、そのままの内容を返す", async () => {
    const before = await readDraft();
    const { isError, data } = await draft({
      changes: [{ repository: APP, number: 1 }],
    });
    expect(isError).toBe(false);
    expect(data.records).toMatchObject([{ number: 1, title: "PR 1" }]);
    expect(await readDraft()).toEqual(before);
  });

  test("間違いは、まとめて返す", async () => {
    const { text } = await draft({
      changes: [
        { repository: APP, number: 9 },
        { repository: APP, number: 1, removeLabels: ["x"] },
        { repository: "Org-A/app", number: 1 },
      ],
      checkedRepositories: ["org-a/other"],
    });
    for (const problem of [
      "下書きに無いリポジトリ: org-a/other",
      "下書きに無い PR: org-a/app#9",
      "org-a/app#1 に無いラベル: x",
      "2 回以上渡された PR: Org-A/app#1",
    ]) {
      expect(text).toContain(problem);
    }
  });

  test("途中で失敗したら、いまの内容を確かめてやり直すよう返す", async () => {
    app = createRecordApp({
      ...store,
      updateDraft: () => Promise.reject(new Error("123456789012")),
    });
    const { isError, text } = await checkAll();
    expect(isError).toBe(true);
    expect(text).toContain("一部だけが直っているかもしれません");
    expect(text).not.toContain("123456789012");
  });

  test.each(["updateDraft", "removeFromDraft"] as const)(
    "途中で失敗しても（%s）、外すはずの PR を保存できる状態で残さない",
    async (method) => {
      app = createRecordApp({
        ...store,
        [method]: () => Promise.reject(new Error("書けない")),
      });
      const { isError } = await draft({
        changes: [{ repository: APP, number: 1, remove: true }],
        checkedRepositories: [APP],
      });
      expect(isError).toBe(true);
      const left = (await readDraft()).filter(({ title }) => title === "PR 1");
      expect(left.filter((d) => !d.awaitingAgentCheck)).toEqual([]);
    },
  );

  test("見終えた後に外す PR は、ほかの直しが失敗しても、下書きに残さない", async () => {
    await checkAll();
    app = createRecordApp({
      ...store,
      updateDraft: () => Promise.reject(new Error("書けない")),
    });
    const { isError } = await draft({
      changes: [
        { repository: APP, number: 1, remove: true },
        { repository: APP, number: 2, title: "x" },
      ],
    });
    expect(isError).toBe(true);
    expect((await readDraft()).map(({ title }) => title)).toEqual([
      "lib の PR",
      "PR 2",
    ]);
  });

  test("見終えたリポジトリの PR を、同時に外せる", async () => {
    const { isError } = await draft({
      changes: [{ repository: APP, number: 1, remove: true }],
      checkedRepositories: [APP],
    });
    expect(isError).toBe(false);
    expect(await readDraft()).toMatchObject([
      { title: "lib の PR", awaitingAgentCheck: true },
      { title: "PR 2", awaitingAgentCheck: false },
    ]);
  });

  test("外すラベルが空なら、ラベルを書き直さない", async () => {
    const changes: object[] = [];
    app = createRecordApp({
      ...store,
      updateDraft: async (...args) => {
        changes.push(...args[3].values());
      },
    });
    await draft({
      changes: [{ repository: APP, number: 1, title: "x", removeLabels: [] }],
    });
    expect(changes).toEqual([{ title: "x" }]);
  });

  test("直した後に読めなければ、直しは済んだと伝える", async () => {
    let count = 0;
    app = createRecordApp({
      ...store,
      readDraft: (...args) =>
        ++count === 1
          ? store.readDraft(...args)
          : Promise.reject(new Error("読めない")),
    });
    const { isError, text } = await checkAll();
    expect(isError).toBe(true);
    expect(text).toContain("直しは済んでいます");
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

  test("下書きだけの項目を除いて保存し、下書きから外す", async () => {
    await checkAll();
    const { text } = await commit();

    expect(text).toContain(
      "実績を TRE に保存した。TRE を使う org-a のメンバーが見られる。新しく保存したもの 3 件、上書きしたもの 0 件",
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
    expect((await commit()).text).toContain("下書きに 1 件残っている。");
    expect(await savedTitles()).toEqual(["PR 2", "lib の PR"]);

    const all = await commit();
    expect(all.isError).toBe(true);
    expect(all.text).toContain("「要確認」のものか、");

    await commit({ pullRequests: [{ repository: APP, numbers: [1] }] });
    expect(await savedTitles()).toEqual(["PR 1", "PR 2", "lib の PR"]);
    expect((await store.list(ORG)).some((r) => "needsUserDecision" in r)).toBe(
      false,
    );
  });

  test("保存済みの実績を上書きするものは、知らせておき、名指しされるまで保存しない", async () => {
    await store.save(ORG, 43, [
      pullRequest(1, {
        title: "機密を除いた",
        summary: "保存済みの概要",
        labels: ["bug"],
      }),
      pullRequest(2),
      { source: "document", project: "案件 A", title: "設計", summary: "設計" },
    ]);
    const shown = await checkAll();
    // 中身が同じものは、上書きに数えない
    expect(shown.text).toContain("1 件は、保存すると、保存済みの実績を上書き");
    // 何が変わるかを、ユーザーが見て決められるようにする。日時は返さない
    expect(shown.data.records).toMatchObject([
      {
        number: 1,
        title: "PR 1",
        overwritesSaved: {
          project: APP,
          title: "機密を除いた",
          summary: "保存済みの概要",
          labels: ["bug"],
        },
      },
    ]);
    expect(JSON.stringify(shown.data)).not.toContain("2026-12");

    const first = await commit();
    expect(first.text).toContain("org-a/app#1「PR 1」");
    expect(first.text).toContain(
      "新しく保存したもの 1 件、上書きしたもの 0 件、同じ内容で保存済みだったもの 1 件",
    );
    expect(await savedTitles()).toContain("機密を除いた");
    expect((await commit()).text).toContain("何も保存していません");

    const named = await commit({
      pullRequests: [{ repository: APP, numbers: [1] }],
    });
    expect(named.text).toContain("上書きしたもの 1 件");
    expect(await savedTitles()).not.toContain("機密を除いた");
  });

  test("上書きになる資料の実績も、残したことを案件名とタイトルで伝える", async () => {
    const sheet = {
      source: "document",
      project: "案件 A",
      title: "設計",
      summary: "前の概要",
    } as const;
    await store.save(ORG, 43, [sheet]);
    draftId = await store.createDraft(ORG, 42, [
      pullRequest(1),
      { ...sheet, summary: "新しい概要" },
    ]);
    await draft({ checkedRepositories: [APP] });
    expect((await commit()).text).toContain(
      "（このうち 1 件は、保存済みの実績を上書きするので、保存しなかった: 案件 A「設計」）",
    );
    expect(await store.list(ORG)).toContainEqual(
      expect.objectContaining({ summary: "前の概要" }),
    );
  });

  test("保存の途中で失敗しても、同じ引数でやり直せる", async () => {
    await checkAll();
    const args = { pullRequests: [{ repository: APP, numbers: [1, 2] }] };
    app = createRecordApp({
      ...store,
      commitDraft: async (orgId, userId, id, drafts) => {
        await store.commitDraft(orgId, userId, id, drafts.slice(0, 1));
        throw new Error("123456789012");
      },
    });
    const failed = await commit(args);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("もう保存されているかもしれません");
    expect(failed.text).not.toContain("123456789012");

    app = createRecordApp(store);
    const { isError, text } = await commit(args);
    expect(isError).toBe(false);
    expect(text).toMatch(
      /前に保存してあり、下書きに無いもの: org-a\/app#[12]$/m,
    );
    expect(await savedTitles()).toEqual(["PR 1", "PR 2"]);

    // すべて済んでいたら、保存したとは言わない
    const again = await commit(args);
    expect(again.isError).toBe(false);
    expect(again.text).toContain("新しく保存するものは無かった");
    expect(again.text).not.toContain("TRE に保存した");
  });

  test("選ばれたものだけを保存する。下書きに無いものが混じっていれば、何も保存しない", async () => {
    await checkAll();
    // 資料の実績が保存されていても、取り違えない
    await store.save(ORG, 43, [
      { source: "document", project: APP, title: "設計", summary: "設計" },
    ]);
    const pick = (numbers: number[]) =>
      commit({ pullRequests: [{ repository: APP, numbers }] });

    expect((await pick([1, 9])).text).toContain("org-a/app#9");
    expect(await savedTitles()).toEqual(["設計"]);
    await pick([1]);
    expect(await savedTitles()).toEqual(["PR 1", "設計"]);
    expect(await readDraft()).toHaveLength(2);
  });
});
