import * as z from "zod";
import type { Query } from "./github-graphql.js";
import { isSameOrg as isSameName } from "./github-verifier.js";
import { DAY_MS, jstStart } from "./jst-date.js";
import { matcher } from "./pull-request-exclusion.js";
import { readMergedWithPerson } from "./pull-request-list.js";
import { botOf, type MergedWithPerson } from "./pull-request-queries.js";
import { assertDistinct, readReadable } from "./pull-request-selection.js";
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

const nameAll = (sources: { name: string }[]) =>
  sources.map(({ name }) => name).join(", ");

const isDate = (date: string) => z.iso.date().safeParse(date).success;

/** 使えない値を通すと、0 件の週や、数える日が無い案件として扱われてしまう */
function assertSources(sources: ReferenceProjectSource[], today: string): void {
  const empty = sources.filter((s) => s.repositories.length === 0);
  if (empty.length > 0) {
    throw new Error(`リポジトリの無い案件があります: ${nameAll(empty)}`);
  }
  const unreadable = sources.filter(
    ({ startedOn, endedOn = today }) => !isDate(startedOn) || !isDate(endedOn),
  );
  if (unreadable.length > 0) {
    throw new Error(
      `始まりの日か最後に終わった日が、日付（2026-12-01 の形）になっていない案件があります: ${nameAll(unreadable)}`,
    );
  }
  const wrong = sources.filter(
    ({ startedOn, endedOn = today }) => startedOn > endedOn || endedOn > today,
  );
  if (wrong.length > 0) {
    throw new Error(
      `始まりの日・最後に終わった日・今日（${today}）の順になっていない案件があります: ${nameAll(wrong)}`,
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

const mergedIn = (prs: MergedWithPerson[], { from, until }: Span) =>
  prs.filter(({ mergedAt }) => {
    const time = Date.parse(mergedAt);
    return from <= time && time < until;
  });

/** PR に関わった人。bot が作ったものは、マージした人とみなす（決定35）。消えた人と bot は数えない */
function personOf(pr: MergedWithPerson): string | undefined {
  const person = botOf(pr) === undefined ? pr.author : pr.mergedBy;
  return person?.__typename === "Bot" ? undefined : person?.login;
}

/** 同時に関わっていた人の数。4 週ごとに数え、関わった人の分かる区切りで平均する。4 週に満たない端は使わない */
function countPeople(
  prs: MergedWithPerson[],
  { from, until }: Span,
): number | undefined {
  const size = Math.min(until - from, PEOPLE_BLOCK_MS);
  const counts: number[] = [];
  for (let end = until; end - size >= from; end -= size) {
    const block = mergedIn(prs, { from: end - size, until: end });
    const people = new Set(block.flatMap((pr) => personOf(pr) ?? []));
    // PR が無いか、関わった人の分からない区切りを 0 人とみなすと、1 人あたりの着手のペースが速く出る
    if (people.size > 0) counts.push(people.size);
  }
  if (counts.length === 0) return undefined;
  return counts.reduce((a, b) => a + b) / counts.length;
}

function summarize(
  source: ReferenceProjectSource,
  planned: Span[],
  prs: MergedWithPerson[],
  /** この日時以前の PR は、読み切れていない */
  unreadUntil: number,
): Omit<ProjectCounts, "repositories" | "unreadableRepositories"> {
  const used = planned.filter(({ from }) => from > unreadUntil);
  const newest = used[0];
  const oldest = used.at(-1);
  const counted = used.flatMap((week) => mergedIn(prs, week));
  const counts = used.map((week) => mergedIn(prs, week).length);
  // 最後に終わった日からさかのぼると、端に必ず 1 件あり、着手のペースが速めに出るので除く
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

/** 番号で除くリポジトリが、読んだものの中に無ければ止める。黙って無視すると、除くはずの PR も数えてしまう */
function assertExclusion(
  { name, exclude }: ReferenceProjectSource,
  repositoryNames: string[],
): void {
  const unknown = exclude.pullRequests.filter(
    (r) => !repositoryNames.some((name) => isSameName(name, r.repository)),
  );
  if (unknown.length > 0) {
    throw new Error(
      `${name} の除外条件に、数えるリポジトリに無いものがあります: ${unknown.map(({ repository }) => repository).join(", ")}`,
    );
  }
}

/**
 * リポジトリを外すだけで足りる見込みがあれば、先にそれを試し、外せなければ案件を減らすよう案内する。
 * 案件が 1 つなら、減らせる案件は無いので、ほかに方法が無いことを伝える
 */
function suggestFewer(
  projectCount: number,
  mayRemoveRepositories: boolean,
): string {
  const condition = mayRemoveRepositories ? "外せるリポジトリが無ければ、" : "";
  return projectCount > 1
    ? `${condition}元にする案件を減らしてください。`
    : `${condition}このツールでは、この案件の着手のペースを数えられません。`;
}

/** 1 週分も数えきれなかった案件と、その理由、数えられるようにする方法 */
function explainUncounted(
  uncounted: ReferenceProjectSource[],
  projectCount: number,
): string {
  const lines = [
    `PR が多く、1 週分も数えきれなかった案件があります: ${nameAll(uncounted)}。`,
  ];
  const ended = uncounted.filter(({ endedOn }) => endedOn !== undefined);
  if (ended.length > 0) {
    lines.push(
      `終わった案件は、終わった後に同じリポジトリでマージされた PR も読むので、その件数が多いと、案件の PR が少なくても数えきれません: ${nameAll(ended)}。`,
    );
  }
  const shared = uncounted.filter((s) => s.repositories.length > 1);
  if (shared.length > 0) {
    lines.push(
      `読む件数はリポジトリの数で等分するので、数える期間に案件の PR が無いリポジトリがあれば、外してください（数えるものだけを、startRateSource の repositories に書く）: ${nameAll(shared)}。`,
    );
  }
  // リポジトリが 1 つの案件もあれば、外すだけでは足りない
  lines.push(suggestFewer(projectCount, shared.length === uncounted.length));
  return lines.join("");
}

/** maxPages は、1 つの案件で読む回数。リポジトリの数で等分する */
export async function countPullRequests(
  query: Query,
  org: Org,
  sources: ReferenceProjectSource[],
  today: string,
  maxPages: number,
): Promise<ProjectCounts[]> {
  assertSources(sources, today);
  const crowded = sources.filter((s) => s.repositories.length > maxPages);
  if (crowded.length > 0) {
    throw new Error(
      `一度に数えられるリポジトリは、1 つの案件あたり ${maxPages} 個までです: ${nameAll(crowded)}。数える期間に案件の PR が無いリポジトリがあれば、外してください（数えるものだけを、startRateSource の repositories に書く）。${suggestFewer(sources.length, true)}`,
    );
  }

  const plans = sources.map((source) => toWeeks(source, today));
  const { results: read, unreadable } = await readReadable(
    sources.flatMap((source, project) =>
      source.repositories.map((repository) => ({
        project,
        repository,
        source,
      })),
    ),
    async ({ project, repository, source }) => {
      const weeks = plans[project] as Span[];
      const listed = await readMergedWithPerson(
        {
          query,
          org,
          repository,
          maxPages: Math.floor(maxPages / source.repositories.length),
        },
        weeks.at(-1)?.from ?? Number.POSITIVE_INFINITY,
        weeks[0]?.until ?? Number.POSITIVE_INFINITY,
      );
      const { repositoryId, nameWithOwner, prs, completeFrom } = listed;
      const isExcluded = matcher(source.exclude, repository, nameWithOwner);
      return {
        project,
        repository,
        repositoryId,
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
    const unreadableRepositories = unreadable
      .filter(({ project }) => project === i)
      .map(({ repository }) => repository);
    // 作業単位の PR と突き合わせるので、今の名前ではなく、保存したときの名前を渡してもらう
    assertDistinct(
      own.map(({ nameWithOwner }) => nameWithOwner),
      "保存したときの名前（list_records が返した名前）のどれか 1 つ",
    );
    assertExclusion(source, [
      ...own.flatMap((r) => [r.repository, r.nameWithOwner]),
      ...unreadableRepositories,
    ]);
    const summary = summarize(
      source,
      plans[i] as Span[],
      own.flatMap(({ prs }) => prs),
      Math.max(...own.map(({ unreadUntil }) => unreadUntil)),
    );
    return {
      ...summary,
      repositories: own.map((r) => ({
        repositoryId: r.repositoryId,
        names: [r.repository, r.nameWithOwner],
      })),
      unreadableRepositories,
      // 1 つも読めなければ、週を増やしても数えられない
      needsMoreWeeks: summary.needsMoreWeeks && own.length > 0,
    };
  });
  const uncounted = sources.filter((_, i) => {
    const { isCut, weeks } = results[i] as ProjectCounts;
    return isCut && weeks.length === 0;
  });
  if (uncounted.length > 0) {
    throw new Error(explainUncounted(uncounted, sources.length));
  }
  // 読めないリポジトリに PR があるかもしれないので、0 件だったとはみなさない（決定45）
  return results.map((result) =>
    result.unreadableRepositories.length > 0 &&
    result.weeks.every((week) => week.pullRequestCount === 0)
      ? { ...result, weeks: [] }
      : result,
  );
}
