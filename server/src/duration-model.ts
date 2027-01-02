import type { Random } from "./random.js";

// 1 件ごとの日数のモデル。式と事前分布は docs/calculation.md の「1 件ごとの日数と工数」に書く

/** 日数の推定に使う作業単位。終わっていて、日数の分かるもの */
export interface DurationWorkUnit {
  project: string;
  /** 大きさの区分。小さいほうから 0、1、2… */
  sizeClass: number;
  /** 定期的な自動 PR か */
  isScheduledPr: boolean;
  durationDays: number;
  endedAt: string;
}

/** 実績と矛盾しない、モデルの値の組。分散は標準偏差で持つ */
export interface DurationDraw {
  /** 全案件に共通の基準値 */
  commonBaseline: number;
  /** 案件ごとの基準値のばらつき */
  baselineSd: number;
  /** 時期による変動の、動き全体のばらつき */
  periodSd: number;
  /** 1 つ前の時期との相関 */
  periodCorrelation: number;
  residualSd: number;
  /** 大きさの区分ごとの影響。真ん中の区分が 0 */
  sizeEffects: number[];
  scheduledPrEffect: number;
  /** 案件ごとの基準値と、最後の時期の変動 */
  projects: Map<string, { baseline: number; lastPeriodEffect: number }>;
  /** 作業単位ごとの残差を、残りのばらつきの標準偏差で割ったもの */
  residuals: Float64Array;
}

/** 対数にするときに足す値。1 時間ほどの短い作業どうしの差が、対数で大きくなりすぎないようにする */
const OFFSET_DAYS = 1 / 24;
/** これより短い作業は、この日数とみなす（決定45）。着手を最初のコミットとするので、まとめてコミットすると短く出すぎる */
const MIN_DAYS = 1 / 24;
const PERIOD_SIZE = 10;
const BURN_IN = 500;

const COMMON_BASELINE_VARIANCE = 3 ** 2;
const SIZE_STEP = { mean: 0.7, variance: 0.7 ** 2 };
const SCHEDULED_PR_VARIANCE = 1.5 ** 2;
/** 逆ガンマ分布の形と尺度 */
const BASELINE_PRIOR = [2, 0.5] as const;
const PERIOD_PRIOR = [2, 0.5] as const;
const RESIDUAL_PRIOR = [2, 3] as const;
const CORRELATIONS = Array.from({ length: 39 }, (_, i) => i * 0.025);
/** 正規分布に寄せる強さ。実績がこの件数のとき、残差と正規分布から半分ずつ選ぶ */
const NORMAL_WEIGHT = 10;

/** 推定の式に直した作業単位。x は、共通の基準値・隣り合う大きさの差・作業の種類の順に、足す回数 */
interface Row {
  y: number;
  x: number[];
}

/** 1 つの案件の中の、1 つの時期 */
interface Period {
  rows: Row[];
  /** x の項目ごとの合計。共通の基準値は、案件ごとの基準値を通して効くので 0 */
  sumX: number[];
  sumY: number;
}

const sumOf = <T>(items: T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0);

/**
 * そのまま計算すると、エラーにならずに、数でない値や誤った値が出るものを止める。
 * エラーの文はエージェントに届きうる。日数を見せない決まりなので、値は書かない（決定22）
 */
function assertUsable(
  { sizeClass, durationDays, endedAt }: DurationWorkUnit,
  index: number,
  sizeClassCount: number,
): void {
  const unusable: string[] = [];
  if (
    !Number.isInteger(sizeClass) ||
    sizeClass < 0 ||
    sizeClass >= sizeClassCount
  ) {
    unusable.push("大きさの区分");
  }
  if (!Number.isFinite(durationDays) || durationDays < 0) unusable.push("日数");
  if (Number.isNaN(Date.parse(endedAt))) unusable.push("終了日時");
  if (unusable.length > 0) {
    throw new Error(
      `日数の推定に使えない作業単位がある: ${index + 1} 件目の${unusable.join("・")}`,
    );
  }
}

/** 隣り合う大きさの差を、真ん中の区分から数えて、いくつ足すか引くか */
function sizeSteps(sizeClass: number, sizeClassCount: number): number[] {
  const middle = Math.floor((sizeClassCount - 1) / 2);
  return Array.from({ length: sizeClassCount - 1 }, (_, i) => {
    if (i >= middle) return i < sizeClass ? 1 : 0;
    return i >= sizeClass ? -1 : 0;
  });
}

