import * as z from "zod";
import {
  nameOf,
  nameOfDocument,
  pickPullRequests,
} from "./pull-request-records.js";
import type { DraftRecord, SavedRecord } from "./records.js";
import type { PullRequestNumbers } from "./repository-input.js";

/** 案件名とタイトル。前後の空白だけが違うものを、別の実績にしない */
export const Name = z.string().trim().min(1);

/** 案件名とタイトルで、資料の実績を渡す形 */
export const DocumentTitles = z.strictObject({
  project: Name.describe("案件名"),
  titles: z.array(Name).min(1),
});

interface Selection {
  pullRequests?: z.infer<typeof PullRequestNumbers>[] | undefined;
  documents?: z.infer<typeof DocumentTitles>[] | undefined;
}

/** 渡された PR と資料の実績を選ぶ。無いものは、ユーザーに見せる名前を missing に入れる */
export function pickRecords<T extends SavedRecord | DraftRecord>(
  records: T[],
  { pullRequests = [], documents = [] }: Selection,
): { picked: T[]; missing: string[] } {
  const { picked, missing } = pickPullRequests(records, pullRequests);
  const byName = Map.groupBy(
    records.filter(({ source }) => source === "document"),
    nameOf,
  );
  const chosen = new Set(picked);
  for (const { project, titles } of documents) {
    for (const title of titles) {
      const name = nameOfDocument(project, title);
      const found = byName.get(name);
      if (!found) missing.push(name);
      for (const record of found ?? []) chosen.add(record);
    }
  }
  return { picked: [...chosen], missing };
}
