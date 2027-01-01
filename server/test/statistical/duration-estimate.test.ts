import { describe, expect, test } from "vitest";
import {
  type DurationEstimateInput,
  type Risk,
  simulateDurations,
} from "../../src/duration-estimate.js";
import { createRandom, type Random } from "../../src/random.js";
import { quantiles, unit } from "../duration-model.js";
import references from "../reference/duration-estimate.json" with {
  type: "json",
};
import durationModel from "../reference/duration-model.json" with {
  type: "json",
};
import startRateModel from "../reference/start-rate-model.json" with {
  type: "json",
};

describe("別の実装との突き合わせ（test/reference/duration_estimate.py）", () => {
  test.each(references)("$name", ({ project, risks, days, ...rest }) => {
    const found = quantiles([
      ...simulateDurations(
        {
          ...rest,
          project: project ?? undefined,
          risks: risks as Risk[],
          units: durationModel.units,
          sizeClassCount: 3,
          referenceProjects: startRateModel.projects,
          seed: 1,
        },
        60_000,
      ),
    ]);
    const gaps = found.map((value, i) => Math.abs(value / days[i] - 1));
    expect(Math.max(...gaps)).toBeLessThan(0.04);
  });
});

describe("正解の分かるデータ", () => {
  const RUNS = 600;
  const TRIALS = 200;
  const PEOPLE = 2;

  /** 平均が mean のポアソン分布。間隔を足していき、mean を超えるまでの数を数える */
  const poisson = (mean: number, random: Random) => {
    let count = 0;
    for (let at = random.exponential(); at < mean; at += random.exponential()) {
      count++;
    }
    return count;
  };

  /**
   * 正解を推定の始めに置く分布から選び、実績と、これから作業する対象の実際の日数を作る。
   * ほかの分布から選ぶと、計算が正しくても、狙いどおりの割合にはならない
   */
  const simulateTruth = (
    random: Random,
    isContinuing: boolean,
    projectCount: number,
  ) => {
    const { normal, gamma } = random;
    const baselineSd = Math.sqrt(0.5 / gamma(2));
    const periodSd = Math.sqrt(0.5 / gamma(2));
    const residualSd = Math.sqrt(3 / gamma(2));
    const correlation = random.uniform() * 0.95;
    const sizeEffects = [-0.7 - 0.7 * normal(), 0, 0.7 + 0.7 * normal()];
    const commonBaseline = 3 * normal();
    const commonLogRate = Math.log(0.1) + 1.5 * normal();
    const logRateSd = Math.sqrt(1 / gamma(2));
    const createProject = () => {
      const baseline = commonBaseline + baselineSd * normal();
      const logRate = commonLogRate + logRateSd * normal();
      let effect = periodSd * normal();
      let taken = 0;
      return {
        nextDays: (sizeClass: number) => {
          if (taken > 0 && taken % 10 === 0) {
            effect =
              correlation * effect +
              periodSd * Math.sqrt(1 - correlation ** 2) * normal();
          }
          taken++;
          const log =
            baseline + effect + sizeEffects[sizeClass] + residualSd * normal();
          return Math.max(0, Math.exp(log) - 1 / 24);
        },
        // 週ごとに、平均 1・分散 0.15 で変わる、1 日のペース
        nextWeekRate: () =>
          (Math.exp(logRate) * PEOPLE * gamma(1 / 0.15)) / (1 / 0.15),
      };
    };

    const projects = Array.from({ length: projectCount }, (_, i) => ({
      name: `案件${i}`,
      ...createProject(),
    }));
    const units = projects.flatMap(({ name, nextDays }) =>
      Array.from({ length: 20 }, (_, i) => {
        const sizeClass = Math.floor(random.uniform() * 3);
        return unit(nextDays(sizeClass), {
          project: name,
          sizeClass,
          endedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
        });
      }),
    );
    const referenceProjects = projects.map(({ name, nextWeekRate }) => ({
      name,
      people: PEOPLE,
      weeks: Array.from({ length: 8 }, () => ({
        days: 7,
        pullRequestCount: poisson(nextWeekRate() * 7, random),
      })),
      pullRequestsPerWorkUnit: Array<number>(20).fill(1),
    }));

    const current = isContinuing ? projects[0] : createProject();
    const targets = Array.from({ length: 15 }, () =>
      Math.floor(random.uniform() * 3),
    );
    let startedAt = 0;
    let weekEnd = 7;
    let rate = current.nextWeekRate();
    let actual = 0;
    for (const [i, sizeClass] of targets.entries()) {
      // 週をまたぐたびに、その週のペースで進め直す
      let rest = i === 0 ? 0 : random.exponential();
      while (rest > (weekEnd - startedAt) * rate) {
        rest -= (weekEnd - startedAt) * rate;
        startedAt = weekEnd;
        weekEnd += 7;
        rate = current.nextWeekRate();
      }
      startedAt += rest / rate;
      actual = Math.max(actual, startedAt + current.nextDays(sizeClass));
    }
    const input: Omit<DurationEstimateInput, "seed"> = {
      targets,
      units,
      sizeClassCount: 3,
      referenceProjects,
      teamSize: PEOPLE,
      project: isContinuing ? projects[0].name : undefined,
      risks: [],
    };
    return { input, actual };
  };

  test.each([
    ["継続案件", true],
    ["新規案件", false],
  ])("正解が収まる割合が、狙いの割合と合う: %s", (_, isContinuing) => {
    const random = createRandom(7);
    const within = { p15: 0, p50: 0, p85: 0 };
    for (let run = 0; run < RUNS; run++) {
      const { input, actual } = simulateTruth(
        random,
        isContinuing,
        [1, 3, 6][run % 3],
      );
      const [p15, p50, p85] = quantiles([
        ...simulateDurations({ ...input, seed: run }, TRIALS),
      ]);
      if (actual <= p15) within.p15++;
      if (actual <= p50) within.p50++;
      if (actual <= p85) within.p85++;
    }
    // 600 回では、偶然のずれの標準偏差は、大きくて 0.02
    for (const [key, share] of [
      ["p15", 0.15],
      ["p50", 0.5],
      ["p85", 0.85],
    ] as const) {
      expect(Math.abs(within[key] / RUNS - share), key).toBeLessThan(0.06);
    }
  });
});
