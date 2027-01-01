import { chunk, mapLimit } from "./batches.js";
import type { Query } from "./github-graphql.js";
import {
  LAST_COMMIT_IDS,
  LastCommitIds,
  type LastCommits,
  LIST_SIZE,
} from "./pull-request-queries.js";
import type { Selected } from "./pull-request-selection.js";

/**
 * 統合ブランチの PR を見分けて、結果に足す。先にマージされた別の PR の、マージしてできたコミットを含む PR を、統合ブランチの PR とみなす。
 * squash や rebase でマージした PR も、マージしてできたコミットは統合ブランチに残るので見分けられる（決定40）
 */
export async function addIntegrations(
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
