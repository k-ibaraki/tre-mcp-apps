import type { EstimateInput, WorkType } from "./estimate-input.js";
import type {
  SavedPullRequest,
  WorkUnitRecords,
} from "./estimate-work-units.js";
import { excluder } from "./pull-request-exclusion.js";
import type {
  ProjectCounts,
  ReferenceProjectSource,
} from "./pull-request-types.js";
import type { ReferenceProject } from "./start-rate-model.js";

// 着手のペースの計算に渡す値を用意する

/** 着手のペースの元にする案件の、数え方 */
export type StartRateSource = ReferenceProjectSource & {
  remainingWorkTypes: WorkType[];
  people?: number | undefined;
};

/** 着手のペースの元にする案件と、その数え方 */
export const toStartRateSources = ({
  projects,
}: EstimateInput): StartRateSource[] =>
  projects.flatMap(({ name, repositories, startRateSource }) =>
    startRateSource
      ? [
          {
            ...startRateSource,
            name,
            repositories: startRateSource.repositories ?? repositories,
          },
        ]
      : [],
  );

export const sumOf = (items: number[]) => items.reduce((a, b) => a + b, 0);

/** 着手のペースの元にする案件の、数えた結果 */
export interface Counted {
  source: StartRateSource;
  count: ProjectCounts;
  /** 数えた PR の合計 */
  pullRequestCount: number;
  reference: ReferenceProject;
}

/** 数えたリポジトリの PR なら、渡された名前と今の名前。数えていなければ undefined */
export const countedNames = (count: ProjectCounts, record: SavedPullRequest) =>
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
export function toCounted(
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
