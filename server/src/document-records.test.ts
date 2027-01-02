import { beforeEach, describe, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { createRecordApp, pullRequest } from "../test/record-app.js";
import { createRecordStore, type RecordStore } from "./records.js";

const ORG = orgId(1);
const PROJECT = "案件 A";
const DESIGN = { title: "設計", summary: "画面を設計した" };
const SAVED = { source: "document", project: PROJECT, ...DESIGN } as const;

let store: RecordStore;
let app: ReturnType<typeof createRecordApp>;

beforeEach(async () => {
  store = createRecordStore(await useLocalTable());
  app = createRecordApp(store);
});

const draft = (args: object, userId?: number) =>
  app.call("draft_records", args, userId);
const add = (records: object[], rest: object = {}) =>
  draft({ documentRecords: { project: PROJECT, records }, ...rest });
const addNew = async (...records: object[]) =>
  (await add(records)).data.draftId as string;
const commit = (draftId: string, args: object = {}) =>
  app.call("commit_records", { draftId, ...args });
const readDraft = async (draftId: string) =>
  (await store.readDraft(ORG, 42, draftId)).sort((a, b) =>
    a.title.localeCompare(b.title),
  );
const pick = (...titles: string[]) => ({
  documents: [{ project: PROJECT, titles }],
});
const titlesOf = (records: { title: string }[]) =>
  records.map(({ title }) => title).sort();

describe("資料の実績を下書きに入れる", () => {
  test("日付は日本時間のその日の始まりと終わりにし、そうしたことも残して、そのまま保存できる", async () => {
    const { text, data } = await add([
      {
        ...DESIGN,
        startedAt: "2026-12-01",
        endedAt: "2026-12-03",
        effortDays: 2.5,
        note: "毎週の自動作業",
      },
    ]);
    expect(text).toContain("資料の実績を 1 件受け取り、1 件を下書きに入れた");
    expect(text).toContain("まだ保存していない");
    await commit(data.draftId);

    expect(await store.list(ORG)).toEqual([
      {
        ...SAVED,
        id: expect.stringMatching(/^DOC#/),
        type: "RECORD",
        savedBy: 42,
        startedAt: "2026-12-01T00:00:00+09:00",
        endedAt: "2026-12-03T23:59:59+09:00",
        dateOnly: true,
        effortDays: 2.5,
        note: "毎週の自動作業",
      },
    ]);
    expect(await readDraft(data.draftId)).toEqual([]);
  });

  test("時刻まで分かれば、そのまま入れる。分からない項目は入れない", async () => {
    const draftId = await addNew(
      {
        ...DESIGN,
        startedAt: "2026-12-01T10:00:00+09:00",
        endedAt: "2026-12-01T12:00:00+09:00",
      },
      { title: "開発", summary: "作った", effortDays: 0 },
    );
    const [first, second] = await readDraft(draftId);
    expect(first).toMatchObject({
      startedAt: "2026-12-01T10:00:00+09:00",
      endedAt: "2026-12-01T12:00:00+09:00",
    });
    expect(first).not.toHaveProperty("dateOnly");
    expect(second).toMatchObject({ effortDays: 0 });
    expect(second).not.toHaveProperty("endedAt");
  });

  test("同じ下書きに、別の案件の分や PR と一緒に入れられる。期限は、下書きを作ったときのまま", async () => {
    const draftId = await store.createDraft(ORG, 42, [pullRequest(1)]);
    const [{ expiresAt } = { expiresAt: 0 }] = await readDraft(draftId);
    const now = Date.now();
    const realNow = Date.now;
    Date.now = () => now + 86_400_000;
    try {
      const { data } = await draft({
        draftId,
        documentRecords: { project: "案件 B", records: [DESIGN] },
      });
      expect(data.draftId).toBe(draftId);
    } finally {
      Date.now = realNow;
    }
    const drafts = await readDraft(draftId);
    expect(drafts).toMatchObject([
      { title: "PR 1", awaitingAgentCheck: true },
      { title: "設計", project: "案件 B", awaitingAgentCheck: false },
    ]);
    expect(drafts.map((d) => d.expiresAt)).toEqual([expiresAt, expiresAt]);
  });

  test("下書きに同じ案件名とタイトルのものがあれば、置き換えて、そのことを伝える", async () => {
    const draftId = await addNew({ ...DESIGN, effortDays: 1 });
    const { text } = await add([{ ...DESIGN, effortDays: 2 }], { draftId });
    expect(text).toContain("1 件は、下書きにあった同じ案件名とタイトル");
    expect(text).toContain("案件 A「設計」");
    expect(await readDraft(draftId)).toMatchObject([{ effortDays: 2 }]);

    const other = await add([{ title: "開発", summary: "作った" }], {
      draftId,
    });
    expect(other.text).not.toContain("置き換えた");
  });

  test("名前の前後の空白だけが違うものは、同じ実績として扱う", async () => {
    await store.save(ORG, 43, [SAVED]);
    const { data } = await draft({
      documentRecords: {
        project: ` ${PROJECT} `,
        records: [{ title: "設計 ", summary: "画面を設計した" }],
      },
    });
    expect((await commit(data.draftId)).text).toContain(
      "同じ内容で保存済みだったもの 1 件",
    );
    expect(await store.list(ORG)).toHaveLength(1);
  });

  const BROKEN = [
    { ...DESIGN, startedAt: "2026-12-03", endedAt: "2026-12-01" },
    { title: "開発", summary: "1 つ目" },
    { title: "開発", summary: "2 つ目" },
    { title: "予定", summary: "まだ", endedAt: "2999-01-01" },
  ];
  const REASONS = [
    "案件 A「設計」: 終了が着手より前になっている",
    "案件 A「開発」: 同じ案件名とタイトルの実績が 2 件以上ある",
    "案件 A「予定」: 終了日が今日より後になっている",
  ];

  test("問題のある実績だけを対象外にし、名前と理由を返す。残りは下書きに入れる", async () => {
    const { isError, text, data } = await add([
      ...BROKEN,
      { title: "試験", summary: "試した" },
    ]);
    expect(isError).toBe(false);
    expect(text).toContain("5 件受け取り、1 件を下書きに入れた");
    for (const reason of REASONS) expect(text).toContain(reason);
    expect(text.match(/2 件以上ある/g)).toHaveLength(1);
    expect(titlesOf(await readDraft(data.draftId))).toEqual(["試験"]);
  });

  test("問題が 2 つある実績は、理由を両方返す", async () => {
    const { text } = await add([
      { ...DESIGN, startedAt: "2999-01-02", endedAt: "2999-01-01" },
    ]);
    expect(text).toMatch(/「設計」: 終了が着手より前.*終了日が今日より後/);
  });

  test("入れられるものが 1 件も無ければ、下書きを作らずに、名前と理由を返す", async () => {
    const { isError, text, data } = await add(BROKEN);
    expect(isError).toBe(false);
    expect(text).toContain("4 件受け取り、0 件を下書きに入れた");
    expect(text).toContain("下書きは作っていない");
    for (const reason of REASONS) expect(text).toContain(reason);
    expect(data).toEqual({ records: [] });
  });

  test("対象外にしたものと同じ実績が下書きにあれば、外すよう渡されていても、前のものを残す", async () => {
    const draftId = await addNew(DESIGN, { title: "試験", summary: "試した" });
    const before = await readDraft(draftId);
    const { text } = await add(BROKEN, {
      draftId,
      changes: [{ project: PROJECT, title: "設計", remove: true }],
    });
    expect(text).toContain("前のものが残っている: 案件 A「設計」");
    expect(await readDraft(draftId)).toEqual(before);

    const other = await add(
      [{ title: "予定", endedAt: "2999-01-01", summary: "x" }],
      {
        draftId,
      },
    );
    expect(other.text).not.toContain("前のものが残っている");
  });

  test("直すものの指定に間違いがあれば、何もしない", async () => {
    const draftId = await addNew({ title: "前から", summary: "ある" });
    const { isError, text } = await add([DESIGN], {
      draftId,
      changes: [{ project: PROJECT, title: "無い", remove: true }],
    });
    expect(isError).toBe(true);
    expect(text).toContain("下書きに無い実績: 案件 A「無い」");
    expect(titlesOf(await readDraft(draftId))).toEqual(["前から"]);
  });

  test("同じ実績を 2 回直そうとしたら、何もしない", async () => {
    const draftId = await addNew(DESIGN);
    const change = { project: PROJECT, title: "設計" };
    const { isError, text } = await draft({
      draftId,
      changes: [
        { ...change, summary: "直した" },
        { ...change, remove: true },
      ],
    });
    expect(isError).toBe(true);
    expect(text).toContain("2 回以上渡された実績: 案件 A「設計」");
    expect(await readDraft(draftId)).toMatchObject([DESIGN]);
  });

  test("1 日で終わった作業と、今日終わった作業は、間違いにしない", async () => {
    const today = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Asia/Tokyo",
    }).format(new Date());
    const { text } = await add([
      { ...DESIGN, startedAt: today, endedAt: today },
    ]);
    expect(text).toContain("1 件を下書きに入れた");
    expect(text).not.toContain("対象外");
  });

  test.each([
    ["負の工数", { effortDays: -1 }],
    ["空のタイトル", { title: " " }],
    ["無い日付", { endedAt: "2026-02-30" }],
    ["時差の無い日時", { endedAt: "2026-12-01T10:00:00" }],
    ["知らない項目", { worker: "x" }],
  ])("%s は受け取らない", async (_, rest) => {
    const { isError } = await add([{ ...DESIGN, ...rest }]);
    expect(isError).toBe(true);
  });

  test("下書きの ID も、資料の実績も無ければ、渡すよう返す", async () => {
    const { isError, text } = await draft({});
    expect(isError).toBe(true);
    expect(text).toContain("draftId");
    const changed = await add([DESIGN], { checkedRepositories: ["org-a/app"] });
    expect(changed.isError).toBe(true);
    expect(changed.text).toContain("draftId");
  });

  test("ほかの人の下書きには入れられない", async () => {
    const draftId = await addNew(DESIGN);
    const { isError, text } = await draft(
      { draftId, documentRecords: { project: PROJECT, records: [DESIGN] } },
      4,
    );
    expect(isError).toBe(true);
    expect(text).toContain("見つかりません");
  });

  test.each([
    ["新しい下書き", false, "同じ内容でもう一度"],
    ["前からある下書き", true, "一部だけが直っているかもしれません"],
  ])(
    "%sに入れる途中で失敗したら、やり直し方を返す",
    async (_, isExisting, next) => {
      const draftId = await addNew({ title: "前から", summary: "ある" });
      app = createRecordApp({
        ...store,
        addToDraft: () => Promise.reject(new Error("123456789012")),
      });
      const { isError, text } = await add(
        [DESIGN],
        isExisting ? { draftId } : {},
      );
      expect(isError).toBe(true);
      expect(text).toContain(next);
      expect(text).not.toContain("123456789012");
    },
  );
});

