import type { McpServer } from "@modelcontextprotocol/server";
import {
  type DurationEstimate,
  estimateDuration,
} from "./duration-estimate.js";
import type { DurationWorkUnit } from "./duration-model.js";
import {
  EstimateInput,
  prepareEstimate,
  type StartRateSource,
  type WorkUnitRecords,
} from "./estimate-input.js";
import {
  findOrg,
  isSameOrg as isSameName,
  type Login,
} from "./github-verifier.js";
import { toJstDate } from "./jst-date.js";
import { excluder } from "./pull-request-exclusion.js";
import { isInRepository } from "./pull-request-records.js";
import { readToken } from "./pull-request-search.js";
import type { ProjectCounts } from "./pull-request-types.js";
import type { Services } from "./services.js";
import type { ReferenceProject } from "./start-rate-model.js";
import { hideStoreError } from "./store-error.js";
import { toolResult } from "./tool-result.js";

/**
 * 乱数の種。見積りを保存するまでは、いつも同じ値を使う（決定43）。
 * 同じ引数なら同じ結果になる。人数だけを変えたときや、リスクを最後に足したときは、
 * 元からある分の乱数も変わらないので、差を比べやすい
 */
const SEED = 1;

const sumOf = (items: number[]) => items.reduce((a, b) => a + b, 0);
/** 小数第 1 位まで */
const round = (value: number) => Math.round(value * 10) / 10;

/** 着手のペースの元にする案件の、数えた結果 */
interface Counted {
  source: StartRateSource;
  count: ProjectCounts;
  /** 数えた PR の合計 */
  pullRequestCount: number;
  reference: ReferenceProject;
}

type SavedPullRequest = WorkUnitRecords["records"][number];

/** 数えたリポジトリの PR なら、渡された名前と今の名前。数えていなければ undefined */
const countedNames = (count: ProjectCounts, record: SavedPullRequest) =>
  count.repositories.find((r) => r.repositoryId === record.repositoryId)?.names;

/** 週ごとの件数と同じリポジトリと除外条件で、作業単位の PR を数えるか。ずれると、着手のペースが遅く出る */
function toCountedFilter(source: StartRateSource, count: ProjectCounts) {
  return (record: SavedPullRequest) => {
    const names = countedNames(count, record);
    return names !== undefined && !excluder(source.exclude, ...names)(record);
  };
}

/** 作業単位 1 つあたりの PR の数を出せない理由 */
function explainNoUnits(
  sameTypeUnits: WorkUnitRecords[],
  count: ProjectCounts,
): string {
  const records = sameTypeUnits.flatMap((unit) => unit.records);
  if (records.length === 0) {
    return "数えた PR と作業の種類が同じ作業単位が無い。";
  }
  return records.some((record) => countedNames(count, record) !== undefined)
    ? "数えた PR と作業の種類が同じ作業単位のうち、数えるリポジトリの PR は、すべて除外条件に当てはまる。除外条件が正しいかを確かめる。正しければ、"
    : "数えた PR と作業の種類が同じ作業単位に、数えるリポジトリ（startRateSource の repositories）の PR が 1 件も無い。";
}

/** 数えた結果と作業単位を、着手のペースの計算に使う形にする。足りないものは、まとめてエラーにする */
function toCounted(
  sources: StartRateSource[],
  counts: ProjectCounts[],
  units: WorkUnitRecords[],
): Counted[] {
  const problems: string[] = [];
  const counted = sources.map((source, i) => {
    const count = counts[i] as ProjectCounts;
    const { name } = source;
    const pullRequestCount = sumOf(count.weeks.map((w) => w.pullRequestCount));
    // 作業の種類がずれた作業単位で割ると、着手のペースが速く出たり遅く出たりする
    const sameTypeUnits = units.filter(
      ({ project, workType }) =>
        project === name && source.remainingWorkTypes.includes(workType),
    );
    const isCounted = toCountedFilter(source, count);
    const pullRequestsPerWorkUnit = sameTypeUnits
      .map(({ records }) => records.filter(isCounted).length)
      .filter((length) => length > 0);
    if (count.needsMoreWeeks) {
      problems.push(
        `${name}: 除いた後の 8 週の PR が 20 件以下だった。26 週分の PR を find_pull_requests で見て、除くものを選び直し、weekCount を 26 にする`,
      );
    }
    if (pullRequestsPerWorkUnit.length === 0 && pullRequestCount > 0) {
      problems.push(
        `${name}: ${explainNoUnits(sameTypeUnits, count)}1 つの作業単位に PR が何件あるかを出すために、この案件の保存済みの PR のうち、数えるリポジトリにあり、除外条件に当てはまらないものを数件分、作業単位にまとめて渡す`,
      );
    }
    const people = source.people ?? count.people;
    if (people === undefined) {
      problems.push(
        `${name}: 関わっていた人数を数えられなかった。同時に何人が関わっていたかをユーザーに尋ね、startRateSource の people に渡す`,
      );
    }
    return {
      source,
      count,
      pullRequestCount,
      reference: {
        name,
        weeks: count.weeks,
        people: people as number,
        pullRequestsPerWorkUnit,
      },
    };
  });
  if (problems.length > 0) {
    throw new Error(
      `このままでは計算できません。次を直して、もう一度呼んでください:\n- ${problems.join("\n- ")}`,
    );
  }
  return counted;
}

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

function toResult(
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

export function registerEstimate(
  server: McpServer,
  login: Login,
  { records, pullRequests, log }: Services,
): void {
  server.registerTool(
    "estimate",
    {
      title: "日数を見積もる",
      description:
        "保存済みの PR の実績から、対象がすべて終わるまでの日数を見積もり、50% と 85% の確率で収まる日数を返す。先に list_records で実績を読み、対象と同じ粒度の作業単位にまとめて、大きさを決めておく。着手のペースの元にする週ごとの PR の件数と人数は、このツールが GitHub で数える。引数に足りないものや矛盾があると、計算せずに、直すところを返す。結果は保存しない。まだできないもの: 工数の見積り、始まって 8 週に満たない継続案件、日数の分かる実績が 1 件も無い見積り、PR を使わない案件。これらを頼まれたら、推測で埋めずに、まだできないと伝える。",
      inputSchema: EstimateInput,
      annotations: { readOnlyHint: true },
    },
    async (input, ctx) => {
      const org = findOrg(login, input.org);
      const token = readToken(ctx.http?.authInfo);
      const today = toJstDate(Date.now());
      const saved = await hideStoreError(log, "実績を読め", () =>
        records.list(org.id),
      );
      const { savedPullRequests, units, durationUnits, sources } =
        prepareEstimate(input, saved, org.name, today);
      const counts = await pullRequests.count(token, org, sources, today);
      const counted = toCounted(sources, counts, units);
      const { ongoingProject, sizeClasses } = input;
      const ongoing = counted.find((c) => c.source.name === ongoingProject);
      // 新規案件で人数が無いときは、確かめたときに止めている
      const teamSize = (input.teamSize ?? ongoing?.reference.people) as number;
      const result = estimateDuration({
        targets: input.targets.map(({ sizeClass }) =>
          sizeClasses.indexOf(sizeClass),
        ),
        units: durationUnits,
        sizeClassCount: sizeClasses.length,
        referenceProjects: counted.map(({ reference }) => reference),
        teamSize,
        project: ongoing?.source.name,
        risks: input.risks.map(({ probability, days }) => ({
          probability,
          days: [days.min, days.mostLikely, days.max],
        })),
        seed: SEED,
      });
      return toResult(
        input,
        savedPullRequests,
        result,
        teamSize,
        durationUnits,
        counted,
      );
    },
  );
}
