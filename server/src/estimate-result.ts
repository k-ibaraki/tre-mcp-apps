import type { DurationEstimate, DurationValues } from "./duration-estimate.js";
import type { DurationWorkUnit } from "./duration-model.js";
import type { EstimateInput } from "./estimate-input.js";
import { type Counted, countedNames, sumOf } from "./estimate-start-rate.js";
import type { SavedPullRequest } from "./estimate-work-units.js";
import { isSameOrg as isSameName } from "./github-verifier.js";
import { isInRepository } from "./pull-request-records.js";
import { toolResult } from "./tool-result.js";

// 見積りの結果を、エージェントに返す文と値にする

/** 小数第 1 位まで */
const round = (value: number) => Math.round(value * 10) / 10;

/** 1 日に満たない日数は、時間で書く */
export function formatDays(days: number): string {
  const hours = round(days * 24);
  return hours < 24 ? `${hours} 時間` : `${round(days)} 日`;
}

const isInHours = (text: string) => text.endsWith("時間");

const formatValues = ({ p50, p85, p95 }: DurationValues) =>
  [p50, p85, p95].map(formatDays);

/** データでは、比べやすいように単位を日にそろえる。1 日に満たない値も区別できるように、小数第 3 位まで返す */
const toData = ({ p50, p85, p95 }: DurationValues) => {
  const roundDays = (days: number) => Math.round(days * 1000) / 1000;
  return {
    p50Days: roundDays(p50),
    p85Days: roundDays(p85),
    p95Days: roundDays(p95),
  };
};

const toSentence = (values: DurationValues) => {
  const [p50, p85, p95] = formatValues(values);
  return `中央値 ${p50}、85% の確率で ${p85}以内、95% の確率で ${p95}以内`;
};

/** 補正の倍率と、補正前の値。日数をどこから数えるかも、補正の有無で変わる */
function toCorrectionLines(
  { correctionFactor: factor, risks }: EstimateInput,
  uncorrected: DurationValues,
): string[] {
  // どのリスクが着手より前の作業かは、サーバーには分からない
  const fromFirstTarget = `最初の対象に着手した日から数える。${risks.length > 0 ? "着手より前の作業をリスクに入れていれば、その作業を始めた日から数える。" : ""}`;
  if (!factor) {
    return [
      `補正の倍率: 補正なし。GitHub の実績に表れない作業の分を、倍率では足していない。日数は、${fromFirstTarget}`,
    ];
  }
  const { min, median, max, reason } = factor;
  return [
    `補正の倍率: 最小 ${min} 倍・中央 ${median} 倍・最大 ${max} 倍。理由: ${reason.replace(/。$/, "")}。上の日数は、倍率を掛けた後の値で、最初の作業を始めた日から数える。`,
    `補正前の値: ${toSentence(uncorrected)}。${fromFirstTarget}`,
  ];
}

/** 時間で書いた値があるときだけ、作業時間と取り違えないように添える */
const toHoursLines = (values: (DurationValues | undefined)[]): string[] =>
  values.some((v) => v && formatValues(v).some(isInHours))
    ? ["「時間」は、作業時間ではなく、夜間も含む経過時間。"]
    : [];

/** 大きさの区分ごとの、計算に使った作業単位の数 */
const countBySize = (sizeClasses: string[], units: DurationWorkUnit[]) =>
  sizeClasses.map((sizeClass, i) => ({
    sizeClass,
    count: units.filter((unit) => unit.sizeClass === i).length,
  }));

/**
 * 案件のリポジトリのうち、週ごとの件数を数えなかったもの。
 * 名前が変わったリポジトリを別のものとみなさないよう、数えたときに分かった今の名前と、保存済みの実績から分かる ID でも比べる
 */
const findUncounted = (
  { projects }: EstimateInput,
  saved: SavedPullRequest[],
  { source, count }: Counted,
): string[] =>
  projects
    .filter(({ name }) => name === source.name)
    .flatMap(({ repositories }) => repositories)
    .filter(
      (repository) =>
        !count.repositories.some(({ names }) =>
          names.some((name) => isSameName(name, repository)),
        ) &&
        !saved.some(
          (record) =>
            isInRepository(record, repository) &&
            countedNames(count, record) !== undefined,
        ),
    );

