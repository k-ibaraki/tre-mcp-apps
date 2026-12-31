import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  paginateQuery,
} from "@aws-sdk/lib-dynamodb";
import * as z from "zod";

const DateTime = z.iso.datetime({ offset: true });

/** GitHub と資料の実績に共通する項目 */
const common = {
  /** PR なら URL */
  id: z.string(),
  /** 案件名かリポジトリ名 */
  project: z.string(),
  title: z.string(),
  startedAt: DateTime.optional(),
  /** 着手日時を、PR の作成日時で代用した */
  startedAtSubstituted: z.boolean().optional(),
  endedAt: DateTime.optional(),
  /** 日付しか分からず、着手はその日の始まり、終了はその日の終わりとみなした */
  dateOnly: z.boolean().optional(),
  /** 工数（人日） */
  effortDays: z.number().optional(),
  changedFiles: z.number().optional(),
  changedLines: z.number().optional(),
  issues: z.array(z.string()).optional(),
  labels: z.array(z.string()).optional(),
  /** PR を作った bot の名前 */
  bot: z.string().optional(),
  note: z.string().optional(),
};
const github = z.strictObject({
  ...common,
  source: z.literal("github"),
  summary: z.string().optional(),
});
const document = z.strictObject({
  ...common,
  source: z.literal("document"),
  summary: z.string(),
});

/** 終わった作業 1 つ。項目の意味は、DESIGN.md の「実績の保存の形」に書く */
export type WorkRecord = z.infer<typeof github> | z.infer<typeof document>;

/** 保存した人の GitHub の ID */
const saver = { savedBy: z.number() };
/** 知らない項目もエラーにする。黙って落とすと、項目名の間違いに気づけない（決定36） */
const SavedRecord = z.discriminatedUnion("source", [
  github.extend(saver),
  document.extend(saver),
]);
export type SavedRecord = z.infer<typeof SavedRecord>;

const Rows = z.array(z.record(z.string(), z.unknown()));

export type RecordStore = ReturnType<typeof createRecordStore>;

/** 保存済みの実績の読み書き。どれも、GitHub の org の ID を 1 つ決めて行う（決定29） */
export function createRecordStore(tableName: string) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const partition = (orgId: number) => `ORG#${orgId}`;

  return {
    /**
     * 保存済みの同じ ID のものは上書きする。途中で失敗しても、同じものを保存し直せばよい。
     * 1 件でも形が合わないか、渡されたものどうしで ID が重なっていれば、何も保存しない
     */
    async save(orgId: number, savedBy: number, records: WorkRecord[]) {
      const items = records.map((r) => SavedRecord.parse({ ...r, savedBy }));
      const ids = items.map(({ id }) => id);
      const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
      if (repeated.length > 0) {
        throw new Error(
          `同じ ID の実績が 2 件以上ある: ${repeated.join(", ")}`,
        );
      }
      const results = await Promise.all(
        items.map((item) =>
          client.send(
            new PutCommand({
              TableName: tableName,
              Item: {
                ...item,
                pk: partition(orgId),
                sk: `RECORD#${item.id}`,
              },
              ReturnValues: "ALL_OLD",
            }),
          ),
        ),
      );
      const overwritten = results.filter((r) => r.Attributes).length;
      return { created: records.length - overwritten, overwritten };
    },

    /** その org の実績をすべて読む。順番は決まっていない */
    async list(orgId: number): Promise<SavedRecord[]> {
      const records: SavedRecord[] = [];
      const pages = paginateQuery(
        { client },
        {
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: {
            ":pk": partition(orgId),
            ":sk": "RECORD#",
          },
        },
      );
      for await (const { Items } of pages) {
        for (const { pk, sk, ...item } of Rows.parse(Items)) {
          const record = SavedRecord.safeParse(item);
          if (!record.success) {
            throw new Error(`${pk} の ${sk} を実績として読めない`, {
              cause: record.error,
            });
          }
          records.push(record.data);
        }
      }
      return records;
    },
  };
}
