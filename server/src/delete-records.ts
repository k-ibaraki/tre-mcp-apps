import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmDeletion } from "./confirm.js";
import { PullRequestNumbers } from "./find-pull-requests.js";
import { findOrg, type Login } from "./github-verifier.js";
import type { Services } from "./mcp.js";
import { pickPullRequests } from "./pull-request-records.js";
import { hideStoreError } from "./store-error.js";

const Input = z.strictObject({
  org: z.string().describe("作業する GitHub の org の名前"),
  pullRequests: z
    .array(PullRequestNumbers)
    .min(1)
    .describe("消す実績の PR。保存したときのリポジトリ名で渡す"),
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
        "保存済みの実績を、org の全員から見えないように消す。GitHub の PR そのものは消えない。途中でツールがユーザーに確認を求めるので、会話で先に聞かずに呼ぶ。複数をまとめて渡せる。",
      inputSchema: Input,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ org: name, pullRequests }, ctx) => {
      const org = findOrg(login, name);
      const saved = await hideStoreError(log, "実績を読め", () =>
        records.list(org.id),
      );
      const chosen = pickPullRequests(saved, pullRequests, "保存済みの実績");
      const answer = confirmDeletion(
        ctx,
        `${org.name} の全員に共有している実績 ${chosen.length} 件を消します。よろしいですか？`,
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
      await hideStoreError(log, "実績を消せ", () =>
        records.delete(
          org.id,
          chosen.map(({ id }) => id),
        ),
      );
      return {
        content: [
          {
            type: "text",
            text: `実績 ${chosen.length} 件を消した。次にできること: 結果をユーザーに伝える。もう一度要るなら、collect_pull_requests で集め直せる。`,
          },
        ],
      };
    },
  );
}
