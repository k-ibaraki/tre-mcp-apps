import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createFakeGitHub,
  type FakePullRequest,
  type FakeRepository,
  neverResponds,
} from "../test/fake-github.js";
import { mcpRequest, mcpResult } from "../test/mcp-request.js";
import { createApp } from "./app.js";
import { createPullRequestReader } from "./pull-requests.js";
import type { RecordStore } from "./records.js";
import { readSkills } from "./skills.js";

const logs: string[] = [];
const skills = await readSkills("skills");

beforeEach(() => {
  logs.length = 0;
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T03:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

async function callWith(
  fetch: typeof globalThis.fetch,
  args: object,
  { scopes = ["read:org", "repo"], timeoutMs = 5_000 } = {},
) {
  const log = (line: string) => logs.push(line);
  const app = createApp({
    log,
    records: {} as RecordStore,
    pullRequests: createPullRequestReader({ log, fetch, timeoutMs }),
    homeHtml: "",
    skills,
    verifier: {
      verifyAccessToken: async (token) => ({
        token,
        clientId: "client-1",
        scopes,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        extra: { githubUserId: 42, orgs: [{ id: 1, name: "org-a" }] },
      }),
    },
  });
  const { isError, content } = await mcpResult(
    await app.request(
      mcpRequest("https://tre.example.com/mcp", "token-1", "tools/call", {
        name: "find_pull_requests",
        arguments: { org: "org-a", ...args },
      }),
    ),
  );
  return {
    isError: isError ?? false,
    text: content[0].text as string,
    data: content[1] && JSON.parse(content[1].text),
  };
}

async function find(
  repositories: Record<string, FakeRepository | FakePullRequest[]>,
  args: object,
) {
  const github = createFakeGitHub(
    Object.fromEntries(
      Object.entries(repositories).map(([name, r]) => [
        name,
        Array.isArray(r) ? { prs: r } : r,
      ]),
    ),
  );
  const result = await callWith(github.fetch, args);
  return { ...result, requests: github.requests };
}

const APP = { repositories: ["org-a/app"] };
type Requests = Awaited<ReturnType<typeof find>>["requests"];
const isDetails = ({ variables }: Requests[number]) =>
  "changeSize" in variables;
/** 一覧を読む問い合わせ */
const listsOf = (requests: Requests) =>
  requests.filter(({ variables }) => "states" in variables);
const numbersOf = (repository: { pullRequests: { number: number }[] }) =>
  repository.pullRequests.map(({ number }) => number);
const merged = (number: number, mergedAt: string, rest = {}) => ({
  number,
  createdAt: "2026-01-01T00:00:00Z",
  mergedAt,
  ...rest,
});
/** 1 分ずつ新しくなる、マージ済みの PR */
const many = (count: number, rest = {}) =>
  Array.from({ length: count }, (_, i) =>
    merged(
      i + 1,
      new Date(Date.parse("2026-12-01T00:00:00Z") + i * 60_000).toISOString(),
      rest,
    ),
  );

describe("マージ済みの PR を探す", () => {
  test("ログインした人のトークンで読み、項目をそろえて返す。日時は返さず、そのことを伝える", async () => {
    const { data, text, requests } = await find(
      {
        "org-a/app": [
          merged(5, "2026-12-30T00:00:00Z", {
            title: "ログインを直す #7",
            branch: "fix/login",
            baseBranch: "develop",
            body: "org-b/lib#8 と https://github.com/org-a/app/issues/9 の対応。#5 #7 #3",
            closes: ["org-a/app#3", null],
            labels: ["bug"],
            bot: "renovate",
            files: 2,
            additions: 30,
            deletions: 4,
            committedAt: "2025-12-31T00:00:00Z",
          }),
        ],
      },
      APP,
    );

    expect(data.repositories).toEqual([
      {
        repository: "org-a/app",
        count: 1,
        firstStartedOn: {
          all: "2025-12-31",
          people: "none",
          bots: { renovate: "2025-12-31" },
        },
        lastMergedOn: {
          all: "2026-12-30",
          people: "none",
          bots: { renovate: "2026-12-30" },
        },
        pullRequests: [
          {
            number: 5,
            title: "ログインを直す #7",
            branch: "fix/login",
            baseBranch: "develop",
            state: "MERGED",
            closingIssues: ["org-a/app#3"],
            mentionedNumbers: ["org-a/app#7", "org-b/lib#8", "org-a/app#9"],
            labels: ["bug"],
            bot: "renovate",
            changedFiles: 2,
            changedLines: 34,
          },
        ],
      },
    ]);
    expect(text).toContain("1 件");
    expect(text).toContain("日時は");
    expect(new Set(requests.map((r) => r.authorization))).toEqual(
      new Set(["Bearer token-1"]),
    );
  });

  test("期間は日本時間で、from と to の日を含む。新しい順に返す", async () => {
    const prs = [
      merged(1, "2026-11-30T14:59:59Z"),
      // 後から更新されても、マージの順に並べる
      merged(2, "2026-11-30T15:00:00Z", { updatedAt: "2026-12-29T00:00:00Z" }),
      merged(3, "2026-12-02T14:59:59Z"),
      merged(4, "2026-12-02T15:00:00Z"),
      // 後から更新された、期間より前の PR
      merged(5, "2026-01-02T00:00:00Z", { updatedAt: "2026-12-30T00:00:00Z" }),
    ];
    const args = { ...APP, from: "2026-12-01", to: "2026-12-02" };
    const { data, text } = await find({ "org-a/app": prs }, args);

    expect(numbersOf(data.repositories[0])).toEqual([3, 2]);
    expect(data.repositories[0].count).toBe(2);
    expect(text).toContain("2026-12-01〜2026-12-02");
  });

  test("期間を省くと、今日までの 90 日間を探す", async () => {
    const prs = [
      merged(1, "2026-10-02T14:59:59Z"),
      merged(2, "2026-10-02T15:00:00Z"),
      merged(3, "2026-12-31T02:59:00Z"),
    ];
    const { data, text } = await find({ "org-a/app": prs }, APP);

    expect(numbersOf(data.repositories[0])).toEqual([3, 2]);
    expect(text).toContain("2026-10-03〜2026-12-31");
  });

  test("作業中と、マージせずに閉じたものは入れない", async () => {
    const prs = [
      { number: 1, createdAt: "2026-12-01T00:00:00Z" },
      { number: 2, createdAt: "2026-12-01T00:00:00Z", closed: true },
      merged(3, "2026-12-01T00:00:00Z"),
    ];
    const { data } = await find({ "org-a/app": prs }, APP);
    expect(numbersOf(data.repositories[0])).toEqual([3]);
  });

  test("期間より古い所まで来たら、残りは読まない", async () => {
    const args = { ...APP, from: "2026-12-31", summaryOnly: true };
    const { data, requests } = await find({ "org-a/app": many(350) }, args);

    expect(data.repositories[0].count).toBe(0);
    const byUpdate = requests.filter(
      ({ variables }) =>
        (variables.orderBy as { field: string }).field === "UPDATED_AT",
    );
    expect(byUpdate).toHaveLength(1);
  });

  test("300 件を超えたら、全体の件数と続きの位置を返し、続きから読める。間に PR が増えてもずれない", async () => {
    const both = { repositories: ["org-a/app", "org-a/web"] };
    const app = many(299);
    const web = many(5);
    const first = await find({ "org-a/app": app, "org-a/web": web }, both);

    expect(first.text).toContain("304 件（このうち 300 件を返した）");
    expect(first.data.next).toBe("org-a/web#5");
    expect(first.text).toContain('after: "org-a/web#5"');
    expect(numbersOf(first.data.repositories[1])).toEqual([5]);

    const added = [...app, merged(900, "2026-12-30T00:00:00Z")];
    const rest = await find(
      { "org-a/app": added, "org-a/web": web },
      { ...both, after: "org-a/web#5" },
    );
    expect(rest.data.next).toBeUndefined();
    expect(rest.data.repositories.map(numbersOf)).toEqual([[], [4, 3, 2, 1]]);
    // 前に返した日付は、調べ直さない
    expect(rest.data.repositories[0]).not.toHaveProperty("firstStartedOn");
    expect(rest.data.repositories[0]).not.toHaveProperty("lastMergedOn");
  });

  test("ちょうど 300 件なら、続きは無い", async () => {
    const { data } = await find({ "org-a/app": many(300) }, APP);
    expect(data.repositories[0].pullRequests).toHaveLength(300);
    expect(data.next).toBeUndefined();
  });

  test.each([
    { after: "org-a/app#99" },
    { after: "org-a/web#1", state: "open" },
  ])(
    "続きの位置 %j が見つからなければ、最初から返さずにエラーにする",
    async (args) => {
      const { isError, text } = await find(
        { "org-a/app": many(1) },
        { ...APP, ...args },
      );
      expect(isError).toBe(true);
      expect(text).toContain(`${args.after} が見つかりません`);
    },
  );

  test("作業中の PR の続きは、最後に返した PR が終わっていても、その次から返す", async () => {
    const open = Array.from({ length: 305 }, (_, i) => ({
      number: i + 1,
      createdAt: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
    }));
    const both = { repositories: ["org-a/app", "org-a/web"], state: "open" };
    const web = [{ number: 400, createdAt: "2026-01-01T00:00:00Z" }];
    const first = await find({ "org-a/app": open, "org-a/web": web }, both);
    expect(first.data.next).toBe("org-a/app#6");

    const closed = open.map((pr) =>
      pr.number === 6 ? { ...pr, closed: true } : pr,
    );
    const next = { ...both, after: "org-a/app#6" };
    const rest = await find({ "org-a/app": closed, "org-a/web": web }, next);
    expect(rest.data.repositories.map(numbersOf)).toEqual([
      [5, 4, 3, 2, 1],
      [400],
    ]);

    const finished = { "org-a/app": [], "org-a/web": web };
    const last = await find(finished, next);
    expect(last.data.repositories.map(numbersOf)).toEqual([[], [400]]);
    const none = await find(
      { "org-a/app": open.slice(0, 1), "org-a/web": [] },
      { ...both, after: "org-a/web#400" },
    );
    expect(none.isError).toBe(false);
    expect(none.data.repositories.map(numbersOf)).toEqual([[], []]);
  });

  test("変更の規模は 50 件ずつ 1 つずつ読む。省くと、100 件ずつ同時に 3 つまで読む", async () => {
    const read = async (args: object) => {
      const { data, requests } = await find(
        { "org-a/app": many(300) },
        { ...APP, ...args },
      );
      const details = requests.filter(isDetails);
      return {
        first: data.repositories[0].pullRequests[0],
        sizes: details.map(({ variables }) => (variables.ids as []).length),
        running: Math.max(...details.map(({ running }) => running)),
      };
    };
    const withSize = await read({});
    expect(withSize).toMatchObject({ sizes: Array(6).fill(50), running: 1 });
    expect(withSize.first).toMatchObject({ changedFiles: 0, changedLines: 0 });

    const without = await read({ includeChangeSize: false });
    expect(without).toMatchObject({ sizes: [100, 100, 100], running: 3 });
    expect(without.first).not.toHaveProperty("changedFiles");
    expect(without.first).not.toHaveProperty("changedLines");
  });

  test("リポジトリは、同時に 3 つまで読む", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `org-a/r${i}`);
    const { data, requests } = await find(
      Object.fromEntries(names.map((name) => [name, many(1)])),
      { repositories: names },
    );
    expect(
      data.repositories.map((r: { repository: string }) => r.repository),
    ).toEqual(names);
    expect(Math.max(...requests.map(({ running }) => running))).toBe(3);
  });
});

