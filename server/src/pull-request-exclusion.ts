import { isSameOrg as isSameName } from "./github-verifier.js";
import { botOf, type Light, labelsOf } from "./pull-request-queries.js";
import type { Exclusion } from "./pull-request-types.js";

const lower = (text: string) => text.toLowerCase();

/** 除外条件に当てはまるか。GitHub と同じく、大文字と小文字は区別しない */
export function matcher(exclude: Exclusion, repository: string) {
  const bots = exclude.bots.map(lower);
  const labels = exclude.labels.map(lower);
  const numbers = exclude.pullRequests
    .filter((r) => isSameName(r.repository, repository))
    .flatMap((r) => r.numbers);
  return (pr: Light) =>
    bots.some((name) => name === botOf(pr)?.toLowerCase()) ||
    labelsOf(pr).some((name) => labels.includes(lower(name))) ||
    numbers.includes(pr.number);
}
