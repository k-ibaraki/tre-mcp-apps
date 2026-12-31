import * as z from "zod";
import {
  createQuery,
  type GitHubOptions,
  type Query,
} from "./github-graphql.js";
import { isSameOrg as isSameName, type Login } from "./github-verifier.js";

type Org = Login["orgs"][number];

const DAY_MS = 24 * 60 * 60 * 1000;
/** 1 回の呼び出しで返す件数 */
const PAGE_SIZE = 300;
/** 本文も返すときの件数。会話に載る量を抑える */
const PAGE_SIZE_WITH_BODY = 50;
const BODY_LENGTH = 500;
/** 最初のコミットがこれより古ければ、使い回したコミットとみなす */
const OLD_COMMIT_MS = 30 * DAY_MS;

/** 開いている PR は、着手日時を見積りに渡すので返す。マージ済みのものの日時は返さない（決定22） */
export interface PullRequest {
  number: number;
  title: string;
  branch: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  /** PR が閉じる Issue と、タイトルと本文に書かれた番号。別のリポジトリのものは、リポジトリ名を付ける */
  issues: string[];
  labels: string[];
  bot?: string;
  changedFiles?: number;
  changedLines?: number;
  startedAt?: string;
  body?: string;
}

/** 案件の時期。bot が作った PR と、除外条件に当てはまる PR を除いて見た日付も出す */
export interface Dates {
  all?: string;
  withoutBots?: string;
  withoutExcluded?: string;
}

