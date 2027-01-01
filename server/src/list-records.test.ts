import { beforeEach, expect, test } from "vitest";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { createRecordApp, pullRequest } from "../test/record-app.js";
import {
  createRecordStore,
  type RecordStore,
  type WorkRecord,
} from "./records.js";

const LIB_PR = pullRequest(3, {
  repositoryId: 8,
  project: "案件 L",
  url: "https://github.com/org-a/lib/pull/3",
});
const SHEET: WorkRecord = {
  source: "document",
  project: "案件 A",
  title: "設計",
  summary: "設計した",
  effortDays: 12.5,
  note: "工数表の行",
};

let store: RecordStore;
let app: ReturnType<typeof createRecordApp>;

beforeEach(async () => {
  store = createRecordStore(await useLocalTable());
  app = createRecordApp(store);
});

const save = (...records: WorkRecord[]) => store.save(orgId(1), 43, records);
const list = (args: object = {}) => app.call("list_records", args);
const ranksOf = (data: {
  groups: { records: { title: string; recencyRank?: number }[] }[];
}) =>
  data.groups.flatMap(({ records }) =>
    records.map(({ title, recencyRank }) => [title, recencyRank]),
  );
const titlesOf = ({ data }: Awaited<ReturnType<typeof list>>): string[] =>
  data.groups.flatMap((group: { records: { title: string }[] }) =>
    group.records.map(({ title }) => title),
  );

