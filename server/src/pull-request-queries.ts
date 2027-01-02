import * as z from "zod";

export const LIST_SIZE = 100;
/** 統合ブランチの PR かを見分けるために、PR ごとに見る最後のコミットの数。取り込んだ後にこの数以上のコミットを続けた PR は、統合ブランチの PR とみなさない（決定40） */
const LAST_COMMITS = 20;

const Nodes = <T extends z.ZodType>(node: T) =>
  z.object({ nodes: z.array(node) });
const Commits = Nodes(
  z.object({ commit: z.object({ authoredDate: z.string() }) }),
);

/** 人か bot */
const Actor = z.object({ __typename: z.string(), login: z.string() });

/** 絞り込みに使う項目 */
const LIGHT = `fragment Light on PullRequest {
  id number state createdAt updatedAt mergedAt
  author { __typename login }
  labels(first: 100) { nodes { name } }
}`;
export const Light = z.object({
  id: z.string(),
  number: z.int(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.string().nullable(),
  /** 消えた人なら null */
  author: Actor.nullable(),
  labels: Nodes(z.object({ name: z.string() })),
  commits: Commits.default({ nodes: [] }),
});
export type Light = z.infer<typeof Light>;
export const Merged = Light.extend({
  mergedAt: z.string(),
  mergeCommit: z.object({ oid: z.string() }).nullable(),
});
export type Merged = z.infer<typeof Merged>;
/** マージした人も読む。一覧が遅くなるので、人数を数えるときだけ使う */
export const MergedWithPerson = Merged.extend({
  /** 消えた人なら null */
  mergedBy: Actor.nullable(),
});
export type MergedWithPerson = z.infer<typeof MergedWithPerson>;

export const Repository = z.object({
  databaseId: z.int(),
  nameWithOwner: z.string(),
  owner: z.object({ databaseId: z.number().optional() }),
});
export const REPOSITORY =
  "databaseId nameWithOwner owner { ... on Organization { databaseId } }";

export const LIST = `query (
  $owner: String!, $name: String!, $states: [PullRequestState!]!,
  $orderBy: IssueOrder!, $after: String, $forDates: Boolean!,
  $withMergedBy: Boolean!
) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    pullRequests(states: $states, orderBy: $orderBy, first: ${LIST_SIZE}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        ...Light
        commits(first: 1) @include(if: $forDates) { nodes { commit { authoredDate } } }
        mergeCommit @skip(if: $forDates) { oid }
        mergedBy @include(if: $withMergedBy) { __typename login }
      }
    }
  }
}
${LIGHT}`;
export const List = <T extends z.ZodType>(node: T) =>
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

export const byNumber = (
  numbers: number[],
) => `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ${REPOSITORY}
    ${numbers.map((n) => `pr${n}: pullRequest(number: ${n}) { ...Light }`).join("\n")}
  }
}
${LIGHT}`;
export const ByNumber = z.object({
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
export const LAST_COMMIT_IDS = `query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      commits(last: ${LAST_COMMITS}) { nodes { commit { oid } } }
    }
  }
}`;
export const LastCommitIds = Nodes(
  z.object({
    commits: Nodes(z.object({ commit: z.object({ oid: z.string() }) })),
  }),
);
export type LastCommits = z.infer<
  typeof LastCommitIds
>["nodes"][number]["commits"];

export const DETAILS = `query ($ids: [ID!]!, $changeSize: Boolean!) {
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
export const Details = z.object({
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
export const DetailsList = Nodes(Details);
export type Details = z.infer<typeof Details>;

export const botOf = ({ author }: Light) =>
  author?.__typename === "Bot" ? author.login : undefined;
export const labelsOf = ({ labels }: Light) =>
  labels.nodes.map(({ name }) => name);
