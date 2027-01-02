import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  paginateQuery,
  TransactWriteCommand,
  UpdateCommand,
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

export type GitHubRecord = z.infer<typeof github>;
export type DocumentRecord = z.infer<typeof document>;
/** 終わった作業 1 つ。項目の意味は、DESIGN.md の「実績の保存の形」に書く */
export type WorkRecord = GitHubRecord | DocumentRecord;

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

/** 下書きを残す日数。過ぎると DynamoDB が消す（決定41） */
export const DRAFT_DAYS = 30;
const draftOnly = {
  /** 統合ブランチの PR のとき、中に見つかった PR の番号。統合ブランチの PR を保存から外すかを、別の会話でも選べるように残す（決定41） */
  containedPullRequests: z.array(z.int()).optional(),
  /** 「要確認」のフラグ。値は、その理由 */
  needsUserDecision: z.string().optional(),
};
export type DraftOnly = z.infer<z.ZodObject<typeof draftOnly>>;
const draftRow = {
  type: z.literal("DRAFT"),
  /** 「確認前」の状態。エージェントが見終えるまで保存できない（決定35） */
  awaitingAgentCheck: z.boolean(),
  ...draftOnly,
  /** 消える時刻（UNIX 時間の秒）。infra/src/stack.ts で、この名前を指定している */
  expiresAt: z.int(),
};
const DraftRecord = z.discriminatedUnion("source", [
  github.extend(draftRow),
  document.extend(draftRow),
]);
export type DraftRecord = z.infer<typeof DraftRecord> & { id: string };

/** 下書きのうち、エージェントが直せる項目 */
export type DraftChange = Partial<
  Pick<
    DraftRecord,
    "title" | "summary" | "labels" | "needsUserDecision" | "awaitingAgentCheck"
  >
>;

/** 下書きから、保存する項目だけを取り出す */
function toWorkRecord({
  id,
  type,
  awaitingAgentCheck,
  containedPullRequests,
  needsUserDecision,
  expiresAt,
  ...record
}: DraftRecord): WorkRecord {
  return record;
}

/** 下書きを保存すると、中身が変わる実績 */
export interface Overwritten {
  saved: SavedRecord;
  /** 変わる項目の名前。値は、日数や工数のことがあるので持たない（決定22） */
  changedItems: string[];
}

/** 保存すると中身が変わる、保存済みの実績。鍵は、下書きと同じ ID */
export function findOverwritten(
  drafts: DraftRecord[],
  saved: SavedRecord[],
): Map<string, Overwritten> {
  const contents = new Map(drafts.map((d) => [d.id, toWorkRecord(d)]));
  return new Map(
    saved.flatMap((record) => {
      const { id, type, savedBy, ...content } = record;
      const draft = contents.get(id);
      if (!draft) return [];
      const before = new Map<string, unknown>(Object.entries(content));
      const after = new Map<string, unknown>(Object.entries(draft));
      const changedItems = [
        ...new Set([...before.keys(), ...after.keys()]),
      ].filter((key) => !isDeepStrictEqual(before.get(key), after.get(key)));
      return changedItems.length > 0
        ? [[id, { saved: record, changedItems }]]
        : [];
    }),
  );
}

const PREFIX = "RECORD#";
/** 作った人の ID を入れ、本人の分しか読めないようにする（決定24） */
const draftPrefix = (userId: number, draftId: string) =>
  `DRAFT#${userId}#${draftId}#`;

/** PR の実績の ID */
export const pullRequestId = (repositoryId: number, number: number) =>
  `PR#${repositoryId}#${number}`;

/**
 * 資料の実績を見分ける、案件名とタイトルの組。
 * ただつなぐと、区切る位置だけが違う組が同じになるので、見せるための名前とは分ける
 */
export const documentKey = (project: string, title: string) =>
  JSON.stringify([project, title]);

/** ID を決めるのに要る項目 */
type NewRecord =
  | Pick<GitHubRecord, "source" | "repositoryId" | "number">
  | Pick<DocumentRecord, "source" | "project" | "title">;

/** 新しく保存するときの ID。後でタイトルや案件名を直しても変えないので、読むときはソートキーから取る */
function newId(record: NewRecord): string {
  if (record.source === "github") {
    return pullRequestId(record.repositoryId, record.number);
  }
  // 長さは、ソートキーの上限（1,024 バイト）に収める
  const name = documentKey(record.project, record.title);
  return `DOC#${createHash("sha256").update(name).digest("hex")}`;
}

