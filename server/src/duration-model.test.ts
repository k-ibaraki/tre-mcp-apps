import { describe, expect, test } from "vitest";
import reference from "../test/reference/duration-model.json" with {
  type: "json",
};
import {
  createDurationSampler,
  type DurationDraw,
  type DurationWorkUnit,
  sampleDurationModel,
} from "./duration-model.js";
import { createRandom, type Random } from "./random.js";

const unit = (
  durationDays: number,
  rest: Partial<DurationWorkUnit> = {},
): DurationWorkUnit => ({
  project: "A",
  sizeClass: 1,
  isScheduledPr: false,
  durationDays,
  endedAt: "2026-12-01T00:00:00Z",
  ...rest,
});

const quantiles = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.15, 0.5, 0.85].map((p) => sorted[Math.floor(p * sorted.length)]);
};

/** order 番目の対象の日数を、組ごとに 1 つずつ選ぶ。project が無ければ、新規案件にする */
function predict(
  draws: DurationDraw[],
  random: Random,
  {
    project,
    sizeClass = 1,
    order = 1,
  }: { project?: string; sizeClass?: number; order?: number } = {},
): number[] {
  return draws.map((draw) => {
    const next = createDurationSampler(draw, random, project);
    for (let i = 1; i < order; i++) next(sizeClass);
    return next(sizeClass);
  });
}

describe("別の実装との突き合わせ（test/reference/duration_model.py）", () => {
  const random = createRandom(1);
  const draws = [...sampleDurationModel(reference.units, 3, random, 20_000)];

  test("推定した値の分布が合う", () => {
    const ours: Record<keyof typeof reference.parameters, number[]> = {
      commonBaseline: draws.map((d) => d.commonBaseline),
      baselineSd: draws.map((d) => d.baselineSd),
      periodSd: draws.map((d) => d.periodSd),
      periodCorrelation: draws.map((d) => d.periodCorrelation),
      residualSd: draws.map((d) => d.residualSd),
      small: draws.map((d) => d.sizeEffects[0]),
      large: draws.map((d) => d.sizeEffects[2]),
      scheduledPrEffect: draws.map((d) => d.scheduledPrEffect),
    };
    const gaps = Object.entries(reference.parameters).flatMap(([key, theirs]) =>
      quantiles(ours[key as keyof typeof ours]).map((value, i) =>
        Math.abs(value - theirs[i]),
      ),
    );
    expect(gaps).toHaveLength(24);
    expect(Math.max(...gaps)).toBeLessThan(0.03);
    expect(draws.every((d) => d.sizeEffects[1] === 0)).toBe(true);
  });

  test("対象の日数の分布が合う。継続案件・新規案件と、時期をまたいだ 15 件目でも合う", () => {
    const gaps = Object.entries(reference.days).flatMap(([key, theirs]) => {
      const [project, sizeClass, order] = key.split("-");
      const days = predict(draws, random, {
        project: project === "new" ? undefined : project,
        sizeClass: Number(sizeClass),
        order: Number(order),
      });
      return quantiles(days).map((value, i) =>
        Math.abs(Math.log(value / theirs[i])),
      );
    });
    expect(gaps).toHaveLength(72);
    expect(Math.max(...gaps)).toBeLessThan(0.06);
    // GitHub Actions では、手元の 2 倍以上かかることがある
  }, 30_000);
});