describe("案件の時期と除外条件", () => {
  const BOT = { bot: "renovate" };
  const history = [
    {
      number: 1,
      createdAt: "2026-02-01T00:00:00Z",
      mergedAt: "2026-02-02T00:00:00Z",
      ...BOT,
    },
    {
      number: 2,
      createdAt: "2026-03-01T00:00:00Z",
      mergedAt: "2026-05-02T00:00:00Z",
      labels: ["Chore"],
      bot: null,
    },
    { number: 3, createdAt: "2026-04-01T00:00:00Z" },
    {
      number: 4,
      createdAt: "2026-04-02T00:00:00Z",
      mergedAt: "2026-04-03T00:00:00Z",
    },
    // マージせずに閉じたものは、時期に入れない
    { number: 5, createdAt: "2026-01-01T00:00:00Z", closed: true },
    ...many(250, BOT).map((pr) => ({ ...pr, number: pr.number + 10 })),
  ].map((pr) =>
    pr.number > 10 ? { ...pr, createdAt: "2026-11-30T00:00:00Z" } : pr,
  );

  test("人・bot ごと・除外条件で除いたものの日付を、期間より前までさかのぼって返す", async () => {
    const { data } = await find(
      { "org-a/app": history },
      {
        ...APP,
        from: "2026-12-31",
        exclude: { bots: ["Renovate"], labels: ["chore"] },
      },
    );
    expect(data.repositories[0]).toEqual({
      repository: "org-a/app",
      count: 0,
      excluded: 0,
      firstStartedOn: {
        all: "2026-02-01",
        people: "2026-03-01",
        bots: { renovate: "2026-02-01" },
        withoutExcluded: "2026-04-01",
      },
      lastMergedOn: {
        all: "2026-12-01",
        people: "2026-05-02",
        bots: { renovate: "2026-12-01" },
        withoutExcluded: "2026-04-03",
      },
      pullRequests: [],
    });
  });

  test("最初の着手日は、作った順ではなく、着手日時の早いものにする", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
    // 1 日 1 件ずつ作られ、着手は作成と同じ。30 日後に作られたものだけ、先に着手している
    const prs = Array.from({ length: 250 }, (_, i) =>
      merged(i + 1, "2026-12-01T00:00:00Z", {
        createdAt: new Date(Date.UTC(2026, 0, 31) + i * 60_000).toISOString(),
        ...(i === 120 && { committedAt: day(2) }),
      }),
    );
    const { data, requests } = await find(
      { "org-a/app": prs },
      { ...APP, summaryOnly: true },
    );
    expect(data.repositories[0].firstStartedOn).toMatchObject({
      all: "2026-01-02",
      people: "2026-01-02",
    });
    expect(listsOf(requests)).toHaveLength(6);
  });

  test("続きを読むときは、日付を調べ直さない", async () => {
    const open = { number: 900, createdAt: "2026-12-01T00:00:00Z" };
    const rest = await find(
      { "org-a/app": [...many(250, BOT), open] },
      { ...APP, state: "open", after: "org-a/app#900" },
    );
    expect(rest.requests).toHaveLength(1);
  });

  test("番号で除ける。番号は、書いたリポジトリにだけ当てはめる", async () => {
    const { data } = await find(
      { "org-a/app": many(2), "org-a/web": many(2) },
      {
        repositories: ["org-a/app", "org-a/web"],
        exclude: { pullRequests: [{ repository: "Org-A/App", numbers: [2] }] },
      },
    );
    expect(data.repositories.map(numbersOf)).toEqual([[1], [2, 1]]);
    expect(data.repositories).toMatchObject([
      { count: 1, excluded: 1 },
      { count: 2, excluded: 0 },
    ]);
  });

  test("最初の着手日より早いものがもう無い所まで来たら、読み進めない", async () => {
    const prs = many(250).map((pr, i) => ({
      ...pr,
      // 100 件目は、最初の着手日の 30 日と 1 分後に作られた
      createdAt: new Date(
        Date.UTC(2026, 0, 1) + (i < 99 ? 0 : 30 * 24 * 3_600_000 + 60_000),
      ).toISOString(),
    }));
    const { requests } = await find(
      { "org-a/app": prs },
      { ...APP, summaryOnly: true },
    );
    // 期間の分を 3 回と、最初の PR を調べるのに 1 回
    expect(listsOf(requests)).toHaveLength(4);
  });

  test("最後のマージ日時は、更新の順ではなく、マージの順で決める", async () => {
    const { data } = await find(
      {
        "org-a/app": [
          merged(1, "2026-06-01T00:00:00Z", {
            updatedAt: "2026-12-30T00:00:00Z",
          }),
          ...many(150).map((pr) => ({ ...pr, number: pr.number + 1 })),
        ],
      },
      { ...APP, from: "2026-12-31" },
    );
    expect(data.repositories[0].lastMergedOn.all).toBe("2026-12-01");
  });

  test("PR が 1 件も無いリポジトリは、0 件で、日付は無い", async () => {
    const { data } = await find({ "org-a/app": [] }, APP);
    expect(data.repositories[0]).toEqual({
      repository: "org-a/app",
      count: 0,
      firstStartedOn: { all: "none", people: "none", bots: {} },
      lastMergedOn: { all: "none", people: "none", bots: {} },
      pullRequests: [],
    });
  });

  test("集計だけを頼むと、一覧の代わりに、bot とラベルごとの件数を多い順に返す", async () => {
    const prs = many(4).map((pr, i) => ({
      ...pr,
      labels: i === 3 ? ["a", "b"] : ["b"],
      ...(i > 1 && BOT),
    }));
    const { data, text, requests } = await find(
      { "org-a/app": prs },
      { ...APP, summaryOnly: true },
    );
    expect(data.repositories[0]).toMatchObject({
      count: 4,
      bots: { renovate: 2 },
      labels: { b: 4, a: 1 },
    });
    expect(Object.keys(data.repositories[0].labels)).toEqual(["b", "a"]);
    expect(data.repositories[0]).not.toHaveProperty("pullRequests");
    expect(text).toContain("4 件。");
    expect(requests.filter(isDetails)).toEqual([]);
  });
});

