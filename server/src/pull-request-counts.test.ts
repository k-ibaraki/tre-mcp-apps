import { describe, expect, test } from "vitest";
import {
  createFakeGitHub,
  type FakePullRequest,
  type FakeRepository,
  neverResponds,
} from "../test/fake-github.js";
import { orgId } from "../test/org-id.js";
import type { ReferenceProjectSource } from "./pull-request-types.js";
import { createPullRequestReader } from "./pull-requests.js";

const ORG = { id: orgId(1), name: "org-a" };
const TODAY = "2026-12-31";
const NONE = { bots: [], labels: [], pullRequests: [] };

const source = (
  rest: Partial<ReferenceProjectSource> = {},
): ReferenceProjectSource => ({
  name: "A",
  repositories: ["org-a/app"],
  startedOn: "2026-01-01",
  exclude: NONE,
  weekCount: 8,
  ...rest,
});

let nextNumber = 1;
/** 日本時間の日時にマージされた PR */
const at = (
  mergedAt: string,
  rest: Partial<FakePullRequest> = {},
): FakePullRequest => ({
  number: nextNumber++,
  createdAt: "2025-01-01T00:00:00Z",
  mergedAt: new Date(`${mergedAt}+09:00`).toISOString(),
  ...rest,
});
const times = (count: number, create: (i: number) => FakePullRequest) =>
  Array.from({ length: count }, (_, i) => create(i));

async function countAll(
  repositories: Record<string, FakePullRequest[] | FakeRepository>,
  sources: ReferenceProjectSource[],
) {
  const github = createFakeGitHub(
    Object.fromEntries(
      Object.entries(repositories).map(([name, r], i) => [
        name,
        Array.isArray(r) ? { id: i + 1, prs: r } : r,
      ]),
    ),
  );
  const reader = createPullRequestReader({
    log: () => {},
    fetch: github.fetch,
  });
  const results = await reader.count("token", ORG, sources, TODAY);
  return { results, requests: github.requests };
}

async function count(
  prs: FakePullRequest[],
  rest: Partial<ReferenceProjectSource> = {},
) {
  const { results } = await countAll({ "org-a/app": prs }, [source(rest)]);
  return results[0];
}
const countsOf = ({ weeks }: Awaited<ReturnType<typeof count>>) =>
  weeks.map(({ pullRequestCount }) => pullRequestCount);

