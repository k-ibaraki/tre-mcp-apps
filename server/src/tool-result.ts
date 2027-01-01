import type { CallToolResult } from "@modelcontextprotocol/server";

/** エージェントに返す文と、JSON にしたデータ */
export function toolResult(lines: string[], data?: object): CallToolResult {
  const texts = [lines.join("\n"), ...(data ? [JSON.stringify(data)] : [])];
  return { content: texts.map((text) => ({ type: "text", text })) };
}