test("正解の分かるデータで、正解が、推定した分布の中に均等に散らばる", () => {
  const random = createRandom(5);
  const { normal, uniform, gamma } = random;
  const inverseGamma = (scale: number) => scale / gamma(2);
  const rounds = 400;
  const draws = 200;
  const ranks = Array.from({ length: rounds }, (_, round) => {
    const baselineSd = Math.sqrt(inverseGamma(0.5));
    const periodSd = Math.sqrt(inverseGamma(0.5));
    const residualSd = Math.sqrt(inverseGamma(3));
    const rho = uniform() * 0.95;
    const sizeEffects = [-0.7 - 0.7 * normal(), 0, 0.7 + 0.7 * normal()];
    const scheduled = 1.5 * normal();
    const common = 10 + 3 * normal();
    const advance = (effect: number) =>
      rho * effect + periodSd * Math.sqrt(1 - rho ** 2) * normal();

    const units: DurationWorkUnit[] = [];
    let answer = 0;
    const projectCount = [1, 3, 6][round % 3];
    for (let p = 0; p < projectCount; p++) {
      const baseline = common + baselineSd * normal();
      let effect = periodSd * normal();
      // 古いほうの端数（5 件）の後に、10 件ずつの時期が続く
      const count = [5, 15, 35][Math.floor(round / 3) % 3];
      for (let i = 0; i < count; i++) {
        if (i % 10 === 5) effect = advance(effect);
        const sizeClass = Math.floor(uniform() * 3);
        const isScheduledPr = uniform() < 0.2;
        units.push(
          unit(
            Math.exp(
              baseline +
                effect +
                sizeEffects[sizeClass] +
                (isScheduledPr ? scheduled : 0) +
                residualSd * normal(),
            ),
            {
              project: `p${p}`,
              sizeClass,
              isScheduledPr,
              endedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
            },
          ),
        );
      }
      answer = Math.exp(
        baseline + advance(effect) + sizeEffects[2] + residualSd * normal(),
      );
    }
    const found = [...sampleDurationModel(units, 3, random, draws)];
    const last = { project: `p${projectCount - 1}`, sizeClass: 2 };
    const shareBelow = (values: number[], truth: number) =>
      values.filter((value) => value < truth).length / draws;
    return {
      days: shareBelow(predict(found, random, last), answer),
      residualSd: shareBelow(
        found.map((d) => d.residualSd),
        residualSd,
      ),
      large: shareBelow(
        found.map((d) => d.sizeEffects[2]),
        sizeEffects[2],
      ),
      scheduled: shareBelow(
        found.map((d) => d.scheduledPrEffect),
        scheduled,
      ),
    };
  });
  // 400 回では、偶然のずれの標準偏差は、大きくて 0.025
  for (const key of ["days", "residualSd", "large", "scheduled"] as const) {
    for (const p of [0.15, 0.5, 0.85]) {
      const share = ranks.filter((rank) => rank[key] < p).length / rounds;
      expect(Math.abs(share - p), `${key} の ${p}`).toBeLessThan(0.075);
    }
  }
}, 60_000);