describe("統合ブランチの PR", () => {
  const feature = merged(1, "2026-12-10T00:00:00Z", {
    commits: ["c1"],
    mergeCommit: "m1",
  });

  test("先にマージされた PR のコミットを含むものを、番号で示す。一覧からは除かない", async () => {
    const { data, text } = await find(
      {
        "org-a/app": [
          feature,
          merged(2, "2026-12-11T00:00:00Z", {
            commits: ["c2"],
            mergeCommit: "m2",
          }),
          merged(3, "2026-12-20T00:00:00Z", {
            commits: ["c1", "m1", "c2", "m2", "version"],
            mergeCommit: "m3",
          }),
        ],
        "org-a/lib": [merged(4, "2026-12-20T00:00:00Z", { commits: ["m1"] })],
      },
      { repositories: ["org-a/app", "org-a/lib"] },
    );

    expect(numbersOf(data.repositories[0])).toEqual([3, 2, 1]);
    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 3, contains: [1, 2] },
    ]);
    expect(data.repositories[1]).not.toHaveProperty("integrationPullRequests");
    expect(text).toContain("integrationPullRequests");
    expect(text).not.toContain("集計だけのとき");
  });

  test("含まれる PR が、期間より前にマージされていても見分ける", async () => {
    const { data } = await find(
      {
        "org-a/app": [
          feature,
          merged(2, "2026-12-20T00:00:00Z", { commits: ["m1"] }),
        ],
      },
      { ...APP, from: "2026-12-15" },
    );

    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
  });

  test("手元で main へ早送りすると、含まれる PR と同じコミットで終わる。含まれる側には付けない", async () => {
    const { data } = await find(
      {
        "org-a/app": [
          merged(1, "2026-12-10T00:00:00Z", {
            // マージした後にコメントが付くと、一覧の順が入れ替わる
            updatedAt: "2026-12-25T00:00:00Z",
            commits: ["c1"],
            mergeCommit: "c1",
          }),
          merged(2, "2026-12-20T00:00:00Z", {
            commits: ["c1"],
            mergeCommit: "c1",
          }),
        ],
      },
      APP,
    );

    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
  });

  test("最後の 20 件のコミットだけを見る。まとめた後に作業を続けた PR には付けない", async () => {
    const later = (count: number) =>
      Array.from({ length: count }, (_, i) => `later-${i}`);
    const { data } = await find(
      {
        "org-a/app": [
          feature,
          merged(2, "2026-12-20T00:00:00Z", { commits: ["m1", ...later(19)] }),
          merged(3, "2026-12-20T00:00:00Z", { commits: ["m1", ...later(20)] }),
        ],
      },
      APP,
    );

    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
  });

  test("作業中の PR も見分ける。続きを読むときは調べ直さない", async () => {
    const prs = [
      feature,
      { number: 2, createdAt: "2026-12-20T00:00:00Z", commits: ["m1"] },
      { number: 3, createdAt: "2026-12-21T00:00:00Z", commits: ["c3"] },
    ];
    const args = { ...APP, state: "open" };

    const first = await find({ "org-a/app": prs }, args);
    const rest = await find(
      { "org-a/app": prs },
      { ...args, after: "org-a/app#3" },
    );

    expect(first.data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
    expect(rest.data.repositories[0]).not.toHaveProperty(
      "integrationPullRequests",
    );
  });

  test("集計だけのときも示す。除外条件で除いたものは示さない", async () => {
    const prs = [
      feature,
      merged(2, "2026-12-20T00:00:00Z", { commits: ["m1"] }),
    ];
    const args = { ...APP, summaryOnly: true };

    const all = await find({ "org-a/app": prs }, args);
    const excluded = await find(
      { "org-a/app": prs },
      {
        ...args,
        exclude: { pullRequests: [{ repository: "org-a/app", numbers: [2] }] },
      },
    );

    expect(all.data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
    expect(all.text).toContain(
      "integrationPullRequests の number だけを pullRequests に渡して読む",
    );
    expect(excluded.data.repositories[0]).not.toHaveProperty(
      "integrationPullRequests",
    );
    expect(excluded.data.repositories[0].count).toBe(1);
  });
});

