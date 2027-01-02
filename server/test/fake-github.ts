import { schema as github } from "@octokit/graphql-schema";
import { buildSchema, GraphQLError, graphql } from "graphql";

/** GitHub が公開しているスキーマ。項目名や型を間違えた問い合わせは、本物と同じくエラーになる */
const schema = buildSchema(github.idl);

export interface FakePullRequest {
  number: number;
  createdAt: string;
  /** 省くと、マージされていれば mergedAt、いなければ createdAt と同じ */
  updatedAt?: string;
  mergedAt?: string;
  closed?: boolean;
  title?: string;
  body?: string;
  branch?: string;
  /** 省くと main */
  baseBranch?: string;
  /** 省くと人が作ったもの。null は、消えた人 */
  bot?: string | null;
  /** 人が作ったときの名前。省くと someone */
  author?: string;
  /** マージした人。省くと、分からない（null） */
  mergedBy?: string;
  /** マージした bot */
  mergedByBot?: string;
  labels?: string[];
  /** 最初のコミットの日時。省くとコミットが無い */
  committedAt?: string;
  /** コミットの ID。古い順 */
  commits?: string[];
  /** マージしてできたコミットの ID */
  mergeCommit?: string;
  /** 閉じる Issue。org/repo#番号。null は、読む権限の無いもの */
  closes?: (string | null)[];
  files?: number;
  additions?: number;
  deletions?: number;
}
export interface FakeIssue {
  number: number;
  title?: string;
  body?: string;
  labels?: string[];
  milestone?: string;
  closed?: boolean;
  /** 親の Issue。org/repo#番号 */
  parent?: string;
  /** 子の Issue。null は、読む権限の無いもの */
  subIssues?: ({ issue: string; title?: string; closed?: boolean } | null)[];
}
export interface FakeRepository {
  /** 名前を変えた後の名前 */
  renamedTo?: string;
  orgId?: number;
  /** リポジトリの数字の ID。省くと 7 */
  id?: number;
  prs: FakePullRequest[];
  issues?: FakeIssue[];
}

interface ListArgs {
  first: number;
  after?: string;
  states: string[];
  orderBy: { field: "CREATED_AT" | "UPDATED_AT"; direction: "ASC" | "DESC" };
}

interface IssueArgs {
  first: number;
  after?: string;
  states: string[];
  labels?: string[];
  orderBy: ListArgs["orderBy"];
}

const nodes = <T>(items: T[]) => ({ nodes: items });

/** org/repo#番号 で書いた Issue */
function toReference(issue: string) {
  const [nameWithOwner, id] = issue.split("#");
  return { number: Number(id), repository: { nameWithOwner } };
}

function toIssueNode(issue: FakeIssue) {
  return {
    number: issue.number,
    title: issue.title ?? `Issue ${issue.number}`,
    body: issue.body ?? "",
    state: issue.closed ? "CLOSED" : "OPEN",
    labels: () => nodes((issue.labels ?? []).map((name) => ({ name }))),
    milestone: issue.milestone ? { title: issue.milestone } : null,
    parent: issue.parent ? toReference(issue.parent) : null,
    subIssuesSummary: { total: issue.subIssues?.length ?? 0 },
    subIssues: () =>
      nodes(
        (issue.subIssues ?? []).map(
          (sub) =>
            sub && {
              ...toReference(sub.issue),
              title: sub.title ?? "子",
              state: sub.closed ? "CLOSED" : "OPEN",
            },
        ),
      ),
  };
}

function toNode(repository: string, pr: FakePullRequest) {
  const { number, createdAt, mergedAt = null, bot } = pr;
  return {
    __typename: "PullRequest",
    id: `${repository}#${number}`,
    number,
    createdAt,
    mergedAt,
    updatedAt: pr.updatedAt ?? mergedAt ?? createdAt,
    state: mergedAt ? "MERGED" : pr.closed ? "CLOSED" : "OPEN",
    author:
      bot === null
        ? null
        : {
            __typename: bot ? "Bot" : "User",
            login: bot ?? pr.author ?? "someone",
          },
    mergedBy: pr.mergedByBot
      ? { __typename: "Bot", login: pr.mergedByBot }
      : pr.mergedBy
        ? { __typename: "User", login: pr.mergedBy }
        : null,
    title: pr.title ?? `PR ${number}`,
    body: pr.body ?? "",
    url: `https://github.com/${repository}/pull/${number}`,
    headRefName: pr.branch ?? `branch-${number}`,
    baseRefName: pr.baseBranch ?? "main",
    changedFiles: pr.files ?? 0,
    additions: pr.additions ?? 0,
    deletions: pr.deletions ?? 0,
    labels: () => nodes((pr.labels ?? []).map((name) => ({ name }))),
    mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
    commits: ({ last }: { last?: number }) => {
      const first = { oid: "first", authoredDate: pr.committedAt };
      const oids = (pr.commits ?? []).map((oid) => ({ ...first, oid }));
      const commits = last ? oids.slice(-last) : pr.committedAt ? [first] : [];
      return nodes(commits.map((commit) => ({ commit })));
    },
    closingIssuesReferences: () =>
      nodes((pr.closes ?? []).map((issue) => issue && toReference(issue))),
  };
}

