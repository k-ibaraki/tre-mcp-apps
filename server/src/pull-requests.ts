import * as z from "zod";
import {
  createQuery,
  type GitHubOptions,
  type Query,
} from "./github-graphql.js";
import { isSameOrg as isSameName, type Login } from "./github-verifier.js";
import { DAY_MS } from "./jst-date.js";
import type { GitHubRecord } from "./records.js";

type Org = Login["orgs"][number];

/** 1 回の呼び出しで返す件数 */
const PAGE_SIZE = 300;
/** 本文も返すときの件数。会話に載る量を抑える */
const PAGE_SIZE_WITH_BODY = 50;
const BODY_LENGTH = 500;
/** 1 回の呼び出しで、一覧から読む件数。リポジトリの数で等分する。日付を調べるための一覧は、別に数える */
export const READ_LIMIT = 2_000;
const LIST_SIZE = 100;
/** 統合ブランチの PR かを見分けるために、PR ごとに見る最後のコミットの数。取り込んだ後にこの数以上のコミットを続けた PR は、統合ブランチの PR とみなさない（決定40） */
const LAST_COMMITS = 20;
/** 最初のコミットがこれより古ければ、使い回したコミットとみなす */
const OLD_COMMIT_MS = 30 * DAY_MS;

/** 開いている PR は、着手日時を見積りに渡すので返す。マージ済みのものの日時は返さない（決定22） */
export interface PullRequest {
  number: number;
  title: string;
  branch: string;
  /** マージ先のブランチ */
  baseBranch: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  /** PR が閉じる Issue。org/repo#番号 */
  closingIssues: string[];
  /** タイトルと本文で触れただけの、Issue か PR の番号 */
  mentionedNumbers: string[];
  labels: string[];
  bot?: string;
  changedFiles?: number;
  changedLines?: number;
  startedAt?: string;
  body?: string;
}

/** 統合ブランチの PR と、その中に見つかった PR の番号。見るのは最後のコミットだけなので、中の PR のすべてではない（決定40） */
export interface IntegrationPullRequest {
  number: number;
  contains: number[];
}

/** 日時。none は当てはまる PR が無い、unknown は上限まで読んでも決まらなかった */
export type DateOrUnknown = string | "none" | "unknown";

/** 案件の時期。どの PR を数えるかはエージェントが決めるので、作者の種別ごとに分けて出す */
export interface Dates {
  all: DateOrUnknown;
  /** bot 以外が作ったもの */
  people: DateOrUnknown;
  /** bot の名前ごと。読んだ範囲で決まったものだけを入れる */
  bots: Record<string, string>;
  withoutExcluded?: DateOrUnknown;
}

export interface RepositoryResult {
  repository: string;
  count: number;
  /** 除外条件で除いた件数 */
  excluded?: number;
  /** 上限まで読んでも終わらなかったとき。この日時より前の PR は入っていない */
  completeFrom?: string;
  /** 数えた PR のうち、統合ブランチの PR（決定40） */
  integrationPullRequests?: IntegrationPullRequest[];
  /** 最も早い着手日時 */
  firstStartedAt?: Dates;
  lastMergedAt?: Dates;
  /** 番号で頼まれたのに、無かったもの */
  notFound?: number[];
  /** 集計だけを頼まれたとき。作成した bot とラベルごとの件数 */
  bots?: Record<string, number>;
  labels?: Record<string, number>;
  pullRequests?: PullRequest[];
}

export interface Exclusion {
  bots: string[];
  labels: string[];
  pullRequests: { repository: string; numbers: number[] }[];
}

interface Page {
  /** 前の結果の続き（org/repo#番号）。この PR の次から返す */
  after?: string | undefined;
  changeSize: boolean;
}
export interface Conditions extends Page {
  repositories: string[];
  /** 省くと、作業中の PR を探す。from 以降、until より前 */
  merged?: { from: Date; until: Date } | undefined;
  exclude?: Exclusion | undefined;
  summaryOnly: boolean;
}
export interface Numbers extends Page {
  pullRequests: { repository: string; numbers: number[] }[];
  body: boolean;
}