describe("統合ブランチの PR が含む PR", () => {
  test("除外条件で除いた PR を含むものも見分ける", async () => {
    const { data } = await find(
      {
        "org-a/app": [
          merged(1, "2026-12-10T00:00:00Z", {
            bot: "renovate",
            mergeCommit: "m1",
          }),
          merged(2, "2026-12-20T00:00:00Z", { commits: ["m1"] }),
        ],
      },
      { ...APP, exclude: { bots: ["renovate"] } },
    );

    expect(numbersOf(data.repositories[0])).toEqual([2]);
    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 2, contains: [1] },
    ]);
  });

  test("101 件目より後の PR も、含むものも含まれるものも見分ける", async () => {
    const [oldest, second, ...rest] = many(250);
    const { data } = await find(
      {
        "org-a/app": [
          { ...oldest, mergeCommit: "m1" } as FakePullRequest,
          { ...second, commits: ["m1"] } as FakePullRequest,
          ...rest.slice(0, -1),
          merged(250, "2026-12-20T00:00:00Z", { commits: ["m1"] }),
        ],
      },
      APP,
    );

    expect(data.repositories[0].integrationPullRequests).toEqual([
      { number: 250, contains: [1] },
      { number: 2, contains: [1] },
    ]);
  });

  test("最後のコミットは、一覧とは分けて、残った PR の分だけを 100 件ずつ読む", async () => {
    const { requests } = await find(
      {
        "org-a/app": [
          ...many(150),
          ...many(30, { bot: "renovate" }).map((pr) => ({
            ...pr,
            number: pr.number + 150,
          })),
        ],
      },
      { ...APP, exclude: { bots: ["renovate"] } },
    );

    const reads = requests.filter(
      (r) => r.variables.ids !== undefined && !isDetails(r),
    );
    expect(reads.map(({ variables }) => variables.ids)).toEqual([
      expect.objectContaining({ length: 100 }),
      expect.objectContaining({ length: 50 }),
    ]);
  });

  test("最後のコミットは、リポジトリをまたいで 100 件ずつにまとめ、合わせて同時に 3 つまで読む", async () => {
    const names = ["org-a/a", "org-a/b", "org-a/c"];
    const prs = many(150).map((pr, i) => ({
      ...pr,
      ...(i === 0 && { mergeCommit: "m1" }),
      ...(i === 149 && { commits: ["m1"] }),
    }));
    const { data, requests } = await find(
      Object.fromEntries(names.map((name) => [name, prs])),
      { repositories: names, summaryOnly: true },
    );

    const reads = requests.filter(({ variables }) => variables.ids);
    expect(reads.map(({ variables }) => variables.ids)).toEqual([
      expect.objectContaining({ length: 100 }),
      expect.objectContaining({ length: 100 }),
      expect.objectContaining({ length: 100 }),
      expect.objectContaining({ length: 100 }),
      expect.objectContaining({ length: 50 }),
    ]);
    expect(Math.max(...reads.map(({ running }) => running))).toBe(3);
    for (const repository of data.repositories) {
      expect(repository.integrationPullRequests).toEqual([
        { number: 150, contains: [1] },
      ]);
    }
  });

  test("マージしてできたコミットの記録が無い PR は、比べる相手にしない", async () => {
    const { data } = await find(
      {
        "org-a/app": [
          merged(1, "2026-12-10T00:00:00Z"),
          merged(2, "2026-12-20T00:00:00Z", { commits: ["c2"] }),
        ],
      },
      APP,
    );

    expect(data.repositories[0]).not.toHaveProperty("integrationPullRequests");
  });
});