/**
 * 案件の作業単位を、終わったのが新しいほうから 10 件ずつ区切り、古い順に並べる。
 * 区切りの前後で終了日時が同じなら、そこでは区切らず、同じ時期に入れる。時期の分け方が、渡す順で変わらないようにする
 */
function toPeriods(units: DurationWorkUnit[], sizeClassCount: number) {
  const endTime = (unit: DurationWorkUnit) => Date.parse(unit.endedAt);
  const newestFirst = units.toSorted((a, b) => endTime(b) - endTime(a));
  const periods: Period[] = [];
  for (let start = 0, end = 0; start < newestFirst.length; start = end) {
    end = Math.min(start + PERIOD_SIZE, newestFirst.length);
    const last = endTime(newestFirst[end - 1]);
    while (end < newestFirst.length && endTime(newestFirst[end]) === last) {
      end++;
    }
    const rows = newestFirst.slice(start, end).map((unit) => ({
      y: Math.log(Math.max(MIN_DAYS, unit.durationDays) + OFFSET_DAYS),
      x: [
        0,
        ...sizeSteps(unit.sizeClass, sizeClassCount),
        unit.isScheduledPr ? 1 : 0,
      ],
    }));
    periods.unshift({
      rows,
      sumX: rows[0].x.map((_, k) => sumOf(rows, ({ x }) => x[k])),
      sumY: sumOf(rows, ({ y }) => y),
    });
  }
  return periods;
}

/** 精度行列 a と右辺 r の多変量正規分布から選ぶ */
function sampleNormal(a: number[][], r: number[], random: Random): number[] {
  const size = r.length;
  const l = a.map((row) => [...row]);
  const half = [...r];
  for (let i = 0; i < size; i++) {
    for (let j = 0; j <= i; j++) {
      let value = l[i][j];
      for (let k = 0; k < j; k++) value -= l[i][k] * l[j][k];
      l[i][j] = i === j ? Math.sqrt(value) : value / l[j][j];
    }
    for (let k = 0; k < i; k++) half[i] -= l[i][k] * half[k];
    half[i] /= l[i][i];
  }
  const result = half.map((value) => value + random.normal());
  for (let i = size - 1; i >= 0; i--) {
    for (let k = i + 1; k < size; k++) result[i] -= l[k][i] * result[k];
    result[i] /= l[i][i];
  }
  return result;
}

const inverseGamma = (
  [shape, scale]: readonly [number, number],
  count: number,
  squares: number,
  random: Random,
) => (scale + squares / 2) / random.gamma(shape + count / 2);

/** 1 つ前の時期との相関を、細かく区切った値から、確率に比例して選ぶ */
function sampleCorrelation(
  effects: number[][],
  variance: number,
  random: Random,
): number {
  let pairs = 0;
  let now = 0;
  let both = 0;
  let before = 0;
  for (const u of effects) {
    for (let t = 1; t < u.length; t++) {
      pairs++;
      now += u[t] ** 2;
      both += u[t] * u[t - 1];
      before += u[t - 1] ** 2;
    }
  }
  const logs = CORRELATIONS.map((rho) => {
    const rest = 1 - rho ** 2;
    const squares = now - 2 * rho * both + rho ** 2 * before;
    return -(pairs / 2) * Math.log(rest) - squares / (2 * variance * rest);
  });
  const max = Math.max(...logs);
  const weights = logs.map((log) => Math.exp(log - max));
  let left = random.uniform() * sumOf(weights, (w) => w);
  const index = weights.findIndex((weight) => {
    left -= weight;
    return left < 0;
  });
  // 丸めの誤差で最後まで残ったら、最後の値にする
  return CORRELATIONS.at(index) as number;
}

/**
 * 実績と矛盾しない値の組を、count 組取り出す（ギブスサンプリング）。
 * 基準値・時期による変動・大きさと作業の種類の影響は、まとめて選ぶ。時期は前後の 2 つだけがつながるので、
 * 時期、案件ごとの基準値、全体に共通のものの順に式から消していき、逆の順に選ぶ。
 * random は、createDurationSampler に渡すものと分ける。1 組ずつ取り出しながら試行すると、
 * 対象の数で次の組までに使う乱数の数が変わり、推定した値まで変わってしまう
 */
