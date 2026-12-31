import { createApp } from "../src/app.js";
import { createPullRequestReader } from "../src/pull-requests.js";
import type { GitHubRecord, RecordStore } from "../src/records.js";
import { readSkills } from "../src/skills.js";
import { mcpRequest, mcpResult, modernToolCall } from "./mcp-request.js";

const URL = "https://tre.example.com/mcp";
const skills = await readSkills("skills");

/** 保存済みの実績と下書きだけを扱うツールを、org-a（ID は 1）のメンバーとして呼ぶ。トークンが人の ID になる */
export function createRecordApp(records: RecordStore, logs: string[] = []) {
  const log = (line: string) => logs.push(line);
  const app = createApp({
    log,
    records,
    pullRequests: createPullRequestReader({
      log,
      fetch: () => Promise.reject(new Error("GitHub には聞かない")),
    }),
    homeHtml: "",
    skills,
    verifier: {
      verifyAccessToken: async (token) => ({
        token,
        clientId: "client-1",
        scopes: ["read:org"],
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        extra: {
          githubUserId: Number(token),
          orgs: [{ id: 1, name: "org-a" }],
        },
      }),
    },
  });
  return {
    async call(name: string, args: object, userId = 42) {
      const { isError, content } = await mcpResult(
        await app.request(
          mcpRequest(URL, `${userId}`, "tools/call", {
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
        await app.request(modernToolCall(URL, "42", params, capabilities)),
      );
    },
  };
}

export const pullRequest = (
  number: number,
  rest: Partial<GitHubRecord> = {},
): GitHubRecord => ({
  source: "github",
  project: "org-a/app",
  title: `PR ${number}`,
  repositoryId: 7,
  number,
  url: `https://github.com/org-a/app/pull/${number}`,
  startedAt: "2026-12-01T00:00:00Z",
  endedAt: "2026-12-02T00:00:00Z",
  labels: ["bug", "顧客 X"],
  ...rest,
});
