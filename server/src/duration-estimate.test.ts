import { describe, expect, test } from "vitest";
import { unit } from "../test/duration-model.js";
import {
  type CorrectionFactor,
  type DurationEstimateInput,
  estimateDuration,
  type Risk,
  simulateDurations,
} from "./duration-estimate.js";
import type { ReferenceProject } from "./start-rate-model.js";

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

describe("補正の倍率", () => {
  const TRIALS = 20_000;
  const risks: Risk[] = [{ probability: 1, days: [3, 3, 3] }];
  const without = simulateDurations(input({ risks }), TRIALS);
  /** 試行ごとの、進み方から出した日数に掛かった倍率。短い順。リスクの 3 日には掛からない */
  const factors = (...correctionFactor: CorrectionFactor) =>
    simulateDurations(input({ risks, correctionFactor }), TRIALS)
      .map((days, i) => (days - 3) / (without[i] - 3))
      .sort();

  // 中央より小さい側で x 以下になる確率は ((x - 最小) ÷ (中央 - 最小))² ÷ 2、大きい側は 1 - ((最大 - x) ÷ (最大 - 中央))² ÷ 2
  test.each<[CorrectionFactor, number, number]>([
    [[1, 1.25, 2], 1.125, 0.125],
    [[1, 1.25, 2], 1.25, 0.5],
    [[1, 1.25, 2], 1.625, 0.875],
    [[0.5, 1, 1], 0.75, 0.125],
    [[1, 1, 3], 2, 0.875],
  ])("%j なら、%d 倍以下になる確率は %d", (correctionFactor, at, share) => {
    const found = factors(...correctionFactor);
    const [min, , max] = correctionFactor;
    expect(
      Math.abs(
        found.filter((factor) => factor <= at + 1e-9).length / TRIALS - share,
      ),
    ).toBeLessThan(0.015);
    expect(found[0]).toBeGreaterThanOrEqual(min - 1e-9);
    expect(found[TRIALS - 1]).toBeLessThanOrEqual(max + 1e-9);
  });

  test("3 つの値が同じなら、どの試行にも、その値を掛ける", () => {
    const found = factors(1.5, 1.5, 1.5);
    expect(found[0]).toBeCloseTo(1.5);
    expect(found[TRIALS - 1]).toBeCloseTo(1.5);
  });

  test("補正前の値は、補正しないときの値と同じになる", () => {
    const plain = estimateDuration(input({ risks }));
    const both = estimateDuration(
      input({ risks, correctionFactor: [2, 2, 2] }),
    );
    expect(plain.corrected).toBeUndefined();
    expect(both.uncorrected).toEqual(plain.uncorrected);
    for (const key of ["p50", "p85", "p95"] as const) {
      expect(both.corrected?.[key]).toBeCloseTo(
        (plain.uncorrected[key] - 3) * 2 + 3,
      );
    }
  });

  test.each<[string, CorrectionFactor]>([
    ["0 倍", [0, 1, 2]],
    ["最小が中央より大きい", [1.5, 1, 2]],
    ["中央が最大より大きい", [1, 2, 1.5]],
    ["無限", [1, 2, Number.POSITIVE_INFINITY]],
    ["数でない", [1, Number.NaN, 2]],
  ])("使えない倍率なら、計算せずに止める: %s", (_, correctionFactor) => {
    expect(() => simulateDurations(input({ correctionFactor }), 1)).toThrow(
      "計算に使えない補正の倍率",
    );
  });
});