export function* sampleDurationModel(
  units: DurationWorkUnit[],
  sizeClassCount: number,
  random: Random,
  count: number,
): Generator<DurationDraw> {
  if (units.length === 0) {
    throw new Error("日数の分かる作業単位が無いと、日数を推定できない");
  }
  for (const [i, unit] of units.entries()) {
    assertUsable(unit, i, sizeClassCount);
  }
  const names = [...new Set(units.map(({ project }) => project))];
  const projects = names.map((name) =>
    toPeriods(
      units.filter(({ project }) => project === name),
      sizeClassCount,
    ),
  );
  const rows = projects.flat().flatMap((period) => period.rows);
  const meanY = sumOf(rows, ({ y }) => y) / rows.length;

  const size = sizeClassCount + 1;
  const priorPrecision = Array.from({ length: size }, (_, k) => {
    if (k === 0) return 1 / COMMON_BASELINE_VARIANCE;
    return 1 / (k < size - 1 ? SIZE_STEP.variance : SCHEDULED_PR_VARIANCE);
  });
  const priorMean = Array.from({ length: size }, (_, k) => {
    if (k === 0) return meanY;
    return k < size - 1 ? SIZE_STEP.mean : 0;
  });
  const sumXX = priorMean.map((_, j) =>
    priorMean.map((_, k) => sumOf(rows, ({ x }) => x[j] * x[k])),
  );
  const sumXY = priorMean.map((_, k) => sumOf(rows, ({ x, y }) => x[k] * y));

  let baselineVariance = 0.5;
  let periodVariance = 0.5;
  let residualVariance = 1;
  let rho = 0.5;

  for (let round = 0; round < BURN_IN + count; round++) {
    const a = sumXX.map((row, j) =>
      row.map(
        (value, k) =>
          value / residualVariance + (j === k ? priorPrecision[k] : 0),
      ),
    );
    const r = sumXY.map(
      (value, k) => value / residualVariance + priorPrecision[k] * priorMean[k],
    );
    const step = 1 / (periodVariance * (1 - rho ** 2));

    const eliminated = projects.map((periods) => {
      // 案件ごとの基準値の行
      const base = {
        pivot: 1 / baselineVariance,
        x: priorMean.map((_, k) => (k === 0 ? -1 / baselineVariance : 0)),
        y: 0,
      };
      a[0][0] += 1 / baselineVariance;
      const chain: { pivot: number; base: number; x: number[]; y: number }[] =
        [];
      for (const [t, { rows, sumX, sumY }] of periods.entries()) {
        const n = rows.length / residualVariance;
        base.pivot += n;
        base.y += sumY / residualVariance;
        const row = {
          pivot:
            n +
            (t === 0 ? 1 / periodVariance : step) +
            (t < periods.length - 1 ? rho ** 2 * step : 0),
          base: n,
          x: sumX.map((value) => value / residualVariance),
          y: sumY / residualVariance,
        };
        for (let k = 1; k < size; k++) base.x[k] += row.x[k];
        if (t > 0) {
          const previous = chain[t - 1];
          const factor = (-rho * step) / previous.pivot;
          row.pivot += factor * rho * step;
          row.base -= factor * previous.base;
          row.y -= factor * previous.y;
          for (let k = 1; k < size; k++) row.x[k] -= factor * previous.x[k];
        }
        chain.push(row);
      }
      for (const row of chain) {
        const factor = row.base / row.pivot;
        base.pivot -= factor * row.base;
        base.y -= factor * row.y;
        for (let k = 1; k < size; k++) base.x[k] -= factor * row.x[k];
        subtract(row);
      }
      subtract(base);
      return { base, chain };
    });
    /** 消した行の分を、全体に共通のものの式から引く */
    function subtract(row: { pivot: number; x: number[]; y: number }): void {
      for (let j = 0; j < size; j++) {
        const factor = row.x[j] / row.pivot;
        r[j] -= factor * row.y;
        for (let k = 0; k < size; k++) a[j][k] -= factor * row.x[k];
      }
    }

    const shared = sampleNormal(a, r, random);
    const choose = (row: { pivot: number; x: number[]; y: number }, rest = 0) =>
      (row.y - rest - dot(row.x, shared)) / row.pivot +
      random.normal() / Math.sqrt(row.pivot);
    const baselines: number[] = [];
    const effects = eliminated.map(({ base, chain }) => {
      const baseline = choose(base);
      baselines.push(baseline);
      const u: number[] = [];
      for (let t = chain.length - 1; t >= 0; t--) {
        const following = t < chain.length - 1 ? -rho * step * u[0] : 0;
        u.unshift(choose(chain[t], chain[t].base * baseline + following));
      }
      return u;
    });

    const residuals = new Float64Array(rows.length);
    let squares = 0;
    let i = 0;
    for (const [p, periods] of projects.entries()) {
      for (const [t, { rows }] of periods.entries()) {
        for (const { x, y } of rows) {
          const e = y - baselines[p] - effects[p][t] - dot(x, shared);
          residuals[i++] = e;
          squares += e * e;
        }
      }
    }
    residualVariance = inverseGamma(
      RESIDUAL_PRIOR,
      rows.length,
      squares,
      random,
    );
    baselineVariance = inverseGamma(
      BASELINE_PRIOR,
      baselines.length,
      sumOf(baselines, (b) => (b - shared[0]) ** 2),
      random,
    );
    periodVariance = inverseGamma(
      PERIOD_PRIOR,
      sumOf(effects, (u) => u.length),
      sumOf(effects, (u) =>
        u.reduce(
          (total, value, t) =>
            total +
            (t === 0
              ? value ** 2
              : (value - rho * u[t - 1]) ** 2 / (1 - rho ** 2)),
          0,
        ),
      ),
      random,
    );
    rho = sampleCorrelation(effects, periodVariance, random);

    if (round < BURN_IN) continue;
    const residualSd = Math.sqrt(residualVariance);
    yield {
      commonBaseline: shared[0],
      baselineSd: Math.sqrt(baselineVariance),
      periodSd: Math.sqrt(periodVariance),
      periodCorrelation: rho,
      residualSd,
      sizeEffects: Array.from({ length: sizeClassCount }, (_, sizeClass) =>
        dot([0, ...sizeSteps(sizeClass, sizeClassCount), 0], shared),
      ),
      scheduledPrEffect: shared[size - 1],
      projects: new Map(
        names.map((name, p) => [
          name,
          {
            baseline: baselines[p],
            lastPeriodEffect: effects[p].at(-1) as number,
          },
        ]),
      ),
      residuals: residuals.map((e) => e / residualSd),
    };
  }
}