describe("週ごとの PR 件数", () => {
  test("進行中の案件は、見積もる日の前日から、日本時間で 7 日ずつ区切る", async () => {
    const result = await count([
      at("2026-12-31T00:00:00"),
      // 1 週目（12/24〜12/30）
      at("2026-12-30T23:59:59"),
      at("2026-12-24T00:00:00"),
      // 2 週目（12/17〜12/23）
      at("2026-12-23T23:59:59"),
      // 8 週目の最初の日と、その前の日
      at("2026-11-05T00:00:00"),
      at("2026-11-04T23:59:59"),
    ]);
    expect(countsOf(result)).toEqual([2, 1, 0, 0, 0, 0, 0, 1]);
    expect(result.weeks.every(({ days }) => days === 7)).toBe(true);
    expect(result.isCut).toBe(false);
  });

  test("26 週を頼まれたら、26 週分を数える", async () => {
    const result = await count([at("2026-07-02T00:00:00")], { weekCount: 26 });
    expect(countsOf(result)).toEqual([...Array(25).fill(0), 1]);
  });

  test("始まりの日より前は含めず、最後の週は残りの日数だけ数える", async () => {
    const result = await count(
      [at("2026-12-21T00:00:00"), at("2026-12-20T23:59:59")],
      { startedOn: "2026-12-21" },
    );
    expect(result.weeks).toEqual([
      { days: 7, pullRequestCount: 0 },
      { days: 3, pullRequestCount: 1 },
    ]);
  });

  test("終わった案件は、最後に終わった日からさかのぼり、いちばん新しい週から 1 件を除く", async () => {
    const result = await count(
      [
        at("2026-10-11T00:00:00"),
        at("2026-10-10T23:59:59"),
        at("2026-10-04T00:00:00"),
        at("2026-10-03T00:00:00"),
      ],
      { endedOn: "2026-10-10", startedOn: "2026-09-27" },
    );
    expect(countsOf(result)).toEqual([1, 1]);
  });

  test("終わった案件でも、いちばん新しい週が 0 件なら、何も除かない", async () => {
    const result = await count([at("2026-10-01T00:00:00")], {
      endedOn: "2026-10-10",
      startedOn: "2026-09-27",
    });
    expect(countsOf(result)).toEqual([0, 1]);
  });

  test("見積もる日に始まった案件は、数える日が無い", async () => {
    const result = await count([at("2026-12-31T00:00:00")], {
      startedOn: TODAY,
    });
    expect(result).toEqual({
      name: "A",
      weeks: [],
      needsMoreWeeks: false,
      isCut: false,
      unreadableRepositories: [],
      repositories: [{ repositoryId: 1, names: ["org-a/app", "org-a/app"] }],
    });
  });

  test("除外条件に当てはまる PR は、件数にも人数にも入れない", async () => {
    const result = await count(
      [
        at("2026-12-30T00:00:00", { author: "a" }),
        at("2026-12-30T00:00:00", { bot: "renovate", mergedBy: "b" }),
        at("2026-12-30T00:00:00", { author: "c", labels: ["Hotfix"] }),
        at("2026-12-30T00:00:00", { author: "d", number: 9_999 }),
      ],
      {
        exclude: {
          bots: ["renovate"],
          labels: ["hotfix"],
          pullRequests: [{ repository: "org-a/app", numbers: [9_999] }],
        },
      },
    );
    expect(countsOf(result)[0]).toBe(1);
    expect(result.people).toBe(1);
  });

  test("案件の複数のリポジトリは合わせて数え、案件どうしは分ける。リポジトリが重なってもよい", async () => {
    const { results } = await countAll(
      {
        "org-a/app": [at("2026-12-30T00:00:00", { author: "a" })],
        "org-a/web": [
          at("2026-12-30T00:00:00", { author: "a" }),
          at("2026-12-30T00:00:00", { author: "b", labels: ["b"] }),
        ],
      },
      [
        source({ repositories: ["org-a/app", "org-a/web"] }),
        source({
          name: "B",
          repositories: ["org-a/web"],
          exclude: { ...NONE, labels: ["b"] },
        }),
      ],
    );
    expect(results.map(({ name, people }) => [name, people])).toEqual([
      ["A", 2],
      ["B", 1],
    ]);
    expect(results.map((r) => countsOf(r)[0])).toEqual([3, 1]);
  });
});

describe("件数が少ないとき", () => {
  const few = times(20, () => at("2026-12-30T00:00:00"));
  test.each<[string, number, Partial<ReferenceProjectSource>, boolean]>([
    ["8 週で 20 件", 0, {}, true],
    ["8 週で 21 件", 1, {}, false],
    ["26 週で 20 件", 0, { weekCount: 26 }, false],
    // 11/5〜12/30 がちょうど 8 週
    ["始まってちょうど 8 週", 0, { startedOn: "2026-11-05" }, true],
    ["始まって 8 週に 1 日足りない", 0, { startedOn: "2026-11-06" }, false],
    // 26 週分を頼んでも 8 週しか無い案件で、選び直しをくり返させない
    [
      "始まってちょうど 8 週で、26 週を頼まれた",
      0,
      { startedOn: "2026-11-05", weekCount: 26 },
      false,
    ],
  ])("%sなら、26 週分を頼むか: %s", async (_, more, rest, expected) => {
    const prs = [...few, ...times(more, () => at("2026-12-01T00:00:00"))];
    expect((await count(prs, rest)).needsMoreWeeks).toBe(expected);
  });
});

