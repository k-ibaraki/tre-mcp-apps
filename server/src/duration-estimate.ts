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

/** 補正の倍率の、最小・中央・最大。中央は、それより小さい確率と大きい確率が半分ずつになる値 */
export type CorrectionFactor = [number, number, number];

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
  /** 補正しないときは省く */
  correctionFactor?: CorrectionFactor | undefined;
  /** 乱数の種。同じ入力なら、同じ種で同じ結果になる */
  seed: number;
}

/** 50%（中央値）・85%・95% の確率で収まる日数 */
export interface DurationValues {
  p50: number;
  p85: number;
  p95: number;
}

export interface DurationEstimate {
  /** 補正前の値 */
  uncorrected: DurationValues;
  /** 補正後の値。補正しないときは無い */
  corrected?: DurationValues | undefined;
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

function assertCorrectionFactor([min, median, max]: CorrectionFactor): void {
  if (!(min > 0 && min <= median && median <= max && Number.isFinite(max))) {
    throw new Error("計算に使えない補正の倍率がある");
  }
}

/** 中央の両側に、半分ずつの確率を置く。どちらの側も、中央に近いほど選ばれやすい */
function sampleCorrectionFactor(
  [min, median, max]: CorrectionFactor,
  random: Random,
): number {
  const u = random.uniform();
  return u < 0.5
    ? min + (median - min) * Math.sqrt(2 * u)
    : max - (max - median) * Math.sqrt(2 * (1 - u));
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

/** 試行ごとの、補正する前と後の、全体の日数。差が補正の分だけになるように、ほかは同じ値を使う */
function simulate(input: DurationEstimateInput, trials: number) {
  const { targets, project, teamSize, risks, correctionFactor } = input;
  assertRisks(risks);
  if (correctionFactor) assertCorrectionFactor(correctionFactor);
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
  const nextCorrectionRandom = splitter(split());
  const nextRiskRandom = splitter(split());

  const uncorrected = new Float64Array(trials);
  const corrected = new Float64Array(trials);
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
    const days = runTargets(
      targets.map(sampleDays),
      startRate,
      nextIntervalRandom(),
    );
    const factor = correctionFactor
      ? sampleCorrectionFactor(correctionFactor, nextCorrectionRandom())
      : 1;
    const riskRandom = nextRiskRandom();
    let delays = 0;
    for (const risk of risks) {
      const delay = sampleTriangle(risk.days, riskRandom);
      if (riskRandom.uniform() < risk.probability) delays += delay;
    }
    uncorrected[trial] = days + delays;
    corrected[trial] = days * factor + delays;
    trial++;
  }
  return { uncorrected, corrected };
}

/** 試行ごとの、全体の日数。補正の倍率があれば、補正した後の値 */
export const simulateDurations = (
  input: DurationEstimateInput,
  trials: number,
): Float64Array => simulate(input, trials).corrected;

function toValues(totals: Float64Array): DurationValues {
  const sorted = totals.toSorted();
  const valueAt = (share: number) =>
    sorted[Math.ceil(share * sorted.length) - 1] as number;
  return { p50: valueAt(0.5), p85: valueAt(0.85), p95: valueAt(0.95) };
}

/** 全体の日数の、50%・85%・95% の値 */
export function estimateDuration(
  input: DurationEstimateInput,
): DurationEstimate {
  const { uncorrected, corrected } = simulate(input, TRIALS);
  return {
    uncorrected: toValues(uncorrected),
    corrected: input.correctionFactor && toValues(corrected),
  };
}
