import type { Random } from "./random.js";

// 着手のペースのモデル。式と事前分布は docs/calculation.md の「着手のペース」に書く

/** 着手のペースの元にする案件 */
export interface ReferenceProject {
  name: string;
  /** 7 日ずつ区切った週ごとの PR 件数。案件の始まりに当たる週は、7 日に満たなくてよい。数える日が無ければ空 */
  weeks: { days: number; pullRequestCount: number }[];
  /** 同時に関わっていた人の数 */
  people: number;
  /** 作業単位ごとの PR の数。数えた PR と作業の種類が同じ作業単位だけを入れる。PR が読めないリポジトリにだけあれば 0。すべて 0 なら空にする */
  pullRequestsPerWorkUnit: number[];
}

/** 件数と矛盾しない、ペースの値の組。1 人あたりの、1 日に着手する作業単位の数を、対数で持つ */
export interface StartRateDraw {
  /** 全案件に共通の値 */
  commonLogRate: number;
  /** 案件ごとのばらつき（標準偏差） */
  logRateSd: number;
  projects: Map<string, { logRate: number; weeklyVariation: number }>;
  /** 渡された案件の、週ごとの変動の大きさの平均 */
  meanWeeklyVariation: number;
}

const WEEK_DAYS = 7;
const BURN_IN = 500;

const COMMON_MEAN = Math.log(0.1);
const COMMON_VARIANCE = 1.5 ** 2;
/** 案件間の分散の事前分布（逆ガンマ分布）の形と尺度 */
const VARIANCE_PRIOR = { shape: 2, scale: 1 };
/** 週ごとの変動の大きさと、作業単位あたりの PR の数のばらつきの、実績が少ないときに寄せる値と、寄せる強さ */
const WEEKLY_VARIATION_PRIOR = 0.15;
const PULL_REQUESTS_VARIATION_PRIOR = 0.5;
const PRIOR_WEIGHT = 3;

/** 区切る幅は、山の幅（標準偏差）のこの割合にする */
const GRID_STEP = 0.25;
/** 確率の対数が、最も高い所からこれだけ下がったら、その先は選ばない */
const GRID_DEPTH = 20;

const sumOf = (values: number[]) => values.reduce((a, b) => a + b, 0);
const meanOf = (values: number[]) => sumOf(values) / values.length;
/** 分散（件数 - 1 で割る）。2 つ以上の値を渡す */
const varianceOf = (values: number[]) => {
  const mean = meanOf(values);
  return sumOf(values.map((v) => (v - mean) ** 2)) / (values.length - 1);
};

const isCount = (value: number, min: number) =>
  Number.isSafeInteger(value) && value >= min;
/** 一部の時間だけ関わる人がいるので、整数でなくてよい */
const isPeople = (value: number) => value > 0 && Number.isFinite(value);

/** そのまま計算すると、エラーにならずに誤った値が出るものを止める */
function assertUsable(projects: ReferenceProject[]): void {
  if (projects.length === 0) {
    throw new Error("元にする案件が無いと、着手のペースを推定できない");
  }
  if (new Set(projects.map(({ name }) => name)).size < projects.length) {
    throw new Error("着手のペースの元にする案件に、同じ名前のものがある");
  }
  for (const { name, weeks, people, pullRequestsPerWorkUnit } of projects) {
    const unusable: string[] = [];
    if (!weeks.every(({ days }) => isCount(days, 1) && days <= WEEK_DAYS)) {
      unusable.push("週の日数");
    }
    if (!weeks.every((week) => isCount(week.pullRequestCount, 0))) {
      unusable.push("週ごとの PR 件数");
    }
    if (!isPeople(people)) unusable.push("人数");
    const hasPullRequests = weeks.some((week) => week.pullRequestCount > 0);
    if (
      !pullRequestsPerWorkUnit.every((count) => isCount(count, 0)) ||
      (pullRequestsPerWorkUnit.length > 0 &&
        sumOf(pullRequestsPerWorkUnit) === 0) ||
      (hasPullRequests && pullRequestsPerWorkUnit.length === 0)
    ) {
      unusable.push("作業単位ごとの PR の数");
    }
    if (unusable.length > 0) {
      throw new Error(
        `着手のペースの推定に使えない値がある: ${name} の${unusable.join("・")}`,
      );
    }
  }
}