describe("人数", () => {
  // 4 週の区切り: 12/3〜12/30、11/5〜12/2
  test("4 週ごとに数え、関わった人の分かる区切りで平均する", async () => {
    const result = await count(
      [
        at("2026-12-30T00:00:00", { author: "a" }),
        at("2026-12-03T00:00:00", { author: "b" }),
        at("2026-12-03T00:00:00", { author: "a" }),
        at("2026-12-02T23:59:59", { author: "c" }),
      ],
      { weekCount: 26 },
    );
    expect(result.people).toBe(1.5);
  });

  test("4 週に満たない端の PR は、人数には使わない", async () => {
    const result = await count(
      [
        at("2026-12-30T00:00:00", { author: "a" }),
        at("2026-12-02T00:00:00", { author: "b" }),
        at("2026-12-02T00:00:00", { author: "c" }),
      ],
      { startedOn: "2026-11-06" },
    );
    expect(result.people).toBe(1);
    expect(countsOf(result)[4]).toBe(2);
  });

  test("全体が 4 週に満たなければ、全体で 1 回数える", async () => {
    const result = await count(
      [
        at("2026-12-30T00:00:00", { author: "a" }),
        at("2026-12-04T00:00:00", { author: "b" }),
      ],
      { startedOn: "2026-12-04" },
    );
    expect(result.people).toBe(2);
  });

  test("bot の PR は、マージした人を数える。マージした人が bot か分からないときと、消えた人は数えない", async () => {
    const result = await count([
      at("2026-12-30T00:00:00", { author: "a", mergedBy: "x" }),
      at("2026-12-30T00:00:00", { bot: "agent", mergedBy: "b" }),
      at("2026-12-30T00:00:00", { bot: "agent", mergedByBot: "merger" }),
      at("2026-12-30T00:00:00", { bot: "agent" }),
      at("2026-12-30T00:00:00", { bot: null, mergedBy: "c" }),
    ]);
    expect(result.people).toBe(2);
    expect(countsOf(result)[0]).toBe(5);
  });

  test("関わった人の分からない区切りは、0 人とみなさず、平均に入れない", async () => {
    const result = await count([
      at("2026-12-30T00:00:00", { author: "a" }),
      at("2026-12-30T00:00:00", { author: "b" }),
      at("2026-12-01T00:00:00", { bot: "agent" }),
    ]);
    expect(result.people).toBe(2);
  });

  test("数えられる人が 1 人もいないか、PR が無ければ、人数は返さない", async () => {
    const bots = await count([at("2026-12-30T00:00:00", { bot: "agent" })]);
    expect(bots).not.toHaveProperty("people");
    expect(await count([])).not.toHaveProperty("people");
  });
});