function dot(a: number[], b: number[]): number {
  let total = 0;
  for (let k = 0; k < a.length; k++) total += a[k] * b[k];
  return total;
}

/** 小さい順に並んだ sums のうち、at を超える最初のものの位置 */
function findFirst(sums: Float64Array, at: number): number {
  let low = 0;
  let high = sums.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sums[middle] > at) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * 1 回の試行で、対象の日数を、着手する順に 1 件ずつ選ぶ。
 * project は継続案件の名前。新規案件なら省く。実績の無い継続案件は、新規案件と同じに扱う
 */
export function createDurationSampler(
  draw: DurationDraw,
  random: Random,
  project?: string,
): (sizeClass: number) => number {
  const { periodSd, periodCorrelation: rho, residuals } = draw;
  const own = project === undefined ? undefined : draw.projects.get(project);
  const baseline =
    own?.baseline ?? draw.commonBaseline + draw.baselineSd * random.normal();
  const advance = (effect: number) =>
    rho * effect + periodSd * Math.sqrt(1 - rho ** 2) * random.normal();
  let effect = own ? advance(own.lastPeriodEffect) : periodSd * random.normal();

  // 実績の残差を使う確率と、残差ごとの重みは、試行ごとに選ぶ
  const fromRecords = random.gamma(residuals.length);
  const fromNormal = random.gamma(NORMAL_WEIGHT);
  const recordShare = fromRecords / (fromRecords + fromNormal);
  let total = 0;
  const cumulative = residuals.map(() => {
    total += random.exponential();
    return total;
  });
  const standardized = () => {
    if (random.uniform() >= recordShare) return random.normal();
    return residuals[findFirst(cumulative, random.uniform() * total)];
  };

  let taken = 0;
  return (sizeClass) => {
    if (!(sizeClass in draw.sizeEffects)) {
      throw new Error(`推定に無い大きさの区分: ${sizeClass}`);
    }
    if (taken > 0 && taken % PERIOD_SIZE === 0) effect = advance(effect);
    taken++;
    const log =
      baseline +
      effect +
      draw.sizeEffects[sizeClass] +
      draw.residualSd * standardized();
    return Math.max(MIN_DAYS, Math.exp(log) - OFFSET_DAYS);
  };
}
