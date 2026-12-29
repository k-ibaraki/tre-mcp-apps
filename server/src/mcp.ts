import { McpServer } from "@modelcontextprotocol/server";
import packageJson from "../package.json" with { type: "json" };
import type { Login } from "./github-verifier.js";

/** リクエストごとに作る MCP サーバー */
export function createMcpServer(login: Login): McpServer {
  const server = new McpServer({ name: "tre", version: packageJson.version });
  // つながったかを確かめる仮のツール。ホームの画面ができたら消す（決定28）
  server.registerTool(
    "ping",
    {
      description: "接続を確かめる。ログインした人が使える org を返す",
      annotations: { readOnlyHint: true },
    },
    () => {
      const orgs = login.orgs.map(({ name }) => name).join(", ");
      return {
        content: [{ type: "text", text: `pong（使える org: ${orgs}）` }],
      };
    },
  );
  return server;
}