export interface Collection {
  repositories: string[];
  merged: { from: Date; until: Date };
  exclude?: Exclusion | undefined;
  /** 保存済みで、集めなくてよいもの */
  isSaved: (repositoryId: number, number: number) => boolean;
  /** 合わせて集める件数。リポジトリの数で等分する */
  limit: number;
}
export interface CollectedRepository extends RepositoryResult {
  alreadySaved: number;
  /** 件数の上限を超えたので、集めなかった件数。古いものから外す */
  notCollected: number;
  /** 集めなかったものがあるとき、集めた中で最も古いマージ日時 */
  collectedFrom?: string;
}
export interface Collected {
  repositories: CollectedRepository[];
  /** 案件名のほかは、保存する形にそろえたもの */
  records: (Omit<GitHubRecord, "project"> & {
    repository: string;
    /** 統合ブランチの PR のとき、中に見つかった PR の番号 */
    containedPullRequests?: number[] | undefined;
  })[];
}

export interface Found {
  total: number;
  /** 続きがあるときの、次の after */
  next?: string;
  repositories: RepositoryResult[];
}

const Nodes = <T extends z.ZodType>(node: T) =>
  z.object({ nodes: z.array(node) });
const Commits = Nodes(
  z.object({ commit: z.object({ authoredDate: z.string() }) }),
);

/** 絞り込みに使う項目 */
const LIGHT = `fragment Light on PullRequest {
  id number state createdAt updatedAt mergedAt
  author { __typename login }
  labels(first: 100) { nodes { name } }
}`;
const Light = z.object({
  id: z.string(),
  number: z.int(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.string().nullable(),
  /** 消えた人なら null */
  author: z.object({ __typename: z.string(), login: z.string() }).nullable(),
  labels: Nodes(z.object({ name: z.string() })),
  commits: Commits.default({ nodes: [] }),
});
type Light = z.infer<typeof Light>;
const Merged = Light.extend({
  mergedAt: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
});
type Merged = z.infer<typeof Merged>;

const Repository = z.object({
  databaseId: z.int(),
  nameWithOwner: z.string(),
  owner: z.object({ databaseId: z.number().optional() }),
});
const REPOSITORY =
  "databaseId nameWithOwner owner { ... on Organization { databaseId } }";

const LIST = `query (
  $owner: String!, $name: String!, $states: [PullRequestState!]!,
  $orderBy: IssueOrder!, $after: String, $forDates: Boolean!
) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    pullRequests(states: $states, orderBy: $orderBy, first: ${LIST_SIZE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ...Light
        commits(first: 1) @include(if: $forDates) { nodes { commit { authoredDate } } }
        mergeCommit @skip(if: $forDates) { oid }
      }
    }
  }
}
${LIGHT}`;
const List = <T extends z.ZodType>(node: T) =>
  z.object({
    repository: Repository.extend({
      pullRequests: z.object({
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable(),
        }),
        nodes: z.array(node),
      }),
    }).nullable(),
  });

const byNumber = (
  numbers: number[],
) => `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    ${numbers.map((n) => `pr${n}: pullRequest(number: ${n}) { ...Light }`).join("\n")}
  }
}
${LIGHT}`;
const ByNumber = z.object({
  repository: Repository.catchall(Light.nullable())
    .transform(({ databaseId, nameWithOwner, owner, ...prs }) => ({
      databaseId,
      nameWithOwner,
      owner,
      prs: prs as Record<string, Light | null>,
    }))
    .nullable(),
});

/** 一覧と一緒に読むと 2 倍以上遅くなるので、選んだ PR の分だけを後から読む（決定40） */
const LAST_COMMIT_IDS = `query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      commits(last: ${LAST_COMMITS}) { nodes { commit { oid } } }
    }
  }
}`;
const LastCommitIds = Nodes(
  z.object({
    commits: Nodes(z.object({ commit: z.object({ oid: z.string() }) })),
  }),
);
type LastCommits = z.infer<typeof LastCommitIds>["nodes"][number]["commits"];

