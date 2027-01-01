import {
  createQuery,
  type GitHubOptions,
  type Query,
} from "./github-graphql.js";
import { isSameOrg as isSameName } from "./github-verifier.js";
import { countPullRequests } from "./pull-request-counts.js";
import { firstCommitAt, startedAt } from "./pull-request-dates.js";
import { readDetails, toPullRequest } from "./pull-request-details.js";
import { addIntegrations } from "./pull-request-integrations.js";
import { type Details, LIST_SIZE, type Light } from "./pull-request-queries.js";
import {
  type Selected,
  select,
  selectAll,
  selectNumbers,
} from "./pull-request-selection.js";
import type {
  Collected,
  Collection,
  Conditions,
  Found,
  Numbers,
  Org,
  Page,
  ProjectCounts,
  ReferenceProjectSource,
} from "./pull-request-types.js";

/** 1 回の呼び出しで返す件数 */
const PAGE_SIZE = 300;
/** 本文も返すときの件数。会話に載る量を抑える */
const PAGE_SIZE_WITH_BODY = 50;
/** 1 回の呼び出しで、一覧から読む件数。リポジトリの数で等分する。日付を調べるための一覧は、別に数える */
export const READ_LIMIT = 2_000;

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
const FEWER_PROJECTS = "元にする案件を減らす";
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

    /** 着手のペースの元にする案件ごとに、週ごとの PR 件数と人数を数える。today は見積もる日（日本時間） */
    async count(
      token: string,
      org: Org,
      sources: ReferenceProjectSource[],
      today: string,
    ): Promise<ProjectCounts[]> {
      const maxProjects = READ_LIMIT / LIST_SIZE;
      if (sources.length > maxProjects) {
        throw new Error(
          `元にする案件は、1 回に ${maxProjects} 件までです（渡されたのは ${sources.length} 件）。減らしてください。`,
        );
      }
      const query = start(token, { [FEWER_PROJECTS]: sources.length > 1 });
      const maxPages = Math.floor(READ_LIMIT / LIST_SIZE / sources.length);
      return countPullRequests(query, org, sources, today, maxPages);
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
