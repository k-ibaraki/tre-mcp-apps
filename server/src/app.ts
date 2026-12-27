import { createMcpHandler } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { createMcpServer } from "./mcp.js";

export interface AppOptions {
  /** /mcp/<pathToken> の推測しにくい部分。Cognito をステップ 3 で入れるまで、この形で守る（決定21） */
  pathToken: string;
}

/** HTTP アプリ。listen は start.ts が持つ。/mcp/<pathToken> 以外のパスは 404 */
export function createApp(options: AppOptions): Hono {
  // 空だと守りが無くなり、* や : はどのパスにも合ってしまう
  if (!/^[\w-]+$/.test(options.pathToken)) {
    throw new Error("PATH_TOKEN は英数字と - _ だけで、1 文字以上にする");
  }
  const app = new Hono();
  const mcpHandler = createMcpHandler(() => createMcpServer());
  app.all(`/mcp/${options.pathToken}`, (c) => mcpHandler.fetch(c.req.raw));
  return app;
}
