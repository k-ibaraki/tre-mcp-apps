import type { DurationEstimate } from "./duration-estimate.js";
import type { DurationWorkUnit } from "./duration-model.js";
import type { EstimateInput } from "./estimate-input.js";
import { type Counted, countedNames, sumOf } from "./estimate-start-rate.js";
import type { SavedPullRequest } from "./estimate-work-units.js";
import { isSameOrg as isSameName } from "./github-verifier.js";
import { isInRepository } from "./pull-request-records.js";
import { UNREADABLE_REASONS } from "./pull-request-selection.js";
import { toolResult } from "./tool-result.js";

// 見積りの結果を、エージェントに返す文と値にする

/** 小数第 1 位まで */
const round = (value: number) => Math.round(value * 10) / 10;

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
        !count.unreadableRepositories.some((r) => isSameName(r, repository)) &&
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
    "日数は、最初の対象に着手した日から、最後の対象が終わるまでの、土日や休みも含む日数。着手までの待ちは含まない。",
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
    namesOf(
      ({ count, pullRequestCount }) =>
        count.weeks.length > 0 && pullRequestCount === 0,
    ),
    (list) =>
      `数えた PR が 0 件の案件がある: ${list}。日数が極端に長く出ることがある。`,
  );
  const withUnreadable = counted.filter(
    ({ count }) => count.unreadableRepositories.length > 0,
  );
  add(
    withUnreadable.map(
      ({ source, count }) =>
        `${count.unreadableRepositories.join(", ")}（${source.name}）`,
    ),
    (list) =>
      `読めないリポジトリを除いて、PR の件数を数えた: ${list}。${UNREADABLE_REASONS}日数がずれていることがある。${
        withUnreadable.some(({ source }) => source.people === undefined)
          ? "サーバーが数えた人数にも、読めるリポジトリの担当者しか入っていない。"
          : ""
      }`,
  );
  add(
    withUnreadable
      .filter(({ count }) => count.weeks.length === 0)
      .map(({ source }) => source.name),
    (list) =>
      `読めるリポジトリに PR が無いので、着手のペースの元にできなかった案件がある: ${list}。`,
  );
  add(
    namesOf(({ source }) => source.isStartAssumed),
    (list) =>
      `始まりの日が分からないので、保存済みの実績のうち、いちばん早く終わった日を仮に使った案件がある: ${list}。`,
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
  { p50, p85 }: DurationEstimate,
  teamSize: number,
  units: DurationWorkUnit[],
  counted: Counted[],
) {
  const { name, targets, risks, ongoingProject } = input;
  const workUnitsBySizeClass = countBySize(input.sizeClasses, units);
  const risksText = risks
    .map(
      ({ name, probability, days }) =>
        `リスク「${name}」（起きる確率 ${round(probability * 100)}%、延びる日数 ${days.min}〜${days.max} 日、最もありそうなのは ${days.mostLikely} 日）`,
    )
    .join("、");
  const lines = [
    `見積り「${name}」: 対象 ${targets.length} 件がすべて終わるまでの日数は、50% の確率で ${round(p50)} 日以内、85% の確率で ${round(p85)} 日以内。`,
    `計算に使った今回の人数: ${round(teamSize)} 人${input.teamSize === undefined ? `（渡されなかったので、${ongoingProject} の人数と同じとみなした）` : ""}。`,
    `判断で置いた値: ${risksText || "無し（個別のリスクは入れていない）"}。`,
    "注意（ユーザーにも伝える）:",
    ...toCautions(input, saved, units, workUnitsBySizeClass, counted).map(
      (line) => `- ${line}`,
    ),
    "次にできること: 50% と 85% の値、使った作業単位の件数、人数、判断で置いた値、注意をユーザーに伝える。数字は、計算し直したり変えたりしない。人数やリスクなどの条件を変えるときは、引数をすべて渡して、もう一度呼ぶ。結果は TRE に保存されない。工数は、まだ見積もれない。",
  ];
  return toolResult(lines, {
    p50Days: round(p50),
    p85Days: round(p85),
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