/** 結果と一緒にユーザーに伝える注意 */
function toCautions(
  input: EstimateInput,
  saved: SavedPullRequest[],
  units: DurationWorkUnit[],
  workUnitsBySizeClass: { sizeClass: string; count: number }[],
  counted: Counted[],
): string[] {
  const { targets, ongoingProject } = input;
  const lines = [
    "この見積りが当たるかは、まだ確かめていない。目安として使う。",
    "日数には、土日や休みも含む。",
    "対象どうしの依存関係は考えていない。前の対象が終わらないと始められない作業や、全体の確認があると、実際より短く出やすい。",
  ];
  /** 当てはまるものがあるときだけ、注意を足す */
  const add = (names: string[], toLine: (list: string) => string) => {
    if (names.length > 0) lines.push(toLine(names.join("、")));
  };
  const namesOf = (isMatch: (counted: Counted) => boolean) =>
    counted.filter(isMatch).map(({ source }) => source.name);
  add(
    ongoingProject !== null &&
      !units.some(({ project }) => project === ongoingProject)
      ? [ongoingProject]
      : [],
    (name) =>
      `${name} の作業単位が無いので、1 件ごとの日数は、ほかの案件の実績から見積もった。`,
  );
  add(
    workUnitsBySizeClass
      .filter(({ count }) => count === 0)
      .map(({ sizeClass }) => sizeClass)
      .filter((name) => targets.some(({ sizeClass }) => sizeClass === name)),
    (list) =>
      `大きさが「${list}」の実績が無いので、その対象の日数は、ほかの大きさの実績から見積もった。`,
  );
  add(
    namesOf(({ pullRequestCount }) => pullRequestCount === 0),
    (list) =>
      `数えた PR が 0 件の案件がある: ${list}。日数が極端に長く出ることがある。`,
  );
  add(
    namesOf(({ count }) => count.isCut),
    (list) => `PR が多いので、新しい週の分だけを数えた案件がある: ${list}。`,
  );
  add(
    counted.flatMap((c) =>
      findUncounted(input, saved, c).map(
        (name) => `${name}（${c.source.name}）`,
      ),
    ),
    (list) =>
      `PR の件数を数えなかったリポジトリがある: ${list}。数える期間に案件の PR があったなら、日数がずれていることがある。`,
  );
  add(
    namesOf(({ source }) =>
      source.remainingWorkTypes.some((type) => type !== "planned"),
    ),
    (list) =>
      `数えた PR に、計画した作業のほかのものも入っている案件がある: ${list}。日数は、チームが今回の対象だけに取り組む場合のもの。`,
  );
  return lines;
}

export function toResult(
  input: EstimateInput,
  saved: SavedPullRequest[],
  { uncorrected, corrected }: DurationEstimate,
  teamSize: number,
  units: DurationWorkUnit[],
  counted: Counted[],
) {
  const { name, targets, risks, ongoingProject } = input;
  const workUnitsBySizeClass = countBySize(input.sizeClasses, units);
  const judgements = [
    ...(input.correctionFactor ? ["補正の倍率"] : []),
    ...risks.map(
      ({ name, probability, days }) =>
        `リスク「${name}」（起きる確率 ${round(probability * 100)}%、延びる日数 ${days.min}〜${days.max} 日、最もありそうなのは ${days.mostLikely} 日）`,
    ),
  ].join("、");
  const lines = [
    `見積り「${name}」: 対象 ${targets.length} 件がすべて終わるまでの日数は、${toSentence(corrected ?? uncorrected)}。`,
    ...toCorrectionLines(input, uncorrected),
    ...toHoursLines([uncorrected, corrected]),
    `計算に使った今回の人数: ${round(teamSize)} 人${input.teamSize === undefined ? `（渡されなかったので、${ongoingProject} の人数と同じとみなした）` : ""}。`,
    `判断で置いた値: ${judgements || "無し"}。`,
    "注意（ユーザーにも伝える）:",
    ...toCautions(input, saved, units, workUnitsBySizeClass, counted).map(
      (line) => `- ${line}`,
    ),
    `次にできること: 中央値・85%・95% の値、${input.correctionFactor ? "補正前の値、補正の倍率とその理由" : "補正していないこと"}、使った作業単位の件数、人数、判断で置いた値、注意をユーザーに伝える。数字は、計算し直したり変えたりしない。補正の倍率・人数・リスクなどの条件を変えるときは、引数をすべて渡して、もう一度呼ぶ。結果は TRE に保存されない。工数は、まだ見積もれない。`,
  ];
  return toolResult(lines, {
    corrected: corrected && toData(corrected),
    uncorrected: toData(uncorrected),
    teamSize: round(teamSize),
    workUnitsBySizeClass,
    startRateSources: counted.map(
      ({ source, count, pullRequestCount, reference }) => ({
        name: source.name,
        countedDays: sumOf(count.weeks.map(({ days }) => days)),
        pullRequestCount,
        people: round(reference.people),
      }),
    ),
  });
}
