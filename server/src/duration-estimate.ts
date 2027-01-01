import {
  createDurationSampler,
  type DurationWorkUnit,
  sampleDurationModel,
} from "./duration-model.js";
import { createRandom, type Random } from "./random.js";
import {
  type ReferenceProject,
  sampleStartRate,
  sampleStartRateModel,
} from "./start-rate-model.js";

// 全体の日数の分布。手順は docs/calculation.md の「全体の日数と工数」に書く。
// 工数の合計から出す日数の下限は、まだ無い。工数を見積もれるようにするときに足す（決定43）

/** 個別のリスク */
export interface Risk {
  /** 起きる確率。0〜1 */
  probability: number;
  /** 起きたときに延びる日数。最小・最もありそうな値・最大 */
  days: [number, number, number];
}

export interface DurationEstimateInput {
  /** 対象の大きさの区分。着手する順 */
  targets: number[];
  units: DurationWorkUnit[];
  sizeClassCount: number;
  referenceProjects: ReferenceProject[];
  /** 今回の人数 */
  teamSize: number;
  /** 継続案件の名前。新規案件なら省く */
  project?: string | undefined;
  risks: Risk[];
  /** 乱数の種。同じ入力なら、同じ種で同じ結果になる */
  seed: number;
}

export interface DurationEstimate {
  p50: number;
  p85: number;
}

const TRIALS = 10_000;

function assertRisks(risks: Risk[]): void {
  for (const [i, { probability, days }] of risks.entries()) {
    const [min, mode, max] = days;
    const unusable: string[] = [];
    if (!(probability >= 0 && probability <= 1)) unusable.push("起きる確率");
    if (!(min >= 0 && min <= mode && mode <= max && Number.isFinite(max))) {
      unusable.push("延びる日数");
    }
    if (unusable.length > 0) {
      throw new Error(
        `計算に使えない個別のリスクがある: ${i + 1} 件目の${unusable.join("・")}`,
      );
    }
  }
}

/** 三角分布から選ぶ。3 つとも同じなら、その値になる */
function sampleTriangle([min, mode, max]: Risk["days"], random: Random) {
  const at = random.uniform() * (max - min);
  return at < mode - min
    ? min + Math.sqrt(at * (mode - min))
    : max - Math.sqrt((max - min - at) * (max - mode));
}

/** 最初の対象に着手した日から、最後に終わる対象の日まで。着手の間隔は指数分布 */
function runTargets(
  durations: number[],
  startRate: number,
  random: Random,
): number {
  let startedAt = 0;
  let endedAt = 0;
  for (const [i, days] of durations.entries()) {
    if (i > 0) startedAt += random.exponential() / startRate;
    endedAt = Math.max(endedAt, startedAt + days);
  }
  return endedAt;
}

/** 呼ぶたびに、別の並びの乱数を作る */
const splitter = (seeds: Random) => () =>
  createRandom(Math.floor(seeds.uniform() * 2 ** 32));

/** 試行ごとの、全体の日数 */
export function simulateDurations(
  input: DurationEstimateInput,
  trials: number,
): Float64Array {
  const { targets, project, teamSize, risks } = input;
  assertRisks(risks);
  // 条件の 1 つを変えても、ほかの所で使う乱数が変わらないように、使う所ごとに分ける。
  // 推定の後は、試行ごとにも分ける。続けて使うと、対象やリスクを足したときに、次の試行からずれる
  const split = splitter(createRandom(input.seed));
  const durationModel = sampleDurationModel(
    input.units,
    input.sizeClassCount,
    split(),
    trials,
  );
  const startRateModel = sampleStartRateModel(
    input.referenceProjects,
    split(),
    trials,
  );
  const nextDurationRandom = splitter(split());
  const nextStartRateRandom = splitter(split());
  const nextIntervalRandom = splitter(split());
  const nextRiskRandom = splitter(split());

  const totals = new Float64Array(trials);
  let trial = 0;
  for (const durationDraw of durationModel) {
    const startRateDraw = startRateModel.next().value;
    const sampleDays = createDurationSampler(
      durationDraw,
      nextDurationRandom(),
      project,
    );
    const startRate = sampleStartRate(startRateDraw, nextStartRateRandom(), {
      teamSize,
      targetCount: targets.length,
      project,
    });
    let days = runTargets(
      targets.map(sampleDays),
      startRate,
      nextIntervalRandom(),
    );
    const riskRandom = nextRiskRandom();
    for (const risk of risks) {
      const delay = sampleTriangle(risk.days, riskRandom);
      if (riskRandom.uniform() < risk.probability) days += delay;
    }
    totals[trial++] = days;
  }
  return totals;
}

/** 全体の日数の、50% の値と 85% の値 */
export function estimateDuration(
  input: DurationEstimateInput,
): DurationEstimate {
  const totals = simulateDurations(input, TRIALS).sort();
  const valueAt = (share: number) =>
    totals[Math.ceil(share * TRIALS) - 1] as number;
  return { p50: valueAt(0.5), p85: valueAt(0.85) };
}
