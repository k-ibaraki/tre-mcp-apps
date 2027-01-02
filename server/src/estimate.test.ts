import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  createFakeGitHub,
  type FakePullRequest,
  type FakeRepository,
} from "../test/fake-github.js";
import { useLocalTable } from "../test/local-table.js";
import { orgId } from "../test/org-id.js";
import { pullRequest } from "../test/record-app.js";
import { createToolApp } from "../test/tool-app.js";
import {
  type DurationEstimateInput,
  estimateDuration,
} from "./duration-estimate.js";
import { DAY_MS } from "./jst-date.js";
import { createRecordStore, type GitHubRecord } from "./records.js";

const logs: string[] = [];
let records: ReturnType<typeof createRecordStore>;

beforeEach(async () => {
  logs.length = 0;
  records = createRecordStore(await useLocalTable());
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T03:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

const iso = (time: number) => new Date(time).toISOString();
const numbers = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => from + i);

/** 番号が 1 増えるごとに 2 日前にマージされた PR。24 件で、直近の 8 週に収まる */
const mergedAt = (number: number) =>
  Date.parse("2026-12-30T12:00:00+09:00") - (number - 1) * 2 * DAY_MS;
/** 着手からマージまで。番号ごとに 1〜5 日 */
const daysOf = (number: number) => (number % 5) + 1;
const merged = (number: number, rest: Partial<FakePullRequest> = {}) => ({
  number,
  createdAt: "2026-01-01T00:00:00Z",
  mergedAt: iso(mergedAt(number)),
  author: number % 2 === 0 ? "a" : "b",
  ...rest,
});
const saved = (number: number, rest: Partial<GitHubRecord> = {}) =>
  pullRequest(number, {
    startedAt: iso(mergedAt(number) - daysOf(number) * DAY_MS),
    endedAt: iso(mergedAt(number)),
    ...rest,
  });
const inLib = (number: number) => ({
  repositoryId: 8,
  url: `https://github.com/org-a/lib/pull/${number}`,
});

const unit = (
  numbers: number[],
  {
    repository = "org-a/app",
    sizeClass = "中",
    workType = "planned",
  }: { repository?: string; sizeClass?: string; workType?: string } = {},
) => ({ pullRequests: [{ repository, numbers }], sizeClass, workType });
const SOURCE = {
  startedOn: "2026-01-01",
  exclude: {},
  weekCount: 8,
  remainingWorkTypes: ["planned"],
};
const project = (rest: object = {}) => ({
  name: "案件 A",
  repositories: ["org-a/app"],
  workUnits: [unit([1, 2]), unit([3]), unit([4], { sizeClass: "小" })],
  startRateSource: SOURCE,
  ...rest,
});
const ARGS = {
  name: "次の機能",
  targets: [
    { name: "ログイン", sizeClass: "中" },
    { name: "一覧", sizeClass: "小" },
  ],
  sizeClasses: ["小", "中", "大"],
  ongoingProject: "案件 A",
  projects: [project()],
};
const NEW = { ...ARGS, ongoingProject: null, teamSize: 2 };
const APP = { "org-a/app": { prs: numbers(24).map((n) => merged(n)) } };

async function estimate(
  args: object,
  repositories: Record<string, FakeRepository> = APP,
  options: { scopes?: string[] } = {},
) {
  const github = createFakeGitHub(repositories);
  const app = createToolApp({ records, logs, fetch: github.fetch, ...options });
  const result = await app.call("estimate", args);
  return { ...result, requests: github.requests };
}
const save = (...all: GitHubRecord[]) => records.save(orgId(1), 43, all);

/** 同じ条件を計算に直接渡したときの、50% と 85% の値 */
function expected(input: Omit<DurationEstimateInput, "seed">) {
  const { p50, p85 } = estimateDuration({ ...input, seed: 1 });
  return {
    p50Days: Math.round(p50 * 10) / 10,
    p85Days: Math.round(p85 * 10) / 10,
  };
}
/** 8 週の件数。2 日に 1 件なので、新しい週から 4 件と 3 件をくり返す。24 件で終わる */
const WEEKS = [4, 3, 4, 3, 4, 3, 3, 0].map((pullRequestCount) => ({
  days: 7,
  pullRequestCount,
}));

describe("計算に渡すもの", () => {
  test("継続案件では、作業単位の日数・1 単位あたりの PR の数・数えた件数と人数から見積もる", async () => {
    await save(...numbers(12).map((n) => saved(n)));
    const { isError, text, data } = await estimate({
      ...ARGS,
      projects: [
        project({
          workUnits: [
            unit([1, 2]),
            unit([4], { sizeClass: "小" }),
            unit([5, 6, 7], { workType: "scheduledPr" }),
            unit([8, 9, 10, 11], { sizeClass: "大", workType: "other" }),
          ],
        }),
      ],
    });

    expect(text).toContain("見積り「次の機能」: 対象 2 件");
    expect(isError).toBe(false);
    // 2 は 2 日前に終わり、3 日かかった。1 は 2 日かかった。合わせて 5 日になる
    const between = (first: number, last: number) =>
      (mergedAt(last) - mergedAt(first)) / DAY_MS + daysOf(first);
    const common = { project: "案件 A", isScheduledPr: false };
    const ended = (number: number) => ({ endedAt: iso(mergedAt(number)) });
    expect(between(2, 1)).toBe(5);
    expect(data).toEqual({
      ...expected({
        targets: [1, 0],
        sizeClassCount: 3,
        units: [
          { ...common, sizeClass: 1, durationDays: 5, ...ended(1) },
          { ...common, sizeClass: 0, durationDays: daysOf(4), ...ended(4) },
          {
            ...common,
            sizeClass: 1,
            isScheduledPr: true,
            durationDays: between(7, 5),
            ...ended(5),
          },
          {
            ...common,
            sizeClass: 2,
            durationDays: Math.max(...[8, 9, 10, 11].map((n) => between(n, 8))),
            ...ended(8),
          },
        ],
        // 計画した作業の作業単位だけを使う
        referenceProjects: [
          {
            name: "案件 A",
            weeks: WEEKS,
            people: 2,
            pullRequestsPerWorkUnit: [2, 1],
          },
        ],
        teamSize: 2,
        project: "案件 A",
        risks: [],
      }),
      teamSize: 2,
      workUnitsBySizeClass: [
        { sizeClass: "小", count: 1 },
        { sizeClass: "中", count: 2 },
        { sizeClass: "大", count: 1 },
      ],
      startRateSources: [
        {
          name: "案件 A",
          countedDays: 56,
          pullRequestCount: 24,
          people: 2,
        },
      ],
    });
    expect(text).toContain(
      `50% の確率で ${data.p50Days} 日以内、85% の確率で ${data.p85Days} 日以内`,
    );
    expect(text).toContain("案件 A の人数と同じとみなした");
  });

  test("新規案件では、渡した人数・リスク・除外条件と、着手のペースの元にする案件だけを使う", async () => {
    await save(
      saved(1),
      saved(2, { labels: ["急ぎ"] }),
      saved(3, { bot: "Renovate" }),
      saved(4),
      saved(5),
      saved(1, { ...inLib(1), project: "案件 L" }),
    );
    const { text, data } = await estimate(
      {
        ...NEW,
        risks: [
          {
            name: "判断待ち",
            probability: 0.3,
            days: { min: 1, mostLikely: 2, max: 9 },
          },
        ],
        projects: [
          project({
            workUnits: [unit([1, 2]), unit([3]), unit([4, 5])],
            startRateSource: {
              ...SOURCE,
              endedOn: "2026-12-30",
              exclude: {
                labels: ["急ぎ"],
                bots: ["renovate"],
                pullRequests: [{ repository: "org-a/app", numbers: [5] }],
              },
              people: 4,
            },
          }),
          {
            name: "案件 L",
            repositories: ["org-a/lib"],
            workUnits: [unit([1], { repository: "org-a/lib" })],
          },
        ],
      },
      {
        "org-a/app": {
          prs: numbers(25).map((n) =>
            merged(n, n === 2 ? { labels: ["急ぎ"] } : {}),
          ),
        },
      },
    );

    const common = { sizeClass: 1, isScheduledPr: false };
    const ended = (number: number) => ({
      durationDays: daysOf(number),
      endedAt: iso(mergedAt(number)),
    });
    expect(data).toEqual({
      ...expected({
        targets: [1, 0],
        sizeClassCount: 3,
        units: [
          // 除いた PR も、作業にかかった日数には入れる
          {
            ...common,
            project: "案件 A",
            durationDays: 5,
            endedAt: iso(mergedAt(1)),
          },
          { ...common, project: "案件 A", ...ended(3) },
          {
            ...common,
            project: "案件 A",
            durationDays: 5,
            endedAt: iso(mergedAt(4)),
          },
          { ...common, project: "案件 L", ...ended(1) },
        ],
        referenceProjects: [
          {
            name: "案件 A",
            // 2 と 5 を除き、最後に終わった 1 件も数えない
            weeks: [2, 2, 4, 3, 4, 3, 4, 0].map((pullRequestCount) => ({
              days: 7,
              pullRequestCount,
            })),
            people: 4,
            // 週ごとの件数と同じものを除く。1 つも残らない作業単位は使わない
            pullRequestsPerWorkUnit: [1, 1],
          },
        ],
        teamSize: 2,
        risks: [{ probability: 0.3, days: [1, 2, 9] }],
      }),
      teamSize: 2,
      workUnitsBySizeClass: [
        { sizeClass: "小", count: 0 },
        { sizeClass: "中", count: 4 },
        { sizeClass: "大", count: 0 },
      ],
      startRateSources: [
        { name: "案件 A", countedDays: 56, pullRequestCount: 22, people: 4 },
      ],
    });
    expect(text).toContain("計算に使った今回の人数: 2 人。");
    expect(text).toContain(
      "リスク「判断待ち」（起きる確率 30%、延びる日数 1〜9 日、最もありそうなのは 2 日）",
    );
  });

  test("継続案件でも、今回の人数を渡せば、それを使う。案件が複数でも、継続案件の値から見積もる", async () => {
    await save(saved(1), saved(1, inLib(1)));
    const { data } = await estimate(
      {
        ...ARGS,
        teamSize: 0.5,
        projects: [
          project({
            name: "案件 L",
            repositories: ["org-a/lib"],
            workUnits: [unit([1], { repository: "org-a/lib" })],
            startRateSource: { ...SOURCE, people: 5 },
          }),
          project({ workUnits: [unit([1])] }),
        ],
      },
      { ...APP, "org-a/lib": { ...APP["org-a/app"], id: 8 } },
    );

    const common = { sizeClass: 1, isScheduledPr: false };
    const ended = { durationDays: daysOf(1), endedAt: iso(mergedAt(1)) };
    const pace = { weeks: WEEKS, pullRequestsPerWorkUnit: [1] };
    expect(data).toMatchObject({
      ...expected({
        targets: [1, 0],
        sizeClassCount: 3,
        units: [
          { ...common, project: "案件 L", ...ended },
          { ...common, project: "案件 A", ...ended },
        ],
        referenceProjects: [
          { ...pace, name: "案件 L", people: 5 },
          { ...pace, name: "案件 A", people: 2 },
        ],
        teamSize: 0.5,
        project: "案件 A",
        risks: [],
      }),
      teamSize: 0.5,
    });
  });

  test("継続案件で人数を省くと、その案件の人数とみなす。ほかの案件の人数は使わない", async () => {
    await save(saved(1), saved(1, inLib(1)));
    const { data } = await estimate(
      {
        ...ARGS,
        projects: [
          project({
            name: "案件 L",
            repositories: ["org-a/lib"],
            workUnits: [unit([1], { repository: "org-a/lib" })],
            startRateSource: { ...SOURCE, people: 5 },
          }),
          project({ workUnits: [unit([1])] }),
        ],
      },
      { ...APP, "org-a/lib": { ...APP["org-a/app"], id: 8 } },
    );
    expect(data.teamSize).toBe(2);
  });

  test("日時の分からない PR は、作業単位の日数には使わず、PR の数には入れる", async () => {
    await save(
      saved(1),
      saved(2, { startedAt: undefined }),
      saved(3, { endedAt: undefined }),
    );
    const { data } = await estimate({
      ...ARGS,
      projects: [project({ workUnits: [unit([1, 2]), unit([3])] })],
    });

    expect(data).toMatchObject({
      ...expected({
        targets: [1, 0],
        sizeClassCount: 3,
        units: [
          {
            project: "案件 A",
            sizeClass: 1,
            isScheduledPr: false,
            durationDays: daysOf(1),
            endedAt: iso(mergedAt(1)),
          },
        ],
        referenceProjects: [
          {
            name: "案件 A",
            weeks: WEEKS,
            people: 2,
            pullRequestsPerWorkUnit: [2, 1],
          },
        ],
        teamSize: 2,
        project: "案件 A",
        risks: [],
      }),
    });
  });

  describe("保存した後に名前が変わったリポジトリ", () => {
    const old = { url: "https://github.com/org-a/old/pull/2" };
    const RENAMED = {
      ...APP,
      "org-a/old": { ...APP["org-a/app"], renamedTo: "org-a/app" },
    };

    test("前の名前で保存した PR も、同じ案件のものとして使う", async () => {
      await save(saved(1), saved(2, old));
      const { isError } = await estimate({
        ...ARGS,
        projects: [
          project({
            workUnits: [unit([1]), unit([2], { repository: "org-a/old" })],
          }),
        ],
      });
      expect(isError).toBe(false);
    });

    test("前の名前でしか保存していなければ、保存したときの名前で渡すよう返し、そのとおりにすると見積もれる", async () => {
      await save(saved(2, old));
      const withName = (...repositories: string[]) =>
        estimate(
          {
            ...ARGS,
            projects: [
              project({
                repositories,
                workUnits: [unit([2], { repository: "org-a/old" })],
              }),
            ],
          },
          RENAMED,
        );

      expect((await withName("org-a/app")).text).toContain(
        "保存したときの名前（list_records が返した名前）だけを渡す",
      );
      expect((await withName("org-a/old")).isError).toBe(false);
      // 両方を渡したときも、今の名前ではなく、保存したときの名前を案内する
      const both = await withName("org-a/old", "org-a/app");
      expect(both.isError).toBe(true);
      expect(both.text).toContain(
        "保存したときの名前（list_records が返した名前）のどれか 1 つだけを渡してください",
      );
    });

    const both = [saved(1), saved(2, old)];
    test.each([
      ["org-a/app", "org-a/old", "両方", both, "org-a/app"],
      ["org-a/old", "org-a/app", "両方", both, "org-a/app"],
      ["org-a/old", "org-a/app", "前の名前", [saved(1, old)], "org-a/old"],
    ])(
      "前の名前と今の名前の片方（%s）だけを数えるよう渡しても、もう片方（%s）を、数えなかったリポジトリとして注意に出さない（保存したときの名前: %s）",
      async (counted, other, _, all, repository) => {
        await save(...all, saved(3, inLib(3)));
        const { isError, text } = await estimate(
          {
            ...ARGS,
            projects: [
              project({
                repositories: [counted, other, "org-a/lib"],
                workUnits: [unit([1], { repository })],
                startRateSource: { ...SOURCE, repositories: [counted] },
              }),
            ],
          },
          RENAMED,
        );
        expect(isError).toBe(false);
        expect(text).toContain("数えなかったリポジトリがある: org-a/lib（");
      },
    );

    test("除外する番号を今の名前で書いても、前の名前で保存した PR を除く", async () => {
      await save(saved(2, old));
      const { isError, text } = await estimate(
        {
          ...ARGS,
          projects: [
            project({
              repositories: ["org-a/old"],
              workUnits: [unit([2], { repository: "org-a/old" })],
              startRateSource: {
                ...SOURCE,
                exclude: {
                  pullRequests: [{ repository: "org-a/app", numbers: [2] }],
                },
              },
            }),
          ],
        },
        RENAMED,
      );
      expect(isError).toBe(true);
      expect(text).toContain("すべて除外条件に当てはまる");
    });
  });

  describe("件数を数えるリポジトリを絞ったとき", () => {
    const narrowed = (...workUnits: object[]) =>
      estimate(
        {
          ...ARGS,
          projects: [
            project({
              repositories: ["org-a/app", "org-a/lib"],
              workUnits,
              startRateSource: { ...SOURCE, repositories: ["Org-A/App"] },
            }),
          ],
        },
        { "Org-A/App": APP["org-a/app"] },
      );
    const inBoth = {
      pullRequests: [
        { repository: "org-a/app", numbers: [1] },
        { repository: "org-a/lib", numbers: [2] },
      ],
      sizeClass: "中",
      workType: "planned",
    };

    test("数えないリポジトリの PR は、作業単位の日数にだけ使い、PR の数には入れない", async () => {
      await save(saved(1), saved(2, inLib(2)), saved(3, inLib(3)));
      const { text, data, requests } = await narrowed(
        inBoth,
        unit([3], { repository: "org-a/lib" }),
      );

      const common = { project: "案件 A", sizeClass: 1, isScheduledPr: false };
      expect(data).toMatchObject(
        expected({
          targets: [1, 0],
          sizeClassCount: 3,
          units: [
            { ...common, durationDays: 5, endedAt: iso(mergedAt(1)) },
            {
              ...common,
              durationDays: daysOf(3),
              endedAt: iso(mergedAt(3)),
            },
          ],
          referenceProjects: [
            {
              name: "案件 A",
              weeks: WEEKS,
              people: 2,
              pullRequestsPerWorkUnit: [1],
            },
          ],
          teamSize: 2,
          project: "案件 A",
          risks: [],
        }),
      );
      expect(JSON.stringify(requests)).not.toContain("lib");
      expect(text).toContain(
        "- PR の件数を数えなかったリポジトリがある: org-a/lib（案件 A）。数える期間に案件の PR があったなら、日数がずれていることがある。",
      );
    });

    test("案件のすべてのリポジトリを渡したら、大文字小文字が違っても、数えなかったリポジトリがあるとは言わない", async () => {
      await save(saved(1));
      const { isError, text } = await estimate(
        {
          ...ARGS,
          projects: [
            project({
              repositories: ["org-a/app", "org-a/web"],
              workUnits: [unit([1])],
              startRateSource: {
                ...SOURCE,
                repositories: ["org-a/app", "Org-A/Web"],
              },
            }),
          ],
        },
        { ...APP, "Org-A/Web": { prs: [] } },
      );
      expect(isError).toBe(false);
      expect(text).not.toContain("数えなかったリポジトリ");
    });

    test("数えるリポジトリの PR を含む作業単位が無ければ、除外条件のせいにせず、そのことを返す", async () => {
      await save(saved(3, inLib(3)));
      const { isError, text } = await narrowed(
        unit([3], { repository: "org-a/lib" }),
      );

      expect(isError).toBe(true);
      expect(text).toContain(
        "数えるリポジトリ（startRateSource の repositories）の PR が 1 件も無い",
      );
      expect(text).not.toContain("すべて除外条件に当てはまる");
    });
  });
});

describe("引数の不足と矛盾", () => {
  async function refused(args: object) {
    const { isError, text, requests } = await estimate(args);
    expect(isError).toBe(true);
    // 直してもらうので、GitHub には問い合わせない
    expect(requests).toEqual([]);
    return text;
  }

  test("見つけたものを、まとめて返す", async () => {
    await save(saved(1), saved(2), saved(1, inLib(1)));
    const text = await refused({
      ...ARGS,
      sizeClasses: ["小", "中", "中"],
      targets: [{ name: "一覧", sizeClass: "特大" }],
      ongoingProject: "案件 B",
      risks: [
        {
          name: "判断待ち",
          probability: 1,
          days: { min: 3, mostLikely: 2, max: 4 },
        },
        {
          name: "審査",
          probability: 1,
          days: { min: 1, mostLikely: 5, max: 4 },
        },
      ],
      projects: [
        project({
          repositories: ["org-a/app", "Org-A/App"],
          workUnits: [
            unit([1, 9]),
            unit([1]),
            unit([1], { repository: "org-a/lib" }),
          ],
          startRateSource: {
            ...SOURCE,
            repositories: ["org-a/app", "org-a/web"],
            startedOn: "2026-12-02",
            endedOn: "2026-12-01",
          },
        }),
        project({
          repositories: ["org-b/app"],
          workUnits: [],
          startRateSource: {
            ...SOURCE,
            endedOn: "2027-01-01",
            exclude: {
              pullRequests: [{ repository: "org-c/app", numbers: [1] }],
            },
          },
        }),
      ],
    });
    const [head, ...problems] = text.split("\n- ");

    expect(head).toBe("引数を直してください:");
    expect(problems).toEqual([
      "projects に、同じ名前の案件がある",
      "sizeClasses に、同じ区分がある",
      "案件 A に、同じリポジトリが 2 回以上書かれている",
      "案件 A の startRateSource の repositories に、案件の repositories に無いものがある: org-a/web",
      "sizeClasses に無い大きさの区分がある: 特大",
      "org-a の外のリポジトリは読めない: org-b/app, org-c/app",
      "案件 A の日付が、始まりの日・最後に終わった日・今日（2026-12-31）の順になっていない",
      "案件 A の日付が、始まりの日・最後に終わった日・今日（2026-12-31）の順になっていない",
      "projects に、継続案件の 案件 B が無い",
      "リスク「判断待ち」の日数が、min・mostLikely・max の小さい順になっていない",
      "リスク「審査」の日数が、min・mostLikely・max の小さい順になっていない",
      expect.stringMatching(/^保存済みの実績に無い PR がある.*: org-a\/app#9$/),
      expect.stringMatching(
        /^案件の repositories に無いリポジトリの PR が入っている.*: org-a\/lib#1「PR 1」（案件 A）$/,
      ),
      "2 つ以上の作業単位に入っている PR がある: org-a/app#1「PR 1」",
    ]);
  });

  test("新規案件で人数が無いとき、継続案件に着手のペースの元が無いとき、数えるリポジトリが重なるときも返す", async () => {
    await save(...numbers(4).map((n) => saved(n)));

    expect(await refused({ ...NEW, teamSize: undefined })).toContain(
      "今回の人数（teamSize）が無い",
    );
    expect(
      await refused({
        ...ARGS,
        projects: [project({ startRateSource: undefined })],
      }),
    ).toContain("継続案件の 案件 A に、startRateSource が無い");
    expect(
      await refused({
        ...ARGS,
        projects: [
          project({
            startRateSource: {
              ...SOURCE,
              repositories: ["org-a/app", "org-a/app"],
            },
          }),
        ],
      }),
    ).toContain("案件 A に、同じリポジトリが 2 回以上書かれている");
  });

  const targets = (count: number) =>
    Array.from({ length: count }, () => ({ name: "対象", sizeClass: "中" }));
  const risk = (max: number) => ({
    name: "判断待ち",
    probability: 1,
    days: { min: 0, mostLikely: 1, max },
  });
  const people = (count: number) => ({
    projects: [project({ startRateSource: { ...SOURCE, people: count } })],
  });

  test.each([
    ["対象が多すぎる", { targets: targets(201) }],
    [
      "区分が多すぎる",
      { sizeClasses: ["小", "中", ...numbers(9).map(String)] },
    ],
    ["リスクが多すぎる", { risks: numbers(101).map(() => risk(1)) }],
    ["リスクの日数が大きすぎる", { risks: [risk(3_651)] }],
    ["今回の人数が小さすぎる", { teamSize: 0.09 }],
    ["今回の人数が大きすぎる", { teamSize: 1_001 }],
    ["案件の人数が小さすぎる", people(0.09)],
    ["案件の人数が大きすぎる", people(1_001)],
  ])("%sと、計算せずに返す", async (_, args) => {
    await save(...numbers(4).map((n) => saved(n)));
    await refused({ ...ARGS, ...args });
  });

  test.each([
    ["いちばん小さい", 0.1, 1_000],
    ["いちばん大きい", 1_000, 0.1],
  ])("受け取れる範囲で%s人数でも、数になる", async (_, teamSize, count) => {
    await save(...numbers(4).map((n) => saved(n)));
    const { isError, data } = await estimate({
      ...ARGS,
      ...people(count),
      teamSize,
      targets: targets(200),
      risks: [risk(3_650)],
    });
    expect(isError).toBe(false);
    expect(data.p50Days).toBeGreaterThan(0);
    expect(data.p85Days).toBeLessThan(Number.POSITIVE_INFINITY);
  });
});

describe("まだ見積もれないもの", () => {
  test("始まって 8 週に満たない継続案件は、計算せずに、できないと返す", async () => {
    await save(...numbers(4).map((n) => saved(n)));
    const startedOn = (date: string, args: object = ARGS) =>
      estimate({
        ...args,
        projects: [
          project({ startRateSource: { ...SOURCE, startedOn: date } }),
        ],
      });

    const tooNew = await startedOn("2026-11-06");
    expect(tooNew.isError).toBe(true);
    expect(tooNew.text).toContain("8 週に満たないので、まだ見積もれません");
    expect(tooNew.requests).toEqual([]);
    // ちょうど 8 週なら見積もる
    expect((await startedOn("2026-11-05")).isError).toBe(false);
    // 着手のペースの元にするだけの案件なら、止めない
    expect((await startedOn("2026-11-06", NEW)).isError).toBe(false);
  });

  test("着手のペースの元にする案件か、日数の分かる作業単位が無ければ、計算せずに返す", async () => {
    await save(saved(1, { startedAt: undefined }), saved(2));
    const noSource = await estimate({
      ...NEW,
      projects: [
        project({ workUnits: [unit([2])], startRateSource: undefined }),
      ],
    });
    // 見積もる日に始まった案件には、数える日が無い
    const startedToday = await estimate({
      ...NEW,
      projects: [
        project({
          workUnits: [unit([2])],
          startRateSource: { ...SOURCE, startedOn: "2026-12-31", people: 2 },
        }),
      ],
    });
    const noDays = await estimate({
      ...NEW,
      projects: [project({ workUnits: [unit([1])] })],
    });

    for (const { text } of [noSource, startedToday]) {
      expect(text).toContain("着手のペースの元にできる案件がありません");
    }
    expect(noDays.text).toContain("日数の分かる作業単位がありません");
    for (const { isError, requests } of [noSource, startedToday, noDays]) {
      expect(isError).toBe(true);
      expect(requests).toEqual([]);
    }
  });
});

describe("GitHub で数えた後", () => {
  test("足りないものがあれば、計算せずに、案件ごとに直し方をまとめて返す", async () => {
    await save(saved(1), saved(1, inLib(1)));
    const { isError, text } = await estimate(
      {
        ...NEW,
        projects: [
          project({ workUnits: [unit([1], { workType: "other" })] }),
          {
            name: "案件 L",
            repositories: ["org-a/lib"],
            workUnits: [unit([1], { repository: "org-a/lib" })],
            startRateSource: SOURCE,
          },
        ],
      },
      {
        ...APP,
        "org-a/lib": { id: 8, prs: [merged(1, { bot: "copilot" })] },
      },
    );

    expect(isError).toBe(true);
    expect(text.split("\n- ").slice(1)).toEqual([
      expect.stringMatching(
        /^案件 A: 数えた PR と作業の種類が同じ作業単位が無い/,
      ),
      expect.stringMatching(/^案件 L: .*weekCount を 26 にする$/),
      expect.stringMatching(/^案件 L: 関わっていた人数を数えられなかった/),
    ]);
  });

  test("数えた PR があるのに、作業単位の PR がすべて除外条件に当てはまれば、そのことを返す", async () => {
    await save(saved(1));
    const { isError, text } = await estimate({
      ...ARGS,
      projects: [
        project({
          workUnits: [unit([1])],
          startRateSource: { ...SOURCE, exclude: { labels: ["BUG"] } },
        }),
      ],
    });

    expect(isError).toBe(true);
    expect(text).toContain(
      "案件 A: 数えた PR と作業の種類が同じ作業単位のうち、数えるリポジトリの PR は、すべて除外条件に当てはまる",
    );
  });

  test("見積もる日に始まって終わった案件は、数える日が 1 日あるので、着手のペースの元にできる", async () => {
    await save(saved(1));
    const { isError, data } = await estimate({
      ...NEW,
      projects: [
        project({
          workUnits: [unit([1])],
          startRateSource: {
            ...SOURCE,
            startedOn: "2026-12-31",
            endedOn: "2026-12-31",
            people: 2,
          },
        }),
      ],
    });

    expect(isError).toBe(false);
    expect(data.startRateSources[0].countedDays).toBe(1);
  });

  test("PR を読む権限が無ければ、つなぎ直すよう返す", async () => {
    const { isError, text } = await estimate(ARGS, APP, {
      scopes: ["read:org"],
    });

    expect(isError).toBe(true);
    expect(text).toContain("つなぎ直す");
  });
});

describe("結果に添える注意", () => {
  const cautions = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("- "))
      .slice(3);

  test("いつも添えるもののほかは、当てはまるときだけ添える", async () => {
    await save(...numbers(4).map((n) => saved(n)));
    const { text } = await estimate(ARGS);

    expect(text).toContain("当たるかは、まだ確かめていない");
    expect(text).toContain("着手までの待ちは含まない");
    expect(text).toContain("依存関係は考えていない");
    expect(text).toContain("判断で置いた値: 無し");
    expect(cautions(text)).toEqual([]);
  });

  test("実績や PR が足りない案件・大きさと、計画した作業のほかの PR が残る案件を伝える", async () => {
    await save(saved(1, inLib(1)));
    const { isError, text } = await estimate(
      {
        ...ARGS,
        targets: [{ name: "一覧", sizeClass: "大" }],
        projects: [
          project({
            workUnits: [],
            startRateSource: {
              ...SOURCE,
              weekCount: 26,
              people: 1,
              remainingWorkTypes: ["planned", "other"],
            },
          }),
          {
            name: "案件 L",
            repositories: ["org-a/lib"],
            workUnits: [unit([1], { repository: "org-a/lib" })],
          },
        ],
      },
      { "org-a/app": { prs: [] } },
    );

    expect(isError).toBe(false);
    expect(cautions(text)).toEqual([
      expect.stringContaining("案件 A の作業単位が無い"),
      expect.stringContaining("大きさが「大」の実績が無い"),
      expect.stringContaining("0 件の案件がある: 案件 A"),
      expect.stringContaining("ほかのものも入っている案件がある: 案件 A"),
    ]);
  });

  test("読む件数の上限で、新しい週の分だけを数えた案件を伝える", async () => {
    await save(...numbers(4).map((n) => saved(n)));
    // 20 個に分けると、1 つのリポジトリで読めるのは 100 件まで
    const names = numbers(19).map((n) => `org-a/r${n}`);
    const { isError, text } = await estimate(
      {
        ...ARGS,
        projects: [project({ repositories: ["org-a/app", ...names] })],
      },
      {
        "org-a/app": {
          prs: numbers(150).map((n) =>
            merged(n, { mergedAt: iso(mergedAt(1) - n * 0.3 * DAY_MS) }),
          ),
        },
        ...Object.fromEntries(
          names.map((name, i) => [name, { id: 100 + i, prs: [] }]),
        ),
      },
    );

    expect(isError).toBe(false);
    expect(cautions(text)).toEqual([
      expect.stringContaining("新しい週の分だけを数えた案件がある: 案件 A"),
    ]);
  });
});

describe("読めないリポジトリがあるとき", () => {
  /** 案件 A の PR は org-a/app と org-a/secret にあり、org-a/secret は読めない */
  const SECRET = "org-a/secret";
  const inSecret = (number: number) => ({
    repositoryId: 9,
    url: `https://github.com/${SECRET}/pull/${number}`,
  });
  const units = [
    unit([1]),
    unit([2]),
    unit([3], { repository: SECRET }),
    unit([4], { repository: SECRET }),
  ];
  const withSecret = (rest: object = {}, source: object = {}) =>
    project({
      repositories: ["org-a/app", SECRET],
      workUnits: units,
      startRateSource: { ...SOURCE, ...source },
      ...rest,
    });
  const ENDED = "2026-06-30";
  const similar = project({
    name: "案件 L",
    repositories: ["org-a/lib"],
    workUnits: [unit([11], { repository: "org-a/lib" })],
  });
  const LIB = {
    "org-a/lib": {
      id: 8,
      prs: numbers(24, 11).map((n) =>
        merged(n, { mergedAt: iso(mergedAt(n - 10)) }),
      ),
    },
  };
  beforeEach(async () => {
    await save(
      ...[1, 2].map((n) => saved(n)),
      ...[3, 4].map((n) => saved(n, inSecret(n))),
      saved(11, inLib(11)),
    );
  });
  const durationUnits = (numbers: number[]) =>
    numbers.map((n) => ({
      project: "案件 A",
      sizeClass: 1,
      isScheduledPr: false,
      durationDays: daysOf(n),
      endedAt: iso(mergedAt(n)),
    }));
  const common = {
    targets: [1, 0],
    units: durationUnits([1, 2, 3, 4]),
    sizeClassCount: 3,
    teamSize: 2,
    risks: [],
  };
  const reference = (pullRequestsPerWorkUnit: number[]) => ({
    name: "案件 A",
    weeks: WEEKS,
    people: 2,
    pullRequestsPerWorkUnit,
  });

  test("継続案件では、読めないリポジトリにだけ PR がある作業単位を 0 件と数えて見積もり、除いたことを伝える", async () => {
    const { isError, text, data } = await estimate({
      ...ARGS,
      projects: [withSecret()],
    });
    expect(isError).toBe(false);
    expect(data).toMatchObject(
      expected({
        ...common,
        project: "案件 A",
        referenceProjects: [reference([1, 1, 0, 0])],
      }),
    );
    expect(text).toContain(
      `読めないリポジトリを除いて、PR の件数を数えた: ${SECRET}（案件 A）。名前が違うか、別の org に移ったか`,
    );
    expect(text).toContain("読めるリポジトリの担当者しか入っていない");
    expect(text).not.toContain("数えなかったリポジトリがある");
    expect(text).not.toContain("着手のペースの元にできなかった");
  });

  test("元にするほかの案件では、その作業単位を平均に使わない", async () => {
    const { data } = await estimate({ ...NEW, projects: [withSecret()] });
    expect(data).toMatchObject(
      expected({ ...common, referenceProjects: [reference([1, 1])] }),
    );
  });

  test("除外条件に当てはまる PR だけの作業単位は、0 件としても数えない", async () => {
    const { data } = await estimate({
      ...ARGS,
      projects: [
        withSecret(
          {},
          {
            exclude: { pullRequests: [{ repository: SECRET, numbers: [4] }] },
          },
        ),
      ],
    });
    expect(data).toMatchObject(
      expected({
        ...common,
        project: "案件 A",
        referenceProjects: [reference([1, 1, 0])],
      }),
    );
  });

  test("読めるリポジトリの PR がある作業単位が無ければ、0 件だけで平均せずに、直すところを返す", async () => {
    const { isError, text } = await estimate({
      ...ARGS,
      projects: [withSecret({ workUnits: units.slice(2) })],
    });
    expect(isError).toBe(true);
    expect(text).toContain("PR が 1 件も無い");
  });

  test("継続案件で今回の人数を渡すときは、元にする案件の人数も求める。渡せば見積もる", async () => {
    const args = { ...ARGS, teamSize: 3 };
    const refused = await estimate({ ...args, projects: [withSecret()] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`読めないリポジトリ（${SECRET}）の担当者`);

    const { isError, text } = await estimate({
      ...args,
      projects: [withSecret({}, { people: 4 })],
    });
    expect(isError).toBe(false);
    expect(text).not.toContain("担当者しか入っていない");
  });

  test("1 つも読めない継続案件は、始まりの日を仮に置き、似た案件の件数と渡された人数で見積もる", async () => {
    await save(
      saved(5, { ...inSecret(5), endedAt: "2026-09-01T00:00:00Z" }),
      // 終わった日の分からない実績は、始まりの日の手がかりにしない
      saved(6, { ...inSecret(6), endedAt: undefined }),
    );
    const { isError, text, data } = await estimate(
      {
        ...ARGS,
        projects: [
          withSecret(
            { repositories: [SECRET], workUnits: units.slice(2) },
            { startedOn: undefined, people: 2 },
          ),
          similar,
        ],
      },
      LIB,
    );
    expect(isError).toBe(false);
    expect(data.startRateSources[0]).toMatchObject({
      countedDays: 0,
      pullRequestCount: 0,
      people: 2,
    });
    expect(text).toContain("着手のペースの元にできなかった案件がある: 案件 A");
    expect(text).toContain(
      "いちばん早く終わった日を仮に使った案件がある: 案件 A",
    );
    expect(text).not.toContain("数えた PR が 0 件の案件がある");
  });

  test("仮に置いた始まりの日も、8 週に満たないかの判定に使う", async () => {
    const { isError, text } = await estimate(
      {
        ...ARGS,
        projects: [
          withSecret(
            { repositories: [SECRET], workUnits: units.slice(2) },
            { startedOn: undefined, people: 2 },
          ),
          similar,
        ],
      },
      LIB,
    );
    expect(isError).toBe(true);
    expect(text).toContain("8 週に満たない");
  });

  test("始まりの日を省けるのは、1 つも読めないときだけ。仮に置く実績も無ければ、渡すよう返す", async () => {
    const readable = await estimate({
      ...NEW,
      projects: [
        project({
          workUnits: [unit([1])],
          startRateSource: { ...SOURCE, startedOn: undefined },
        }),
      ],
    });
    expect(readable.isError).toBe(true);
    expect(readable.text).toContain(
      "始まりの日を find_pull_requests で確かめて",
    );

    const unsaved = await estimate({
      ...NEW,
      projects: [
        project({ workUnits: [unit([1])] }),
        withSecret(
          { name: "案件 B", repositories: ["org-a/none"], workUnits: [] },
          { startedOn: undefined, endedOn: ENDED },
        ),
      ],
    });
    expect(unsaved.isError).toBe(true);
    expect(unsaved.text).toContain("案件 B の始まりの日を仮に置くための");
  });

  test("件数の分かる案件が 1 つも無ければ、極端な日数を出さずに、似た案件を足すよう返す", async () => {
    const { isError, text } = await estimate(
      { ...ARGS, projects: [withSecret({}, { weekCount: 26, people: 2 })] },
      { "org-a/app": { prs: [] } },
    );
    expect(isError).toBe(true);
    expect(text).toContain(`読めないリポジトリ（${SECRET}）を除くと`);
    expect(text).toContain("似た案件に startRateSource を付けて足して");
  });
});
