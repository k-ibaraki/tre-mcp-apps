import { describe, expect, test } from "vitest";
import {
  type CorrectionFactor,
  type DurationEstimateInput,
  estimateDuration,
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
  test.each(references)(
    "$name",
    ({ project, risks, correctionFactor, days, ...rest }) => {
      const found = quantiles([
        ...simulateDurations(
          {
            ...rest,
            project: project ?? undefined,
            risks: risks as Risk[],
            correctionFactor: (correctionFactor ?? undefined) as
              | CorrectionFactor
              | undefined,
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
    },
  );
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
          return Math.max(1 / 24, Math.exp(log) - 1 / 24);
        },
        // 週ごとに、平均 1・分散 0.15 で変わる、1 日の着手のペース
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
      // 週をまたぐたびに、その週の着手のペースで進め直す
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

test("無作為に作った入力でも、いつも成り立つはずの性質が成り立つ", () => {
  const random = createRandom(3);
  const pick = <T>(...choices: T[]): T =>
    choices[Math.floor(random.uniform() * choices.length)];
  const times = <T>(count: number, create: (i: number) => T) =>
    Array.from({ length: count }, (_, i) => create(i));
  const anySize = () => pick(0, 1, 2);
  const anyRisk = (): Risk => {
    const days = times(3, () => pick(0, 3, 30 * random.uniform()));
    return {
      probability: pick(0, 1, random.uniform()),
      days: days.toSorted((a, b) => a - b) as Risk["days"],
    };
  };

  const createInput = (seed: number): DurationEstimateInput => {
    const names = times(pick(1, 2, 5), (i) => `案件${i}`);
    // 0 日や、同じ値だけの実績も混ぜる
    const center = pick(0, 0.1, 3, 40);
    const spread = pick(0, 1, 2);
    const weekCount = pick(0, 1, 3, 8, 26);
    return {
      targets: times(pick(1, 2, 9, 10, 30), anySize),
      units: times(pick(1, 2, 10, 60), (i) =>
        unit(center * Math.exp(spread * random.normal()), {
          project: pick(...names),
          sizeClass: anySize(),
          isScheduledPr: random.uniform() < 0.2,
          endedAt: new Date(Date.UTC(2026, 0, 1 + pick(0, i))).toISOString(),
        }),
      ),
      sizeClassCount: 3,
      referenceProjects: names.map((name) => {
        const busiest = pick(0, 1, 10, 100);
        const weeks = times(weekCount, (i) => ({
          days: i === weekCount - 1 ? pick(1, 7) : 7,
          // 端の週にしか PR が無いことも、まったく無いこともある
          pullRequestCount:
            i === 0 || i === weekCount - 1 || busiest !== 1
              ? Math.floor(busiest * random.uniform() * 1.5)
              : 0,
        }));
        return {
          name,
          weeks,
          people: pick(1, 1.5, 8),
          pullRequestsPerWorkUnit: times(pick(1, 2, 8), () => pick(1, 1, 5)),
        };
      }),
      teamSize: pick(1, 2.5, 10),
      project: pick(undefined, names[0]),
      risks: times(pick(0, 1, 3), anyRisk),
      correctionFactor: pick(undefined, [1, 1.25, 2], [0.5, 0.5, 3]),
      seed,
    };
  };

  for (let seed = 0; seed < 150; seed++) {
    const input = createInput(seed);
    const { targets, risks, teamSize } = input;
    const simulate = (rest: Partial<DurationEstimateInput>) =>
      simulateDurations({ ...input, ...rest }, 1_000);
    const median = (rest: Partial<DurationEstimateInput>) =>
      quantiles([...simulate(rest)])[1];
    const message = `seed ${seed}`;

    const before = simulate({});
    expect(
      before.every((d) => Number.isFinite(d) && d >= 0),
      message,
    ).toBe(true);
    const p50 = quantiles([...before])[1];
    const after = simulate({ risks: [...risks, anyRisk()] });
    expect(
      after.every((days, i) => days >= before[i]),
      message,
    ).toBe(true);
    // 対象の数と人数を変えると、週ごとの変動のならされ方も変わるので、わずかに前後する
    const more = median({ targets: [...targets, anySize()] });
    expect(more, message).toBeGreaterThanOrEqual(p50 * 0.97);
    const faster = median({ teamSize: teamSize * 1.5 });
    expect(faster, message).toBeLessThanOrEqual(p50 * 1.03);
  }
  // 1 万回の試行は時間がかかるので、件数を減らして確かめる
  for (let seed = 0; seed < 15; seed++) {
    const { uncorrected, corrected } = estimateDuration(createInput(seed));
    for (const { p50, p85, p95 } of [uncorrected, corrected ?? uncorrected]) {
      expect(p85, `seed ${seed}`).toBeGreaterThanOrEqual(p50);
      expect(p95, `seed ${seed}`).toBeGreaterThanOrEqual(p85);
    }
  }
});
