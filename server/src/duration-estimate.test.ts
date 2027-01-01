import { describe, expect, test } from "vitest";
import { unit } from "../test/duration-model.js";
import {
  type DurationEstimateInput,
  estimateDuration,
  type Risk,
  simulateDurations,
} from "./duration-estimate.js";

// 時間のかかる統計のテストは、test/statistical/duration-estimate.test.ts に分けている

const input = (
  rest: Partial<DurationEstimateInput> = {},
): DurationEstimateInput => ({
  targets: [1, 0, 2, 1, 1],
  units: [0.5, 3, 1, 8, 2, 0.1, 5, 2].map((days, i) =>
    unit(days, { sizeClass: i % 3 }),
  ),
  sizeClassCount: 3,
  referenceProjects: [
    {
      name: "A",
      weeks: [3, 5, 4, 2, 6, 4, 3, 5].map((pullRequestCount) => ({
        days: 7,
        pullRequestCount,
      })),
      people: 2,
      pullRequestsPerWorkUnit: [1, 2, 1, 2],
    },
  ],
  teamSize: 2,
  project: "A",
  risks: [],
  seed: 1,
  ...rest,
});

const ones = (count: number) => Array<number>(count).fill(1);

describe("個別のリスク", () => {
  const TRIALS = 20_000;
  const without = simulateDurations(input(), TRIALS);
  /** 試行ごとの、リスクで延びた日数。短い順 */
  const delays = (...risks: Risk[]) =>
    simulateDurations(input({ risks }), TRIALS)
      .map((days, i) => days - without[i])
      .sort();

  test("3 つの値が同じなら、必ず起きるときは、その日数だけ延びる", () => {
    const found = delays({ probability: 1, days: [3, 3, 3] });
    expect(found[0]).toBeCloseTo(3);
    expect(found[TRIALS - 1]).toBeCloseTo(3);
  });

  test("起きる確率が 0 なら、延びない", () => {
    expect(new Set(delays({ probability: 0, days: [3, 5, 9] }))).toEqual(
      new Set([0]),
    );
  });

  test("起きる確率の割合の試行だけが延びる", () => {
    const found = delays({ probability: 0.3, days: [3, 3, 3] });
    expect(found.filter((days) => days > 1).length / TRIALS).toBeCloseTo(
      0.3,
      1.5,
    );
  });

  test("2 つ起きれば、両方の分だけ延びる", () => {
    const found = delays(
      { probability: 1, days: [3, 3, 3] },
      { probability: 1, days: [4, 4, 4] },
    );
    expect(found[0]).toBeCloseTo(7);
  });

  // 三角分布で x 以下になる確率は、山より前なら (x - 最小)² ÷ (幅 × (山 - 最小))、後なら 1 - (最大 - x)² ÷ (幅 × (最大 - 山))
  test.each<[string, Risk["days"], number, number]>([
    ["山が途中にある", [2, 4, 12], 4, 0.2],
    ["山が途中にあり、山より後", [2, 4, 12], 8, 0.8],
    ["山が最小にある", [2, 2, 12], 7, 0.75],
    ["山が最大にある", [2, 12, 12], 7, 0.25],
  ])("延びる日数は三角分布になる: %s", (_, days, at, share) => {
    const found = delays({ probability: 1, days });
    expect(
      Math.abs(found.filter((d) => d <= at).length / TRIALS - share),
    ).toBeLessThan(0.015);
    expect(found[0]).toBeGreaterThanOrEqual(days[0] - 1e-9);
    expect(found[TRIALS - 1]).toBeLessThanOrEqual(days[2] + 1e-9);
  });

  test.each<[string, Risk, string]>([
    ["負の確率", { probability: -0.1, days: [1, 2, 3] }, "起きる確率"],
    ["1 を超える確率", { probability: 1.1, days: [1, 2, 3] }, "起きる確率"],
    [
      "数でない確率",
      { probability: Number.NaN, days: [1, 2, 3] },
      "起きる確率",
    ],
    ["負の日数", { probability: 0.5, days: [-1, 2, 3] }, "延びる日数"],
    [
      "最小がありそうな値より大きい",
      { probability: 0.5, days: [3, 2, 4] },
      "延びる日数",
    ],
    [
      "ありそうな値が最大より大きい",
      { probability: 0.5, days: [1, 4, 3] },
      "延びる日数",
    ],
    [
      "無限の日数",
      { probability: 0.5, days: [1, 2, Number.POSITIVE_INFINITY] },
      "延びる日数",
    ],
    [
      "数でない日数",
      { probability: 0.5, days: [1, Number.NaN, 3] },
      "延びる日数",
    ],
    ["両方", { probability: 2, days: [3, 2, 1] }, "起きる確率・延びる日数"],
  ])("使えない値なら、計算せずに止める: %s", (_, risk, reason) => {
    const risks: Risk[] = [{ probability: 0.5, days: [1, 2, 3] }, risk];
    expect(() => simulateDurations(input({ risks }), 1)).toThrow(
      new Error(`計算に使えない個別のリスクがある: 2 件目の${reason}`),
    );
  });
});