/** 週ごとの変動の大きさ（d′） */
function estimateWeeklyVariation(fullWeeks: number[]): number {
  const total = sumOf(fullWeeks);
  if (fullWeeks.length <= 2 || total === 0) return WEEKLY_VARIATION_PRIOR;
  const mean = meanOf(fullWeeks);
  const found = Math.max(0, (varianceOf(fullWeeks) - mean) / mean ** 2);
  return (
    (PRIOR_WEIGHT * WEEKLY_VARIATION_PRIOR + fullWeeks.length * found) /
    (PRIOR_WEIGHT + fullWeeks.length)
  );
}

/** 作業単位あたりの PR の数の平均が、どれくらい不確かか（v ÷ m） */
function estimateDivisorVariation(counts: number[]): number {
  const m = counts.length;
  if (m === 0) return PULL_REQUESTS_VARIATION_PRIOR;
  const found =
    m === 1
      ? PULL_REQUESTS_VARIATION_PRIOR
      : varianceOf(counts) / meanOf(counts) ** 2;
  const v =
    (PRIOR_WEIGHT * PULL_REQUESTS_VARIATION_PRIOR + m * found) /
    (PRIOR_WEIGHT + m);
  return v / m;
}

/** 推定の式に直した案件 */
interface Counted {
  weeklyVariation: number;
  /** 作業単位の数。整数とは限らない */
  total: number;
  /** 1 人あたりのペースに掛けると、平均の数になる値（人数 × 日数）。数える日が無ければ 0 */
  exposure: number;
  /** 負の二項分布の、ばらつきの小ささ。分散は、平均 + 平均の 2 乗 ÷ size */
  size: number;
}

function toCounted(project: ReferenceProject): Counted {
  const { weeks, people, pullRequestsPerWorkUnit: counts } = project;
  // 作業単位が無いのは PR が 0 件の案件だけなので、何で割っても同じ
  const divisor = counts.length === 0 ? 1 : meanOf(counts);
  const days = sumOf(weeks.map((week) => week.days));
  const weeklyVariation = estimateWeeklyVariation(
    weeks
      .filter((week) => week.days === WEEK_DAYS)
      .map((week) => week.pullRequestCount / divisor),
  );
  return {
    weeklyVariation,
    total: sumOf(weeks.map((week) => week.pullRequestCount)) / divisor,
    exposure: people * days,
    size:
      1 /
      ((weeklyVariation * WEEK_DAYS) / days + estimateDivisorVariation(counts)),
  };
}

/**
 * 案件の 1 人あたりのペースの対数を、細かく区切った値から、確率に比例して選ぶ。
 * 確率の対数は、山が 1 つで、上に凸の形になる。山の頂上から両側へ、確率が無視できるほど下がるまで区切る
 */
function sampleLogRate(
  { total, exposure, size }: Counted,
  mean: number,
  variance: number,
  random: Random,
): number {
  if (exposure === 0) return mean + Math.sqrt(variance) * random.normal();

  // 値によらない項（階乗など）は、選ぶ確率に効かないので省く
  const density = (x: number) =>
    total * x -
    (size + total) * Math.log(size + exposure * Math.exp(x)) -
    (x - mean) ** 2 / (2 * variance);
  const expectedShare = (x: number) => {
    const expected = exposure * Math.exp(x);
    return expected / (size + expected);
  };
  const slope = (x: number) =>
    total - (size + total) * expectedShare(x) - (x - mean) / variance;

  // 頂上は、共通の値と、件数だけから見た値の間にある
  const byCount = Math.log(total / exposure);
  let low = Math.max(mean - size * variance, Math.min(mean, byCount));
  let high = Math.min(mean + total * variance, Math.max(mean, byCount));
  while (high - low > 1e-3) {
    const middle = (low + high) / 2;
    if (slope(middle) > 0) low = middle;
    else high = middle;
  }
  const peak = (low + high) / 2;
  const share = expectedShare(peak);
  const step =
    GRID_STEP / Math.sqrt((size + total) * share * (1 - share) + 1 / variance);

  const top = density(peak);
  const points: { x: number; cumulative: number }[] = [];
  let cumulative = 0;
  const walk = (start: number, direction: number) => {
    for (let x = start; ; x += direction * step) {
      const fall = density(x) - top;
      if (fall < -GRID_DEPTH) return;
      cumulative += Math.exp(fall);
      points.push({ x, cumulative });
    }
  };
  walk(peak, 1);
  walk(peak - step, -1);
  const at = random.uniform() * cumulative;
  const found = points.findIndex((point) => point.cumulative > at);
  // 区切りの中は一様とみなす
  return points[found].x + step * (random.uniform() - 0.5);
}

