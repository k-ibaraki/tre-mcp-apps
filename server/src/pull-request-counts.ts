import type { Query } from "./github-graphql.js";
import { DAY_MS, jstStart } from "./jst-date.js";
import { DateFinder } from "./pull-request-dates.js";
import { matcher } from "./pull-request-exclusion.js";
import { readMerged } from "./pull-request-list.js";
import { botOf, type Merged } from "./pull-request-queries.js";
import { assertDistinct, readAll } from "./pull-request-selection.js";
import type {
  Org,
  ProjectCounts,
  ReferenceProjectSource,
} from "./pull-request-types.js";

// 着手のペースの元にする、週ごとの PR 件数と人数。数え方は docs/calculation.md の「着手のペース」に書く

const WEEK_MS = 7 * DAY_MS;
/** 人数を数える区切り */
const PEOPLE_BLOCK_MS = 4 * WEEK_MS;
/** 8 週の PR がこの件数以下なら、26 週分を数える（暫定の目安） */
const FEW_PULL_REQUESTS = 20;

/** from 以降、until より前 */
interface Span {
  from: number;
  until: number;
}

/** 前後していると、数える日が無い案件として扱われてしまう */
function assertDates(sources: ReferenceProjectSource[], today: string): void {
  const wrong = sources.filter(
    ({ startedOn, endedOn = today }) => startedOn > endedOn || endedOn > today,
  );
  if (wrong.length > 0) {
    throw new Error(
      `始まりの日・最後に終わった日・今日（${today}）の順になっていない案件があります: ${wrong.map(({ name }) => name).join(", ")}`,
    );
  }
}

/** 新しいほうから 7 日ずつ区切る。始まりの日より前は含めない */
function toWeeks(
  { startedOn, endedOn, weekCount }: ReferenceProjectSource,
  today: string,
): Span[] {
  const start = jstStart(startedOn);
  const end =
    endedOn === undefined ? jstStart(today) : jstStart(endedOn) + DAY_MS;
  return Array.from({ length: weekCount }, (_, i) => ({
    from: Math.max(start, end - (i + 1) * WEEK_MS),
    until: end - i * WEEK_MS,
  })).filter(({ from, until }) => from < until);
}

const mergedIn = (prs: Merged[], { from, until }: Span) =>
  prs.filter(({ mergedAt }) => {
    const time = Date.parse(mergedAt);
    return from <= time && time < until;
  });

/** PR に関わった人。bot が作ったものは、マージした人とみなす（決定35）。消えた人と bot は数えない */
function personOf(pr: Merged): string | undefined {
  const person = botOf(pr) === undefined ? pr.author : pr.mergedBy;
  return person?.__typename === "Bot" ? undefined : person?.login;
}

/** 同時に関わっていた人の数。4 週ごとに数え、関わった人の分かる区切りで平均する。4 週に満たない端は使わない */
function countPeople(prs: Merged[], { from, until }: Span): number | undefined {
  const size = Math.min(until - from, PEOPLE_BLOCK_MS);
  const counts: number[] = [];
  for (let end = until; end - size >= from; end -= size) {
    const block = mergedIn(prs, { from: end - size, until: end });
    const people = new Set(block.flatMap((pr) => personOf(pr) ?? []));
    // PR が無いか、関わった人の分からない区切りを 0 人とみなすと、1 人あたりのペースが速く出る
    if (people.size > 0) counts.push(people.size);
  }
  if (counts.length === 0) return undefined;
  return counts.reduce((a, b) => a + b) / counts.length;
}

function summarize(
  source: ReferenceProjectSource,
  planned: Span[],
  prs: Merged[],
  /** この日時以前の PR は、読み切れていない */
  unreadUntil: number,
): ProjectCounts {
  const used = planned.filter(({ from }) => from > unreadUntil);
  const newest = used[0];
  const oldest = used.at(-1);
  const counted = used.flatMap((week) => mergedIn(prs, week));
  const counts = used.map((week) => mergedIn(prs, week).length);
  // 最後に終わった日からさかのぼると、端に必ず 1 件あり、ペースが速めに出るので除く
  if (source.endedOn !== undefined && counts[0]) counts[0]--;

  const isCut = used.length < planned.length;
  const isLong =
    source.weekCount === 8 &&
    planned.length === 8 &&
    planned.every((w) => w.until - w.from === WEEK_MS);
  const people =
    newest &&
    oldest &&
    countPeople(counted, { from: oldest.from, until: newest.until });
  return {
    name: source.name,
    weeks: used.map(({ from, until }, i) => ({
      days: (until - from) / DAY_MS,
      pullRequestCount: counts[i] as number,
    })),
    ...(people !== undefined && { people }),
    // 読み切れないときは、週を増やしても数えられないので、数えた分で計算する
    needsMoreWeeks: isLong && !isCut && counted.length <= FEW_PULL_REQUESTS,
    isCut,
  };
}

/** maxPages は、1 つの案件で読む回数。リポジトリの数で等分する */
export async function countPullRequests(
  query: Query,
  org: Org,
  sources: ReferenceProjectSource[],
  today: string,
  maxPages: number,
): Promise<ProjectCounts[]> {
  assertDates(sources, today);
  const crowded = sources.filter((s) => s.repositories.length > maxPages);
  if (crowded.length > 0) {
    throw new Error(
      `一度に数えられるリポジトリは、1 つの案件あたり ${maxPages} 個までです: ${crowded.map(({ name }) => name).join(", ")}。元にする案件かリポジトリを減らしてください。`,
    );
  }

  const plans = sources.map((source) => toWeeks(source, today));
  const read = await readAll(
    sources.flatMap((source, project) =>
      source.repositories.map((repository) => ({
        project,
        repository,
        source,
      })),
    ),
    async ({ project, repository, source }) => {
      const weeks = plans[project] as Span[];
      const { nameWithOwner, prs, completeFrom } = await readMerged(
        {
          query,
          org,
          repository,
          maxPages: Math.floor(maxPages / source.repositories.length),
        },
        weeks.at(-1)?.from ?? Number.POSITIVE_INFINITY,
        weeks[0]?.until ?? Number.POSITIVE_INFINITY,
        // 日付は調べない
        new DateFinder([], () => false, Object.is),
      );
      const isExcluded = matcher(source.exclude, repository);
      return {
        project,
        nameWithOwner,
        prs: prs.filter((pr) => !isExcluded(pr)),
        unreadUntil:
          completeFrom === undefined
            ? Number.NEGATIVE_INFINITY
            : Date.parse(completeFrom),
      };
    },
  );

  const results = sources.map((source, i) => {
    const own = read.filter(({ project }) => project === i);
    assertDistinct(own.map(({ nameWithOwner }) => nameWithOwner));
    return summarize(
      source,
      plans[i] as Span[],
      own.flatMap(({ prs }) => prs),
      Math.max(...own.map(({ unreadUntil }) => unreadUntil)),
    );
  });
  const uncounted = results.filter((r) => r.isCut && r.weeks.length === 0);
  if (uncounted.length > 0) {
    throw new Error(
      `PR が多く、1 週分も数えきれなかった案件があります: ${uncounted.map(({ name }) => name).join(", ")}。${
        sources.length > 1
          ? "元にする案件を減らしてください。"
          : "このツールでは、この案件のペースを数えられません。"
      }`,
    );
  }
  return results;
}