describe("読む件数の上限", () => {
  /** 1 分に 1 件ずつ、日付の新しいほうから並べる */
  const busy = (count: number, first: string) =>
    times(count, (i) => {
      const time = Date.parse(`${first}+09:00`) - i * 60_000;
      return at(new Date(time + 9 * 3_600_000).toISOString().slice(0, 19));
    });

  test("全件を読めた週だけを使い、途中までだったことを示す。件数が少なくても、週を増やすようには頼まない", async () => {
    const prs = [
      at("2026-12-30T00:00:00", { author: "a" }),
      // 2 週目の途中で上限に達する
      ...busy(2_500, "2026-12-20T00:00:00"),
    ];
    const result = await count(prs);
    expect(result).toEqual({
      name: "A",
      weeks: [{ days: 7, pullRequestCount: 1 }],
      people: 1,
      needsMoreWeeks: false,
      isCut: true,
      unreadableRepositories: [],
      repositories: [{ repositoryId: 1, names: ["org-a/app", "org-a/app"] }],
    });
  });

  test("最後まで読めた日時が週の始まりとちょうど同じなら、その週は使わない", async () => {
    // 同じ日時の PR が、まだ残っているかもしれない
    const prs = [
      ...busy(1_999, "2026-12-30T12:00:00"),
      at("2026-12-24T00:00:00"),
      at("2026-12-24T00:00:00"),
    ];
    await expect(count(prs)).rejects.toThrow("1 週分も数えきれなかった");
  });

  test("上限は案件の数で等分し、案件の中ではリポジトリの数で等分する", async () => {
    // 後から更新されたので、期間より前のものでも読むことになる
    const many = busy(1_100, "2026-10-01T00:00:00").map((pr) => ({
      ...pr,
      updatedAt: "2026-12-31T00:00:00Z",
    }));
    const github = createFakeGitHub({
      "org-a/app": { id: 1, prs: many },
      "org-a/web": { id: 2, prs: many },
      "org-a/api": { id: 3, prs: [] },
    });
    const reader = createPullRequestReader({
      log: () => {},
      fetch: github.fetch,
    });
    const sources = [
      source({ name: "B", repositories: ["org-a/app"] }),
      source({ repositories: ["org-a/web", "org-a/api"] }),
    ];
    await expect(reader.count("token", ORG, sources, TODAY)).rejects.toThrow(
      new Error(
        "PR が多く、1 週分も数えきれなかった案件があります: B, A。読む件数はリポジトリの数で等分するので、数える期間に案件の PR が無いリポジトリがあれば、外してください（数えるものだけを、startRateSource の repositories に書く）: A。元にする案件を減らしてください。",
      ),
    );
    const pages = Object.groupBy(
      github.requests,
      ({ variables }) => variables.name as string,
    );
    expect(pages.app).toHaveLength(10);
    expect(pages.web).toHaveLength(5);
    expect(pages.api).toHaveLength(1);
  });

  test("案件が 1 つなら、減らすようには案内しない", async () => {
    await expect(count(busy(2_500, "2026-12-30T12:00:00"))).rejects.toThrow(
      new Error(
        "PR が多く、1 週分も数えきれなかった案件があります: A。このツールでは、この案件の着手のペースを数えられません。",
      ),
    );
  });

  test("案件が 1 つでも、リポジトリが複数なら、PR の無いリポジトリを外すよう案内する", async () => {
    await expect(
      countAll(
        { "org-a/app": busy(2_500, "2026-12-30T12:00:00"), "org-a/web": [] },
        [source({ repositories: ["org-a/app", "org-a/web"] })],
      ),
    ).rejects.toThrow(
      /無いリポジトリがあれば、外してください（.*）: A。外せるリポジトリが無ければ、このツールでは、この案件の着手のペースを数えられません。$/,
    );
  });

  test("数えきれない案件がどれも複数のリポジトリを持つなら、まずリポジトリを外し、外せなければ案件を減らすよう案内する", async () => {
    await expect(
      countAll(
        { "org-a/app": busy(2_500, "2026-12-30T12:00:00"), "org-a/web": [] },
        [
          source({ repositories: ["org-a/app", "org-a/web"] }),
          source({ name: "B", repositories: ["org-a/web"] }),
        ],
      ),
    ).rejects.toThrow(
      /外してください（.*）: A。外せるリポジトリが無ければ、元にする案件を減らしてください。$/,
    );
  });

  test("終わった後にマージされた PR が多くて数えきれなければ、それが理由だと伝える", async () => {
    await expect(
      count(
        [
          ...busy(2_500, "2026-12-30T12:00:00"),
          at("2026-10-10T00:00:00", { author: "a" }),
        ],
        { endedOn: "2026-10-10" },
      ),
    ).rejects.toThrow(
      "終わった後に同じリポジトリでマージされた PR も読むので、その件数が多いと、案件の PR が少なくても数えきれません: A。",
    );
  });

  test("案件は 20 件まで数え、21 件なら、読む前に止まる", async () => {
    const sources = (size: number) =>
      Array.from({ length: size }, (_, i) => source({ name: `p${i}` }));
    const { results } = await countAll({ "org-a/app": [] }, sources(20));
    expect(results).toHaveLength(20);
    await expect(countAll({ "org-a/app": [] }, sources(21))).rejects.toThrow(
      "元にする案件は、1 回に 20 件までです（渡されたのは 21 件）",
    );
  });

  test("リポジトリが多すぎて 1 回も読めない案件があれば、0 件とせずに止まる", async () => {
    const names = times(11, () => at(`${TODAY}T00:00:00`)).map(
      ({ number }) => `org-a/r${number}`,
    );
    await expect(
      countAll({}, [source({ name: "B" }), source({ repositories: names })]),
    ).rejects.toThrow(
      /10 個までです: A。数える期間に案件の PR が無いリポジトリがあれば、外してください（.*）。外せるリポジトリが無ければ、元にする案件を減らしてください。$/,
    );
    // 案件が 1 つなら、減らせる案件は無い
    const more = Array.from({ length: 21 }, (_, i) => `org-a/r${i}`);
    await expect(
      countAll({}, [source({ repositories: more })]),
    ).rejects.toThrow(
      /20 個までです: A。数える期間に案件の PR が無いリポジトリがあれば、外してください（.*）。外せるリポジトリが無ければ、このツールでは、この案件の着手のペースを数えられません。$/,
    );
  });
});

