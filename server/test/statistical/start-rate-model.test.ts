import { describe, expect, test } from "vitest";
import { createRandom } from "../../src/random.js";
import {
  type ReferenceProject,
  sampleStartRate,
  sampleStartRateModel,
} from "../../src/start-rate-model.js";
import { quantiles } from "../duration-model.js";
import reference from "../reference/start-rate-model.json" with {
  type: "json",
};

describe("別の実装との突き合わせ（test/reference/start_rate_model.py）", () => {
  const draws = [
    ...sampleStartRateModel(reference.projects, createRandom(1), 60_000),
  ];
  const gaps = (values: number[], theirs: number[]) =>
    quantiles(values).map((value, i) => Math.abs(value - theirs[i]));

  test("週ごとの変動の大きさが合う", () => {
    const [draw] = draws;
    const ours = {
      ...Object.fromEntries(
        [...draw.projects].map(([name, p]) => [name, p.weeklyVariation]),
      ),
      new: draw.meanWeeklyVariation,
    };
    expect(Object.keys(ours)).toEqual(Object.keys(reference.weeklyVariation));
    for (const [name, theirs] of Object.entries(reference.weeklyVariation)) {
      expect(ours[name as keyof typeof ours], name).toBeCloseTo(theirs, 5);
    }
  });

  test("共通の値と、案件ごとのばらつきの分布が合う", () => {
    const found = [
      ...gaps(
        draws.map((d) => d.commonLogRate),
        reference.commonLogRate,
      ),
      ...gaps(
        draws.map((d) => d.logRateSd),
        reference.logRateSd,
      ),
    ];
    expect(Math.max(...found)).toBeLessThan(0.03);
  });

  test("今回のペースの分布が合う。1 件も終わっていない案件・数える日が無い案件・新規案件でも合う", () => {
    const random = createRandom(2);
    const { teamSize, targetCount } = reference;
    for (const [name, theirs] of Object.entries(reference.logPace)) {
      const project = name === "new" ? undefined : name;
      const paces = draws.map((draw) =>
        Math.log(
          sampleStartRate(draw, random, { teamSize, targetCount, project }),
        ),
      );
      expect(Math.max(...gaps(paces, theirs)), name).toBeLessThan(0.05);
    }
    expect(Object.keys(reference.logPace)).toHaveLength(5);
  });
});

test("正解の分かるデータで、正解が、推定した分布の中に均等に散らばる", () => {
  const random = createRandom(7);
  const { normal, uniform, exponential, gamma } = random;
  const rounds = 800;
  const draws = 200;
  /** 平均 mean のポアソン分布 */
  const poisson = (mean: number) => {
    let count = 0;
    for (let at = exponential(); at < mean; at += exponential()) count++;
    return count;
  };
  const ranks = Array.from({ length: rounds }, (_, round) => {
    const common = Math.log(0.1) + 1.5 * normal();
    const sd = Math.sqrt(1 / gamma(2));
    const truths: number[] = [];
    const projects = Array.from(
      { length: [1, 2, 5][round % 3] },
      (_, p): ReferenceProject => {
        const truth = common + sd * normal();
        truths.push(truth);
        // 2 週までなら週ごとの変動は 0.15、作業単位が 1 つなら誤差は 0.5 に決まるので、
        // 推定の式とちょうど同じ分布から件数を作れる
        const weeks = [[3], [7], [7, 7]][Math.floor(uniform() * 3)];
        const days = weeks.reduce((a, b) => a + b);
        const people = [1, 2.5, 6][Math.floor(uniform() * 3)];
        const spread = (0.15 * 7) / days + 0.5;
        // 形が 1 より小さいガンマ分布は、1 つ大きい形から直して選ぶ
        const shape = 1 / spread;
        const scale = gamma(shape + 1) * uniform() ** (1 / shape) * spread;
        const total = poisson(Math.exp(truth) * people * days * scale);
        return {
          name: `p${p}`,
          people,
          weeks: weeks.map((days, i) => ({
            days,
            pullRequestCount: i === 0 ? total : 0,
          })),
          pullRequestsPerWorkUnit: [1],
        };
      },
    );
    const newRate = common + sd * normal();
    const found = [...sampleStartRateModel(projects, random, draws)];
    const shareBelow = (values: number[], truth: number) =>
      values.filter((value) => value < truth).length / draws;
    return {
      own: shareBelow(
        found.map((d) => d.projects.get("p0")?.logRate ?? Number.NaN),
        truths[0],
      ),
      common: shareBelow(
        found.map((d) => d.commonLogRate),
        common,
      ),
      sd: shareBelow(
        found.map((d) => d.logRateSd),
        sd,
      ),
      fresh: shareBelow(
        // 対象がとても多ければ、週ごとの変動はならされて、ほぼ消える
        found.map((d) =>
          Math.log(
            sampleStartRate(d, random, { teamSize: 1, targetCount: 1e12 }),
          ),
        ),
        newRate,
      ),
    };
  });
  // 800 回では、偶然のずれの標準偏差は、大きくて 0.018
  for (const key of ["own", "common", "sd", "fresh"] as const) {
    for (const p of [0.05, 0.15, 0.5, 0.85, 0.95]) {
      const share = ranks.filter((rank) => rank[key] < p).length / rounds;
      expect(Math.abs(share - p), `${key} の ${p}`).toBeLessThan(0.055);
    }
  }
});
