import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmDeletion } from "./confirm.js";
import { findOrg, type Login, OrgName } from "./github-verifier.js";
import { nameOf } from "./pull-request-records.js";
import { DocumentTitles, pickRecords } from "./record-selection.js";
import { PullRequestNumbers } from "./repository-input.js";
import type { Services } from "./services.js";
import { hideStoreError } from "./store-error.js";

const Input = z.strictObject({
  org: OrgName,
  pullRequests: z
    .array(PullRequestNumbers)
    .min(1)
    .optional()
    .describe("消す実績の PR。保存したときのリポジトリ名で渡す"),
  documents: z
    .array(DocumentTitles)
    .min(1)
    .optional()
    .describe("消す、資料の実績。案件名とタイトルで渡す"),
});

export function registerDeleteRecords(
  server: McpServer,
  login: Login,
  { records, log }: Services,
): void {
  server.registerTool(
    "delete_records",
    {
      title: "保存済みの実績を消す",
      description:
        "TRE に保存した実績を消す。TRE を使う同じ org のメンバー全員が見られなくなる。GitHub の PR や、元の資料は消えない。途中でツールがユーザーに確認を求めるので、会話で先に聞かずに呼ぶ。複数をまとめて渡せる。",
      inputSchema: Input,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ org: name, ...selection }, ctx) => {
      const org = findOrg(login, name);
      if (!selection.pullRequests && !selection.documents) {
        throw new Error(
          "消すものを、pullRequests か documents に渡してください。",
        );
      }
      const saved = await hideStoreError(log, "実績を読め", () =>
        records.list(org.id),
      );
      const { picked: chosen, missing } = pickRecords(saved, selection);
      const list = missing.join(", ");
      if (chosen.length === 0) {
        throw new Error(
          `保存済みの実績に見つからないので、何も消していません: ${list}`,
        );
      }
      // 途中で失敗した削除を、同じ引数でやり直せるように、無いものは伝えるだけにする
      const notFound =
        missing.length > 0
          ? [`保存されていないので、対象外にしたもの: ${list}。`]
          : [];
      const answer = confirmDeletion(
        ctx,
        [
          `TRE に保存した実績 ${chosen.length} 件を消します。TRE を使う ${org.name} のメンバー全員が見られなくなります。`,
          // claude.ai では改行が効かないので、つながっても読める形にする
          `消す実績: ${chosen.map(nameOf).join("、")}。`,
          ...notFound,
          "よろしいですか？",
        ].join("\n"),
      );
      if (typeof answer === "object") return answer;
      if (answer === "refused") {
        return {
          content: [
            {
              type: "text",
              text: "ユーザーが認めなかったので、何も消していない。ユーザーに頼まれるまで、呼び直さない。",
            },
          ],
        };
      }
      await hideStoreError(
        log,
        "実績の削除を終えられ",
        () =>
          records.delete(
            org.id,
            chosen.map(({ id }) => id),
          ),
        "一部は、もう消えているかもしれません。時間をおいて、同じ内容でもう一度試してください。",
      );
      return {
        content: [
          {
            type: "text",
            text: [
              `実績 ${chosen.length} 件を消した。`,
              ...notFound,
              "下書きに同じ実績が残っていると、その下書きを保存したときに、消した実績がもう一度保存される。ユーザーにも伝える。",
              `次にできること: 結果をユーザーに伝える。もう一度要るなら、PR は collect_pull_requests で集め直し、資料の実績は draft_records で下書きに入れ直せる。`,
            ].join("\n"),
          },
        ],
      };
    },
  );
}
