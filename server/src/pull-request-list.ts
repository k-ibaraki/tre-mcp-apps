import type * as z from "zod";
import type { Query } from "./github-graphql.js";
import { DateFinder, OLD_COMMIT_MS, startedAt } from "./pull-request-dates.js";
import {
  LIST,
  Light,
  List,
  Merged,
  MergedWithPerson,
  type Repository,
} from "./pull-request-queries.js";
import type { Dates, Org } from "./pull-request-types.js";

export class UnreadableError extends Error {}

/** 読めたリポジトリの、いまの名前。名前を移して別の org のものになっていれば、読めないものとして扱う（決定29） */
export function assertReadable<T extends z.infer<typeof Repository>>(
  org: Org,
  repository: T | null,
): T {
  if (repository?.owner.databaseId !== org.id) throw new UnreadableError();
  return repository as T;
}

/** どのリポジトリを、何回まで読むか */
export interface Source {
  query: Query;
  org: Org;
  repository: string;
  maxPages: number;
}

/** リポジトリの PR を、100 件ずつ、最後か maxPages まで読む */
async function* list<T extends z.ZodType>(
  { query, org, repository, maxPages }: Source,
  node: T,
  variables: {
    states: string[];
    orderBy: object;
    forDates: boolean;
    withMergedBy?: boolean;
  },
) {
  const [owner, name] = repository.split("/");
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const data: z.infer<ReturnType<typeof List<T>>> = await query(
      LIST,
      { withMergedBy: false, ...variables, owner, name, after },
      List(node),
    );
    const { databaseId, nameWithOwner, pullRequests } = assertReadable(
      org,
      data.repository,
    );
    const { hasNextPage, endCursor } = pullRequests.pageInfo;
    yield {
      repositoryId: databaseId,
      nameWithOwner,
      prs: pullRequests.nodes,
      isLast: !hasNextPage,
    };
    if (!hasNextPage) return;
    after = endCursor;
  }
}

/** 最も早い着手日時を調べる。作成の古い順に、それより早く着手したものが残っていない所まで読む */
export async function readFirst(
  source: Source,
  finder: DateFinder,
): Promise<Dates> {
  const pages = list(source, Light, {
    states: ["OPEN", "MERGED"],
    orderBy: { field: "CREATED_AT", direction: "ASC" },
    forDates: true,
  });
  for await (const { prs, isLast } of pages) {
    for (const pr of prs) finder.add(pr, startedAt(pr));
    // 着手日時は、作成日時の 30 日前より早くならない
    const newest = Date.parse(prs.at(-1)?.createdAt ?? "");
    finder.finishPage(isLast, newest - OLD_COMMIT_MS);
    if (finder.isDone()) break;
  }
  return finder.result();
}

export interface Listed {
  repositoryId: number;
  nameWithOwner: string;
  prs: Light[];
  completeFrom?: string;
}

interface ListedMerged<T extends Merged> extends Omit<Listed, "prs"> {
  prs: T[];
  allRead: T[];
}

/**
 * from より後にマージされた PR と、最後のマージ日時を調べる。
 * マージすると更新日時も変わるので、更新の新しい順に、from より古くなるまで読む。
 * 読んでいる間に更新された PR だけは、一覧の先頭へ移って読み飛ばされることがある
 */
export function readMerged(
  source: Source,
  from: number,
  until: number,
  finder: DateFinder,
): Promise<ListedMerged<Merged>> {
  return readMergedAs(Merged, false, source, from, until, finder);
}

/** マージした人も一緒に読む。最後のマージ日時は調べない */
export function readMergedWithPerson(
  source: Source,
  from: number,
  until: number,
): Promise<ListedMerged<MergedWithPerson>> {
  const finder = new DateFinder([], () => false, Object.is);
  return readMergedAs(MergedWithPerson, true, source, from, until, finder);
}

async function readMergedAs<T extends Merged>(
  node: z.ZodType<T>,
  withMergedBy: boolean,
  source: Source,
  from: number,
  until: number,
  finder: DateFinder,
): Promise<ListedMerged<T>> {
  const merged: T[] = [];
  let { repository: nameWithOwner } = source;
  let repositoryId = 0;
  let completeFrom: string | undefined;
  const pages = list(source, node, {
    withMergedBy,
    states: ["MERGED"],
    orderBy: { field: "UPDATED_AT", direction: "DESC" },
    forDates: false,
  });
  for await (const page of pages) {
    ({ nameWithOwner, repositoryId } = page);
    merged.push(...page.prs);
    for (const pr of page.prs) finder.add(pr, pr.mergedAt);
    const oldest = page.prs.at(-1)?.updatedAt ?? "";
    finder.finishPage(page.isLast, Date.parse(oldest));
    const isCovered = page.isLast || Date.parse(oldest) < from;
    completeFrom = isCovered ? undefined : oldest;
    if (isCovered && finder.isDone()) break;
  }
  const start = Math.max(from, Date.parse(completeFrom ?? "1970-01-01"));
  return {
    repositoryId,
    nameWithOwner,
    allRead: merged,
    prs: merged
      .filter(({ mergedAt }) => {
        const time = Date.parse(mergedAt);
        return start <= time && time < until;
      })
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt)),
    ...(completeFrom !== undefined && { completeFrom }),
  };
}

/** 作業中の PR を、番号の新しい順（作成の新しい順と同じ）に読む */
export async function readOpen(source: Source): Promise<Listed> {
  const listed: Listed = {
    repositoryId: 0,
    nameWithOwner: source.repository,
    prs: [],
  };
  let isAllRead = false;
  const pages = list(source, Light, {
    states: ["OPEN"],
    orderBy: { field: "CREATED_AT", direction: "DESC" },
    forDates: false,
  });
  for await (const { repositoryId, nameWithOwner, prs, isLast } of pages) {
    Object.assign(listed, { repositoryId, nameWithOwner });
    listed.prs.push(...prs);
    isAllRead = isLast;
  }
  listed.prs.sort((a, b) => b.number - a.number);
  const oldest = listed.prs.at(-1);
  return {
    ...listed,
    ...(!isAllRead && oldest && { completeFrom: oldest.createdAt }),
  };
}
