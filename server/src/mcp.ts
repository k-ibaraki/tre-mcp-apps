import { McpServer } from "@modelcontextprotocol/server";
import packageJson from "../package.json" with { type: "json" };

/** リクエストごとに作る MCP サーバー。ツールはステップ 3 以降で足す */
export function createMcpServer(): McpServer {
  return new McpServer({ name: "tre", version: packageJson.version });
}
