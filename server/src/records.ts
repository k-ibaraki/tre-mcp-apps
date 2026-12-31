import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  paginateQuery,
} from "@aws-sdk/lib-dynamodb";
import * as z from "zod";

const DateTime = z.iso.datetime({ offset: true });

/** 終わった作業 1 つ。項目の意味は、DESIGN.md の「実績の保存の形」に書く */
export const WorkRecord = z.object({
  /** PR なら URL */
  id: z.string(),
  /** 案件名かリポジトリ名 */
  project: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  source: z.enum(["github", "document"]),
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
});
export type WorkRecord = z.infer<typeof WorkRecord>;

const SavedRecord = WorkRecord.extend({
  /** 保存した人の GitHub の ID */
  savedBy: z.number(),
});
export type SavedRecord = z.infer<typeof SavedRecord>;

export type RecordStore = ReturnType<typeof createRecordStore>;

/** 保存済みの実績の読み書き。どれも、GitHub の org の ID を 1 つ決めて行う（決定29） */
export function createRecordStore(tableName: string) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const partition = (orgId: number) => `ORG#${orgId}`;

  return {
    /** 同じ ID のものは上書きする。途中で失敗しても、同じものを保存し直せばよい */
    async save(orgId: number, savedBy: number, records: WorkRecord[]) {
      const results = await Promise.all(
        records.map((record) =>
          client.send(
            new PutCommand({
              TableName: tableName,
              Item: {
                ...record,
                savedBy,
                pk: partition(orgId),
                sk: `RECORD#${record.id}`,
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
        records.push(...z.array(SavedRecord).parse(Items));
      }
      return records;
    },
  };
}