describe("使えない値", () => {
  test.each<[string, Partial<ReferenceProjectSource>, string]>([
    ["リポジトリが無い", { repositories: [] }, "リポジトリの無い案件"],
    ["ありえない月", { startedOn: "2025-13-01" }, "日付（2026-12-01 の形）"],
    ["ありえない日", { startedOn: "2026-02-30" }, "日付（2026-12-01 の形）"],
    ["日付でない終わり", { endedOn: "2026-12" }, "日付（2026-12-01 の形）"],
  ])("%sなら、0 件とはみなさずに止まる", async (_, rest, message) => {
    await expect(
      countAll({ "org-a/app": [] }, [source(), source({ name: "B", ...rest })]),
    ).rejects.toThrow(new RegExp(`${message}.*: B$`));
  });
});

describe("名前を変えたリポジトリの、番号での除外", () => {
  const excluding = (repository: string) => ({
    ...NONE,
    pullRequests: [{ repository, numbers: [9_999] }],
  });
  const countRenamed = (excluded: string) =>
    countAll(
      {
        "org-a/old": {
          renamedTo: "org-a/app",
          prs: [
            at("2026-12-30T00:00:00"),
            at("2026-12-30T00:00:00", { number: 9_999 }),
          ],
        },
      },
      [source({ repositories: ["org-a/old"], exclude: excluding(excluded) })],
    );

  test.each(["org-a/old", "org-a/app", "ORG-A/App"])(
    "前の名前で数えるとき、%s の番号で除ける",
    async (excluded) => {
      const { results } = await countRenamed(excluded);
      expect(countsOf(results[0])[0]).toBe(1);
    },
  );

  test("数えるリポジトリに無い名前なら、黙って無視せずに止まる", async () => {
    await expect(countRenamed("org-a/web")).rejects.toThrow(
      "A の除外条件に、数えるリポジトリに無いものがあります: org-a/web",
    );
  });
});

describe("日付が前後しているとき", () => {
  test.each<[string, Partial<ReferenceProjectSource>]>([
    ["始まりの日が今日より後", { startedOn: "2027-01-01" }],
    [
      "始まりの日が、最後に終わった日より後",
      { startedOn: "2026-10-11", endedOn: "2026-10-10" },
    ],
    ["最後に終わった日が今日より後", { endedOn: "2027-01-01" }],
  ])("%sなら、数える日が無いとはみなさずに止まる", async (_, rest) => {
    await expect(
      countAll({ "org-a/app": [] }, [source(), source({ name: "B", ...rest })]),
    ).rejects.toThrow("順になっていない案件があります: B");
  });

  test("今日終わった案件は、今日の分まで数える", async () => {
    const result = await count(
      [at("2026-12-31T10:00:00"), at("2026-12-31T11:00:00")],
      { startedOn: TODAY, endedOn: TODAY },
    );
    expect(result.weeks).toEqual([{ days: 1, pullRequestCount: 1 }]);
  });
});