export interface RepositoryResult {
  repository: string;
  count: number;
  /** 除外条件で除いた件数 */
  excluded?: number;
  /** 最初に作られた PR の着手日時 */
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
const Merged = Light.extend({ mergedAt: z.string() });

const Repository = z.object({
  nameWithOwner: z.string(),
  owner: z.object({ databaseId: z.number().optional() }),
});
const REPOSITORY = "nameWithOwner owner { ... on Organization { databaseId } }";

const LIST = `query (
  $owner: String!, $name: String!, $states: [PullRequestState!]!,
  $orderBy: IssueOrder!, $after: String, $commits: Boolean!
) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    pullRequests(states: $states, orderBy: $orderBy, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ...Light
        commits(first: 1) @include(if: $commits) { nodes { commit { authoredDate } } }
      }
    }
  }
}
${LIGHT}`;
const List = z.object({
  repository: Repository.extend({
    pullRequests: z.object({
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().nullable(),
      }),
      nodes: z.array(Light),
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
  repository: Repository.catchall(Light.nullable()).nullable(),
});

const DETAILS = `query ($ids: [ID!]!, $changeSize: Boolean!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      title body headRefName createdAt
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
  headRefName: z.string(),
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

/** 着手日時。最初のコミットが無いか、古すぎるか、PR の作成より後なら、作成日時で代用する（決定35） */
function startedAt(pr: Pick<Details, "createdAt" | "commits">): string {
  const commit = pr.commits.nodes[0]?.commit.authoredDate;
  if (commit === undefined) return pr.createdAt;
  const before = Date.parse(pr.createdAt) - Date.parse(commit);
  return before < 0 || before > OLD_COMMIT_MS ? pr.createdAt : commit;
}

/** 見えない書き込み（テンプレートの説明）と、折りたたんだ所（依存更新の PR に載る、ほかのリポジトリの変更履歴）を除く */
function readable(body: string): string {
  let text = body.replace(/<!--[\s\S]*?-->/g, "");
  // 入れ子になっていることがあるので、内側から順に除く
  const innermost = /<details(?:(?!<details)[\s\S])*?<\/details>/gi;
  while (text.search(innermost) !== -1) text = text.replace(innermost, "");
  return text.trim();
}

/** 書かれた Issue の番号を、org/repo#番号 の形で取り出す。PR の番号も混じる */
function mentionedIssues(text: string, repository: string): string[] {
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

type View = [name: keyof Dates, matches: (pr: Light) => boolean];

/** 1 つのリポジトリから選んだ PR。details を取る前の形 */
interface Selected {
  result: RepositoryResult;
  prs: Light[];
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
    bots.includes(lower(botOf(pr) ?? "")) ||
    labelsOf(pr).some((name) => labels.includes(lower(name))) ||
    numbers.includes(pr.number);
}

/** リポジトリの PR を、100 件ずつ最後まで読む */
async function* list(
  query: Query,
  org: Org,
  repository: string,
  variables: { states: string[]; orderBy: object; commits: boolean },
) {
  const [owner, name] = repository.split("/");
  let after: string | null = null;
  do {
    const data: z.infer<typeof List> = await query(
      LIST,
      { ...variables, owner, name, after },
      List,
    );
    const { nameWithOwner, pullRequests } = assertReadable(
      org,
      data.repository,
    );
    yield { nameWithOwner, prs: pullRequests.nodes };
    const { hasNextPage, endCursor } = pullRequests.pageInfo;
    after = hasNextPage ? endCursor : null;
  } while (after !== null);
}

/** 見方ごとに、最初に作られた PR の着手日時を調べる */
async function readFirst(
  query: Query,
  org: Org,
  repository: string,
  views: View[],
): Promise<Dates> {
  const dates: Dates = {};
  const pages = list(query, org, repository, {
    states: ["OPEN", "MERGED"],
    orderBy: { field: "CREATED_AT", direction: "ASC" },
    commits: true,
  });
  for await (const { prs } of pages) {
    for (const [view, matches] of views) {
      const first = prs.find(matches);
      if (first && !dates[view]) dates[view] = startedAt(first);
    }
    if (views.every(([view]) => dates[view])) break;
  }
  return dates;
}

/**
 * from より後にマージされた PR と、見方ごとの最後のマージ日時を調べる。
 * マージすると更新日時も変わるので、更新の新しい順に、from より古くなるまで読めば漏れない
 */
async function readMerged(
  query: Query,
  org: Org,
  repository: string,
  from: number,
  views: View[],
) {
  const last: Dates = {};
  const merged: (Light & { mergedAt: string })[] = [];
  let nameWithOwner = repository;
  const pages = list(query, org, repository, {
    states: ["MERGED"],
    orderBy: { field: "UPDATED_AT", direction: "DESC" },
    commits: false,
  });
  for await (const page of pages) {
    nameWithOwner = page.nameWithOwner;
    const prs = page.prs.map((pr) => Merged.parse(pr));
    merged.push(...prs);
    for (const [view, matches] of views) {
      for (const { mergedAt } of prs.filter(matches)) {
        if (mergedAt > (last[view] ?? "")) last[view] = mergedAt;
      }
    }
    // この先の PR は、マージ日時もこれより古い
    const oldest = prs.at(-1)?.updatedAt ?? "";
    if (
      Date.parse(oldest) < from &&
      views.every(([view]) => (last[view] ?? "") >= oldest)
    ) {
      break;
    }
  }
  return { nameWithOwner, merged, last };
}

async function select(
  query: Query,
  org: Org,
  repository: string,
  { merged: period, exclude, after, summaryOnly }: Conditions,
): Promise<Selected> {
  const isExcluded = exclude ? matcher(exclude, repository) : () => false;
  const views: View[] = [
    ["all", () => true],
    ["withoutBots", (pr) => botOf(pr) === undefined],
  ];
  if (exclude) views.push(["withoutExcluded", (pr) => !isExcluded(pr)]);

  const { nameWithOwner, merged, last } = await readMerged(
    query,
    org,
    repository,
    period?.from.getTime() ?? Number.POSITIVE_INFINITY,
    // 続きを読むときは、前に返した日付を調べ直さない
    after === undefined ? views : [],
  );
  let found: Light[] = [];
  if (period) {
    const isIn = (time: number) =>
      period.from.getTime() <= time && time < period.until.getTime();
    found = merged
      .filter(({ mergedAt }) => isIn(Date.parse(mergedAt)))
      .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
  } else {
    const pages = list(query, org, repository, {
      states: ["OPEN"],
      orderBy: { field: "CREATED_AT", direction: "DESC" },
      commits: false,
    });
    for await (const { prs } of pages) found.push(...prs);
  }
  const prs = found.filter((pr) => !isExcluded(pr));
  return {
    prs,
    result: {
      repository: nameWithOwner,
      count: prs.length,
      ...(exclude && { excluded: found.length - prs.length }),
      ...(after === undefined && {
        firstStartedAt: await readFirst(query, org, repository, views),
        lastMergedAt: last,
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
  for (const part of chunk([...new Set(numbers)], 100)) {
    const data = await query(byNumber(part), { owner, name }, ByNumber);
    const found = assertReadable(org, data.repository);
    nameWithOwner = found.nameWithOwner;
    for (const number of part) {
      const pr = Light.nullable().parse(found[`pr${number}`]);
      if (pr) prs.push(pr);
      else notFound.push(number);
    }
  }
  return {
    prs,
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
      `読めないリポジトリがあります: ${unreadable.join(", ")}。名前が違うか、別の org に移ったか、ログインした人に読む権限がありません。`,
    );
  }
  return selected.flat();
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
  const mentioned = mentionedIssues(`${detail.title}\n${body}`, repository);
  const issues = new Set([...closing, ...mentioned]);
  issues.delete(`${repository}#${pr.number}`);
  const bot = botOf(pr);
  return {
    number: pr.number,
    title: detail.title,
    branch: detail.headRefName,
    state: pr.state,
    issues: [...issues],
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

/** 1 回に返す分だけ、中身を読んで足す */
async function addDetails(
  query: Query,
  selected: Selected[],
  { after, changeSize }: Page,
  withBody: boolean,
): Promise<Found> {
  const all = selected.flatMap(({ prs, result }) =>
    prs.map((pr) => ({
      pr,
      repository: result.repository,
      key: `${result.repository}#${pr.number}`,
    })),
  );
  const start = all.findIndex(
    ({ key }) => after !== undefined && isSameName(key, after),
  );
  if (after !== undefined && start === -1) {
    throw new Error(
      `続きの位置 ${after} が見つかりません。前と同じ条件を渡すか、after を省いて最初から探してください。`,
    );
  }
  const size = withBody ? PAGE_SIZE_WITH_BODY : PAGE_SIZE;
  const page = all.slice(start + 1, start + 1 + size);
  // 変更の規模は GitHub の負担が大きく、多く同時に読むとエラーになる（決定35）
  const [perQuery, limit] = changeSize ? [50, 1] : [100, 3];
  const details = await mapLimit(chunk(page, perQuery), limit, (part) =>
    query(
      DETAILS,
      { ids: part.map(({ pr }) => pr.id), changeSize },
      DetailsList,
    ),
  );
  const nodes = details.flatMap((d) => d.nodes);
  const pullRequests = page.map(({ pr, repository }, i) => ({
    repository,
    pr: toPullRequest(pr, nodes[i] as Details, repository, withBody),
  }));
  const isLast = start + 1 + size >= all.length;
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

export type PullRequestReader = ReturnType<typeof createPullRequestReader>;

/** GitHub の PR を、ログインした人の権限で探す（決定34） */
export function createPullRequestReader(
  options: GitHubOptions & {
    /** 1 回の呼び出しにかける時間。サーバーが打ち切られる（120 秒）前に、自分から止める */
    timeoutMs?: number;
  },
) {
  const { timeoutMs = 100_000 } = options;
  const start = (token: string) =>
    createQuery(options, token, AbortSignal.timeout(timeoutMs));

  return {
    /** 条件に合う PR を探す */
    async search(
      token: string,
      org: Org,
      conditions: Conditions,
    ): Promise<Found> {
      const query = start(token);
      const selected = await selectAll(
        conditions.repositories.map((repository) => ({ repository })),
        ({ repository }) => select(query, org, repository, conditions),
      );
      if (conditions.summaryOnly) {
        return {
          total: selected.reduce((sum, { prs }) => sum + prs.length, 0),
          repositories: selected.map(({ result }) => result),
        };
      }
      return addDetails(query, selected, conditions, false);
    },

    /** 番号で指定された PR を読む */
    async read(token: string, org: Org, numbers: Numbers): Promise<Found> {
      const query = start(token);
      const selected = await selectAll(
        numbers.pullRequests,
        ({ repository, numbers }) =>
          selectNumbers(query, org, repository, numbers),
      );
      return addDetails(query, selected, numbers, numbers.body);
    },
  };
}
