import * as z from "zod";
import {
  createQuery,
  type GitHubOptions,
  type Query,
} from "./github-graphql.js";
import { assertReadable } from "./pull-request-list.js";
import { LIST_SIZE, REPOSITORY, Repository } from "./pull-request-queries.js";
import { readAll } from "./pull-request-selection.js";
import type { Org } from "./pull-request-types.js";

/** 1 件の本文で返す文字数。大きさを判断できて、会話に載る量にする */
const BODY_LENGTH = 3_000;

const FIELDS = `number title state
  labels(first: 100) { nodes { name } }
  milestone { title }
  parent { number repository { nameWithOwner } }
  subIssuesSummary { total }`;
const IssueNode = z.object({
  number: z.int(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  milestone: z.object({ title: z.string() }).nullable(),
  /** 親が無いか、親のあるリポジトリを読めなければ null */
  parent: z
    .object({
      number: z.int(),
      repository: z.object({ nameWithOwner: z.string() }),
    })
    .nullable(),
  subIssuesSummary: z.object({ total: z.int() }),
});
type IssueNode = z.infer<typeof IssueNode>;
const IssueWithBody = IssueNode.extend({
  body: z.string(),
  subIssues: z.object({
    nodes: z.array(
      z
        .object({
          number: z.int(),
          title: z.string(),
          state: z.enum(["OPEN", "CLOSED"]),
          repository: z.object({ nameWithOwner: z.string() }),
        })
        // 読む権限の無いリポジトリの Issue
        .nullable(),
    ),
  }),
});
type IssueWithBody = z.infer<typeof IssueWithBody>;
/** 本文も読むときに足す項目。子の Issue は、1 つの親に 100 件まで */
const BODY_FIELDS = `body
  subIssues(first: 100) { nodes { number title state repository { nameWithOwner } } }`;

const LIST = `query ($owner: String!, $name: String!, $labels: [String!], $after: String) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    issues(states: [OPEN], labels: $labels, orderBy: { field: CREATED_AT, direction: DESC }, first: ${LIST_SIZE}, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes { ${FIELDS} }
    }
  }
}`;
const List = z.object({
  repository: Repository.extend({
    issues: z.object({
      totalCount: z.int(),
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().nullable(),
      }),
      nodes: z.array(IssueNode),
    }),
  }).nullable(),
});

const byNumber = (
  numbers: number[],
) => `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    ${numbers.map((n) => `issue${n}: issue(number: ${n}) { ${FIELDS} ${BODY_FIELDS} }`).join("\n")}
  }
}`;
const ByNumber = z.object({
  repository: Repository.catchall(IssueWithBody.nullable()).nullable(),
});

/** 見積もる対象の候補になる Issue */
export interface Issue {
  number: number;
  title: string;
  state: IssueNode["state"];
  labels: string[];
  milestone?: string;
  /** org/repo#番号 */
  parent?: string;
  /** 子の Issue の数。無ければ省く */
  subIssueCount?: number;
  /** 読めた子の Issue。番号で読んだときだけ付く。issue は org/repo#番号 */
  subIssues?: { issue: string; title: string; state: IssueNode["state"] }[];
  /** 番号で読んだときだけ付く */
  body?: string;
  bodyTruncated?: true;
}
export interface FoundIssues {
  repository: string;
  total: number;
  next?: string;
  notFound?: number[];
  issues: Issue[];
}

function toIssue({
  number,
  title,
  state,
  labels,
  milestone,
  parent,
  subIssuesSummary: { total },
}: IssueNode): Issue {
  return {
    number,
    title,
    state,
    labels: labels.nodes.map(({ name }) => name),
    ...(milestone && { milestone: milestone.title }),
    ...(parent && {
      parent: `${parent.repository.nameWithOwner}#${parent.number}`,
    }),
    ...(total > 0 && { subIssueCount: total }),
  };
}

/** 画面に表示されない HTML のコメントを除き、長ければ先頭だけにする。折りたたまれた部分は、仕様が書かれていることがあるので残す */
function toBody(body: string): Pick<Issue, "body" | "bodyTruncated"> {
  const text = [...body.replace(/<!--[\s\S]*?-->/g, "").trim()];
  return {
    body: text.slice(0, BODY_LENGTH).join(""),
    ...(text.length > BODY_LENGTH && { bodyTruncated: true }),
  };
}

function toSubIssues({ subIssues }: IssueWithBody): Pick<Issue, "subIssues"> {
  const found = subIssues.nodes.flatMap((sub) =>
    sub
      ? [
          {
            issue: `${sub.repository.nameWithOwner}#${sub.number}`,
            title: sub.title,
            state: sub.state,
          },
        ]
      : [],
  );
  return found.length > 0 ? { subIssues: found } : {};
}

export type IssueReader = ReturnType<typeof createIssueReader>;

/** GitHub の Issue を、ログインした人の権限で読む（決定45） */
export function createIssueReader(
  options: GitHubOptions & {
    /** 1 回の呼び出しにかける時間。サーバーが打ち切られる（120 秒）前に、自分から止める */
    timeoutMs?: number;
  },
) {
  const { timeoutMs = 100_000 } = options;
  /** 読めないリポジトリは、PR を読むときと同じ文のエラーにする */
  async function readOne(
    query: Query,
    repository: string,
    run: (query: Query, variables: object) => Promise<FoundIssues>,
  ): Promise<FoundIssues> {
    const [owner, name] = repository.split("/");
    const results = await readAll([{ repository }], () =>
      run(query, { owner, name }),
    );
    return results[0] as FoundIssues;
  }

  return {
    /** 終わっていない Issue の一覧を、新しい順に 100 件まで読む */
    list(
      token: string,
      org: Org,
      repository: string,
      conditions: { labels?: string[]; after?: string },
    ): Promise<FoundIssues> {
      const query = createQuery(options, token, timeoutMs, []);
      return readOne(query, repository, async (query, variables) => {
        const data = await query(LIST, { ...variables, ...conditions }, List);
        const { nameWithOwner, issues } = assertReadable(org, data.repository);
        const { hasNextPage, endCursor } = issues.pageInfo;
        return {
          repository: nameWithOwner,
          total: issues.totalCount,
          ...(hasNextPage && { next: endCursor as string }),
          issues: issues.nodes.map(toIssue),
        };
      });
    },

    /** 番号で指定された Issue を、本文も一緒に読む */
    read(
      token: string,
      org: Org,
      repository: string,
      numbers: number[],
    ): Promise<FoundIssues> {
      const unique = [...new Set(numbers)];
      const ways = unique.length > 1 ? ["番号の数を減らす"] : [];
      const query = createQuery(options, token, timeoutMs, ways);
      return readOne(query, repository, async (query, variables) => {
        const data = await query(byNumber(unique), variables, ByNumber);
        const found = assertReadable(org, data.repository);
        const nodes = unique.map(
          (number) =>
            [number, found[`issue${number}`] as IssueWithBody | null] as const,
        );
        const issues = nodes.flatMap(([, node]) =>
          node
            ? [{ ...toIssue(node), ...toSubIssues(node), ...toBody(node.body) }]
            : [],
        );
        const notFound = nodes.flatMap(([number, node]) =>
          node ? [] : [number],
        );
        return {
          repository: found.nameWithOwner,
          total: issues.length,
          ...(notFound.length > 0 && { notFound }),
          issues,
        };
      });
    },
  };
}