describe("読む量の上限", () => {
  test("合わせて 2,000 件を等分して読み、そろっている所までを返す。見つからない日付は、不明だと示す", async () => {
    const names = Array.from({ length: 11 }, (_, i) => `org-a/r${i}`);
    const prs = [
      // 後から更新されて先に読まれるが、この頃の PR はそろっていない
      merged(500, "2026-11-01T00:00:00Z", {
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-12-30T00:00:00Z",
      }),
      merged(501, "2026-11-01T00:00:00Z", {
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-12-30T00:00:00Z",
        bot: "copilot",
      }),
      ...many(150, { bot: "renovate" }).map((pr, i) => ({
        ...pr,
        createdAt: i === 0 ? pr.createdAt : "2026-06-01T00:00:00Z",
      })),
    ];
    const { data, text } = await find(
      Object.fromEntries(names.map((name) => [name, prs])),
      { repositories: names, summaryOnly: true },
    );
    expect(data.repositories).toHaveLength(11);
    expect(data.repositories[0]).toMatchObject({
      count: 98,
      // 12 月 1 日の途中までしか読んでいないので、そろっているのは次の日から
      completeFrom: "2026-12-02",
      lastMergedOn: {
        all: "2026-12-01",
        people: "unknown",
        bots: { renovate: "2026-12-01" },
      },
      firstStartedOn: {
        all: "2026-01-01",
        people: "unknown",
        bots: { renovate: "2026-01-01" },
      },
    });
    // 後から更新されて先に読まれただけの PR の日付は、最後とは限らない
    expect(data.repositories[0].lastMergedOn.bots).not.toHaveProperty(
      "copilot",
    );
    expect(text).toContain("completeFrom");
    expect(text).toContain("リポジトリの数を減らす");
  });

  test("1 つのリポジトリなら 2,000 件まで読む。ちょうど読み切れたら、そろっている", async () => {
    const read = async (count: number) => {
      const { data, requests } = await find(
        { "org-a/app": many(count, { bot: "renovate" }) },
        { ...APP, summaryOnly: true },
      );
      const { completeFrom, lastMergedOn } = data.repositories[0];
      return [completeFrom, lastMergedOn.people, listsOf(requests).length];
    };
    expect(await read(2000)).toEqual([undefined, "none", 40]);
    expect(await read(2001)).toEqual(["2026-12-02", "unknown", 40]);
  });

  test("1 つのリポジトリで、上限より古い期間を頼まれたら、このツールでは読めないと伝える", async () => {
    const { data, text } = await find(
      {
        "org-a/app": [...many(2000), merged(3000, "2026-02-01T00:00:00Z")],
      },
      { ...APP, from: "2026-01-01", to: "2026-03-31" },
    );
    expect(data.repositories[0]).toMatchObject({
      count: 0,
      completeFrom: "2026-12-02",
    });
    expect(text).toContain("このツールでは読めない");
    expect(text).not.toContain("リポジトリの数を減らす");
  });

  test("作業中の PR も、上限を超えたら新しいものだけを返し、そう示す", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `org-a/r${i}`);
    const prs = Array.from({ length: 101 }, (_, i) => ({
      number: i + 1,
      createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    }));
    const { data } = await find(
      Object.fromEntries(names.map((name) => [name, prs])),
      { repositories: names, state: "open", summaryOnly: true },
    );
    expect(data.repositories[0]).toMatchObject({
      count: 100,
      completeFrom: "2026-01-03",
    });
  });
});

