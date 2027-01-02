import * as z from "zod";
import { toJstDate } from "./jst-date.js";
import { nameOfDocument } from "./pull-request-records.js";
import { Name } from "./record-selection.js";
import type { DocumentRecord, DraftOnly } from "./records.js";

const When = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const Item = z.strictObject({
  title: Name.describe(
    "作業の名前。同じ案件に同じ名前の別の作業があれば、工程名や連番を入れて区別する。期間は入れない",
  ),
  summary: z
    .string()
    .trim()
    .min(1)
    .describe("概要。何を作ったか、何を変えたかを 1 文で書く"),
  startedAt: When.optional().describe(
    "着手した日（2026-12-01 の形。日本時間）。時刻も分かれば、時差を付けた日時（2026-12-01T10:00:00+09:00 の形）で渡す。分からなければ省く",
  ),
  endedAt: When.optional().describe(
    "終わった日か日時。書き方は startedAt と同じ",
  ),
  effortDays: z
    .number()
    .nonnegative()
    .optional()
    .describe("工数（人日）。分からなければ省く"),
  note: z
    .string()
    .min(1)
    .optional()
    .describe("補足メモ。定期的に自動で行う作業なら、そのことを書く"),
  needsUserDecision: z
    .string()
    .min(1)
    .optional()
    .describe("保存してよいか迷うもの（要確認）に、その理由を書く"),
});

/** 資料から集めた実績を渡す形。案件名は 1 回だけ書く */
export const DocumentRecords = z.strictObject({
  project: Name.describe(
    "案件名。保存済みの案件なら、open_home に出る名前と同じにする",
  ),
  records: z.array(Item).min(1),
});

const isDate = (at: string | undefined) =>
  at !== undefined && !at.includes("T");

/** 保存する形にする。日付だけなら、着手はその日の始まり、終了はその日の終わりとみなす（決定22） */
export function toDocumentRecords({
  project,
  records,
}: z.infer<typeof DocumentRecords>): (DocumentRecord & DraftOnly)[] {
  return records.map(({ startedAt, endedAt, ...rest }) => ({
    source: "document",
    project,
    ...rest,
    startedAt: isDate(startedAt) ? `${startedAt}T00:00:00+09:00` : startedAt,
    // 翌日の 0 時にすると、終わった日が 1 日後ろにずれる
    endedAt: isDate(endedAt) ? `${endedAt}T23:59:59+09:00` : endedAt,
    ...((isDate(startedAt) || isDate(endedAt)) && { dateOnly: true }),
  }));
}

/** 渡された実績の矛盾 */
export function findDocumentProblems(records: DocumentRecord[]): string[] {
  const today = toJstDate(Date.now());
  // 1 回に渡す案件は 1 つなので、名前が同じなら同じ実績
  const names = records.map((r) => nameOfDocument(r.project, r.title));
  const repeated = names.filter((name, i) => names.indexOf(name) !== i);
  return [
    ...[...new Set(repeated)].map(
      (name) =>
        `同じ案件名とタイトルの実績が 2 件以上ある: ${name}。同じ作業なら 1 件にまとめ、別の作業ならタイトルで区別する`,
    ),
    ...records.flatMap(({ startedAt, endedAt }, i) => {
      if (endedAt === undefined) return [];
      return [
        ...(startedAt !== undefined &&
        Date.parse(endedAt) < Date.parse(startedAt)
          ? [`終了が着手より前になっている: ${names[i]}`]
          : []),
        ...(toJstDate(endedAt) > today
          ? [
              `終了日が今日より後になっている: ${names[i]}。まだ終わっていない作業は入れない`,
            ]
          : []),
      ];
    }),
  ];
}
