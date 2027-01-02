import type { EstimateInput, WorkType } from "./estimate-input.js";
import type {
  SavedPullRequest,
  WorkUnitRecords,
} from "./estimate-work-units.js";
import { toJstDate } from "./jst-date.js";
import { excluder } from "./pull-request-exclusion.js";
import { isInRepository } from "./pull-request-records.js";
import { UNREADABLE_REASONS } from "./pull-request-selection.js";
import type {
  ProjectCounts,
  ReferenceProjectSource,
} from "./pull-request-types.js";
import type { ReferenceProject } from "./start-rate-model.js";

// 着手のペースの計算に渡す値を用意する

/** 着手のペースの元にする案件の、数え方 */
export type StartRateSource = ReferenceProjectSource & {
  remainingWorkTypes: WorkType[];
  /** 始まりの日が渡されなかったので、仮に置いた */
  isStartAssumed: boolean;
  people?: number | undefined;
};

/** その案件のリポジトリの実績のうち、いちばん早く終わった日 */
function findFirstEnd(
  saved: SavedPullRequest[],
  repositories: string[],
): string | undefined {
  const [first] = saved
    .filter((record) => repositories.some((r) => isInRepository(record, r)))
    .flatMap(({ endedAt }) => endedAt ?? [])
    .sort();
  return first && toJstDate(first);
}

/** 着手のペースの元にする案件と、その数え方。始まりの日が無ければ、保存済みの実績から仮に置く */
export function toStartRateSources(
  { projects }: EstimateInput,
  saved: SavedPullRequest[],
): StartRateSource[] {
  return projects.flatMap(({ name, repositories, startRateSource }) => {
    if (!startRateSource) return [];
    const startedOn =
      startRateSource.startedOn ?? findFirstEnd(saved, repositories);
    if (startedOn === undefined) {
      throw new Error(
        `${name} の始まりの日を仮に置くための、保存済みの実績がありません。ユーザーに尋ねるか、資料や会話から判断して、startRateSource の startedOn に渡してください。`,
      );
    }
    return [
      {
        ...startRateSource,
        name,
        startedOn,
        isStartAssumed: startRateSource.startedOn === undefined,
        repositories: startRateSource.repositories ?? repositories,
      },
    ];
  });
}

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

/** 読めないリポジトリに、数えるはずだった PR があるか */
const hasUnreadable = (
  { exclude }: StartRateSource,
  { unreadableRepositories }: ProjectCounts,
  records: SavedPullRequest[],
) =>
  records.some((record) =>
    unreadableRepositories.some(
      (name) =>
        isInRepository(record, name) && !excluder(exclude, name)(record),
    ),
  );

/**
 * 作業単位ごとの PR の数。数える PR が無い作業単位は入れない。
 * 見積もる継続案件では、読めないリポジトリにだけ PR がある作業単位を 0 件として入れる。入れないと、
 * 読めない分だけ減った週ごとの件数と釣り合わず、着手のペースが遅く出る。ほかの案件では、人数も読める分しか
 * 数えられないので、入れると速く出ることがある（決定45）
 */
function countPerWorkUnit(
  source: StartRateSource,
  count: ProjectCounts,
  units: WorkUnitRecords[],
  isOngoing: boolean,
): number[] {
  const isCounted = toCountedFilter(source, count);
  const counts = units.flatMap(({ records }) => {
    const { length } = records.filter(isCounted);
    return length > 0 || (isOngoing && hasUnreadable(source, count, records))
      ? [length]
      : [];
  });
  return sumOf(counts) > 0 ? counts : [];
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
  { ongoingProject, teamSize }: EstimateInput,
): Counted[] {
  // 読めないリポジトリのために、件数の分かる案件が無くなったとき。ペースを仮に置く計算は、まだ無い
  if (counts.every(({ weeks }) => weeks.length === 0)) {
    const names = counts.flatMap((c) => c.unreadableRepositories).join(", ");
    throw new Error(
      `読めないリポジトリ（${names}）を除くと、PR の件数が分かる案件がありません。${UNREADABLE_REASONS}件数を数えられる、似た案件に startRateSource を付けて足してください。無ければ、まだ見積もれないと、ユーザーに伝えてください。`,
    );
  }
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
    const isOngoing = name === ongoingProject;
    const pullRequestsPerWorkUnit = countPerWorkUnit(
      source,
      count,
      sameTypeUnits,
      isOngoing,
    );
    if (source.isStartAssumed && count.repositories.length > 0) {
      problems.push(
        `${name}: 読めるリポジトリがあるので、始まりの日を find_pull_requests で確かめて、startRateSource の startedOn に渡す`,
      );
    }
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
        `${name}: 関わっていた人数を数えられなかった。同時に何人が関わっていたかを、資料や会話から判断して、startRateSource の people に渡す。分からなければ仮に置き、そのことをユーザーに伝える`,
      );
    } else if (
      // 読める分の担当者しか数えていないのに、今回の人数を掛けると、日数が短く出る
      isOngoing &&
      teamSize !== undefined &&
      source.people === undefined &&
      count.unreadableRepositories.length > 0
    ) {
      problems.push(
        `${name}: 読めないリポジトリ（${count.unreadableRepositories.join(", ")}）の担当者を数えられなかった。今回の人数（teamSize）を渡すなら、読めないリポジトリの担当者も含めて、同時に何人が関わっていたかを startRateSource の people に渡す。分からなければ仮に置き、そのことをユーザーに伝える`,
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
