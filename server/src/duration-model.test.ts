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
  });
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
}, 30_000);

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
    const before = medians(units);
    const after = medians(units.toReversed());
    for (const sizeClass of SIZES) {
      expect(Math.log(after[sizeClass] / before[sizeClass])).toBeCloseTo(0, 0);
    }
  });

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
    // 正規分布だけで選ぶと、1% ほどになる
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