describe("読めないとき", () => {
  test("読めないリポジトリを除いて数え、案件ごとに名前を返す", async () => {
    const prs = times(21, () => at("2026-12-30T00:00:00", { author: "a" }));
    const { results } = await countAll(
      {
        "org-a/app": prs,
        "org-a/moved": { id: 9, orgId: 2, prs: [at("2026-12-30T00:00:00")] },
      },
      [
        source({ repositories: ["org-a/app", "org-a/gone", "org-a/moved"] }),
        source({ name: "B" }),
      ],
    );
    expect(results[0]?.weeks[0]?.pullRequestCount).toBe(21);
    expect(results[0]?.people).toBe(1);
    expect(results[0]?.repositories).toHaveLength(1);
    expect(results.map((r) => r.unreadableRepositories)).toEqual([
      ["org-a/gone", "org-a/moved"],
      [],
    ]);
  });

  test("読めるリポジトリの PR が 0 件なら、0 件だったとはせず、件数の情報が無いものとして返す", async () => {
    const mayBe = (repositories: string[], rest = {}) =>
      source({ name: repositories.join(), repositories, ...rest });
    const { results } = await countAll(
      { "org-a/app": [], "org-a/one": [at("2026-12-30T00:00:00")] },
      [
        mayBe(["org-a/app"]),
        mayBe(["org-a/app", "org-a/gone"]),
        // 最後の日の 1 件を除くと、0 件になる
        mayBe(["org-a/one", "org-a/gone"], { endedOn: "2026-12-30" }),
        mayBe(["org-a/gone"]),
      ],
    );
    expect(results.map(({ weeks }) => weeks.length)).toEqual([8, 0, 0, 0]);
    // 1 つも読めなければ、26 週に増やしても数えられない
    expect(results.map((r) => r.needsMoreWeeks)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  test("番号で除くリポジトリが読めないだけなら、知らない名前とはみなさない", async () => {
    const { results } = await countAll({ "org-a/app": [] }, [
      source({
        repositories: ["org-a/app", "org-a/gone"],
        exclude: {
          ...NONE,
          pullRequests: [{ repository: "org-a/gone", numbers: [1] }],
        },
      }),
    ]);
    expect(results[0]?.unreadableRepositories).toEqual(["org-a/gone"]);
  });

  test("1 つの案件に、前の名前と今の名前で渡されたら、二重に数えずに止まる", async () => {
    await expect(
      countAll(
        {
          "org-a/app": [],
          "org-a/old": { renamedTo: "org-a/app", prs: [] },
        },
        [source({ repositories: ["org-a/app", "org-a/old"] })],
      ),
    ).rejects.toThrow("同じリポジトリです: org-a/app");
  });

  test.each([
    [1, "時間をおいて"],
    [2, "減らし方: 元にする案件を減らす"],
  ])("時間切れのとき、案件が %d つなら、%sと案内する", async (size, way) => {
    const reader = createPullRequestReader({
      log: () => {},
      fetch: neverResponds,
      timeoutMs: 1,
    });
    const sources = times(size, () => at(`${TODAY}T00:00:00`)).map((_, i) =>
      source({ name: `p${i}` }),
    );
    await expect(reader.count("token", ORG, sources, TODAY)).rejects.toThrow(
      way,
    );
  });
});

test("マージした人は、一覧が遅くなるので、件数と人数を数えるときだけ読む", async () => {
  const prs = [at("2026-12-30T00:00:00", { bot: "agent", mergedBy: "a" })];
  const github = createFakeGitHub({ "org-a/app": { id: 1, prs } });
  const reader = createPullRequestReader({
    log: () => {},
    fetch: github.fetch,
  });
  const reads = () =>
    github.requests
      .splice(0)
      .flatMap(({ variables }) => variables.withMergedBy ?? []);

  await reader.search("token", ORG, {
    repositories: ["org-a/app"],
    merged: { from: new Date("2026-12-01"), until: new Date("2026-12-31") },
    changeSize: false,
    summaryOnly: true,
  });
  expect(new Set(reads())).toEqual(new Set([false]));
  await reader.count("token", ORG, [source()], TODAY);
  expect(reads()).toEqual([true]);
});
