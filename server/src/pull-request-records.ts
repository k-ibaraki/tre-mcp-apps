import { isSameOrg as isSameName } from "./github-verifier.js";
import type { DraftRecord, SavedRecord } from "./records.js";

interface PullRequestNumbers {
  repository: string;
  numbers: number[];
}

/** 保存した URL から取り出した、PR のリポジトリ名と番号（決定36 の 11）。資料の実績なら undefined */
export function pullRequestOf(record: SavedRecord | DraftRecord) {
  if (record.source !== "github") return undefined;
  const { pathname } = new URL(record.url);
  const [, owner, name] = pathname.split("/");
  return { repository: `${owner}/${name}`, number: record.number };
}

/** そのリポジトリの PR の実績か。資料の実績は、どのリポジトリにも当てはまらない */
export const isInRepository = (
  record: SavedRecord | DraftRecord,
  repository: string,
) => isSameName(pullRequestOf(record)?.repository ?? "", repository);

const keyOf = (repository: string, number: number) =>
  `${repository}#${number}`.toLowerCase();

/** 「org/repo#番号」が指す PR の実績か */
export function isPullRequest(record: SavedRecord, key: string): boolean {
  const pr = pullRequestOf(record);
  return (
    pr !== undefined && keyOf(pr.repository, pr.number) === key.toLowerCase()
  );
}

/** ユーザーに見せる、PR のリポジトリ名・番号・タイトル */
export function nameOf(record: SavedRecord | DraftRecord): string {
  const pr = pullRequestOf(record);
  return `${pr ? `${pr.repository}#${pr.number}` : record.project}「${record.title}」`;
}

/**
 * リポジトリ名と番号で渡された PR の実績を選ぶ。無いものは missing に入れる。
 * 同じ名前でリポジトリを作り直すと、同じ名前と番号の実績が 2 件になることがあるので、すべて選ぶ
 */
export function pickPullRequests<T extends SavedRecord | DraftRecord>(
  records: T[],
  wanted: PullRequestNumbers[],
): { picked: T[]; missing: string[] } {
  const byKey = Map.groupBy(records, (record) => {
    const pr = pullRequestOf(record);
    return pr && keyOf(pr.repository, pr.number);
  });
  const picked = new Set<T>();
  const missing: string[] = [];
  for (const { repository, numbers } of wanted) {
    for (const number of numbers) {
      const found = byKey.get(keyOf(repository, number));
      if (!found) missing.push(`${repository}#${number}`);
      for (const record of found ?? []) picked.add(record);
    }
  }
  return { picked: [...picked], missing };
}