describe("極端な入力", () => {
  const same = (count: number, days: number) =>
    Array.from({ length: count }, () => unit(days));
  test.each<[string, DurationWorkUnit[], number]>([
    ["1 件だけ", [unit(3)], 3],
    ["すべて同じ日数で、同じ時刻に終わった", same(40, 3), 3],
    ["0 日だけ", same(12, 0), 3],
    ["0 日と 3 年が混じる", [...same(5, 0), ...same(5, 1000)], 3],
    ["定期的な自動 PR だけ", [unit(1, { isScheduledPr: true })], 3],
    ["大きさの区分が 1 つ", [unit(3, { sizeClass: 0 })], 1],
    ["大きさの区分が 2 つ", [unit(3)], 2],
    ["大きさの区分が 5 つ", [unit(3, { sizeClass: 4 })], 5],
  ])("%s でも、数でない値や負の値を出さない", (_, units, sizeClassCount) => {
    const random = createRandom(1);
    const draws = [...sampleDurationModel(units, sizeClassCount, random, 500)];
    for (const project of ["A", undefined]) {
      const days = Array.from({ length: sizeClassCount }, (_, sizeClass) =>
        predict(draws, random, { project, sizeClass, order: 11 }),
      ).flat();
      expect(days.every((value) => value >= 0 && value < Infinity)).toBe(true);
    }
  });

  test("日数の分かる作業単位が 1 件も無ければ、推定しない", () => {
    expect(() => sampleDurationModel([], 3, createRandom(1), 1).next()).toThrow(
      "日数の分かる作業単位が無い",
    );
  });

  // エラーの文はエージェントに届きうるので、実績の日数や終了日時を入れない
  test.each<[string, Partial<DurationWorkUnit>, string]>([
    ["負の日数", { durationDays: -1 }, "日数"],
    ["数でない日数", { durationDays: Number.NaN }, "日数"],
    ["無限の日数", { durationDays: Number.POSITIVE_INFINITY }, "日数"],
    ["日時として読めない終了日時", { endedAt: "" }, "終了日時"],
    ["負の、大きさの区分", { sizeClass: -1 }, "大きさの区分"],
    ["段階の数を超える、大きさの区分", { sizeClass: 3 }, "大きさの区分"],
    ["整数でない、大きさの区分", { sizeClass: 0.5 }, "大きさの区分"],
    [
      "使えない項目が 2 つ",
      { sizeClass: 3, endedAt: "" },
      "大きさの区分・終了日時",
    ],
  ])(
    "%s が混じっていたら、値は出さずに、何件目のどの項目かを伝えて止まる",
    (_, wrong, items) => {
      const units = [unit(3), unit(3, wrong)];
      expect(() =>
        sampleDurationModel(units, 3, createRandom(1), 1).next(),
      ).toThrow(
        new Error(`日数の推定に使えない作業単位がある: 2 件目の${items}`),
      );
    },
  );

  test.each([-1, 3, 0.5])(
    "推定に無い大きさの区分（%d）の対象は、選ばない",
    (sizeClass) => {
      const random = createRandom(1);
      const [draw] = sampleDurationModel([unit(3)], 3, random, 1);
      expect(() => createDurationSampler(draw, random)(sizeClass)).toThrow(
        "推定に無い大きさの区分",
      );
    },
  );

  test.each([
    [2, 0],
    [4, 1],
    [3, 1],
  ])(
    "大きさの区分が %d つなら、真ん中（偶数なら小さいほう）の %d を基準の 0 にする",
    (sizeClassCount, middle) => {
      const random = createRandom(1);
      const [draw] = sampleDurationModel([unit(3)], sizeClassCount, random, 1);
      const isZero = draw.sizeEffects.map((effect) => Math.abs(effect) < 1e-12);
      expect(isZero).toEqual(
        isZero.map((_, sizeClass) => sizeClass === middle),
      );
    },
  );

  test("1 件だけでも、中央の値は、その日数から桁違いにずれない", () => {
    const random = createRandom(1);
    const draws = [...sampleDurationModel([unit(5)], 3, random, 4_000)];
    const [low, middle, high] = quantiles(
      predict(draws, random, { project: "A" }),
    );
    expect(middle).toBeGreaterThan(2.5);
    expect(middle).toBeLessThan(10);
    expect(high / low).toBeGreaterThan(10);
  });
});

