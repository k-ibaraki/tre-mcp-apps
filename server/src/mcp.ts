import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import type { Login } from "./github-verifier.js";
import type { HomeState } from "./home-state.js";

const HOME_URI = "ui://tre/home.html";

function homeResult(state: HomeState, text: string): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: state };
}

function openHome(login: Login, name: string | undefined): CallToolResult {
  const names = login.orgs.map((org) => org.name);
  if (name === undefined && names.length > 1) {
    return homeResult(
      { orgs: names },
      `使える org が複数あります: ${names.join(", ")}。次にできること: どの org で使うかをユーザーに尋ね、org を渡して open_home を呼び直す。`,
    );
  }
  // GitHub の org の名前は、大文字と小文字を区別しない
  const org =
    name === undefined
      ? names[0]
      : names.find((n) => n.toLowerCase() === name.toLowerCase());
  if (org === undefined) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `${name} は使えません。使える org: ${names.join(", ")}`,
        },
      ],
    };
  }
  return homeResult(
    { org },
    `${org} のホームの画面を開きました。保存済みの実績は、まだありません。次にできること: 画面を見てもらう。実績の収集・保存と見積りは、まだ作っていないので、頼まれたらそう伝える。`,
  );
}

/** リクエストごとに作る MCP サーバー。homeHtml は、ホームの画面を 1 つにまとめた HTML */
export function createMcpServer(login: Login, homeHtml: string): McpServer {
  const server = new McpServer({ name: "tre", version: packageJson.version });

  registerAppTool(
    server,
    "open_home",
    {
      title: "ホームを開く",
      description:
        "見積りのホームの画面を開く。ユーザーが見積りの道具（TRE）を使い始めるときや、いまの状況を見たいときに使う。",
      inputSchema: z.object({
        org: z
          .string()
          .optional()
          .describe(
            "作業する GitHub の org の名前。分からなければ省く。使える org が複数なら、一覧が返る",
          ),
      }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: HOME_URI } },
    },
    ({ org }) => openHome(login, org),
  );
  registerAppResource(server, "ホーム", HOME_URI, {}, () => ({
    contents: [{ uri: HOME_URI, mimeType: RESOURCE_MIME_TYPE, text: homeHtml }],
  }));
  return server;
}
