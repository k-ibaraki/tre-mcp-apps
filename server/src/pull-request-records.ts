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

const keyOf = (repository: string, number: number) =>
  `${repository}#${number}`.toLowerCase();

/** リポジトリ名と番号で渡された PR の実績を選ぶ。1 つでも無ければ、一部だけを扱わずにエラーにする */
export function pickPullRequests<T extends SavedRecord | DraftRecord>(
  records: T[],
  wanted: PullRequestNumbers[],
  place: string,
): T[] {
  const byKey = new Map(
    records.flatMap((record) => {
      const pr = pullRequestOf(record);
      return pr ? [[keyOf(pr.repository, pr.number), record] as const] : [];
    }),
  );
  const picked = new Set<T>();
  const missing: string[] = [];
  for (const { repository, numbers } of wanted) {
    for (const number of numbers) {
      const record = byKey.get(keyOf(repository, number));
      if (record) picked.add(record);
      else missing.push(`${repository}#${number}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `${place}に見つからない PR があるので、何もしていません: ${missing.join(", ")}`,
    );
  }
  return [...picked];
}
