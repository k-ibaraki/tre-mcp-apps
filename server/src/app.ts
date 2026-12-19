import { createMcpHandler } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { createMcpServer, type McpServerOptions } from "./mcp.js";

export interface AppOptions extends McpServerOptions {
  /** /mcp/<pathToken> の推測しにくい部分。調査の間だけこの形で守り、Cognito はステップ 3 で入れる（決定21） */
  pathToken: string;
}

/** HTTP アプリ。listen は index.ts が持つ。/mcp/<pathToken> 以外のパスは 404 */
export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const mcpHandler = createMcpHandler(() => createMcpServer(options));
  app.all(`/mcp/${options.pathToken}`, (c) => mcpHandler.fetch(c.req.raw));
  return app;
}