function toRepository(
  name: string,
  { prs, issues = [], renamedTo, orgId, id }: FakeRepository,
) {
  const all = prs.map((pr) => toNode(name, pr));
  return {
    databaseId: id ?? 7,
    nameWithOwner: renamedTo ?? name,
    owner: { __typename: "Organization", databaseId: orgId ?? 1 },
    pullRequest: ({ number }: { number: number }) =>
      all.find((pr) => pr.number === number) ?? notFound(),
    issue({ number }: { number: number }) {
      const found = issues.find((issue) => issue.number === number);
      return found ? toIssueNode(found) : notFound();
    },
    /** 番号の大きいものほど、新しく作ったものとみなす */
    issues({ first, after, states, labels, orderBy }: IssueArgs) {
      if (first > 100) throw new Error("first は 100 まで");
      // 並べ替えの項目は、作った日時だけを使う
      if (orderBy.field !== "CREATED_AT") throw new Error("知らない並び順");
      if (after !== undefined && !/^\d+$/.test(after)) {
        throw new GraphQLError(`\`${after}\` does not appear to be valid`, {
          extensions: { type: "INVALID_CURSOR_ARGUMENTS" },
        });
      }
      const sign = orderBy.direction === "ASC" ? 1 : -1;
      const matched = issues
        .filter(({ closed }) => states.includes(closed ? "CLOSED" : "OPEN"))
        .filter((i) => !labels || labels.some((l) => i.labels?.includes(l)))
        .sort((a, b) => sign * (a.number - b.number));
      const end = Number(after ?? 0) + first;
      return {
        ...nodes(matched.slice(end - first, end).map(toIssueNode)),
        totalCount: matched.length,
        pageInfo: { hasNextPage: end < matched.length, endCursor: `${end}` },
      };
    },
    pullRequests({ first, after, states, orderBy }: ListArgs) {
      if (first > 100) throw new Error("first は 100 まで");
      const key = orderBy.field === "CREATED_AT" ? "createdAt" : "updatedAt";
      const sign = orderBy.direction === "ASC" ? 1 : -1;
      const matched = all
        .filter(({ state }) => states.includes(state))
        .sort((a, b) => sign * (Date.parse(a[key]) - Date.parse(b[key])));
      const end = Number(after ?? 0) + first;
      return {
        ...nodes(matched.slice(end - first, end)),
        pageInfo: { hasNextPage: end < matched.length, endCursor: `${end}` },
      };
    },
  };
}

function notFound(): never {
  throw new GraphQLError("Could not resolve", {
    extensions: { type: "NOT_FOUND" },
  });
}

export interface FakeRequest {
  variables: Record<string, unknown>;
  authorization: string | null;
  /** 同時に走っていた数（自分を含む） */
  running: number;
}

/** GitHub の GraphQL API の代わり。スキーマどおりに問い合わせを実行し、渡されたデータで答える */
export function createFakeGitHub(repositories: Record<string, FakeRepository>) {
  const requests: FakeRequest[] = [];
  let running = 0;
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== "https://api.github.com/graphql") {
      throw new Error(`知らない URL: ${request.url}`);
    }
    const { query, variables } = JSON.parse(await request.text());
    running++;
    requests.push({
      variables,
      authorization: request.headers.get("authorization"),
      running,
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const byName = new Map(
      Object.entries(repositories).map(([name, r]) => [
        name.toLowerCase(),
        toRepository(name, r),
      ]),
    );
    const { data, errors } = await graphql({
      schema,
      source: query,
      variableValues: variables,
      rootValue: {
        repository: ({ owner, name }: { owner: string; name: string }) =>
          byName.get(`${owner}/${name}`.toLowerCase()) ?? notFound(),
        nodes: ({ ids }: { ids: string[] }) =>
          ids.map((id) => {
            const [name = "", number] = id.split("#");
            return byName
              .get(name.toLowerCase())
              ?.pullRequest({ number: Number(number) });
          }),
      },
    });
    running--;
    return Response.json({
      data,
      // GitHub は、エラーの種類を type に入れる
      ...(errors && {
        errors: errors.map(({ message, path, extensions }) => ({
          type: extensions.type,
          message,
          path,
        })),
      }),
    });
  };
  return { fetch: fakeFetch, requests };
}

/** 止められるまで、応答を返さない */
export const neverResponds: typeof fetch = (_, init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
