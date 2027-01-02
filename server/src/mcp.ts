import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import * as z from "zod";
import packageJson from "../package.json" with { type: "json" };
import { registerCollectPullRequests } from "./collect-pull-requests.js";
import { registerDeleteRecords } from "./delete-records.js";
import { registerDraftRecords } from "./draft-records.js";
import { registerEstimate } from "./estimate.js";
import { registerFindIssues } from "./find-issues.js";
import { registerFindPullRequests } from "./find-pull-requests.js";
import { findOrg, type Login } from "./github-verifier.js";
import {
  describeRecords,
  type HomeState,
  type ProjectRecords,
} from "./home-state.js";
import { toJstDate } from "./jst-date.js";
import { registerListRecords } from "./list-records.js";
import type { SavedRecord } from "./records.js";
import type { Services } from "./services.js";
import { hideStoreError } from "./store-error.js";

const HOME_URI = "ui://tre/home.html";

/** ファイルから読んで、そのまま配るもの */
export interface Content {
  /** ホームの画面を 1 つにまとめた HTML */
  homeHtml: string;
  skills: SkillCatalog;
}

function homeResult(state: HomeState, text: string): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent: state };
}

/** 保存済みの実績の状況を、案件ごとにまとめる */
function summarize(records: SavedRecord[]): ProjectRecords[] {
  return [...Map.groupBy(records, ({ project }) => project)].map(
    ([project, group]) => {
      const dates = group
        .flatMap(({ endedAt }) => (endedAt ? [toJstDate(endedAt)] : []))
        .sort();
      const [first] = dates;
      const last = dates.at(-1);
      return {
        project,
        count: group.length,
        effortCount: group.filter((r) => r.effortDays !== undefined).length,
        ...(first && last && { period: { first, last } }),
        unknownPeriodCount: group.length - dates.length,
      };
    },
  );
}

/** 保存済みの実績の状況を、会話に書く */
function toStatusText(records: ProjectRecords[]): string {
  if (records.length === 0) return "保存済みの実績は、まだありません。";
  const { total, projects } = describeRecords(records);
  return `${total}\n${projects.map((line) => `- ${line}\n`).join("")}`;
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
  const { log, records } = services;
  const saved = await hideStoreError(log, "実績を読め", () =>
    records.list(org.id),
  );
  const summary = summarize(saved);
  return homeResult(
    { org: org.name, records: summary },
    `${org.name} のホームの画面を開きました。${toStatusText(summary)}次にできること: 画面を見てもらう。実績を集めるよう頼まれたら、PR は collect_pull_requests、資料は draft_records で下書きに入れ、見てもらってから保存する。日数の見積りを頼まれたら、list_records で実績を読み、作業単位にまとめてから、estimate で見積もる。`,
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
  registerFindIssues(server, login, services.issues);
  registerFindPullRequests(server, login, services.pullRequests);
  registerCollectPullRequests(server, login, services);
  registerDraftRecords(server, login, services);
  registerDeleteRecords(server, login, services);
  registerListRecords(server, login, services);
  registerEstimate(server, login, services);
  return server;
}