describe("作業中の PR を探す", () => {
  const open = (number: number, createdAt: string, committedAt?: string) => ({
    number,
    createdAt,
    ...(committedAt && { committedAt }),
  });

  test("期間に関係なくすべて返し、着手日時を付ける", async () => {
    const created = "2026-06-30T00:00:00Z";
    const { data, text } = await find(
      {
        "org-a/app": [
          open(1, created, "2026-06-29T00:00:00Z"),
          open(2, "2026-07-01T00:00:00Z"),
          // ちょうど 30 日前までは、コミットの日時を使う
          open(3, created, "2026-05-31T00:00:00Z"),
          open(4, created, "2026-05-30T23:59:59Z"),
          open(5, created, "2026-06-30T00:00:01Z"),
          merged(6, "2026-12-01T00:00:00Z"),
        ],
      },
      { ...APP, state: "open" },
    );
    const started = Object.fromEntries(
      data.repositories[0].pullRequests.map(
        (pr: { number: number; startedAt: string }) => [
          pr.number,
          pr.startedAt,
        ],
      ),
    );
    expect(started).toEqual({
      1: "2026-06-29T00:00:00Z",
      2: "2026-07-01T00:00:00Z",
      3: "2026-05-31T00:00:00Z",
      4: created,
      5: created,
    });
    expect(numbersOf(data.repositories[0])).toEqual([5, 4, 3, 2, 1]);
    expect(data.repositories[0].lastMergedOn.all).toBe("2026-12-01");
    expect(text).toContain("作業中の PR: 5 件");
    expect(data.repositories[0]).not.toHaveProperty("completeFrom");
  });
});

describe("番号で読む", () => {
  const read = (prs: FakePullRequest[], numbers: number[], args = {}) =>
    find(
      { "org-a/app": prs },
      { pullRequests: [{ repository: "org-a/app", numbers }], ...args },
    );

  test("書いた順に返し、重なりは 1 回にし、無い番号を伝える", async () => {
    const prs = [
      merged(1, "2020-01-02T00:00:00Z"),
      { number: 2, createdAt: "2026-12-01T00:00:00Z" },
      { number: 3, createdAt: "2026-12-01T00:00:00Z", closed: true },
    ];
    const { data } = await read(prs, [3, 1, 3, 99, 2]);

    expect(data.repositories[0]).toMatchObject({
      repository: "org-a/app",
      count: 3,
      notFound: [99],
      pullRequests: [
        { number: 3, state: "CLOSED" },
        { number: 1, state: "MERGED" },
        { number: 2, state: "OPEN", startedAt: "2026-12-01T00:00:00Z" },
      ],
    });
    expect(data.repositories[0].pullRequests[1]).not.toHaveProperty("body");
    expect(data.repositories[0].pullRequests[1]).not.toHaveProperty(
      "startedAt",
    );
  });

  test("すべて見つかれば、notFound は出さない", async () => {
    const { data } = await read(many(1), [1]);
    expect(data.repositories[0]).not.toHaveProperty("notFound");
  });

  test("本文は、見えない書き込みと折りたたみを除き、先頭の 500 文字を返す", async () => {
    const hidden =
      "<!-- 説明 #11 --><details>#12<details open>#13</details>#14</details>";
    const { data } = await read(
      [
        merged(1, "2026-12-01T00:00:00Z", {
          body: `${hidden}残り #15${hidden}${"😀".repeat(600)}`,
        }),
      ],
      [1],
      { includeBody: true },
    );
    const [pr] = data.repositories[0].pullRequests;
    expect(pr.body).toBe(`残り #15${"😀".repeat(494)}`);
    expect(pr.mentionedNumbers).toEqual(["org-a/app#15"]);
  });

  test("本文も読むときは、50 件ずつに分けて返す", async () => {
    const numbers = Array.from({ length: 120 }, (_, i) => i + 1);
    const { data } = await read(many(120), numbers, { includeBody: true });
    expect(numbersOf(data.repositories[0])).toEqual(numbers.slice(0, 50));
    expect(data.next).toBe("org-a/app#50");
  });
});