describe("いつも成り立つはずの性質", () => {
  const SIZES = [0, 1, 2, 3, 4];
  const units = Array.from({ length: 60 }, (_, i) =>
    unit(2 ** (i % 5) * (1 + (i % 3)), {
      project: i % 2 ? "A" : "B",
      sizeClass: i % 5,
      endedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    }),
  );
  const medians = (input: DurationWorkUnit[], project = "A") => {
    const random = createRandom(1);
    const draws = [...sampleDurationModel(input, 5, random, 4_000)];
    return SIZES.map(
      (sizeClass) =>
        quantiles(predict(draws, random, { project, sizeClass }))[1],
    );
  };

  test("大きい区分ほど長くかかった実績なら、見積もる日数も、区分の順に長くなる", () => {
    const found = medians(units);
    expect(found).toEqual(found.toSorted((a, b) => a - b));
    // 区分が 1 つ上がるごとに 2 倍の実績
    expect(found[4] / found[0]).toBeGreaterThan(10);
    expect(found[4] / found[0]).toBeLessThan(25);
  });

  test("実績の日数がすべて 10 倍なら、見積もる日数も約 10 倍になる", () => {
    const before = medians(units);
    const after = medians(
      units.map((u) => ({ ...u, durationDays: u.durationDays * 10 })),
    );
    for (const sizeClass of SIZES) {
      const ratio = after[sizeClass] / before[sizeClass];
      expect(ratio).toBeGreaterThan(9);
      expect(ratio).toBeLessThan(11);
    }
  });

  test("渡す順を変えても、終わった順が同じなら、ほぼ同じ結果になる", () => {
    // 新しいものほど遅い実績にして、終わった順を取り違えると結果が変わるようにする
    const slowing = units.map((u, i) => ({
      ...u,
      durationDays: u.durationDays * (i >= 40 ? 8 : 1),
    }));
    const before = medians(slowing);
    const mixed = slowing.map((_, i) => slowing[(i * 7) % slowing.length]);
    for (const order of [slowing.toReversed(), mixed]) {
      const after = medians(order);
      for (const sizeClass of SIZES) {
        const gap = Math.log(after[sizeClass] / before[sizeClass]);
        expect(Math.abs(gap)).toBeLessThan(0.15);
      }
    }
  });

  // 終了日時が同じものを時期の途中で区切ると、どれが新しい時期に入るかが、渡す順で決まってしまう
  test.each<[string, (i: number) => string]>([
    ["全件が同じ", () => "2026-12-01T00:00:00Z"],
    [
      "表記だけが違い、どれも同じ",
      (i) => (i % 2 ? "2026-12-01T00:00:00Z" : "2026-12-01T09:00:00+09:00"),
    ],
    [
      "新しいほうから 10 件目の前後で同じ",
      (i) => `2026-12-0${i < 5 ? 3 : i < 25 ? 2 : 1}T00:00:00Z`,
    ],
    [
      "新しいほうから 20 件目の前後で同じ",
      (i) => `2026-12-0${i < 10 ? 3 : 2}T00:00:00Z`,
    ],
  ])(
    "終了日時が%sなら、渡す順を変えても、推定した値は変わらない",
    (_, endedAt) => {
      const tied = Array.from({ length: 30 }, (_, i) =>
        unit(1.15 ** i, { endedAt: endedAt(i) }),
      );
      // 時期の分け方が同じなら、同じ種で推定した値は、計算の誤差を除いて同じになる
      const estimate = (input: DurationWorkUnit[]) => {
        const [draw] = sampleDurationModel(input, 3, createRandom(1), 1);
        const { commonBaseline, baselineSd, periodSd, residualSd } = draw;
        const own = draw.projects.get("A");
        return [
          commonBaseline,
          baselineSd,
          periodSd,
          residualSd,
          own?.baseline,
          own?.lastPeriodEffect,
        ].map((value) => value?.toFixed(6));
      };
      expect(estimate(tied.toReversed())).toEqual(estimate(tied));
    },
  );

  test("1 割が極端に長い実績なら、見積もりでも 1 割近くが極端に長くなる", () => {
    const longShare = (count: number) => {
      const random = createRandom(1);
      const input = Array.from({ length: count }, (_, i) =>
        unit(i % 10 === 0 ? 60 : 1, { sizeClass: 0 }),
      );
      const draws = [...sampleDurationModel(input, 1, random, 10_000)];
      const days = predict(draws, random, { project: "A", sizeClass: 0 });
      return days.filter((value) => value > 15).length / days.length;
    };
    // 正規分布だけで選ぶと、4% ほどになる
    expect(longShare(200)).toBeGreaterThan(0.092);
    expect(longShare(200)).toBeLessThan(0.11);
    // 実績が少なくても、正規分布に寄りすぎない
    expect(longShare(20)).toBeGreaterThan(0.08);
  });

  test("最近の作業が遅ければ、古い作業が遅いときより、長く見積もる", () => {
    const shifted = (isSlow: (i: number) => boolean) =>
      medians(
        units.map((u, i) => ({
          ...u,
          durationDays: u.durationDays * (isSlow(i) ? 8 : 1),
        })),
      )[1];
    expect(shifted((i) => i >= 40)).toBeGreaterThan(
      shifted((i) => i < 20) * 1.3,
    );
  });
});

