import { describe, expect, test } from "vitest";
import { createRandom } from "./random.js";
import {
  type ReferenceProject,
  type StartRateDraw,
  sampleStartRate,
  sampleStartRateModel,
} from "./start-rate-model.js";

// 時間のかかる統計のテストは、test/statistical/start-rate-model.test.ts に分けている

const week = (pullRequestCount: number, days = 7) => ({
  days,
  pullRequestCount,
});

const project = (rest: Partial<ReferenceProject> = {}): ReferenceProject => ({
  name: "A",
  weeks: [3, 5, 4, 2, 6, 4, 3, 5].map((count) => week(count)),
  people: 2,
  pullRequestsPerWorkUnit: [1, 2, 1, 2],
  ...rest,
});

const draw = (projects: ReferenceProject[], count = 2_000) => [
  ...sampleStartRateModel(projects, createRandom(1), count),
];

/** 1 人あたりのペースの、中央の値 */
const medianRate = (projects: ReferenceProject[], name = "A") => {
  const rates = draw(projects)
    .map((d) => d.projects.get(name)?.logRate ?? Number.NaN)
    .toSorted((a, b) => a - b);
  return Math.exp(rates[rates.length / 2]);
};

const weeklyVariation = (rest: Partial<ReferenceProject>) =>
  draw([project(rest)], 1)[0].projects.get("A")?.weeklyVariation;

describe("推定に使えない値", () => {
  test.each<[string, Partial<ReferenceProject>, string]>([
    ["0 日の週", { weeks: [week(0, 0)] }, "週の日数"],
    ["8 日の週", { weeks: [week(1, 8)] }, "週の日数"],
    ["負の件数", { weeks: [week(-1)] }, "週ごとの PR 件数"],
    ["整数でない件数", { weeks: [week(1.5)] }, "週ごとの PR 件数"],
    ["0 人", { people: 0 }, "人数"],
    ["数でない人数", { people: Number.NaN }, "人数"],
    ["無限の人数", { people: Number.POSITIVE_INFINITY }, "人数"],
    [
      "負の数の作業単位",
      { pullRequestsPerWorkUnit: [1, -1, 3] },
      "作業単位ごとの PR の数",
    ],
    [
      "PR のある作業単位が 1 つも無い",
      { weeks: [], pullRequestsPerWorkUnit: [0, 0] },
      "作業単位ごとの PR の数",
    ],
    [
      "PR があるのに、作業単位が無い",
      { pullRequestsPerWorkUnit: [] },
      "作業単位ごとの PR の数",
    ],
    [
      "使えない項目が 2 つ",
      { weeks: [week(1, 8)], people: 0 },
      "週の日数・人数",
    ],
  ])("%sなら、どの案件のどの項目かを伝えて止まる", (_, wrong, items) => {
    expect(() => draw([project(), project({ name: "B", ...wrong })])).toThrow(
      new Error(`着手のペースの推定に使えない値がある: B の${items}`),
    );
  });

  test("案件が無いか、同じ名前の案件が 2 つあれば、止まる", () => {
    expect(() => draw([])).toThrow("元にする案件が無い");
    expect(() => draw([project(), project()])).toThrow("同じ名前");
  });
});

describe("週ごとの変動の大きさ", () => {
  test("7 日そろった週の、作業単位に直した件数のばらつきから決める", () => {
    // 作業単位に直すと 0・4・8。平均 4、分散 16 なので、d = (16 - 4) ÷ 16 = 0.75
    expect(
      weeklyVariation({
        weeks: [week(50, 6), week(0), week(8), week(16)],
        pullRequestsPerWorkUnit: [1, 3],
      }),
    ).toBeCloseTo((3 * 0.15 + 3 * 0.75) / 6, 10);
  });

  test("ばらつきが偶然の範囲より小さければ、0 として寄せる", () => {
    expect(weeklyVariation({ weeks: [week(4), week(4), week(4)] })).toBeCloseTo(
      (3 * 0.15) / 6,
      10,
    );
  });

  test.each([
    ["7 日そろった週が 2 つ以下", [week(0), week(20), week(5, 6)]],
    ["7 日そろった週がすべて 0 件", [week(9, 3), week(0), week(0), week(0)]],
    ["数える日が無い", []],
  ])("%sなら、0.15 にする", (_, weeks) => {
    expect(weeklyVariation({ weeks })).toBe(0.15);
  });
});

