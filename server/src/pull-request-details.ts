import { chunk, mapLimit } from "./batches.js";
import type { Query } from "./github-graphql.js";
import { startedAt } from "./pull-request-dates.js";
import {
  botOf,
  DETAILS,
  type Details,
  DetailsList,
  type Light,
  labelsOf,
} from "./pull-request-queries.js";
import type { PullRequest } from "./pull-request-types.js";

const BODY_LENGTH = 500;

/** 画面に表示されない HTML のコメント（テンプレートの説明など）と、折りたたまれた部分（依存更新の PR に載る、ほかのリポジトリの変更履歴）を除く */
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

export function toPullRequest(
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

/** 1 件ずつの中身を、渡した順に読む */
export async function readDetails(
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
