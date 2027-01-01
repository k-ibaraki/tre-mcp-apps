import * as z from "zod";

/** 1 つの案件の、保存済みの実績の状況。日付は日本時間 */
const ProjectRecords = z.object({
  project: z.string(),
  count: z.number(),
  /** 工数が分かる件数 */
  effortCount: z.number(),
  /** 終わった日の範囲。どれも分からなければ無い */
  period: z.object({ first: z.string(), last: z.string() }).optional(),
  /** 終わった日が分からない件数 */
  unknownPeriodCount: z.number(),
});
export type ProjectRecords = z.infer<typeof ProjectRecords>;

/** open_home が画面に渡すもの。使える org が複数あって決まらないときは、orgs だけを渡す */
export const HomeState = z.union([
  z.object({ org: z.string(), records: z.array(ProjectRecords) }),
  z.object({ orgs: z.array(z.string()) }),
]);
export type HomeState = z.infer<typeof HomeState>;

/** 保存済みの実績の全体の件数と、案件ごとの状況を表す文。会話と画面で同じものを使う */
export function describeRecords(records: ProjectRecords[]) {
  const total = records.reduce((sum, { count }) => sum + count, 0);
  return {
    total: `保存済みの実績は ${total} 件です。`,
    projects: records.map(
      ({ project, count, effortCount, period, unknownPeriodCount }) => {
        const unknown =
          unknownPeriodCount > 0
            ? `（不明なもの ${unknownPeriodCount} 件）`
            : "";
        const ended = period
          ? `終わった日は ${period.first}〜${period.last}${unknown}`
          : "終わった日は不明";
        return `${project}: ${count} 件（工数が分かるもの ${effortCount} 件）、${ended}`;
      },
    ),
  };
}