describe("いつも成り立つはずの性質", () => {
  const ratio = (rest: Partial<ReferenceProject>) =>
    medianRate([project(rest)]) / medianRate([project()]);

  test("十分な件数があれば、1 人あたりのペースは、件数から割り出した値に近くなる", () => {
    // 32 件 ÷ 1.5 ÷（2 人 × 56 日）
    const expected = 32 / 1.5 / (2 * 56);
    expect(medianRate([project()]) / expected).toBeGreaterThan(0.9);
    expect(medianRate([project()]) / expected).toBeLessThan(1.1);
  });

  // 件数が多ければ、ペースの不確かさは、週ごとの変動をならしたものと、作業単位あたりの PR の数の誤差の和になる
  const steady = Array.from({ length: 200 }, () => 1);
  test.each([
    ["週ごとの変動: 1 週だけ数えた", 1, steady, 0.15],
    // d′ = 3 × 0.15 ÷ (3 + 4) を、4 週でならす
    ["週ごとの変動: むらの無い 4 週を数えた", 4, steady, 0.45 / 7 / 4],
    // 平均 3、分散 8 なので、c = 8 ÷ 9。v = (3 × 0.5 + 2 × c) ÷ 5 を、2 つの作業単位で割る
    ["PR の数の誤差: 作業単位が 2 つ", 200, [1, 5], (1.5 + 16 / 9) / 5 / 2],
    ["PR の数の誤差: 作業単位が 1 つなら、0.5 とみなす", 200, [2], 0.5],
  ])(
    "件数が多いときの、ペースの不確かさの大きさ（%s）",
    (_, count, pullRequestsPerWorkUnit, variance) => {
      const counted = project({
        weeks: Array.from({ length: count }, () => week(50_000)),
        pullRequestsPerWorkUnit,
      });
      const rates = draw([counted], 20_000).map(
        (d) => d.projects.get("A")?.logRate ?? Number.NaN,
      );
      const mean = rates.reduce((a, b) => a + b) / rates.length;
      const squares = rates.reduce((total, v) => total + (v - mean) ** 2, 0);
      const found = squares / rates.length / variance;
      expect(found).toBeGreaterThan(0.85);
      expect(found).toBeLessThan(1.1);
    },
  );

  test("人数が 2 倍なら、1 人あたりのペースは約半分になる", () => {
    expect(ratio({ people: 4 })).toBeGreaterThan(0.45);
    expect(ratio({ people: 4 })).toBeLessThan(0.58);
  });

  test("作業単位あたりの PR が 2 倍なら、ペースは約半分になる", () => {
    const halved = ratio({ pullRequestsPerWorkUnit: [2, 4, 2, 4] });
    expect(halved).toBeGreaterThan(0.45);
    expect(halved).toBeLessThan(0.6);
  });

  test("件数の情報が無い案件のペースは、ほかの案件に合わせて動く", () => {
    const empty = project({
      name: "B",
      weeks: [],
      pullRequestsPerWorkUnit: [],
    });
    const busy = project({ weeks: Array.from({ length: 8 }, () => week(60)) });
    expect(medianRate([busy, empty], "B")).toBeGreaterThan(
      2 * medianRate([project(), empty], "B"),
    );
  });

  test("0 件の週が長く続くほど、ペースは遅くなる", () => {
    const idle = (count: number) =>
      medianRate([
        project({
          weeks: Array.from({ length: count }, () => week(0)),
          pullRequestsPerWorkUnit: [],
        }),
      ]);
    expect(idle(8)).toBeLessThan(idle(1) * 0.7);
  });
});

test("0 や端の値をどう組み合わせても、ペースは 0 より大きい有限の値になる", () => {
  const weekSets = [
    [],
    [week(0, 1)],
    [week(1, 1)],
    [week(2_000)],
    [week(0), week(0), week(0)],
    [week(0), week(0), week(2_000)],
    [week(1, 1), ...Array.from({ length: 25 }, (_, i) => week(i % 2))],
    Array.from({ length: 26 }, () => week(77)),
  ];
  const unitSets = [[1], [1, 1], [1, 300], [300], [1, 1, 1, 40]];
  const random = createRandom(3);
  let tried = 0;
  for (const weeks of weekSets) {
    for (const pullRequestsPerWorkUnit of unitSets) {
      for (const people of [0.1, 1, 500]) {
        for (const others of [[], [project({ name: "B" })]]) {
          const target = project({ weeks, pullRequestsPerWorkUnit, people });
          for (const d of sampleStartRateModel(
            [target, ...others],
            random,
            3,
          )) {
            for (const name of ["A", undefined]) {
              for (const targetCount of [1, 300]) {
                const rate = sampleStartRate(d, random, {
                  teamSize: 0.5,
                  targetCount,
                  project: name,
                });
                tried++;
                if (!(rate > 0 && Number.isFinite(rate))) {
                  expect.fail(JSON.stringify({ target, name, rate }));
                }
              }
            }
          }
        }
      }
    }
  }
  expect(tried).toBe(8 * 5 * 3 * 2 * 3 * 2 * 2);
});