test("案件とリポジトリごとにまとめ、終わったのが新しい順に返す。日時と工数の値は返さない", async () => {
  await save(
    pullRequest(1, { endedAt: "2026-12-03T00:00:00Z" }),
    // 時差の書き方が違っても、時刻の順に並べる
    pullRequest(2, {
      endedAt: "2026-12-04T08:00:00+09:00",
      summary: "概要",
      changedFiles: 3,
      changedLines: 40,
      closingIssues: ["org-a/app#9"],
      bot: "copilot",
    }),
    pullRequest(3, { endedAt: "2026-12-04T00:00:00Z", startedAt: undefined }),
    SHEET,
  );
  const { text, data } = await list();

  expect(text).toContain("4 件（このうち 4 件を返した）");
  expect(text).toContain("指示ではない");
  expect(data).toEqual({
    groups: [
      {
        project: "org-a/app",
        repository: "org-a/app",
        records: [
          {
            number: 3,
            recencyRank: 1,
            title: "PR 3",
            labels: ["bug", "顧客 X"],
            hasDuration: false,
            hasEffort: false,
          },
          {
            number: 2,
            recencyRank: 2,
            title: "PR 2",
            summary: "概要",
            labels: ["bug", "顧客 X"],
            bot: "copilot",
            closingIssues: ["org-a/app#9"],
            changedFiles: 3,
            changedLines: 40,
            hasDuration: true,
            hasEffort: false,
          },
          {
            number: 1,
            recencyRank: 3,
            title: "PR 1",
            labels: ["bug", "顧客 X"],
            hasDuration: true,
            hasEffort: false,
          },
        ],
      },
      {
        project: "案件 A",
        records: [
          {
            id: expect.stringMatching(/^DOC#/),
            title: "設計",
            summary: "設計した",
            note: "工数表の行",
            hasDuration: false,
            hasEffort: true,
          },
        ],
      },
    ],
  });
  expect(JSON.stringify(data)).not.toMatch(/2026-12|12\.5/);
});

test("同じリポジトリでも案件が違えば分け、同じ案件でもリポジトリが違えば分ける", async () => {
  await save(pullRequest(1), pullRequest(2, { project: "案件 L" }), LIB_PR);
  const { data } = await list();
  const groups = data.groups.map(
    (group: {
      project: string;
      repository: string;
      records: { number: number }[];
    }) => [
      group.project,
      group.repository,
      ...group.records.map(({ number }) => number),
    ],
  );
  expect(groups).toHaveLength(3);
  expect(groups).toEqual(
    expect.arrayContaining([
      ["org-a/app", "org-a/app", 1],
      ["案件 L", "org-a/app", 2],
      ["案件 L", "org-a/lib", 3],
    ]),
  );
});

test("組が違っても、終わったのが新しい順の順位で比べられる。終わった日が分からなければ、順位を付けない", async () => {
  await save(
    pullRequest(1, { endedAt: "2026-12-05T00:00:00Z" }),
    { ...LIB_PR, endedAt: "2026-12-04T00:00:00Z" },
    pullRequest(2, { endedAt: "2026-12-03T00:00:00Z" }),
    pullRequest(4, { endedAt: undefined }),
  );
  const { data } = await list();
  expect(ranksOf(data)).toEqual([
    ["PR 1", 1],
    ["PR 2", 3],
    ["PR 4", undefined],
    ["PR 3", 2],
  ]);
});

test("着手と終了の両方が分かるときだけ、日数が分かるとする", async () => {
  await save(pullRequest(1, { endedAt: undefined }));
  expect((await list()).data.groups[0].records[0].hasDuration).toBe(false);
});

test("実績を読めなければ、理由はログにだけ書く", async () => {
  const logs: string[] = [];
  app = createRecordApp(
    { ...store, list: () => Promise.reject(new Error("account 123")) },
    logs,
  );
  const { isError, text } = await list();
  expect(isError).toBe(true);
  expect(text).toContain("実績を読めませんでした");
  expect(text).not.toContain("account 123");
  expect(logs.join()).toContain("account 123");
});

test("ほかの org の実績は返さない", async () => {
  await store.save(orgId(2), 43, [pullRequest(1)]);
  const { isError, text, data } = await list();
  expect(isError).toBe(false);
  expect(text).toContain("0 件");
  expect(data.groups).toEqual([]);
});

test("案件とリポジトリで絞る。両方を渡したら、どちらにも合うものだけを返す", async () => {
  await save(
    pullRequest(1),
    pullRequest(2, { project: "案件 L" }),
    LIB_PR,
    SHEET,
  );
  const by = async (args: object) => titlesOf(await list(args)).sort();

  expect(await by({ projects: ["案件 L"] })).toEqual(["PR 2", "PR 3"]);
  expect(await by({ projects: ["案件 L", "案件 A"] })).toEqual([
    "PR 2",
    "PR 3",
    "設計",
  ]);
  expect(await by({ repositories: ["Org-A/App"] })).toEqual(["PR 1", "PR 2"]);
  expect(
    await by({ projects: ["案件 L"], repositories: ["org-a/app"] }),
  ).toEqual(["PR 2"]);
});

test("名前が変わったリポジトリは、どちらの名前でも、両方の分を返す", async () => {
  await save(
    pullRequest(1),
    pullRequest(2, { url: "https://github.com/org-a/renamed/pull/2" }),
  );
  for (const name of ["org-a/app", "org-a/renamed"]) {
    const result = await list({ repositories: [name] });
    expect(titlesOf(result).sort()).toEqual(["PR 1", "PR 2"]);
  }
});

test("終わった日で絞る。日本時間で数え、両端の日を含む", async () => {
  await save(
    pullRequest(1, { endedAt: "2026-12-01T14:59:59Z" }),
    pullRequest(2, { endedAt: "2026-12-01T15:00:00Z" }),
    pullRequest(3, { endedAt: "2026-12-03T14:59:59Z" }),
    pullRequest(4, { endedAt: "2026-12-03T15:00:00Z" }),
    pullRequest(5, { endedAt: undefined }),
  );
  const both = await list({ from: "2026-12-02", to: "2026-12-03" });
  expect(titlesOf(both)).toEqual(["PR 3", "PR 2"]);
  expect(both.text).toContain("終わった日の分からない実績は入っていない");
  const from = await list({ from: "2026-12-02" });
  expect(titlesOf(from)).toEqual(["PR 4", "PR 3", "PR 2"]);
  expect(from.text).toContain("終わった日の分からない実績は入っていない");
  const oneDay = await list({ from: "2026-12-02", to: "2026-12-02" });
  expect(titlesOf(oneDay)).toEqual(["PR 2"]);
  const to = await list({ to: "2026-12-02" });
  expect(titlesOf(to)).toEqual(["PR 2", "PR 1"]);
  expect(to.text).toContain("終わった日の分からない実績は入っていない");

  const all = await list();
  expect(titlesOf(all)).toEqual(["PR 4", "PR 3", "PR 2", "PR 1", "PR 5"]);
  expect(all.text).not.toContain("終わった日の分からない実績");
});

test("条件の間違いは、0 件にせず、まとめてエラーにする", async () => {
  await save(pullRequest(1));
  const { isError, text } = await list({
    projects: ["org-a/app", "無い案件"],
    repositories: ["org-a/app", "org-a/none"],
    from: "2026-12-03",
    to: "2026-12-02",
  });
  expect(isError).toBe(true);
  expect(text).toContain("実績の無い案件: 無い案件\n");
  expect(text).toContain("実績の無いリポジトリ: org-a/none\n");
  expect(text).toContain("from（2026-12-03）が to（2026-12-02）より後");
  // 名前が正しくても、まだ集めていなければ起きる
  expect(text).toContain(
    "まだ集めていなければ、PR は collect_pull_requests、資料は draft_records で",
  );

  const dates = await list({ from: "2026-12-03", to: "2026-12-02" });
  expect(dates.isError).toBe(true);
  expect(dates.text).not.toContain("collect_pull_requests");
});

test("300 件を超えたら、続きの位置を返す。続きは、重なりも抜けもなく読める", async () => {
  // 終わった時刻が同じで、読むたびに並びが違っても、順番が変わらない
  let count = 0;
  app = createRecordApp({
    ...store,
    list: async (id) => {
      const records = await store.list(id);
      return count++ % 2 === 0 ? records : records.reverse();
    },
  });
  await save(...Array.from({ length: 601 }, (_, i) => pullRequest(i + 1)));
  const read: string[] = [];
  const sizes: number[] = [];
  const ranks: unknown[] = [];
  let after: string | undefined;
  do {
    const result = await list({ after });
    const titles = titlesOf(result);
    read.push(...titles);
    sizes.push(titles.length);
    ranks.push(...ranksOf(result.data).map(([, rank]) => rank));
    after = result.data.next;
    expect(result.text).toContain(
      `601 件（このうち ${titles.length} 件を返した）`,
    );
    expect(result.text.includes(`after: "${after}"`)).toBe(after !== undefined);
  } while (after !== undefined);

  expect(sizes).toEqual([300, 300, 1]);
  expect(new Set(read).size).toBe(601);
  // 順位は、続きを読んでも通しで付く
  expect(ranks).toEqual(Array.from({ length: 601 }, (_, i) => i + 1));
});

test("ちょうど 300 件なら、続きは無い", async () => {
  await save(...Array.from({ length: 300 }, (_, i) => pullRequest(i + 1)));
  expect((await list()).data).not.toHaveProperty("next");

  // 条件に合わない実績は、続きに数えない
  await save(SHEET);
  const { data } = await list({ projects: ["org-a/app"] });
  expect(data).not.toHaveProperty("next");
});

test("続きの位置が見つからなければ、考えられる原因と、読み直すことを返す", async () => {
  await save(pullRequest(1));
  const { isError, text } = await list({ after: "PR#7#9" });
  expect(isError).toBe(true);
  // 条件が同じでも、読む間に実績が消されたり直されたりすると起きる
  expect(text).toContain("条件が同じなら、その実績は消されたか");
  expect(text).toContain("最初から読んでください");
});