describe("資料の実績の下書きを見て直す", () => {
  test("値を伏せて、日数と工数が分かるかを返す", async () => {
    const draftId = await addNew({
      ...DESIGN,
      startedAt: "2026-12-01",
      endedAt: "2026-12-03",
      effortDays: 12.5,
      note: "メモ",
    });
    const { text, data } = await draft({ draftId });
    expect(data.records).toEqual([
      {
        project: PROJECT,
        ...DESIGN,
        note: "メモ",
        hasDuration: true,
        hasEffort: true,
      },
    ]);
    expect(JSON.stringify(data)).not.toMatch(/2026-12|12\.5/);
    expect(text).toContain("commit_records を呼ぶ");
  });

  test("入れた直後は、要確認のものと、保存済みの実績を上書きするものだけを返す", async () => {
    await store.save(ORG, 43, [{ ...SAVED, effortDays: 1 }]);
    const { text, data } = await add([
      { ...DESIGN, effortDays: 2 },
      { title: "開発", summary: "作った", needsUserDecision: "顧客の都合" },
      { title: "試験", summary: "試した" },
    ]);
    expect(text).toContain("資料の実績を 3 件受け取り、3 件を下書きに入れた");
    expect(data.records).toHaveLength(2);
    expect(data.records).toContainEqual(
      expect.objectContaining({
        title: "開発",
        needsUserDecision: "顧客の都合",
      }),
    );
    // 工数だけが違うときも、何が変わるかが分かる。値は返さない
    expect(data.records).toContainEqual(
      expect.objectContaining({
        title: "設計",
        overwritesSaved: {
          project: PROJECT,
          ...DESIGN,
          changedItems: ["effortDays"],
        },
      }),
    );
  });

  test("上書きする前に、保存済みの補足メモを見られる", async () => {
    await store.save(ORG, 43, [{ ...SAVED, note: "ほかの人のメモ" }]);
    const { data } = await add([{ ...DESIGN, note: "新しいメモ" }]);
    expect(data.records).toMatchObject([
      {
        note: "新しいメモ",
        overwritesSaved: { note: "ほかの人のメモ", changedItems: ["note"] },
      },
    ]);
  });

  test("案件名とタイトルで選んで、概要と要確認を直し、下書きから外せる", async () => {
    const draftId = await addNew(
      { ...DESIGN, needsUserDecision: "迷う" },
      { title: "開発", summary: "作った" },
    );
    const { isError } = await draft({
      draftId,
      changes: [
        {
          project: PROJECT,
          title: "設計",
          summary: "直した",
          needsUserDecision: null,
        },
        { project: PROJECT, title: "開発", remove: true },
      ],
    });
    expect(isError).toBe(false);
    const drafts = await readDraft(draftId);
    expect(drafts).toMatchObject([{ title: "設計", summary: "直した" }]);
    expect(drafts[0]).not.toHaveProperty("needsUserDecision");
  });

  const FULL = {
    ...DESIGN,
    startedAt: "2026-12-01",
    endedAt: "2026-12-03",
    effortDays: 2.5,
    note: "メモ",
    needsUserDecision: "迷う",
  };
  const rename = (draftId: string, newTitle: string, rest: object = {}) =>
    draft({
      draftId,
      changes: [{ project: PROJECT, title: "設計", newTitle, ...rest }],
    });

  test("タイトルを変えても、ほかの項目は消えない。保存すると、新しいタイトルの実績になる", async () => {
    const draftId = await addNew(FULL);
    const [before] = await readDraft(draftId);
    const { data } = await rename(draftId, "基本設計", { summary: "直した" });
    expect(data.records).toMatchObject([
      { title: "基本設計", summary: "直した", hasEffort: true },
    ]);
    expect(await readDraft(draftId)).toEqual([
      {
        ...before,
        id: expect.not.stringMatching(before?.id as string),
        title: "基本設計",
        summary: "直した",
      },
    ]);

    // 同じ資料を新しいタイトルで入れ直しても、二重に保存しない
    await commit(draftId, pick("基本設計"));
    const again = await addNew({ ...FULL, title: "基本設計" });
    await commit(again, pick("基本設計"));
    expect(titlesOf(await store.list(ORG))).toEqual(["基本設計"]);
  });

  test("要確認を外すのと、タイトルを変えるのを、1 回でできる。要確認でなければ、変えたものも返す", async () => {
    const draftId = await addNew(FULL);
    const { data } = await rename(draftId, "基本設計", {
      needsUserDecision: null,
    });
    expect(titlesOf(data.records)).toEqual(["基本設計"]);
    expect((await readDraft(draftId))[0]).not.toHaveProperty(
      "needsUserDecision",
    );
  });

  test("いまと同じタイトルを渡しても、消えない", async () => {
    const draftId = await addNew(FULL);
    expect((await rename(draftId, "設計")).isError).toBe(false);
    expect(titlesOf(await readDraft(draftId))).toEqual(["設計"]);
  });

  test("新しいタイトルがほかの実績と重なれば、何もしない", async () => {
    const draftId = await addNew(
      FULL,
      { title: "開発", summary: "作った" },
      { title: "試験", summary: "試した" },
    );
    const before = await readDraft(draftId);
    const MESSAGE = "新しいタイトルが、ほかの実績と重なる: 案件 A";
    expect((await rename(draftId, "開発")).text).toContain(
      `${MESSAGE}「開発」`,
    );
    const both = await draft({
      draftId,
      changes: ["設計", "試験"].map((title) => ({
        project: PROJECT,
        title,
        newTitle: "新規",
      })),
    });
    expect(both.text).toContain(`${MESSAGE}「新規」`);
    const added = await add([{ title: "新規", summary: "足す" }], {
      draftId,
      changes: [{ project: PROJECT, title: "設計", newTitle: "新規" }],
    });
    expect(added.text).toContain(`${MESSAGE}「新規」`);
    expect(await readDraft(draftId)).toEqual(before);

    // 一緒に外すものとは、重ならない
    const replaced = await draft({
      draftId,
      changes: [
        { project: PROJECT, title: "開発", remove: true },
        { project: PROJECT, title: "設計", newTitle: "開発" },
      ],
    });
    expect(replaced.isError).toBe(false);
    expect(titlesOf(await readDraft(draftId))).toEqual(["試験", "開発"].sort());
  });

  test.each([
    [
      "外されたら、作り直さない",
      (draftId: string, id: string) =>
        store.removeFromDraft(ORG, 42, draftId, [id]),
    ],
    [
      "項目を直されたら、元に戻さない",
      (draftId: string, id: string) =>
        store.updateDraft(
          ORG,
          42,
          draftId,
          new Map([[id, { summary: "別の直し" }]]),
        ),
    ],
    [
      "無かった項目を足されたら、消さない",
      (draftId: string, id: string) =>
        store.updateDraft(
          ORG,
          42,
          draftId,
          new Map([[id, { labels: ["足した"] }]]),
        ),
    ],
    [
      "新しいタイトルの実績を入れられたら、上書きしない",
      (draftId: string) =>
        add([{ title: "基本設計", summary: "別", needsUserDecision: "迷う" }], {
          draftId,
        }),
    ],
  ])("タイトルを変えている間に、ほかで%s", async (_, change) => {
    const draftId = await addNew(FULL);
    const stale = await store.readDraft(ORG, 42, draftId);
    await change(draftId, stale[0]?.id as string);
    const current = await readDraft(draftId);
    app = createRecordApp({ ...store, readDraft: async () => stale });
    expect((await rename(draftId, "基本設計")).isError).toBe(true);
    expect(await readDraft(draftId)).toEqual(current);
  });

  test("外して入れ直す途中で失敗しても、前の実績が残る", async () => {
    const draftId = await addNew(FULL);
    const before = await readDraft(draftId);
    app = createRecordApp({
      ...store,
      addToDraft: () => Promise.reject(new Error("x")),
    });
    const { isError } = await add([DESIGN], {
      draftId,
      changes: [{ project: PROJECT, title: "設計", remove: true }],
    });
    expect(isError).toBe(true);
    expect(await readDraft(draftId)).toEqual(before);
  });

  test("タイトルを変える途中で失敗しても、前の実績がそのまま残る", async () => {
    const draftId = await addNew(FULL);
    const before = await readDraft(draftId);
    app = createRecordApp({
      ...store,
      renameInDraft: () => Promise.reject(new Error("x")),
    });
    const { isError } = await rename(draftId, "基本設計", {
      summary: "直した",
    });
    expect(isError).toBe(true);
    expect(await readDraft(draftId)).toEqual(before);
  });

  test("渡し直しても、要確認は消えない。新しい理由を渡せば、それにする", async () => {
    const draftId = await addNew(FULL);
    const { text, data } = await add([{ ...DESIGN, effortDays: 3 }], {
      draftId,
    });
    expect(text).toContain("「要確認」のままにした");
    expect(data.records).toMatchObject([{ needsUserDecision: "迷う" }]);
    expect(await readDraft(draftId)).toMatchObject([
      { effortDays: 3, needsUserDecision: "迷う" },
    ]);
    const other = await add([{ ...DESIGN, needsUserDecision: "別の理由" }], {
      draftId,
    });
    expect(other.text).toContain("置き換えた");
    expect(other.text).toContain("元のタイトルの実績は、remove で外す");
    expect(other.text).not.toContain("「要確認」のままにした");
    expect(await readDraft(draftId)).toMatchObject([
      { needsUserDecision: "別の理由" },
    ]);
  });

  test("同じ実績を、直すのと入れるのを一緒に渡したら、何もしない。外して入れ直すのはでき、要確認は残る", async () => {
    const draftId = await addNew(FULL);
    const before = await readDraft(draftId);
    const both = (change: object) =>
      add([{ ...DESIGN, effortDays: 3 }], {
        draftId,
        changes: [{ project: PROJECT, title: "設計", ...change }],
      });
    const { isError, text } = await both({ summary: "直した" });
    expect(isError).toBe(true);
    expect(text).toContain(
      "changes と documentRecords の両方に渡された実績: 案件 A「設計」",
    );
    expect(await readDraft(draftId)).toEqual(before);

    const removed = await both({ remove: true });
    expect(removed.text).toContain("置き換えた");
    const [after] = await readDraft(draftId);
    expect(after).toMatchObject({ effortDays: 3, needsUserDecision: "迷う" });
    expect(removed.text).toContain("「要確認」のままにした");

    // タイトルを変えるのと、前のタイトルで入れるのも、どちらを残すか決められない
    const moved = await both({ newTitle: "基本設計" });
    expect(moved.text).toContain("changes と documentRecords の両方に");
  });
});