describe("1 回の試行の中で、対象どうしが同じ値を使う", () => {
  // ばらつきを 0 にしておき、確かめたいものだけを動かす
  const still: DurationDraw = {
    commonBaseline: 0,
    baselineSd: 0,
    periodSd: 0,
    periodCorrelation: 0.5,
    residualSd: 0,
    sizeEffects: [0],
    scheduledPrEffect: 0,
    projects: new Map([["A", { baseline: 1, lastPeriodEffect: 8 }]]),
    residuals: new Float64Array(1),
  };
  const take = (next: (sizeClass: number) => number, count: number) =>
    Array.from({ length: count }, () => Math.log(next(0) + 1 / 24));
  const spread = (values: number[]) => {
    const mean = values.reduce((a, b) => a + b) / values.length;
    const squares = values.reduce((total, v) => total + (v - mean) ** 2, 0);
    return { mean, sd: Math.sqrt(squares / values.length) };
  };

  test("継続案件は、最初の 10 件を最後の時期の次とし、10 件ごとに時期を 1 つ進める", () => {
    const logs = take(createDurationSampler(still, createRandom(1), "A"), 25);
    // 1 つ進むごとに、変動が半分になる
    const expected = logs.map(
      (_, i) => 1 + 8 * 0.5 ** (Math.floor(i / 10) + 1),
    );
    for (const [i, log] of logs.entries()) {
      expect(log, `${i + 1} 件目`).toBeCloseTo(expected[i], 8);
    }
  });

  test("新規案件の基準値は、試行の始めに 1 度だけ選び、どの対象にも同じ値を使う", () => {
    const random = createRandom(1);
    const baselines = Array.from({ length: 2_000 }, () => {
      const logs = take(
        // 共通の基準値を上げて、0 日に丸まらないようにする
        createDurationSampler(
          { ...still, commonBaseline: 20, baselineSd: 2 },
          random,
        ),
        20,
      );
      expect(Math.max(...logs) - Math.min(...logs)).toBeLessThan(1e-8);
      return logs[0];
    });
    const { mean, sd } = spread(baselines);
    expect(Math.abs(mean - 20)).toBeLessThan(0.2);
    expect(Math.abs(sd - 2)).toBeLessThan(0.15);
  });

  test("実績の残差を使う確率と、残差ごとの重みは、試行の始めに 1 度だけ選び、どの対象にも同じ値を使う", () => {
    // 正規分布からは出ない ±10 を残差にして、どちらから選んだかを見分ける
    const residuals = Float64Array.from({ length: 10 }, (_, i) =>
      i < 5 ? 10 : -10,
    );
    const random = createRandom(1);
    const trials = Array.from({ length: 2_000 }, () => {
      const logs = take(
        // 共通の基準値を上げて、-10 でも 0 日に丸まらないようにする
        createDurationSampler(
          { ...still, commonBaseline: 20, residualSd: 1, residuals },
          random,
        ),
        400,
      ).map((log) => log - 20);
      const long = logs.filter((log) => log > 7).length;
      const short = logs.filter((log) => log < -7).length;
      return { share: (long + short) / 400, weight: long / (long + short) };
    });
    // 確率は Beta(10, 10)、10 件のうち 5 件の重みの合計は Beta(5, 5) に従う
    const share = spread(trials.map((t) => t.share));
    expect(Math.abs(share.mean - 0.5)).toBeLessThan(0.02);
    expect(Math.abs(share.sd - 0.11)).toBeLessThan(0.015);
    const weight = spread(trials.map((t) => t.weight));
    expect(Math.abs(weight.mean - 0.5)).toBeLessThan(0.02);
    expect(Math.abs(weight.sd - 0.154)).toBeLessThan(0.015);
  });

  test("実績の無い継続案件は、新規案件と同じに扱う", () => {
    const draw = { ...still, baselineSd: 1, periodSd: 1, residualSd: 1 };
    const of = (project?: string) =>
      take(createDurationSampler(draw, createRandom(1), project), 25);
    expect(of("実績の無い案件")).toEqual(of());
    expect(of("A")).not.toEqual(of());
  });
});
