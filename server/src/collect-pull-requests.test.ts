import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createFakeGitHub,
  type FakePullRequest,
  type FakeRepository,
  neverResponds,
} from "../test/fake-github.js";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { createToolApp } from "../test/tool-app.js";
import { createRecordStore, type RecordStore } from "./records.js";

const logs: string[] = [];
let records: RecordStore;

beforeEach(async () => {
  logs.length = 0;
  records = createRecordStore(await useLocalTable());
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T03:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

async function collect(
  repositories: Record<string, FakeRepository>,
  args: object,
  {
    store = records,
    ...options
  }: {
    store?: RecordStore;
    fetch?: typeof globalThis.fetch;
    scopes?: string[];
    timeoutMs?: number;
  } = {},
) {
  const github = createFakeGitHub(repositories);
  const app = createToolApp({
    records: store,
    logs,
    fetch: github.fetch,
    ...options,
  });
  const result = await app.call("collect_pull_requests", args);
  const { data } = result;
  const drafts = data?.draftId
    ? await records.readDraft(orgId(1), 42, data.draftId)
    : [];
  return {
    ...result,
    drafts: drafts.sort((a, b) => a.title.localeCompare(b.title)),
    requests: github.requests,
  };
}

const APP = { repositories: ["org-a/app"] };
const merged = (number: number, mergedAt: string, rest = {}) => ({
  number,
  createdAt: "2026-12-01T00:00:00Z",
  mergedAt,
  ...rest,
});
/** 番号が大きいほど新しい、マージ済みの PR */
const many = (count: number): FakePullRequest[] =>
  Array.from({ length: count }, (_, i) =>
    merged(i + 1, new Date(Date.UTC(2026, 11, 2) + i * 60_000).toISOString()),
  );

describe("PR を集める", () => {
  test("保存する形にして下書きに入れる。会話には、日時を返さない", async () => {
    const { data, text, drafts } = await collect(
      {
        "org-a/app": {
          id: 70,
          prs: [
            merged(1, "2026-12-05T00:00:00Z", {
              title: "A",
              committedAt: "2026-11-30T00:00:00Z",
              closes: ["org-a/app#9"],
              labels: ["bug"],
              bot: "copilot",
              files: 2,
              additions: 30,
              deletions: 4,
            }),
            merged(2, "2026-12-06T00:00:00Z", { title: "B" }),
          ],
        },
      },
      APP,
    );

    const common = {
      type: "DRAFT",
      source: "github",
      awaitingAgentCheck: true,
      expiresAt: expect.any(Number),
      project: "org-a/app",
      repositoryId: 70,
    };
    expect(drafts).toEqual([
      {
        ...common,
        id: "PR#70#1",
        number: 1,
        title: "A",
        url: "https://github.com/org-a/app/pull/1",
        startedAt: "2026-11-30T00:00:00Z",
        endedAt: "2026-12-05T00:00:00Z",
        changedFiles: 2,
        changedLines: 34,
        closingIssues: ["org-a/app#9"],
        labels: ["bug"],
        bot: "copilot",
      },
      {
        ...common,
        id: "PR#70#2",
        number: 2,
        title: "B",
        url: "https://github.com/org-a/app/pull/2",
        startedAt: "2026-12-01T00:00:00Z",
        startedAtSubstituted: true,
        endedAt: "2026-12-06T00:00:00Z",
        changedFiles: 0,
        changedLines: 0,
        closingIssues: [],
        labels: [],
      },
    ]);
    expect(data.repositories).toMatchObject([
      {
        repository: "org-a/app",
        count: 2,
        alreadySaved: 0,
        notCollected: 0,
        pullRequests: [
          { number: 2, title: "B" },
          { number: 1, title: "A" },
        ],
      },
    ]);
    expect(JSON.stringify(data)).not.toMatch(/2026-1[12]-/);
    expect(data.repositories[0]).not.toHaveProperty("collectedFrom");
    expect(text).toContain(`PR 2 件を、下書き ${data.draftId} に入れた`);
    expect(text).not.toMatch(/飛ばした|上限|integrationPullRequests/);
  });

  test("案件名を渡すと、すべてのリポジトリをその案件にする。省くとリポジトリごとに分ける", async () => {
    const repositories = {
      "org-a/app": {
        id: 1,
        prs: [merged(1, "2026-12-05T00:00:00Z", { title: "A" })],
      },
      "org-a/lib": {
        id: 2,
        prs: [merged(1, "2026-12-05T00:00:00Z", { title: "B" })],
      },
    };
    const args = { repositories: ["org-a/app", "org-a/lib"] };

    const named = await collect(repositories, { ...args, project: "案件 A" });
    const unnamed = await collect(repositories, args);

    expect(named.drafts.map(({ project }) => project)).toEqual([
      "案件 A",
      "案件 A",
    ]);
    expect(unnamed.drafts).toMatchObject([
      { title: "A", project: "org-a/app", repositoryId: 1 },
      { title: "B", project: "org-a/lib", repositoryId: 2 },
    ]);
  });

  test("期間の外のもの・除外条件のもの・マージしていないものは集めない", async () => {
    const { drafts } = await collect(
      {
        "org-a/app": {
          prs: [
            merged(1, "2026-12-04T14:59:59Z"),
            merged(2, "2026-12-04T15:00:00Z"),
            merged(3, "2026-12-05T00:00:00Z", { bot: "renovate" }),
            { number: 4, createdAt: "2026-12-05T00:00:00Z" },
          ],
        },
      },
      { ...APP, from: "2026-12-05", exclude: { bots: ["renovate"] } },
    );

    expect(drafts.map(({ title }) => title)).toEqual(["PR 2"]);
  });

  test("保存済みのものは飛ばし、その後の件数で、新しいものから 300 件までを集める", async () => {
    const save = (repositoryId: number, number: number) =>
      records.save(orgId(1), 42, [
        {
          source: "github",
          project: "org-a/app",
          title: "保存済み",
          repositoryId,
          number,
          url: "https://github.com/org-a/app/pull/1",
        },
      ]);
    await save(7, 303);
    // 別のリポジトリの同じ番号は、飛ばさない
    await save(8, 302);

    const { data, text, drafts } = await collect(
      { "org-a/app": { prs: many(303) } },
      APP,
    );

    const titles = drafts.map(({ title }) => title);
    expect(titles).toHaveLength(300);
    expect(titles).toContain("PR 302");
    expect(titles).toContain("PR 3");
    expect(titles).not.toContain("PR 303");
    expect(titles).not.toContain("PR 2");
    expect(data.repositories).toMatchObject([
      {
        count: 303,
        alreadySaved: 1,
        notCollected: 2,
        collectedFrom: "2026-12-02",
      },
    ]);
    expect(text).toContain("保存済みの 1 件は飛ばした");
    expect(text).toContain("古いほうの 2 件は入れていない");
    expect(text).toContain("collectedFrom");
  });

  test("複数のリポジトリでは、300 件を等分する。案件の時期は調べない", async () => {
    const { data, drafts, requests } = await collect(
      {
        "org-a/app": { id: 1, prs: many(160) },
        "org-a/lib": { id: 2, prs: many(3) },
      },
      { repositories: ["org-a/app", "org-a/lib"] },
    );

    expect(drafts).toHaveLength(153);
    expect(data.repositories).toMatchObject([
      { notCollected: 10 },
      { notCollected: 0 },
    ]);
    // 期間に入る分の一覧だけで、最初の着手日を探す一覧は読まない
    expect(
      requests.filter(({ variables }) => "states" in variables),
    ).toHaveLength(3);
  });

  test("統合ブランチの PR も下書きに入れ、外すかを選べるように示す", async () => {
    const { data, text, drafts } = await collect(
      {
        "org-a/app": {
          prs: [
            merged(1, "2026-12-05T00:00:00Z", { mergeCommit: "m1" }),
            merged(2, "2026-12-06T00:00:00Z", { commits: ["m1"] }),
          ],
        },
      },
      APP,
    );

    expect(drafts).toHaveLength(2);
    // 別の会話で保存するときも選べるように、下書きにも残す
    expect(drafts[0]).not.toHaveProperty("containedPullRequests");
    expect(drafts[1]).toMatchObject({ number: 2, containedPullRequests: [1] });
    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
    expect(text).toContain("integrationPullRequests");
  });

  test("読む件数の上限に達したら、そう伝える", async () => {
    const { data, text } = await collect(
      { "org-a/app": { prs: many(2_001) } },
      APP,
    );
    expect(data.repositories[0].completeFrom).toBe("2026-12-03");
    expect(text).toContain("読む件数の上限に達した");
    // 12 月 2 日も、途中の時刻からの分は件数に入る
    expect(text).toContain(
      "completeFrom の前日の PR は、その日の途中の時刻より後にマージされた分だけ",
    );
    expect(text).toContain("これをユーザーに伝える");
    expect(text).toContain("期間を狭めても、このツールでは読めない");
  });

  describe("読む件数の上限で、指定した期間まで読めないとき", () => {
    const NOVEMBER = { from: "2026-11-01", to: "2026-11-30" };
    const OLD = merged(9_999, "2026-11-10T00:00:00Z", {
      createdAt: "2026-11-09T00:00:00Z",
    });

    const BOTH = ["org-a/app", "org-a/lib"];
    const FEWER =
      "completeFrom のあるリポジトリだけを、1 回に渡す数を今回（2 個）の半分以下にして読み直す";

    test("PR が無かったとは言わず、読めていないことと、このツールでは読めないことを伝える", async () => {
      const { data, text } = await collect(
        { "org-a/app": { prs: [OLD, ...many(2_001)] } },
        { ...APP, ...NOVEMBER },
      );
      expect(data).not.toHaveProperty("draftId");
      expect(text).toContain(
        "2026-11-01〜2026-11-30（日本時間）にマージされた PR を読めていない",
      );
      expect(text).toContain("PR が無いという意味ではない");
      expect(text).toContain("期間を狭めても、このツールでは読めない");
      // 期間より後の日の話や、効かない方法を書かない
      expect(text).not.toMatch(
        /新しく集めるものは無かった|前日の PR|期間かリポジトリを変えて|半分以下/,
      );
    });

    test("一部のリポジトリだけなら、その名前を伝え、数を減らすよう案内する", async () => {
      const { data, text } = await collect(
        {
          "org-a/app": { id: 1, prs: [OLD, ...many(1_001)] },
          "org-a/lib": { id: 2, prs: [OLD] },
        },
        { repositories: ["org-a/app", "org-a/lib"], ...NOVEMBER },
      );
      expect(text).toContain(`PR 1 件を、下書き ${data.draftId} に入れた`);
      expect(text).toContain("期間を読めていないリポジトリ: org-a/app。");
      expect(text).toContain(FEWER);
      expect(text).not.toMatch(/前日の PR|このツールでは読めない/);
    });

    test("読めていないリポジトリと、途中まで読めたリポジトリを分けて伝える", async () => {
      const november = many(1_001).map((pr) =>
        merged(pr.number, (pr.mergedAt as string).replace("-12-", "-11-"), {
          createdAt: "2026-11-01T00:00:00Z",
        }),
      );
      const { text } = await collect(
        {
          "org-a/app": { id: 1, prs: many(1_001) },
          "org-a/lib": { id: 2, prs: november },
        },
        { repositories: ["org-a/app", "org-a/lib"], ...NOVEMBER },
      );
      expect(text).toContain("期間を読めていないリポジトリ: org-a/app。");
      expect(text).toContain("そのほかで、completeFrom のあるリポジトリ");
    });

    test("複数のリポジトリをすべて読めていないときは、全部の名前と、分けて読み直す方法を伝える", async () => {
      const { text } = await collect(
        {
          "org-a/app": { id: 1, prs: many(1_001) },
          "org-a/lib": { id: 2, prs: many(1_001) },
        },
        { repositories: BOTH, ...NOVEMBER },
      );
      expect(text).toContain("にマージされた PR を読めていない");
      expect(text).toContain("リポジトリ: org-a/app, org-a/lib。");
      expect(text).toContain(FEWER);
      expect(text).not.toMatch(/新しく集めるものは無かった|前日の PR/);
    });

    test("期間の途中まで読めて、新しいものが無いときも、読めた範囲の話だと分かる", async () => {
      // 期間より前にマージされ、期間の中で更新された PR だけで、上限に達する
      const touched = many(2_001).map((pr) => ({
        ...pr,
        createdAt: "2026-10-01T00:00:00Z",
        mergedAt: "2026-10-02T00:00:00Z",
        updatedAt: (pr.mergedAt as string).replace("-12-", "-11-"),
      }));
      const { data, text } = await collect(
        { "org-a/app": { prs: touched } },
        { ...APP, ...NOVEMBER },
      );
      expect(data).not.toHaveProperty("draftId");
      expect(text).toContain("読めた範囲では、新しく集めるものは無かった");
      expect(text).toContain("前日の PR");
      expect(text).toContain("どうするかをユーザーに尋ねる");
      expect(text).not.toMatch(
        /そのほかで、|期間を読めていない|期間かリポジトリを変えて/,
      );
    });

    test("読めたリポジトリに新しいものが無いときも、読めた範囲の話だと分かる", async () => {
      const { text } = await collect(
        {
          "org-a/app": { id: 1, prs: [OLD, ...many(1_001)] },
          "org-a/lib": { id: 2, prs: [] },
        },
        { repositories: ["org-a/app", "org-a/lib"], ...NOVEMBER },
      );
      expect(text).toContain("読めた範囲では、新しく集めるものは無かった");
      expect(text).toContain("期間を読めていないリポジトリ: org-a/app。");
      expect(text).toContain(FEWER);
      expect(text).not.toContain("期間かリポジトリを変えて");
    });

    test("期間の終わりのすぐ後まで読めても、読めていないとみなす。1 件でも期間に入れば、途中まで読めたとみなす", async () => {
      // 新しいものから 2,000 件目の更新日時が、境目になる
      const until = Date.parse("2026-11-30T15:00:00Z");
      const from = (start: number) =>
        Array.from({ length: 2_001 }, (_, i) =>
          merged(i + 1, new Date(start + (i - 1) * 1_000).toISOString(), {
            createdAt: "2026-11-01T00:00:00Z",
          }),
        );
      const textOf = async (start: number) =>
        (
          await collect(
            { "org-a/app": { prs: from(start) } },
            { ...APP, ...NOVEMBER },
          )
        ).text;
      expect(await textOf(until)).toContain("期間を読めていない");
      const partial = await textOf(until - 1_000);
      expect(partial).toContain("PR 1 件を、下書き");
      expect(partial).toContain("前日の PR");
      expect(partial).not.toContain("期間を読めていない");
    });
  });

  test.each([
    [["org-a/app"], false],
    [["org-a/app", "org-a/lib"], true],
  ])(
    "時間内に読み終わらなければ、このツールで使える方法だけを案内する（%s）",
    async (repositories, canReduce) => {
      const { isError, text } = await collect(
        {},
        { repositories },
        { fetch: neverResponds, timeoutMs: 10 },
      );
      expect(isError).toBe(true);
      expect(text).toContain("from を今日に近い日にする");
      expect(text.includes("リポジトリの数を減らす")).toBe(canReduce);
      expect(text).not.toMatch(/番号|includeChangeSize/);
    },
  );

  test("新しく集めるものが無ければ、下書きを作らない", async () => {
    const { isError, data, text } = await collect(
      { "org-a/app": { prs: [] } },
      APP,
    );
    expect(isError).toBe(false);
    expect(data).not.toHaveProperty("draftId");
    expect(text).toContain(
      "にマージされた PR で、新しく集めるものは無かった。下書きは作っていない",
    );
    expect(text).toContain("次にできること: 期間かリポジトリを変えて集め直す");
    expect(text).not.toMatch(/上限に達した|これをユーザーに伝える/);
  });
});

describe("集められないとき", () => {
  test("repo の権限が無ければ、つなぎ直しを案内する", async () => {
    const { isError, text, requests } = await collect({}, APP, {
      scopes: ["read:org"],
    });
    expect(isError).toBe(true);
    expect(text).toContain("つなぎ直す");
    expect(requests).toEqual([]);
  });

  test("引数の矛盾は、GitHub を読まずにエラーにする", async () => {
    const { isError, text, requests } = await collect(
      {},
      { repositories: ["org-b/app"] },
    );
    expect(isError).toBe(true);
    expect(text).toContain("org-a の外のリポジトリは読めない: org-b/app");
    expect(requests).toEqual([]);
  });

  test.each([
    ["list", "保存済みの実績を読めませんでした"],
    ["createDraft", "下書きを作れませんでした"],
  ] as const)(
    "表の %s に失敗したら、理由はログにだけ書く",
    async (method, message) => {
      const store = {
        ...records,
        [method]: () => Promise.reject(new Error("account 123")),
      };
      const { isError, text } = await collect(
        { "org-a/app": { prs: many(1) } },
        APP,
        { store },
      );
      expect(isError).toBe(true);
      expect(text).toContain(message);
      expect(text).not.toContain("account 123");
      expect(logs.join()).toContain("account 123");
    },
  );
});