/** 資料の実績の下書きの行が、読んだときのままであること */
function unchanged(row: object) {
  const names = Object.keys(document.extend(draftRow).shape);
  const values = new Map(Object.entries(row));
  return {
    ConditionExpression: names
      .map((name, i) =>
        values.has(name) ? `#${i} = :${i}` : `attribute_not_exists(#${i})`,
      )
      .join(" AND "),
    ExpressionAttributeNames: Object.fromEntries(
      names.map((name, i) => [`#${i}`, name]),
    ),
    ExpressionAttributeValues: Object.fromEntries(
      names.flatMap((name, i) =>
        values.has(name) ? [[`:${i}`, values.get(name)]] : [],
      ),
    ),
  };
}

const Rows = z.array(z.looseObject({ pk: z.string(), sk: z.string() }));

export type RecordStore = ReturnType<typeof createRecordStore>;

/**
 * 保存済みの実績と下書きの読み書き。どれも、GitHub の org の ID を 1 つ決めて行う（決定29）。
 * DynamoDB の SDK は、このファイルでだけ使う（決定36。biome.json で止める）
 */
export function createRecordStore(tableName: string) {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient(), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const partition = (orgId: OrgId) => `ORG#${orgId}`;
  const put = (item: object) =>
    client.send(
      new PutCommand({
        TableName: tableName,
        Item: item,
        ReturnValues: "ALL_OLD",
      }),
    );

  const remove = (orgId: OrgId, keys: string[]) =>
    Promise.all(
      keys.map((sk) =>
        client.send(
          new DeleteCommand({
            TableName: tableName,
            Key: { pk: partition(orgId), sk },
          }),
        ),
      ),
    );

  /** ソートキーが prefix で始まる行をすべて読む。残りの部分を id にする */
  async function readAll<T extends z.ZodType<object>>(
    orgId: OrgId,
    prefix: string,
    row: T,
  ): Promise<(z.infer<T> & { id: string })[]> {
    const rows: (z.infer<T> & { id: string })[] = [];
    const pages = paginateQuery(
      { client },
      {
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :sk)",
        ExpressionAttributeValues: { ":pk": partition(orgId), ":sk": prefix },
        // 付けないと、保存した直後の実績が出ないことがある
        ConsistentRead: true,
      },
    );
    for await (const { Items } of pages) {
      for (const { pk, sk, ...item } of Rows.parse(Items)) {
        const parsed = row.safeParse(item);
        if (!parsed.success) {
          throw new Error(`${pk} の ${sk} を実績として読めない`, {
            cause: parsed.error,
          });
        }
        rows.push({ ...parsed.data, id: sk.slice(prefix.length) });
      }
    }
    return rows;
  }

  /** 形の合わないものが 1 件でもあれば、何も入れない */
  async function putDrafts(
    orgId: OrgId,
    userId: number,
    draftId: string,
    records: (WorkRecord & DraftOnly)[],
    state: { awaitingAgentCheck: boolean; expiresAt: number },
  ) {
    const rows = z
      .array(DraftRecord)
      .parse(records.map((r) => ({ ...r, type: "DRAFT", ...state })));
    await Promise.all(
      rows.map((r) =>
        put({
          ...r,
          pk: partition(orgId),
          sk: `${draftPrefix(userId, draftId)}${newId(r)}`,
        }),
      ),
    );
  }
  const newExpiry = () => Math.floor(Date.now() / 1000) + DRAFT_DAYS * 86_400;

  const store = {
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
      const results = await Promise.all(items.map(put));
      const overwritten = results.filter((r) => r.Attributes).length;
      return { created: records.length - overwritten, overwritten };
    },

    /** その org の実績をすべて読む。順番は決まっていない */
    list: (orgId: OrgId) => readAll(orgId, PREFIX, SavedRecord),

    /** 新しい下書きを作り、その ID を返す。エージェントが見終える前の状態で入れる */
    async createDraft(
      orgId: OrgId,
      userId: number,
      records: (WorkRecord & DraftOnly)[],
    ) {
      const draftId = randomUUID();
      await putDrafts(orgId, userId, draftId, records, {
        awaitingAgentCheck: true,
        expiresAt: newExpiry(),
      });
      return draftId;
    },

    /**
     * エージェントが整えた実績を、見終えた状態で下書きに入れ、下書きの ID を返す。同じ ID のものは置き換える。
     * 前からある下書きに入れるときは、一部だけが先に消えないように、期限をその下書きにそろえる
     */
    async addToDraft(
      orgId: OrgId,
      userId: number,
      records: (WorkRecord & DraftOnly)[],
      existing?: { draftId: string; expiresAt: number },
    ) {
      const { draftId, expiresAt } = existing ?? {
        draftId: randomUUID(),
        expiresAt: newExpiry(),
      };
      await putDrafts(orgId, userId, draftId, records, {
        awaitingAgentCheck: false,
        expiresAt,
      });
      return draftId;
    },

    /** 自分の下書きを読む。無いか、ほかの人のものなら空。期限を過ぎたものは、まだ消えていなくても返さない */
    async readDraft(orgId: OrgId, userId: number, draftId: string) {
      const prefix = draftPrefix(userId, draftId);
      const rows = await readAll(orgId, prefix, DraftRecord);
      return rows.filter(({ expiresAt }) => expiresAt * 1000 > Date.now());
    },

    /**
     * 自分の下書きのうち、渡した行の、渡した項目だけを書き直す。値が undefined の項目は消す。
     * 行ごと書くと、同時に呼ばれた別の直しを元に戻してしまう
     */
    async updateDraft(
      orgId: OrgId,
      userId: number,
      draftId: string,
      changes: Map<string, DraftChange>,
    ) {
      await Promise.all(
        [...changes].flatMap(([id, change]) => {
          const entries = Object.entries(change);
          if (entries.length === 0) return [];
          const values = entries.flatMap(([, value], i) =>
            value === undefined ? [] : [[`:${i}`, value]],
          );
          const list = (isSet: boolean) =>
            entries.flatMap(([, value], i) =>
              (value !== undefined) === isSet
                ? [isSet ? `#${i} = :${i}` : `#${i}`]
                : [],
            );
          const clause = (verb: string, items: string[]) =>
            items.length > 0 ? `${verb} ${items.join(", ")}` : "";
          return client.send(
            new UpdateCommand({
              TableName: tableName,
              Key: {
                pk: partition(orgId),
                sk: `${draftPrefix(userId, draftId)}${id}`,
              },
              UpdateExpression: `${clause("SET", list(true))} ${clause("REMOVE", list(false))}`,
              // 同時に外された行を、作り直さない
              ConditionExpression: "attribute_exists(pk)",
              ExpressionAttributeNames: Object.fromEntries(
                entries.map(([name], i) => [`#${i}`, name]),
              ),
              // 消すだけのときに空で渡すと、エラーになる
              ...(values.length > 0 && {
                ExpressionAttributeValues: Object.fromEntries(values),
              }),
            }),
          );
        }),
      );
    },

    /**
     * 自分の下書きにある資料の実績を、渡した内容に置き換える。ID はタイトルから決まるので、タイトルを変えると行が変わる。
     * 前の行を消すのと新しい行を書くのは、片方だけが済むことの無いように、まとめて行う
     */
    async renameInDraft(
      orgId: OrgId,
      userId: number,
      draftId: string,
      renamed: { before: DraftRecord; after: DraftRecord }[],
    ) {
      const prefix = draftPrefix(userId, draftId);
      await Promise.all(
        renamed.map(({ before: { id, ...before }, after: { id: _, ...row } }) =>
          client.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: tableName,
                    Key: { pk: partition(orgId), sk: `${prefix}${id}` },
                    // 行ごと書くので、読んだ後に外されたか直されていたら、失敗させる
                    ...unchanged(before),
                  },
                },
                {
                  Put: {
                    TableName: tableName,
                    Item: {
                      ...DraftRecord.parse(row),
                      pk: partition(orgId),
                      sk: `${prefix}${newId(row)}`,
                    },
                    // 読んだ後に入った、同じ名前の実績を上書きしない
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
              ],
            }),
          ),
        ),
      );
    },

    /** 自分の下書きから外す */
    async removeFromDraft(
      orgId: OrgId,
      userId: number,
      draftId: string,
      ids: string[],
    ) {
      const prefix = draftPrefix(userId, draftId);
      await remove(
        orgId,
        ids.map((id) => `${prefix}${id}`),
      );
    },

    /**
     * 自分の下書きのうち、渡したものを保存し、下書きから外す。
     * 「確認前」のものが混じっていれば、何も保存しない（決定35）。
     * 保存した後に外せなくても、同じものを保存し直せばよい
     */
    async commitDraft(
      orgId: OrgId,
      userId: number,
      draftId: string,
      drafts: DraftRecord[],
    ) {
      if (drafts.some((draft) => draft.awaitingAgentCheck)) {
        throw new Error("「確認前」の実績は保存できない");
      }
      const saved = await store.save(orgId, userId, drafts.map(toWorkRecord));
      await store.removeFromDraft(
        orgId,
        userId,
        draftId,
        drafts.map(({ id }) => id),
      );
      return saved;
    },

    /** 保存済みの実績を消す */
    async delete(orgId: OrgId, ids: string[]) {
      await remove(
        orgId,
        ids.map((id) => `${PREFIX}${id}`),
      );
    },
  };
  return store;
}