describe("資料の実績を選んで保存し、消す", () => {
  test("案件名とタイトルで選んだものだけを保存する。要確認のものも、選べば保存する", async () => {
    const draftId = await addNew(
      { ...DESIGN, needsUserDecision: "迷う" },
      { title: "開発", summary: "作った" },
    );
    expect((await commit(draftId, pick("設計", "無い"))).text).toContain(
      "案件 A「無い」",
    );
    expect(await store.list(ORG)).toEqual([]);

    await commit(draftId, pick("設計"));
    expect(titlesOf(await store.list(ORG))).toEqual(["設計"]);
    // 済んだものをもう一度渡しても、失敗にしない
    expect((await commit(draftId, pick("設計"))).text).toContain(
      "前に保存してあり、下書きに無いもの: 案件 A「設計」",
    );
  });

  test("PR と一緒に選んで保存できる", async () => {
    const draftId = await store.createDraft(ORG, 42, [
      pullRequest(1),
      pullRequest(2),
    ]);
    await add([DESIGN], { draftId, checkedRepositories: ["org-a/app"] });
    await commit(draftId, {
      ...pick("設計"),
      pullRequests: [{ repository: "org-a/app", numbers: [1] }],
    });
    expect(titlesOf(await store.list(ORG))).toEqual(["PR 1", "設計"]);
  });

  test("表示すると同じ文字になる別の実績を、取り違えない", async () => {
    const first = { ...SAVED, project: "A「B", title: "C" };
    const second = { ...SAVED, project: "A", title: "B「C" };
    await store.save(ORG, 43, [first, second]);
    await app.callModern(
      "delete_records",
      { documents: [{ project: "A", titles: ["B「C"] }] },
      { elicitation: {} },
      "accept",
    );
    expect(titlesOf(await store.list(ORG))).toEqual(["C"]);

    const { data } = await draft({
      documentRecords: {
        project: "A",
        records: [{ title: "B「C", summary: "x" }],
      },
    });
    const { isError } = await commit(data.draftId, {
      documents: [{ project: "A「B", titles: ["C", "無い"] }],
    });
    expect(isError).toBe(true);
    const other = await draft({
      draftId: data.draftId,
      documentRecords: {
        project: "A「B",
        records: [{ title: "C", summary: "y" }],
      },
    });
    expect(other.text).not.toContain("置き換えた");
  });

  test("PR を、資料の実績として選ぶことはできない", async () => {
    await store.save(ORG, 43, [pullRequest(1)]);
    const { isError } = await app.callModern(
      "delete_records",
      { documents: [{ project: "org-a/app#1", titles: ["PR 1"] }] },
      { elicitation: {} },
      "accept",
    );
    expect(isError).toBe(true);
    expect(await store.list(ORG)).toHaveLength(1);
  });

  test("保存した資料の実績を、案件名とタイトルで消せる", async () => {
    await store.save(ORG, 43, [
      SAVED,
      { ...SAVED, project: "案件 B" },
      pullRequest(1, { project: PROJECT, title: "設計" }),
    ]);
    const { content } = await app.callModern(
      "delete_records",
      pick("設計"),
      { elicitation: {} },
      "accept",
    );
    expect(content[0].text).toContain("実績 1 件を消した");
    expect((await store.list(ORG)).map((r) => [r.source, r.project])).toEqual(
      expect.arrayContaining([
        ["document", "案件 B"],
        ["github", PROJECT],
      ]),
    );
    expect(await store.list(ORG)).toHaveLength(2);
  });

  test("消すものを何も渡さなければ、渡すよう返す", async () => {
    const { isError, content } = await app.callModern(
      "delete_records",
      {},
      { elicitation: {} },
    );
    expect(isError).toBe(true);
    expect(content[0].text).toContain("pullRequests か documents");
  });
});

describe("集める前に、保存済みかを確かめる", () => {
  test("資料の実績はタイトルだけ、PR は番号だけを返す", async () => {
    await store.save(ORG, 43, [
      { ...SAVED, effortDays: 1, endedAt: "2026-12-01T00:00:00Z" },
      pullRequest(1, { project: PROJECT }),
    ]);
    const { text, data } = await app.call("list_records", {
      projects: [PROJECT],
      namesOnly: true,
    });
    expect(data.groups).toHaveLength(2);
    expect(data.groups).toContainEqual({
      project: PROJECT,
      records: [{ title: "設計" }],
    });
    expect(data.groups).toContainEqual({
      project: PROJECT,
      repository: "org-a/app",
      records: [{ number: 1 }],
    });
    expect(text).toContain("同じ作業");
  });
});