/**
 * 件数と矛盾しない値の組を、count 組取り出す（ギブスサンプリング）。
 * random は、sampleStartRate に渡すものと分ける（sampleDurationModel と同じ理由）
 */
export function* sampleStartRateModel(
  projects: ReferenceProject[],
  random: Random,
  count: number,
): Generator<StartRateDraw> {
  assertUsable(projects);
  const counted = projects.map(toCounted);
  const meanWeeklyVariation = meanOf(
    counted.map(({ weeklyVariation }) => weeklyVariation),
  );

  let common = COMMON_MEAN;
  let variance = VARIANCE_PRIOR.scale;
  for (let round = 0; round < BURN_IN + count; round++) {
    const logRates = counted.map((project) =>
      sampleLogRate(project, common, variance, random),
    );
    const precision = 1 / COMMON_VARIANCE + logRates.length / variance;
    common =
      (COMMON_MEAN / COMMON_VARIANCE + sumOf(logRates) / variance) / precision +
      random.normal() / Math.sqrt(precision);
    const squares = sumOf(logRates.map((value) => (value - common) ** 2));
    variance =
      (VARIANCE_PRIOR.scale + squares / 2) /
      random.gamma(VARIANCE_PRIOR.shape + logRates.length / 2);
    if (round < BURN_IN) continue;
    yield {
      commonLogRate: common,
      logRateSd: Math.sqrt(variance),
      projects: new Map(
        projects.map(({ name }, i) => [
          name,
          {
            logRate: logRates[i],
            weeklyVariation: counted[i].weeklyVariation,
          },
        ]),
      ),
      meanWeeklyVariation,
    };
  }
}

/**
 * 1 回の試行で使う着手のペース（1 日に着手する対象の数）を選ぶ。
 * project は継続案件の名前。新規案件なら省く
 */
export function sampleStartRate(
  draw: StartRateDraw,
  random: Random,
  {
    teamSize,
    targetCount,
    project,
  }: { teamSize: number; targetCount: number; project?: string },
): number {
  const unusable: string[] = [];
  if (!isPeople(teamSize)) unusable.push("今回の人数");
  if (!isCount(targetCount, 1)) unusable.push("対象の数");
  if (unusable.length > 0) {
    throw new Error(`着手のペースを選べない値がある: ${unusable.join("・")}`);
  }
  const own = project === undefined ? undefined : draw.projects.get(project);
  // 新規案件とみなすと、別の案件のペースで見積もってしまう
  if (project !== undefined && !own) {
    throw new Error(`着手のペースの元に、継続案件が無い: ${project}`);
  }
  const logRate =
    own?.logRate ?? draw.commonLogRate + draw.logRateSd * random.normal();
  const rate = Math.exp(logRate) * teamSize;
  // 長くかかるほど、週ごとの変動はならされる
  const weeks = Math.max(1, targetCount / (rate * WEEK_DAYS));
  const weeklyVariation = own?.weeklyVariation ?? draw.meanWeeklyVariation;
  const sd = Math.sqrt(Math.log(1 + weeklyVariation / weeks));
  return rate * Math.exp(sd * random.normal());
}
