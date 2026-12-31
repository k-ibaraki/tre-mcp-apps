import { inspect } from "node:util";
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import * as z from "zod";
import packageJson from "../package.json" with { type: "json" };
import { registerFindPullRequests } from "./find-pull-requests.js";
import { findOrg, type Login, type OrgId } from "./github-verifier.js";
import type { HomeState } from "./home-state.js";
import type { PullRequestReader } from "./pull-requests.js";
import type { RecordStore, SavedRecord } from "./records.js";

const HOME_URI = "ui://tre/home.html";

/** ファイルから読んで、そのまま配るもの */
export interface Content {
  /** ホームの画面を 1 つにまとめた HTML */
  homeHtml: string;
  skills: SkillCatalog;
}

export interface Services {
  records: RecordStore;
  pullRequests: PullRequestReader;
  /** 失敗した理由の出力先 */
  log: (line: string) => void;
}

function homeResult(state: HomeState, text: string): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: state };
}

/** 日本時間の日付（2026-12-01 の形。決定36） */
function toDate(dateTime: string): string {
  return new Date(dateTime).toLocaleDateString("sv-SE", {
    timeZone: "Asia/Tokyo",
  });
}

/** 保存済みの実績の状況を、案件ごとに 1 行で書く */
function describeRecords(records: SavedRecord[]): string {
  if (records.length === 0) return "保存済みの実績は、まだありません。";
  const lines = [...Map.groupBy(records, ({ project }) => project)].map(
    ([project, group]) => {
      const efforts = group.filter((r) => r.effortDays !== undefined).length;
      const dates = group
        .flatMap(({ endedAt }) => (endedAt ? [toDate(endedAt)] : []))
        .sort();
      const unknown = group.length - dates.length;
      const period =
        dates.length === 0
          ? "終了日時は不明"
          : `${dates[0]}〜${dates.at(-1)} に終了${unknown > 0 ? `（終了日時が不明なもの ${unknown} 件）` : ""}`;
      return `- ${project}: ${group.length} 件（工数が分かるもの ${efforts} 件）、${period}`;
    },
  );
  return `保存済みの実績は ${records.length} 件です。\n${lines.join("\n")}\n`;
}

/** AWS のエラーの文には、アカウント ID が入ることがある。会話には出さず、ログにだけ書く */
async function listRecords({ records, log }: Services, orgId: OrgId) {
  try {
    return await records.list(orgId);
  } catch (error) {
    log(`実績を読めない: ${inspect(error)}`);
    throw new Error(
      "実績を読めませんでした。時間をおいて、もう一度試してください。",
    );
  }
}

async function openHome(
  login: Login,
  services: Services,
  name: string | undefined,
): Promise<CallToolResult> {
  const names = login.orgs.map((org) => org.name);
  if (name === undefined && names.length > 1) {
    return homeResult(
      { orgs: names },
      `使える org が複数あります: ${names.join(", ")}。次にできること: どの org で使うかをユーザーに尋ね、org を渡して open_home を呼び直す。`,
    );
  }
  const org = findOrg(login, name ?? (names[0] as string));
  const status = describeRecords(await listRecords(services, org.id));
  return homeResult(
    { org: org.name },
    `${org.name} のホームの画面を開きました。${status}次にできること: 画面を見てもらう。実績を集めるよう頼まれたら、集めて会話に見せる。保存と見積りは、まだ作っていないので、頼まれたらそう伝える。`,
  );
}

/** リクエストごとに作る MCP サーバー */
export function createMcpServer(
  login: Login,
  { homeHtml, skills }: Content,
  services: Services,
): McpServer {
  const server = new McpServer(
    { name: "tre", version: packageJson.version },
    { extensions: [skills] },
  );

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
    ({ org }) => openHome(login, services, org),
  );
  registerAppResource(server, "ホーム", HOME_URI, {}, () => ({
    contents: [{ uri: HOME_URI, mimeType: RESOURCE_MIME_TYPE, text: homeHtml }],
  }));
  registerFindPullRequests(server, login, services.pullRequests);
  return server;
}