describe("条件を最後に足しても、元からある分に使う乱数は変わらない", () => {
  const TRIALS = 2_000;
  const risks: Risk[] = [
    { probability: 0.5, days: [1, 5, 20] },
    { probability: 0.3, days: [2, 2, 8] },
  ];
  const before = simulateDurations(input({ risks }), TRIALS);

  test("起きないリスクを足しても、どの試行の日数も変わらない", () => {
    const never: Risk = { probability: 0, days: [1, 2, 3] };
    expect(
      simulateDurations(input({ risks: [...risks, never] }), TRIALS),
    ).toEqual(before);
  });

  test("必ず起きるリスクを足すと、どの試行も、その日数だけ延びる", () => {
    const always: Risk = { probability: 1, days: [3, 3, 3] };
    const after = simulateDurations(
      input({ risks: [...risks, always] }),
      TRIALS,
    );
    const gaps = after.map((days, i) => days - before[i]).sort();
    expect(gaps[0]).toBeCloseTo(3);
    expect(gaps[TRIALS - 1]).toBeCloseTo(3);
  });

  test("対象を後ろに足しても、どの試行の日数も短くならない", () => {
    // 1 週間で着手し終わる件数なら、着手のペースは対象の数で変わらない
    const fast = { teamSize: 200, risks };
    const few = simulateDurations(input({ ...fast, targets: [1, 2] }), TRIALS);
    const more = simulateDurations(
      input({ ...fast, targets: [1, 2, 0, 1] }),
      TRIALS,
    );
    expect(more.every((days, i) => days >= few[i])).toBe(true);
  });
});

