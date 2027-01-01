import { describe, expect, test } from "vitest";
import {
  type DurationWorkUnit,
  sampleDurationModel,
} from "../../src/duration-model.js";
import { createRandom } from "../../src/random.js";
import { predict, quantiles, unit } from "../duration-model.js";
import reference from "../reference/duration-model.json" with { type: "json" };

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
});
