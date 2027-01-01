import {
  CLIENT_CAPABILITIES_META_KEY,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod";

/** 新しい版（2026-07-28）の要求に付く、相手の情報のうち使うもの。SDK の型には中身が無い */
const Envelope = z.object({
  [CLIENT_CAPABILITIES_META_KEY]: z.object({
    elicitation: z
      .object({ form: z.unknown().optional(), url: z.unknown().optional() })
      .optional(),
  }),
});

/** 相手が、文で聞く確認に対応しているか。古い版では分からないので、対応していないとみなす */
function canConfirm(ctx: ServerContext): boolean {
  if (ctx.mcpReq.envelope === undefined) return false;
  const { elicitation } = Envelope.parse(ctx.mcpReq.envelope)[
    CLIENT_CAPABILITIES_META_KEY
  ];
  if (elicitation === undefined) return false;
  // SDK と同じく、形の指定が無ければ、文で聞く形に対応しているとみなす
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/**
 * 消す前に、ツールの途中でユーザーに確かめる（決定24 の 12）。
 * まだ答えが無ければ、確認を求める結果を返すので、そのままツールの結果にする
 */
export function confirmDeletion(
  ctx: ServerContext,
  message: string,
): "accepted" | "refused" | InputRequiredResult {
  if (!canConfirm(ctx)) {
    throw new Error(
      "会話に使っているアプリが、途中でユーザーに確認する機能に対応していないので、消せません。このことをユーザーに伝えてください。",
    );
  }
  const answer = inputResponse(ctx.mcpReq.inputResponses, "confirm");
  if (answer.kind === "elicit") {
    return answer.action === "accept" ? "accepted" : "refused";
  }
  return inputRequired({
    inputRequests: {
      confirm: inputRequired.elicit({
        message,
        requestedSchema: { type: "object", properties: {} },
      }),
    },
  });
}