describe("いつも成り立つはずの性質", () => {
  const p50 = (rest: Partial<DurationEstimateInput>) =>
    estimateDuration(input(rest)).p50;

  test("同じ入力と種なら同じ結果になり、種を変えると変わる", () => {
    expect(estimateDuration(input())).toEqual(estimateDuration(input()));
    expect(estimateDuration(input({ seed: 2 }))).not.toEqual(
      estimateDuration(input()),
    );
  });

  test("50% の値と 85% の値は、全試行のその割合が収まる日数になる", () => {
    const { p50, p85 } = estimateDuration(input());
    const totals = simulateDurations(input(), 10_000);
    expect(totals.filter((days) => days <= p50)).toHaveLength(5_000);
    expect(totals.filter((days) => days <= p85)).toHaveLength(8_500);
  });

  test("対象を増やすと、50% の値は短くならない", () => {
    const found = [1, 2, 5, 10, 11, 20, 40].map((count) =>
      p50({ targets: ones(count) }),
    );
    expect(found).toEqual(found.toSorted((a, b) => a - b));
  });

  test("人数を増やすと、50% の値は長くならない", () => {
    const found = [1, 2, 4, 8].map((teamSize) => p50({ teamSize }));
    expect(found).toEqual(found.toSorted((a, b) => b - a));
  });

  test("対象が 1 件なら、着手のペースは結果に響かない", () => {
    expect(p50({ targets: [1], teamSize: 1 })).toBe(
      p50({ targets: [1], teamSize: 8 }),
    );
  });

  test("継続案件なら、その案件の実績とペースを使う", () => {
    const slow = {
      units: [
        ...input().units,
        ...ones(12).map(() => unit(60, { project: "B" })),
      ],
      referenceProjects: [
        ...input().referenceProjects,
        { ...input().referenceProjects[0], name: "B" },
      ],
    };
    expect(p50({ ...slow, project: "B" })).toBeGreaterThan(
      2 * p50({ ...slow, project: "A" }),
    );
  });
});

describe("極端な入力", () => {
  const [a] = input().referenceProjects;
  test.each<[string, Partial<DurationEstimateInput>]>([
    ["対象が 200 件", { targets: ones(200) }],
    ["実績が 1 件", { units: [unit(3)] }],
    ["実績が 2 件", { units: [unit(3), unit(0)] }],
    ["日数がすべて 0", { units: ones(5).map(() => unit(0)) }],
    ["日数がすべて同じ", { units: ones(5).map(() => unit(4)) }],
    ["とても長い実績が混じる", { units: [unit(1), unit(2), unit(3_000)] }],
    ["新規案件で、元にする案件が 1 つ", { project: undefined }],
    ["日数の実績が無い継続案件", { units: [unit(3, { project: "B" })] }],
    [
      "1 件も終わっていない案件",
      {
        referenceProjects: [
          {
            ...a,
            weeks: a.weeks.map((w) => ({ ...w, pullRequestCount: 0 })),
            pullRequestsPerWorkUnit: [],
          },
        ],
      },
    ],
  ])("%s でも、85% の値が 50% の値以上の、有限の日数になる", (_, rest) => {
    const { p50, p85 } = estimateDuration(input(rest));
    expect(p50).toBeGreaterThanOrEqual(0);
    expect(p85).toBeGreaterThanOrEqual(p50);
    expect(Number.isFinite(p85)).toBe(true);
  });

  test.each<[string, Partial<DurationEstimateInput>, string]>([
    ["対象が 0 件", { targets: [] }, "対象の数"],
    ["推定に無い大きさ", { targets: [3] }, "推定に無い大きさの区分: 3"],
    ["実績が 0 件", { units: [] }, "日数の分かる作業単位が無い"],
    ["元にする案件が 0 件", { referenceProjects: [] }, "元にする案件が無い"],
    ["ペースの元に無い継続案件", { project: "Z" }, "継続案件が無い: Z"],
  ])("計算できないときは、結果を出さずに止める: %s", (_, rest, message) => {
    expect(() => estimateDuration(input(rest))).toThrow(message);
  });
});
