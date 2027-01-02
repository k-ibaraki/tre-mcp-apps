import { chunk, mapLimit } from "./batches.js";
import type { Query } from "./github-graphql.js";
import { DateFinder, type ViewName } from "./pull-request-dates.js";
import { matcher } from "./pull-request-exclusion.js";
import {
  assertReadable,
  type Listed,
  readFirst,
  readMerged,
  readOpen,
  type Source,
  UnreadableError,
} from "./pull-request-list.js";
import {
  ByNumber,
  botOf,
  byNumber,
  LIST_SIZE,
  type Light,
  labelsOf,
  type Merged,
} from "./pull-request-queries.js";
import type {
  Conditions,
  Org,
  RepositoryResult,
} from "./pull-request-types.js";

/** 1 つのリポジトリから選んだ PR。details を取る前の形 */
export interface Selected {
  repositoryId: number;
  result: RepositoryResult;
  prs: Light[];
  /** 統合ブランチの PR かを見分けるために比べる、読んだ範囲のマージ済みの PR */
  merged: Merged[];
}

function countEach(names: string[]): Record<string, number> {
  const groups = [...Map.groupBy(names, (name) => name)];
  return Object.fromEntries(
    groups
      .map(([name, { length }]) => [name, length] as const)
      .sort(([, a], [, b]) => b - a),
  );
}

export async function select(
  source: Source,
  {
    merged: period,
    exclude,
    summaryOnly,
    withDates,
  }: Pick<Conditions, "merged" | "exclude" | "summaryOnly"> & {
    /** 案件の時期も調べるか */
    withDates: boolean;
  },
): Promise<Selected> {
  const isExcluded = exclude
    ? matcher(exclude, source.repository)
    : () => false;
  const views: ViewName[] = withDates ? ["all", "people"] : [];
  if (withDates && exclude) views.push("withoutExcluded");
  const last = new DateFinder(views, isExcluded, (a, b) => a > b);
  const first = new DateFinder(views, isExcluded, (a, b) => a < b);

  let found: Listed;
  let merged: Merged[] = [];
  if (period) {
    const { from, until } = period;
    const read = await readMerged(
      source,
      from.getTime(),
      until.getTime(),
      last,
    );
    found = read;
    merged = read.allRead;
  } else {
    found = await readOpen(source);
    // 一覧は使わず、日付と、統合ブランチの PR が含むものだけを調べる
    if (withDates) {
      const read = await readMerged(source, Infinity, Infinity, last);
      merged = read.allRead;
    }
  }
  const prs = found.prs.filter((pr) => !isExcluded(pr));
  return {
    repositoryId: found.repositoryId,
    prs,
    merged,
    result: {
      repository: found.nameWithOwner,
      count: prs.length,
      ...(exclude && { excluded: found.prs.length - prs.length }),
      ...(found.completeFrom !== undefined && {
        completeFrom: found.completeFrom,
      }),
      ...(withDates && {
        firstStartedAt: await readFirst(source, first),
        lastMergedAt: last.result(),
      }),
      ...(summaryOnly && {
        bots: countEach(prs.flatMap((pr) => botOf(pr) ?? [])),
        labels: countEach(prs.flatMap(labelsOf)),
      }),
    },
  };
}

export async function selectNumbers(
  query: Query,
  org: Org,
  repository: string,
  numbers: number[],
): Promise<Selected> {
  const [owner, name] = repository.split("/");
  const prs: Light[] = [];
  const notFound: number[] = [];
  let nameWithOwner = repository;
  let repositoryId = 0;
  for (const part of chunk([...new Set(numbers)], LIST_SIZE)) {
    const data = await query(byNumber(part), { owner, name }, ByNumber);
    const found = assertReadable(org, data.repository);
    nameWithOwner = found.nameWithOwner;
    repositoryId = found.databaseId;
    for (const number of part) {
      const pr = found.prs[`pr${number}`];
      if (pr) prs.push(pr);
      else notFound.push(number);
    }
  }
  return {
    repositoryId,
    prs,
    // 番号で読むときは、統合ブランチの PR かを調べない
    merged: [],
    result: {
      repository: nameWithOwner,
      count: prs.length,
      ...(notFound.length > 0 && { notFound }),
    },
  };
}

/** どれなのかは、GitHub の応答からは見分けられない */
export const UNREADABLE_REASONS =
  "名前が違うか、別の org に移ったか、ログインした人に読む権限が無いか、のどれかです。";

/** 読めるものだけを読み、読めないリポジトリのものは unreadable に分ける。通信の失敗などは、そのままエラーにする */
export async function readReadable<T extends { repository: string }, R>(
  items: T[],
  run: (item: T) => Promise<R>,
): Promise<{ results: R[]; unreadable: T[] }> {
  const unreadable: T[] = [];
  const results = await mapLimit(items, 3, async (item) => {
    try {
      return [await run(item)];
    } catch (error) {
      if (!(error instanceof UnreadableError)) throw error;
      unreadable.push(item);
      return [];
    }
  });
  return { results: results.flat() as R[], unreadable };
}

/** すべてのリポジトリを調べてから、読めないものをまとめてエラーにする */
export async function readAll<T extends { repository: string }, R>(
  items: T[],
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const { results, unreadable } = await readReadable(items, run);
  if (unreadable.length > 0) {
    throw new Error(
      `読めないリポジトリがあります: ${unreadable.map((r) => r.repository).join(", ")}。${UNREADABLE_REASONS}`,
    );
  }
  return results;
}

/** 名前を変えたリポジトリは、前の名前でも読めるので、読んだ後の名前でも、同じものが無いかを確かめる */
export function assertDistinct(names: string[], usable: string): void {
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  if (repeated.length > 0) {
    throw new Error(
      `前の名前と今の名前で渡されていますが、同じリポジトリです: ${repeated.join(", ")}。${usable}だけを渡してください。`,
    );
  }
}

export async function selectAll<T extends { repository: string }>(
  items: T[],
  run: (item: T) => Promise<Selected>,
): Promise<Selected[]> {
  const results = await readAll(items, run);
  assertDistinct(
    results.map(({ result }) => result.repository),
    "今の名前",
  );
  return results;
}
