/** claude.ai の動きを確かめるための仮のツール（U6）。確かめたら、trial.test.ts と画面のボタンと一緒に消す */
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";

/** 新しい版（2026-07-28）の要求に付く、相手の情報のうち使うもの。SDK の型には中身が無い */
const Envelope = z.object({
  [PROTOCOL_VERSION_META_KEY]: z.string(),
  [CLIENT_CAPABILITIES_META_KEY]: z.object({
    elicitation: z.looseObject({}).optional(),
  }),
});

const text = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
});

/** 相手がつないだ版と、確認に対応しているか。古い版では、要求ごとに作り直すサーバーには分からない */
function connection(ctx: ServerContext) {
  const envelope = Envelope.optional().parse(ctx.mcpReq.envelope);
  const canConfirm =
    envelope?.[CLIENT_CAPABILITIES_META_KEY].elicitation !== undefined;
  const version = envelope?.[PROTOCOL_VERSION_META_KEY] ?? "古い版";
  return {
    canConfirm,
    note: `（版: ${version}、確認への対応: ${canConfirm ? "あり" : "無し"}）`,
  };
}

export function registerTrialTools(server: McpServer): void {
  registerAppTool(
    server,
    "trial_app_only",
    {
      description: "動作確認用。画面からだけ呼べるはずの、仮のツール。",
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    },
    (ctx) => text(`画面専用のツールが動きました${connection(ctx).note}`),
  );

  server.registerTool(
    "trial_confirm",
    {
      description:
        "動作確認用。途中でユーザーに確認を求める、仮のツール。実際には何も消さない。",
      // 本物の削除と同じ印を付けて、claude.ai が自分でも確認を出すかを見る
      annotations: { destructiveHint: true },
    },
    (ctx) => {
      const { canConfirm, note } = connection(ctx);
      if (!canConfirm) return text(`確認を出せません${note}`);
      const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
      if (answer.kind !== "elicit") {
        return inputRequired({
          inputRequests: {
            confirm: inputRequired.elicit({
              message:
                "（試し）見積りを消してよいですか？ 実際には何も消えません。",
              requestedSchema: { type: "object", properties: {} },
            }),
          },
        });
      }
      return text(
        answer.action === "accept"
          ? `（試し）確認が取れたので、消したことにしました${note}`
          : `消していません（${answer.action}）${note}`,
      );
    },
  );
}