const DETAILS = `query ($ids: [ID!]!, $changeSize: Boolean!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      title body url headRefName baseRefName createdAt
      changedFiles @include(if: $changeSize)
      additions @include(if: $changeSize)
      deletions @include(if: $changeSize)
      closingIssuesReferences(first: 50) {
        nodes { number repository { nameWithOwner } }
      }
      commits(first: 1) { nodes { commit { authoredDate } } }
    }
  }
}`;
const Details = z.object({
  title: z.string(),
  body: z.string(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  createdAt: z.string(),
  changedFiles: z.int().optional(),
  additions: z.int().default(0),
  deletions: z.int().default(0),
  closingIssuesReferences: Nodes(
    z
      .object({
        number: z.int(),
        repository: z.object({ nameWithOwner: z.string() }),
      })
      // 読む権限の無いリポジトリの Issue
      .nullable(),
  ),
  commits: Commits,
});
const DetailsList = Nodes(Details);
type Details = z.infer<typeof Details>;

type Started = Pick<Details, "createdAt" | "commits">;
/** 着手日時に使える、最初のコミットの日時。無いか、古すぎるか、PR の作成より後なら使わない（決定35） */
function firstCommitAt(pr: Started): string | undefined {
  const commit = pr.commits.nodes[0]?.commit.authoredDate;
  if (commit === undefined) return undefined;
  const before = Date.parse(pr.createdAt) - Date.parse(commit);
  return before < 0 || before > OLD_COMMIT_MS ? undefined : commit;
}
/** 着手日時。最初のコミットの日時を使えなければ、作成日時で代用する */
const startedAt = (pr: Started) => firstCommitAt(pr) ?? pr.createdAt;

/** 見えない書き込み（テンプレートの説明）と、折りたたんだ所（依存更新の PR に載る、ほかのリポジトリの変更履歴）を除く */
function readable(body: string): string {
  let text = body.replace(/<!--[\s\S]*?-->/g, "");
  // 入れ子になっていることがあるので、内側から順に除く
  const innermost = /<details(?:(?!<details)[\s\S])*?<\/details>/gi;
  while (text.search(innermost) !== -1) text = text.replace(innermost, "");
  return text.trim();
}

/** 書かれた Issue の番号を、org/repo#番号 の形で取り出す。PR の番号も混じる */
function mentionedNumbers(text: string, repository: string): string[] {
  const short = text.matchAll(/(?<![\w/&#.-])([\w-]+\/[\w.-]+)?#(\d+)\b/g);
  const urls = text.matchAll(
    /https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/(\d+)\b/g,
  );
  return [...short, ...urls].map(
    ([, repo = repository, number]) => `${repo}#${number}`,
  );
}

const lower = (text: string) => text.toLowerCase();
const botOf = ({ author }: Light) =>
  author?.__typename === "Bot" ? author.login : undefined;
const labelsOf = ({ labels }: Light) => labels.nodes.map(({ name }) => name);

function countEach(names: string[]): Record<string, number> {
  const groups = [...Map.groupBy(names, (name) => name)];
  return Object.fromEntries(
    groups
      .map(([name, { length }]) => [name, length] as const)
      .sort(([, a], [, b]) => b - a),
  );
}

/** 同時に走らせる数を limit までにして、順番どおりに結果を返す */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const rest = items.entries();
  await Promise.all(
    Array.from({ length: limit }, async () => {
      for (const [i, item] of rest) results[i] = await run(item);
    }),
  );
  return results;
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}

/** 1 つのリポジトリから選んだ PR。details を取る前の形 */
interface Selected {
  repositoryId: number;
  result: RepositoryResult;
  prs: Light[];
  /** 統合ブランチの PR かを見分けるために比べる、読んだ範囲のマージ済みの PR */
  merged: Merged[];
}

class UnreadableError extends Error {}

/** 読めたリポジトリの、いまの名前。名前を移して別の org のものになっていれば、読めないものとして扱う（決定29） */
function assertReadable<T extends z.infer<typeof Repository>>(
  org: Org,
  repository: T | null,
): T {
  if (repository?.owner.databaseId !== org.id) throw new UnreadableError();
  return repository as T;
}

/** 除外条件に当てはまるか。GitHub と同じく、大文字と小文字は区別しない */
function matcher(exclude: Exclusion, repository: string) {
  const bots = exclude.bots.map(lower);
  const labels = exclude.labels.map(lower);
  const numbers = exclude.pullRequests
    .filter((r) => isSameName(r.repository, repository))
    .flatMap((r) => r.numbers);
  return (pr: Light) =>
    bots.some((name) => name === botOf(pr)?.toLowerCase()) ||
    labelsOf(pr).some((name) => labels.includes(lower(name))) ||
    numbers.includes(pr.number);
}

/** どのリポジトリを、何回まで読むか */
interface Source {
  query: Query;
  org: Org;
  repository: string;
  maxPages: number;
}

/** リポジトリの PR を、100 件ずつ、最後か maxPages まで読む */
async function* list<T extends z.ZodType>(
  { query, org, repository, maxPages }: Source,
  node: T,
  variables: { states: string[]; orderBy: object; forDates: boolean },
) {
  const [owner, name] = repository.split("/");
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const data: z.infer<ReturnType<typeof List<T>>> = await query(
      LIST,
      { ...variables, owner, name, after },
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

type ViewName = "all" | "people" | "withoutExcluded";

/** 見方ごとと、bot ごとに、最も早いか遅い日時を集める */
class DateFinder {
  readonly #views = new Map<string, string>();
  readonly #bots = new Map<string, string>();
  #isAllRead = false;
  #limit = Number.NaN;

  constructor(
    private readonly required: ViewName[],
    private readonly isExcluded: (pr: Light) => boolean,
    private readonly isBetter: (a: number, b: number) => boolean,
  ) {}

  #put(map: Map<string, string>, key: string, at: string) {
    const best = map.get(key);
    if (best === undefined || this.isBetter(Date.parse(at), Date.parse(best))) {
      map.set(key, at);
    }
  }

  add(pr: Light, at: string): void {
    const bot = botOf(pr);
    this.#put(this.#views, "all", at);
    if (bot === undefined) this.#put(this.#views, "people", at);
    else this.#put(this.#bots, bot, at);
    if (!this.isExcluded(pr)) this.#put(this.#views, "withoutExcluded", at);
  }

  /** 1 回分を足し終えたら呼ぶ。残りの PR の日時は、limit より良くならない */
  finishPage(isAllRead: boolean, limit: number): void {
    this.#isAllRead = isAllRead;
    this.#limit = limit;
  }

  /** この日時が、まだ読んでいない PR を含めても変わらないか */
  #isSettled(at: string): boolean {
    return this.#isAllRead || !this.isBetter(this.#limit, Date.parse(at));
  }

  /** 残りを読まなくても、見方ごとの日付がすべて決まるか */
  isDone(): boolean {
    return this.required.every((view) => {
      const at = this.#views.get(view);
      return at !== undefined && this.#isSettled(at);
    });
  }

  result(): Dates {
    const view = (name: ViewName) => {
      const at = this.#views.get(name);
      if (at !== undefined && this.#isSettled(at)) return at;
      return this.#isAllRead ? "none" : "unknown";
    };
    return {
      all: view("all"),
      people: view("people"),
      bots: Object.fromEntries(
        [...this.#bots].filter(([, at]) => this.#isSettled(at)),
      ),
      ...(this.required.includes("withoutExcluded") && {
        withoutExcluded: view("withoutExcluded"),
      }),
    };
  }
}

/** 最も早い着手日時を調べる。作成の古い順に、それより早く着手したものが残っていない所まで読む */
async function readFirst(source: Source, finder: DateFinder): Promise<Dates> {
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

interface Listed {
  repositoryId: number;
  nameWithOwner: string;
  prs: Light[];
  completeFrom?: string;
}

/**
 * from より後にマージされた PR と、最後のマージ日時を調べる。
 * マージすると更新日時も変わるので、更新の新しい順に、from より古くなるまで読む。
 * 読んでいる間に更新された PR だけは、一覧の先頭へ移って読み飛ばされることがある
 */
async function readMerged(
  source: Source,
  from: number,
  until: number,
  finder: DateFinder,
): Promise<Listed & { allRead: Merged[] }> {
  const merged: Merged[] = [];
  let { repository: nameWithOwner } = source;
  let repositoryId = 0;
  let completeFrom: string | undefined;
  const pages = list(source, Merged, {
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
async function readOpen(source: Source): Promise<Listed> {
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

async function select(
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

async function selectNumbers(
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

/** すべてのリポジトリを調べてから、読めないものをまとめてエラーにする */
async function selectAll<T extends { repository: string }>(
  items: T[],
  run: (item: T) => Promise<Selected>,
): Promise<Selected[]> {
  const unreadable: string[] = [];
  const selected = await mapLimit(items, 3, async (item) => {
    try {
      return [await run(item)];
    } catch (error) {
      if (!(error instanceof UnreadableError)) throw error;
      unreadable.push(item.repository);
      return [];
    }
  });
  if (unreadable.length > 0) {
    throw new Error(
      `読めないリポジトリがあります: ${unreadable.join(", ")}。名前が違うか、別の org に移ったか、ログインした人に読む権限が無いか、のどれかです。`,
    );
  }
  const results = selected.flat();
  // 名前を変えたリポジトリは、前の名前でも読めるので、読んだ後の名前でも確かめる
  const names = results.map(({ result }) => result.repository);
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  if (repeated.length > 0) {
    throw new Error(
      `前の名前と今の名前で渡されていますが、同じリポジトリです: ${repeated.join(", ")}。今の名前だけを渡してください。`,
    );
  }
  return results;
}

/**
 * 統合ブランチの PR を選んで足す。先にマージされた別の PR の、マージしてできたコミットを含むものを当てはめる。
 * squash や rebase でマージした PR も、マージしてできたコミットは統合ブランチに残るので見分けられる（決定40）
 */
async function addIntegrations(
  query: Query,
  selected: Selected[],
): Promise<Selected[]> {
  const ids = selected.flatMap(({ prs }) => prs.map(({ id }) => id));
  // リポジトリごとに同時に読むと、合わせた数が増えて呼び出し制限に当たるので、すべてを合わせて 3 つまでにする
  const parts = await mapLimit(chunk(ids, LIST_SIZE), 3, (part) =>
    query(LAST_COMMIT_IDS, { ids: part }, LastCommitIds),
  );
  const read = parts.flatMap(({ nodes }) => nodes);
  const commitsOf = new Map(read.map(({ commits }, i) => [ids[i], commits]));
  return selected.map(({ repositoryId, prs, merged, result }) => {
    // GitHub にマージしてできたコミットの記録が無い PR は、undefined の組に入り、比べる相手にならない
    const byCommit = Map.groupBy(merged, (pr) => pr.mergeCommit?.oid);
    const integrationPullRequests = prs.flatMap((pr) => {
      const end = pr.mergedAt === null ? Infinity : Date.parse(pr.mergedAt);
      const commits = commitsOf.get(pr.id) as LastCommits;
      // 早送りでマージすると、マージしてできたコミットが自分のコミットと同じになる。自分は数えない
      const contains = commits.nodes
        .flatMap(({ commit }) => byCommit.get(commit.oid) ?? [])
        .filter(({ mergedAt }) => Date.parse(mergedAt) < end)
        .map(({ number }) => number);
      return contains.length > 0 ? [{ number: pr.number, contains }] : [];
    });
    return {
      repositoryId,
      prs,
      merged,
      result: {
        ...result,
        ...(integrationPullRequests.length > 0 && { integrationPullRequests }),
      },
    };
  });
}

function toPullRequest(
  pr: Light,
  detail: Details,
  repository: string,
  withBody: boolean,
): PullRequest {
  const body = readable(detail.body);
  const closing = detail.closingIssuesReferences.nodes.flatMap((issue) =>
    issue ? [`${issue.repository.nameWithOwner}#${issue.number}`] : [],
  );
  const mentioned = new Set(
    mentionedNumbers(`${detail.title}\n${body}`, repository),
  );
  for (const known of [...closing, `${repository}#${pr.number}`]) {
    mentioned.delete(known);
  }
  const bot = botOf(pr);
  return {
    number: pr.number,
    title: detail.title,
    branch: detail.headRefName,
    baseBranch: detail.baseRefName,
    state: pr.state,
    closingIssues: closing,
    mentionedNumbers: [...mentioned],
    labels: labelsOf(pr),
    ...(bot !== undefined && { bot }),
    ...(detail.changedFiles !== undefined && {
      changedFiles: detail.changedFiles,
      changedLines: detail.additions + detail.deletions,
    }),
    ...(pr.state === "OPEN" && { startedAt: startedAt(detail) }),
    ...(withBody && { body: [...body].slice(0, BODY_LENGTH).join("") }),
  };
}

/** 前の結果の、最後の PR の次の位置 */
function findNext(
  all: { pr: Light; repository: string; key: string }[],
  after: string,
  repositories: string[],
  isOpen: boolean,
): number {
  const found = all.findIndex(({ key }) => isSameName(key, after));
  if (found !== -1) return found + 1;
  // 作業中の PR は、その間に終わると一覧から消える。番号の順に並べているので、番号で続きを探す
  const [repository = "", number] = after.split("#");
  const place = repositories.findIndex((name) => isSameName(name, repository));
  if (!isOpen || place === -1) {
    throw new Error(
      `続きの位置 ${after} が見つかりません。前と同じ条件を渡すか、after を省いて最初から探してください。`,
    );
  }
  const next = all.findIndex((item) => {
    const itemPlace = repositories.indexOf(item.repository);
    return (
      itemPlace > place ||
      (itemPlace === place && item.pr.number < Number(number))
    );
  });
  return next === -1 ? all.length : next;
}

/** 1 件ずつの中身を、渡した順に読む */
async function readDetails(
  query: Query,
  prs: Light[],
  changeSize: boolean,
): Promise<Details[]> {
  // 変更の規模は GitHub の負担が大きく、多く同時に読むとエラーになる（決定35）
  const [perQuery, limit] = changeSize ? [50, 1] : [100, 3];
  const details = await mapLimit(chunk(prs, perQuery), limit, (part) =>
    query(DETAILS, { ids: part.map(({ id }) => id), changeSize }, DetailsList),
  );
  return details.flatMap((d) => d.nodes);
}

/** 1 回に返す分だけ、中身を読んで足す */
async function addDetails(
  query: Query,
  selected: Selected[],
  { after, changeSize }: Page,
  { withBody = false, isOpen = false },
): Promise<Found> {
  const all = selected.flatMap(({ prs, result }) =>
    prs.map((pr) => ({
      pr,
      repository: result.repository,
      key: `${result.repository}#${pr.number}`,
    })),
  );
  const names = selected.map(({ result }) => result.repository);
  const start = after === undefined ? 0 : findNext(all, after, names, isOpen);
  const size = withBody ? PAGE_SIZE_WITH_BODY : PAGE_SIZE;
  const page = all.slice(start, start + size);
  const details = await readDetails(
    query,
    page.map(({ pr }) => pr),
    changeSize,
  );
  const pullRequests = page.map(({ pr, repository }, i) => ({
    repository,
    pr: toPullRequest(pr, details[i] as Details, repository, withBody),
  }));
  const isLast = start + size >= all.length;
  return {
    total: all.length,
    ...(!isLast && { next: page.at(-1)?.key as string }),
    repositories: selected.map(({ result }) => ({
      ...result,
      pullRequests: pullRequests
        .filter(({ repository }) => repository === result.repository)
        .map(({ pr }) => pr),
    })),
  };
}

const FEWER_REPOSITORIES = "リポジトリの数を減らす";
const LATER_FROM = "from を今日に近い日にする";
const FEWER_NUMBERS = "番号の数を減らす";
const NO_CHANGE_SIZE = "includeChangeSize を false にする";

export type PullRequestReader = ReturnType<typeof createPullRequestReader>;

/** GitHub の PR を、ログインした人の権限で探す（決定34） */
export function createPullRequestReader(
  options: GitHubOptions & {
    /** 1 回の呼び出しにかける時間。サーバーが打ち切られる（120 秒）前に、自分から止める */
    timeoutMs?: number;
  },
) {
  const { timeoutMs = 100_000 } = options;
  /** 渡した方法のうち、使えるもの（true）だけを、時間切れのときに案内する */
  const start = (token: string, ways: Record<string, boolean>) =>
    createQuery(
      options,
      token,
      timeoutMs,
      Object.keys(ways).filter((way) => ways[way]),
    );

  return {
    /** 条件に合う PR を探す */
    async search(
      token: string,
      org: Org,
      conditions: Conditions,
    ): Promise<Found> {
      // 続きを読むときは、同じ条件で呼ぶので、範囲は変えられない
      const isFirst = conditions.after === undefined;
      const query = start(token, {
        [FEWER_REPOSITORIES]: isFirst && conditions.repositories.length > 1,
        [LATER_FROM]: isFirst && conditions.merged !== undefined,
        [NO_CHANGE_SIZE]: conditions.changeSize && !conditions.summaryOnly,
      });
      const maxPages = Math.floor(
        READ_LIMIT / LIST_SIZE / conditions.repositories.length,
      );
      const found = await selectAll(
        conditions.repositories.map((repository) => ({ repository })),
        ({ repository }) =>
          select(
            { query, org, repository, maxPages },
            // 続きを読むときは、前に返した日付を調べ直さない
            { ...conditions, withDates: isFirst },
          ),
      );
      // 続きを読むときは、統合ブランチの PR を調べ直さない
      const selected = isFirst ? await addIntegrations(query, found) : found;
      if (conditions.summaryOnly) {
        return {
          total: selected.reduce((sum, { prs }) => sum + prs.length, 0),
          repositories: selected.map(({ result }) => result),
        };
      }
      return addDetails(query, selected, conditions, {
        isOpen: conditions.merged === undefined,
      });
    },

    /** マージ済みの PR を、リポジトリごとに新しいものから、下書きに入れる形で集める */
    async collect(
      token: string,
      org: Org,
      { repositories, isSaved, limit, ...conditions }: Collection,
    ): Promise<Collected> {
      const count = repositories.length;
      const query = start(token, {
        [FEWER_REPOSITORIES]: count > 1,
        [LATER_FROM]: true,
      });
      const maxPages = Math.floor(READ_LIMIT / LIST_SIZE / count);
      const found = await selectAll(
        repositories.map((repository) => ({ repository })),
        ({ repository }) =>
          select(
            { query, org, repository, maxPages },
            { ...conditions, summaryOnly: false, withDates: false },
          ),
      );
      const unsaved = found.map((s) => ({
        ...s,
        prs: s.prs.filter((pr) => !isSaved(s.repositoryId, pr.number)),
      }));
      const selected = await addIntegrations(
        query,
        unsaved.map((s) => ({
          ...s,
          prs: s.prs.slice(0, Math.floor(limit / count)),
        })),
      );
      const details = await readDetails(
        query,
        selected.flatMap(({ prs }) => prs),
        true,
      );
      const records: Collected["records"] = [];
      const results = selected.map(({ repositoryId, prs, result }, i) => {
        const rest = (unsaved[i] as Selected).prs.length;
        const { repository } = result;
        const pullRequests = prs.map((pr) => {
          const detail = details[records.length] as Details;
          const shown = toPullRequest(pr, detail, repository, false);
          records.push({
            source: "github",
            repository,
            repositoryId,
            number: pr.number,
            url: detail.url,
            title: shown.title,
            startedAt: startedAt(detail),
            ...(firstCommitAt(detail) === undefined && {
              startedAtSubstituted: true,
            }),
            endedAt: pr.mergedAt as string,
            changedFiles: shown.changedFiles,
            changedLines: shown.changedLines,
            closingIssues: shown.closingIssues,
            labels: shown.labels,
            bot: shown.bot,
            containedPullRequests: result.integrationPullRequests?.find(
              ({ number }) => number === pr.number,
            )?.contains,
          });
          return shown;
        });
        return {
          ...result,
          alreadySaved: result.count - rest,
          notCollected: rest - prs.length,
          ...(rest > prs.length && {
            collectedFrom: prs.at(-1)?.mergedAt as string,
          }),
          pullRequests,
        };
      });
      return { repositories: results, records };
    },

    /** 番号で指定された PR を読む */
    async read(token: string, org: Org, numbers: Numbers): Promise<Found> {
      const query = start(token, {
        [FEWER_NUMBERS]:
          numbers.pullRequests.flatMap((r) => r.numbers).length > 1,
        [NO_CHANGE_SIZE]: numbers.changeSize,
      });
      const selected = await selectAll(
        numbers.pullRequests,
        ({ repository, numbers }) =>
          selectNumbers(query, org, repository, numbers),
      );
      return addDetails(query, selected, numbers, {
        withBody: numbers.body,
      });
    },
  };
}
