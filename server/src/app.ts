import { createMcpHandler } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { createMcpServer } from "./mcp.js";

export interface AppOptions {
  /** /mcp/<pathToken> の推測しにくい部分。Cognito をステップ 3 で入れるまで、この形で守る（決定21） */
  pathToken: string;
}

/** HTTP アプリ。listen は index.ts が持つ。/mcp/<pathToken> 以外のパスは 404 */
export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const mcpHandler = createMcpHandler(() => createMcpServer());
  app.all(`/mcp/${options.pathToken}`, (c) => mcpHandler.fetch(c.req.raw));
  return app;
}
