import { createApp } from "../src/app.js";
import { createIssueReader } from "../src/issues.js";
import { createPullRequestReader } from "../src/pull-requests.js";
import type { RecordStore } from "../src/records.js";
import { readSkills } from "../src/skills.js";
import { mcpRequest, mcpResult, modernToolCall } from "./mcp-request.js";

const URL = "https://tre.example.com/mcp";
const skills = await readSkills("skills");

interface Options {
  /** 省くと、実績を読み書きした時点で失敗する */
  records?: RecordStore;
  logs?: string[];
  /** GitHub への問い合わせ。省くと失敗する */
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  scopes?: string[];
}

/** ツールを、org-a（ID は 1）のメンバーとして呼ぶ。トークンは「token-人の ID」になる */
export function createToolApp({
  records = {} as RecordStore,
  logs = [],
  fetch = () => Promise.reject(new Error("GitHub には聞かない")),
  timeoutMs = 5_000,
  scopes = ["read:org", "repo"],
}: Options) {
  const log = (line: string) => logs.push(line);
  const app = createApp({
    log,
    records,
    issues: createIssueReader({ log, fetch, timeoutMs }),
    pullRequests: createPullRequestReader({ log, fetch, timeoutMs }),
    homeHtml: "",
    skills,
    verifier: {
      verifyAccessToken: async (token) => ({
        token,
        clientId: "client-1",
        scopes,
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        extra: {
          githubUserId: Number(token.replace("token-", "")),
          orgs: [{ id: 1, name: "org-a" }],
        },
      }),
    },
  });
  return {
    async call(name: string, args: object, userId = 42) {
      const { isError, content } = await mcpResult(
        await app.request(
          mcpRequest(URL, `token-${userId}`, "tools/call", {
            name,
            arguments: { org: "org-a", ...args },
          }),
        ),
      );
      return {
        isError: isError ?? false,
        text: content[0].text as string,
        data: content[1] && JSON.parse(content[1].text),
      };
    },
    /** 新しい版で呼ぶ。answer は、途中での確認への答え */
    async callModern(
      name: string,
      args: object,
      capabilities: object,
      answer?: string,
    ) {
      const params = {
        name,
        arguments: { org: "org-a", ...args },
        ...(answer && { inputResponses: { confirm: { action: answer } } }),
      };
      return mcpResult(
        await app.request(
          modernToolCall(URL, "token-42", params, capabilities),
        ),
      );
    },
  };
}
