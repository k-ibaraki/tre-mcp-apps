import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  paginateQuery,
} from "@aws-sdk/lib-dynamodb";
import * as z from "zod";
import type { OrgId } from "./github-verifier.js";

const DateTime = z.iso.datetime({ offset: true });

/** GitHub と資料の実績に共通する項目 */
const common = {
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
  /** PR が閉じる Issue（org/repo#番号）。作業単位にまとめる手がかりなので、本文で触れただけの番号は入れない */
  closingIssues: z.array(z.string()).optional(),
  labels: z.array(z.string()).optional(),
  /** PR を作った bot の名前 */
  bot: z.string().optional(),
  note: z.string().optional(),
};
const github = z.strictObject({
  ...common,
  source: z.literal("github"),
  /** GitHub のリポジトリの数字の ID。名前と違い、後から変わらない */
  repositoryId: z.int(),
  /** PR の番号 */
  number: z.int(),
  url: z.string(),
  summary: z.string().optional(),
});
const document = z.strictObject({
  ...common,
  source: z.literal("document"),
  summary: z.string(),
});

/** 終わった作業 1 つ。項目の意味は、DESIGN.md の「実績の保存の形」に書く */
export type WorkRecord = z.infer<typeof github> | z.infer<typeof document>;

const row = {
  /** 行の種別 */
  type: z.literal("RECORD"),
  /** 保存した人の GitHub の ID */
  savedBy: z.number(),
};
/** 知らない項目もエラーにする。黙って落とすと、項目名の間違いに気づけない（決定36） */
const SavedRecord = z.discriminatedUnion("source", [
  github.extend(row),
  document.extend(row),
]);
export type SavedRecord = z.infer<typeof SavedRecord> & { id: string };

const PREFIX = "RECORD#";

/** 新しく保存するときの ID。後でタイトルや案件名を直しても変えないので、読むときはソートキーから取る */
function newId(record: WorkRecord): string {
  if (record.source === "github") {
    return `PR#${record.repositoryId}#${record.number}`;
  }
  // ただつなぐと、区切る位置だけが違う組が同じ ID になる。長さは、ソートキーの上限（1,024 バイト）に収める
  const name = JSON.stringify([record.project, record.title]);
  return `DOC#${createHash("sha256").update(name).digest("hex")}`;
}

const Rows = z.array(z.looseObject({ pk: z.string(), sk: z.string() }));

export type RecordStore = ReturnType<typeof createRecordStore>;

/**
 * 保存済みの実績の読み書き。どれも、GitHub の org の ID を 1 つ決めて行う（決定29）。
 * DynamoDB の SDK は、このファイルでだけ使う（決定36。biome.json で止める）
 */
export function createRecordStore(tableName: string) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const partition = (orgId: OrgId) => `ORG#${orgId}`;

  return {
    /**
     * 保存済みの同じ ID のものは上書きする。途中で失敗しても、同じものを保存し直せばよい。
     * 1 件でも形が合わないか、渡されたものどうしで ID が重なっていれば、何も保存しない
     */
    async save(orgId: OrgId, savedBy: number, records: WorkRecord[]) {
      // 並びごと確かめると、何件目が合わないかもエラーに出る
      const rows = z
        .array(SavedRecord)
        .parse(records.map((r) => ({ ...r, type: "RECORD", savedBy })));
      const items = rows.map((r) => ({
        ...r,
        pk: partition(orgId),
        sk: `${PREFIX}${newId(r)}`,
      }));
      const keys = items.map(({ sk }) => sk);
      const repeated = items
        .filter(
          ({ sk }, i) => keys.indexOf(sk) === i && keys.lastIndexOf(sk) !== i,
        )
        .map((r) => `${r.project}「${r.title}」（${newId(r)}）`);
      if (repeated.length > 0) {
        throw new Error(
          `同じ ID の実績が 2 件以上ある: ${repeated.join("、")}`,
        );
      }
      const results = await Promise.all(
        items.map((item) =>
          client.send(
            new PutCommand({
              TableName: tableName,
              Item: item,
              ReturnValues: "ALL_OLD",
            }),
          ),
        ),
      );
      const overwritten = results.filter((r) => r.Attributes).length;
      return { created: records.length - overwritten, overwritten };
    },

    /** その org の実績をすべて読む。順番は決まっていない */
    async list(orgId: OrgId): Promise<SavedRecord[]> {
      const records: SavedRecord[] = [];
      const pages = paginateQuery(
        { client },
        {
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
          ExpressionAttributeValues: {
            ":pk": partition(orgId),
            ":sk": PREFIX,
          },
          // 付けないと、保存した直後の実績が出ないことがある
          ConsistentRead: true,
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
          records.push({ ...record.data, id: sk.slice(PREFIX.length) });
        }
      }
      return records;
    },
  };
}