describe("読めないとき", () => {
  test("repo の権限が無ければ、GitHub に聞かずに、つなぎ直しを案内する", async () => {
    const github = createFakeGitHub({});
    const { isError, text } = await callWith(github.fetch, APP, {
      scopes: ["read:org"],
    });
    expect(isError).toBe(true);
    expect(text).toContain("つなぎ直す");
    expect(github.requests).toEqual([]);
  });

  test.each([
    ["条件で探す", (names: string[]) => ({ repositories: names })],
    [
      "番号で読む",
      (names: string[]) => ({
        pullRequests: names.map((repository) => ({ repository, numbers: [1] })),
      }),
    ],
  ])(
    "%sとき、読めないリポジトリと、別の org に移ったものを、まとめて伝える",
    async (_, args) => {
      const { isError, text } = await find(
        {
          "org-a/app": many(1),
          "org-a/moved": { orgId: 2, renamedTo: "org-b/moved", prs: many(1) },
        },
        args(["org-a/app", "org-a/moved", "org-a/none"]),
      );
      expect(isError).toBe(true);
      expect(text).toContain("org-a/moved, org-a/none");
      expect(text).not.toContain("org-a/app");
    },
  );

  test("前の名前と今の名前の両方で渡されたら、二重に数えずにエラーにする", async () => {
    const prs = many(1);
    const { isError, text } = await find(
      { "org-a/old": { renamedTo: "org-a/new", prs }, "org-a/new": { prs } },
      { repositories: ["org-a/old", "org-a/new"] },
    );
    expect(isError).toBe(true);
    expect(text).toContain("同じリポジトリです: org-a/new");
  });

  test("読めない理由を、ログに残す", async () => {
    await find({}, APP);
    expect(logs.join()).toContain("NOT_FOUND");
    expect(logs.join()).toContain("Could not resolve");
  });

  test("1 つで失敗したら、新しい問い合わせを始めない", async () => {
    const page = {
      databaseId: 7,
      nameWithOwner: "org-a/x",
      owner: { databaseId: 1 },
      pullRequests: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [],
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (fetch.mock.calls.length === 1) {
        return new Response("secret", { status: 502 });
      }
      // 失敗した後に、読み終わる
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json({ data: { repository: page } });
    });
    const names = Array.from({ length: 10 }, (_, i) => `org-a/r${i}`);
    const { text } = await callWith(fetch, { repositories: names });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(text).toContain("502");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(logs).toHaveLength(1);
  });

  test("同時に走っていたものがそろって失敗しても、ログには最初の理由だけを残す", async () => {
    const names = ["org-a/a", "org-a/b", "org-a/c"];
    await callWith(async () => new Response("secret", { status: 502 }), {
      repositories: names,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(logs).toHaveLength(1);
  });

  test("名前を変えたリポジトリは、いまの名前で返す", async () => {
    const repo = { renamedTo: "org-a/new", prs: many(1, { body: "#7" }) };
    const byCondition = await find({ "org-a/app": repo }, APP);
    const byNumber = await find(
      { "org-a/app": repo },
      { pullRequests: [{ repository: "org-a/app", numbers: [1] }] },
    );
    for (const { data } of [byCondition, byNumber]) {
      expect(data.repositories).toMatchObject([
        {
          repository: "org-a/new",
          pullRequests: [{ number: 1, mentionedNumbers: ["org-a/new#7"] }],
        },
      ]);
    }
  });

  const graphqlError = (error: object) => () =>
    Response.json({ data: null, errors: [{ message: "secret", ...error }] });
  test.each([
    ["401", () => new Response("secret", { status: 401 }), "つなぎ直す"],
    ["403", () => new Response("secret", { status: 403 }), "断りました"],
    [
      "短時間の呼びすぎの 403",
      () => new Response("secret: a secondary rate limit", { status: 403 }),
      "呼び出し制限",
    ],
    [
      "残り回数の無い 403",
      () =>
        new Response("secret", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
      "呼び出し制限",
    ],
    ["429", () => new Response("secret", { status: 429 }), "呼び出し制限"],
    ["502", () => new Response("secret", { status: 502 }), "502"],
    ["RATE_LIMITED", graphqlError({ type: "RATE_LIMITED" }), "呼び出し制限"],
    ["種類の無いエラー", graphqlError({}), "問い合わせをエラーにしました"],
    [
      "接続の失敗",
      () => {
        throw new Error("secret");
      },
      "つながりませんでした",
    ],
  ])(
    "%s なら、理由はログにだけ残し、会話には何が起きたかを返す",
    async (_, respond, message) => {
      const { isError, text } = await callWith(async () => respond(), APP);
      expect(isError).toBe(true);
      expect(text).toContain(message);
      expect(text).not.toContain("secret");
      expect(logs.join()).toContain("secret");
      expect(logs.join()).not.toContain("token-1");
    },
  );

  test.each([
    ["JSON ではない応答", () => new Response("<html>")],
    ["形の違う応答", () => Response.json({ errors: "x" })],
  ])("%s なら、どう違うかはログにだけ残す", async (_, respond) => {
    const { isError, text } = await callWith(async () => respond(), APP);
    expect(isError).toBe(true);
    expect(text).toContain("読み取れません");
    expect(text).not.toContain("ZodError");
    expect(logs.join()).toMatch(/応答の形が違う.*ZodError/);
  });

  const TWO = { repositories: ["org-a/app", "org-a/lib"] };
  const OPEN = { ...APP, state: "open" };
  const numbers = (...values: number[]) => ({
    pullRequests: [{ repository: "org-a/app", numbers: values }],
  });
  const REPOSITORIES = "リポジトリの数を減らす";
  const FROM = "from を今日に近い日にする";
  const NUMBERS = "番号の数を減らす";
  const SIZE = "includeChangeSize を false にする";

  test.each<[string, object, string[]]>([
    ["複数のリポジトリ", TWO, [REPOSITORIES, FROM, SIZE]],
    ["1 つのリポジトリ", APP, [FROM, SIZE]],
    ["作業中の PR", OPEN, [SIZE]],
    ["件数だけ", { ...APP, summaryOnly: true }, [FROM]],
    ["続き", { ...TWO, after: "org-a/app#1" }, [SIZE]],
    ["複数の番号", numbers(1, 2), [NUMBERS, SIZE]],
    ["1 つの番号", numbers(1), [SIZE]],
    [
      "複数のリポジトリに 1 つずつの番号",
      {
        pullRequests: TWO.repositories.map((repository) => ({
          repository,
          numbers: [1],
        })),
        includeChangeSize: false,
      },
      [NUMBERS],
    ],
    ["もう軽くできない", { ...OPEN, includeChangeSize: false }, []],
  ])(
    "時間内に読み終わらなければ、自分から止めて、その呼び出しで使える方法だけを案内する（%s）",
    async (_, args, ways) => {
      const { isError, text } = await callWith(neverResponds, args, {
        timeoutMs: 10,
      });
      expect(isError).toBe(true);
      const all = [REPOSITORIES, FROM, NUMBERS, SIZE];
      expect(all.filter((way) => text.includes(way))).toEqual(ways);
      expect(text.includes("時間をおいて")).toBe(ways.length === 0);
    },
  );
});

test("一覧を読んだ後に PR が読めなくなったら、理由をログに残してエラーにする", async () => {
  const github = createFakeGitHub({ "org-a/app": { prs: many(1) } });
  const { isError, text } = await callWith(async (input, init) => {
    const res = await github.fetch(input, init);
    return github.requests.at(-1)?.variables.ids
      ? Response.json({ data: { nodes: [null] } })
      : res;
  }, APP);
  expect(isError).toBe(true);
  expect(text).toContain("読み取れません");
  expect(text).not.toContain("expected");
  expect(logs.join()).toContain("nodes");
});

test("リポジトリは 20 個まで受け付ける", async () => {
  const names = Array.from({ length: 21 }, (_, i) => `org-a/r${i}`);
  const { isError, requests } = await find({}, { repositories: names });
  expect(isError).toBe(true);
  expect(requests).toEqual([]);
});

test("除外条件の空文字は、受け付けない", async () => {
  for (const exclude of [{ bots: [""] }, { labels: [""] }]) {
    const { isError, requests } = await find({}, { ...APP, exclude });
    expect(isError).toBe(true);
    expect(requests).toEqual([]);
  }
});

describe("引数の不足と矛盾", () => {
  const numbers = [1];
  const PRS = { pullRequests: [{ repository: "org-a/app", numbers }] };
  test.each([
    [{}, ["どちらか 1 つだけ"]],
    [{ ...APP, ...PRS }, ["どちらか 1 つだけ"]],
    [
      { repositories: ["org-b/x", "org-a/app", "ORG-A/APP"] },
      ["外のリポジトリは読めない: org-b/x", "1 回だけ"],
    ],
    [
      { ...PRS, state: "merged", from: "2026-01-01", summaryOnly: true },
      ["渡せない: state, from, summaryOnly"],
    ],
    [
      {
        ...APP,
        exclude: { pullRequests: [{ repository: "org-a/web", numbers }] },
      },
      ["repositories に無いリポジトリがある: org-a/web"],
    ],
    [
      {
        pullRequests: [
          {
            repository: "org-a/app",
            numbers: Array.from({ length: 301 }, (_, i) => i + 1),
          },
        ],
      },
      ["合わせて 300 件まで"],
    ],
    [{ ...APP, includeBody: true }, ["includeBody は、番号で"]],
    [{ ...APP, state: "open", to: "2026-01-01" }, ["期間（from・to）"]],
    [
      { ...APP, summaryOnly: true, after: "org-a/app#1" },
      ["続き（after）は無い"],
    ],
    [
      { ...APP, from: "2026-01-02", to: "2026-01-01" },
      ["from（2026-01-02）が to（2026-01-01）より後"],
    ],
  ])(
    "%j なら、GitHub に聞かずに、分かったものをまとめて返す",
    async (args, messages) => {
      const { isError, text, requests } = await find({}, args);
      expect(isError).toBe(true);
      for (const message of messages) expect(text).toContain(message);
      expect(text.split("\n- ")).toHaveLength(messages.length + 1);
      expect(requests).toEqual([]);
    },
  );

  test("from と to が同じ日なら、その 1 日を探す", async () => {
    const day = { from: "2026-12-01", to: "2026-12-01" };
    const { data } = await find({ "org-a/app": many(1) }, { ...APP, ...day });
    expect(numbersOf(data.repositories[0])).toEqual([1]);
  });
});