describe("1 回の試行で使うペース", () => {
  const still: StartRateDraw = {
    commonLogRate: Math.log(0.2),
    logRateSd: 0,
    projects: new Map([
      ["A", { logRate: Math.log(0.1), weeklyVariation: 0.5 }],
    ]),
    meanWeeklyVariation: 0,
  };
  const logs = (
    d: StartRateDraw,
    input: { teamSize: number; targetCount: number; project?: string },
  ) => {
    const random = createRandom(1);
    const values = Array.from({ length: 20_000 }, () =>
      Math.log(sampleStartRate(d, random, input)),
    );
    const mean = values.reduce((a, b) => a + b) / values.length;
    const squares = values.reduce((total, v) => total + (v - mean) ** 2, 0);
    return { mean, variance: squares / values.length };
  };

  test.each([
    // 1 日 0.3 件なので、21 件の着手に 10 週かかる
    ["着手に 10 週かかる", 21, 10],
    // 1 週に満たないときは、1 週とみなす
    ["着手に 1 週かからない", 1, 1],
  ])(
    "継続案件は、その案件のペースに今回の人数を掛け、週ごとの変動を加える。%sとき",
    (_, targetCount, weeks) => {
      const found = logs(still, { teamSize: 3, targetCount, project: "A" });
      expect(found.mean).toBeCloseTo(Math.log(0.3), 1);
      expect(found.variance / Math.log(1 + 0.5 / weeks)).toBeCloseTo(1, 1);
    },
  );

  test("新規案件は、共通の値のまわりから新しく選び、渡された案件の平均の変動を加える", () => {
    const input = { teamSize: 2, targetCount: 1 };
    expect(logs(still, input)).toEqual({
      mean: expect.closeTo(Math.log(0.4), 8),
      variance: expect.closeTo(0, 8),
    });
    const spread = logs({ ...still, logRateSd: 2 }, input);
    expect(spread.variance / 4).toBeCloseTo(1, 1);
    const weekly = logs({ ...still, meanWeeklyVariation: 0.3 }, input);
    expect(weekly.variance / Math.log(1.3)).toBeCloseTo(1, 1);
  });

  test("渡された案件の、週ごとの変動を平均する", () => {
    const steady = project({ weeks: [week(4), week(4), week(4)] });
    const [d] = draw([steady, project({ name: "B", weeks: [] })], 1);
    expect(d.meanWeeklyVariation).toBeCloseTo((0.075 + 0.15) / 2, 10);
  });

  test.each([
    ["0 人", { teamSize: 0 }, "今回の人数"],
    ["負の人数", { teamSize: -2 }, "今回の人数"],
    ["数でない人数", { teamSize: Number.NaN }, "今回の人数"],
    ["無限の人数", { teamSize: Number.POSITIVE_INFINITY }, "今回の人数"],
    ["対象が 0 件", { targetCount: 0 }, "対象の数"],
    ["対象が負の件数", { targetCount: -1 }, "対象の数"],
    ["対象が整数でない件数", { targetCount: 1.5 }, "対象の数"],
    [
      "どちらも使えない",
      { teamSize: 0, targetCount: 0 },
      "今回の人数・対象の数",
    ],
  ])("%sなら、どの項目かを伝えて止まる", (_, wrong, items) => {
    expect(() =>
      sampleStartRate(still, createRandom(1), {
        teamSize: 1,
        targetCount: 1,
        ...wrong,
      }),
    ).toThrow(new Error(`着手のペースを選べない値がある: ${items}`));
  });

  test("継続案件が元にする案件に無ければ、新規案件とみなさずに止まる", () => {
    expect(() =>
      sampleStartRate(still, createRandom(1), {
        teamSize: 1,
        targetCount: 1,
        project: "無い案件",
      }),
    ).toThrow("継続案件が無い: 無い案件");
  });
});
