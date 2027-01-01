import { isSameOrg as isSameName } from "./github-verifier.js";
import { botOf, type Light, labelsOf } from "./pull-request-queries.js";
import type { Exclusion } from "./pull-request-types.js";

const lower = (text: string) => text.toLowerCase();

/** 除外条件に当てはまるかを、見分けるのに使うもの */
interface Candidate {
  number: number;
  bot?: string | undefined;
  labels?: string[] | undefined;
}

/**
 * 除外条件に当てはまるか。GitHub と同じく、大文字と小文字は区別しない。
 * repositoryNames は、同じリポジトリの、前の名前と今の名前
 */
export function excluder(exclude: Exclusion, ...repositoryNames: string[]) {
  const bots = exclude.bots.map(lower);
  const labels = exclude.labels.map(lower);
  const numbers = exclude.pullRequests
    .filter((r) =>
      repositoryNames.some((name) => isSameName(r.repository, name)),
    )
    .flatMap((r) => r.numbers);
  return ({ number, bot, labels: own = [] }: Candidate) =>
    bots.some((name) => name === bot?.toLowerCase()) ||
    own.some((name) => labels.includes(lower(name))) ||
    numbers.includes(number);
}

/** 一覧から読んだ PR が、除外条件に当てはまるか */
export function matcher(exclude: Exclusion, ...repositoryNames: string[]) {
  const isExcluded = excluder(exclude, ...repositoryNames);
  return (pr: Light) =>
    isExcluded({ number: pr.number, bot: botOf(pr), labels: labelsOf(pr) });
}