describe("いつも成り立つはずの性質", () => {
  const p50 = (rest: Partial<DurationEstimateInput>) =>
    estimateDuration(input(rest)).uncorrected.p50;

  test("同じ入力と種なら同じ結果になり、種を変えると変わる", () => {
    expect(estimateDuration(input())).toEqual(estimateDuration(input()));
    expect(estimateDuration(input({ seed: 2 }))).not.toEqual(
      estimateDuration(input()),
    );
  });

  test("50%・85%・95% の値は、全試行のその割合が収まる日数になる", () => {
    const { p50, p85, p95 } = estimateDuration(input()).uncorrected;
    const totals = simulateDurations(input(), 10_000);
    expect(totals.filter((days) => days <= p50)).toHaveLength(5_000);
    expect(totals.filter((days) => days <= p85)).toHaveLength(8_500);
    expect(totals.filter((days) => days <= p95)).toHaveLength(9_500);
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

  const [a] = input().referenceProjects;
  test("継続案件なら、その案件の日数の実績を使う", () => {
    const slow = {
      units: [
        ...input().units,
        ...ones(12).map(() => unit(60, { project: "B" })),
      ],
      referenceProjects: [a, { ...a, name: "B" }],
    };
    expect(p50({ ...slow, project: "B" })).toBeGreaterThan(
      2 * p50({ ...slow, project: "A" }),
    );
  });

  test("継続案件なら、その案件の着手のペースを使う", () => {
    const { units } = input();
    const slow = {
      targets: ones(20),
      // 1 件ごとの日数は、どちらの案件も同じにする
      units: [...units, ...units.map((u) => ({ ...u, project: "B" }))],
      referenceProjects: [
        a,
        {
          ...a,
          name: "B",
          weeks: a.weeks.map((w, i) => ({
            ...w,
            pullRequestCount: i % 2,
          })),
        },
      ],
    };
    expect(p50({ ...slow, project: "B" })).toBeGreaterThan(
      2 * p50({ ...slow, project: "A" }),
    );
  });
});

describe("極端な入力", () => {
  const [a] = input().referenceProjects;
  const week = (pullRequestCount: number, days = 7) => ({
    days,
    pullRequestCount,
  });
  const from = (
    rest: Partial<ReferenceProject>,
  ): Partial<DurationEstimateInput> => ({
    referenceProjects: [{ ...a, ...rest }],
  });

  // 目安は手で計算した値。ふつうの条件では、1 週に 4 件の PR が作業単位 2.7 個分なので、
  // 着手の間隔は 2.6 日。5 件なら、間隔 4 回で 10.5 日に、最後の対象の 3 日ほどを足す
  test.each<[string, number, Partial<DurationEstimateInput>]>([
    ["ふつうの条件", 14, {}],
    ["対象が 1 件", 2, { targets: [1] }],
    ["対象が 200 件", 525, { targets: ones(200) }],
    ["実績が 1 件", 14, { units: [unit(3)] }],
    ["実績が 2 件", 14, { units: [unit(3), unit(0)] }],
    ["日数がすべて 0", 10.5, { units: ones(5).map(() => unit(0)) }],
    ["日数がすべて同じ", 15, { units: ones(5).map(() => unit(4)) }],
    // 3 件に 1 件が 3,000 日なら、5 件のどれかは、それに近い日数になりやすい
    [
      "とても長い実績が混じる",
      1_000,
      { units: [unit(1), unit(2), unit(3_000)] },
    ],
    ["新規案件で、元にする案件が 1 つ", 14, { project: undefined }],
    ["日数の実績が無い継続案件", 14, { units: [unit(3, { project: "B" })] }],
    // 8 週で 0 件なら、着手の間隔は 8 週ほど
    [
      "1 件も終わっていない案件",
      224,
      from({ weeks: ones(8).map(() => week(0)), pullRequestsPerWorkUnit: [] }),
    ],
    [
      "いちばん新しい週にしか PR が無い",
      14,
      from({ weeks: [32, 0, 0, 0, 0, 0, 0, 0].map((n) => week(n)) }),
    ],
    [
      "いちばん古い、7 日に満たない週にしか PR が無い",
      39,
      from({ weeks: [week(0), week(0), week(0), week(4, 3)] }),
    ],
    [
      "PR が 5 件に満たない",
      75,
      from({
        weeks: [1, 0, 0, 1, 0, 0, 1, 0].map((n) => week(n)),
        pullRequestsPerWorkUnit: [1],
      }),
    ],
    ["始まって 3 週間", 14, from({ weeks: ones(3).map(() => week(4)) })],
    [
      "作業単位に PR が 10 件ほどある",
      70,
      from({ pullRequestsPerWorkUnit: [8, 12, 10] }),
    ],
    // 始めに置く分布の中心は、1 人 1 日 0.1 件
    [
      "見積もる日に始まった案件",
      20,
      from({ weeks: [], pullRequestsPerWorkUnit: [] }),
    ],
  ])("桁違いの値にならない: %s（目安は %d 日）", (_, rough, rest) => {
    const { p50, p85 } = estimateDuration(input(rest)).uncorrected;
    expect(p50).toBeGreaterThan(rough / 3);
    expect(p50).toBeLessThan(rough * 3);
    expect(p85).toBeGreaterThanOrEqual(p50);
    expect(p85).toBeLessThan(p50 * 10);
  });

  const dated = (count: number) => ({
    units: ones(count).map((_, i) =>
      unit([1, 2, 4][i % 3], {
        endedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      }),
    ),
  });
  const weeks = (count: number) => ({
    targets: ones(20),
    ...from({ weeks: ones(count).map(() => week(4)) }),
  });
  const perUnit = (count: number) => ({
    targets: ones(20),
    ...from({ pullRequestsPerWorkUnit: ones(count) }),
  });
  test.each<
    [string, Partial<DurationEstimateInput>, Partial<DurationEstimateInput>]
  >([
    ["対象が時期をまたぐ", { targets: ones(10) }, { targets: ones(11) }],
    ["実績が時期をまたぐ", dated(10), dated(11)],
    ["週ごとの変動を、実績から出すようになる", weeks(2), weeks(3)],
    ["作業単位あたりの PR の数のばらつき", perUnit(1), perUnit(2)],
    // 対象 3 件に着手する時間が、ちょうど 1 週間ほどになる人数
    [
      "着手にかかる時間が 1 週間を下回る",
      { targets: ones(3), teamSize: 2.2 },
      { targets: ones(3), teamSize: 2.3 },
    ],
  ])("条件の境目で、結果が飛ばない: %s", (_, before, after) => {
    const x = estimateDuration(input(before)).uncorrected;
    const y = estimateDuration(input(after)).uncorrected;
    for (const ratio of [x.p50 / y.p50, x.p85 / y.p85]) {
      expect(Math.abs(Math.log(ratio))).toBeLessThan(Math.log(1.2));
    }
  });

  test.each<[string, Partial<DurationEstimateInput>, string]>([
    ["対象が 0 件", { targets: [] }, "対象の数"],
    ["推定に無い大きさ", { targets: [3] }, "推定に無い大きさの区分: 3"],
    ["実績が 0 件", { units: [] }, "日数の分かる作業単位が無い"],
    ["元にする案件が 0 件", { referenceProjects: [] }, "元にする案件が無い"],
    ["着手のペースの元に無い継続案件", { project: "Z" }, "継続案件が無い: Z"],
  ])("計算できないときは、結果を出さずに止める: %s", (_, rest, message) => {
    expect(() => estimateDuration(input(rest))).toThrow(message);
  });
});
