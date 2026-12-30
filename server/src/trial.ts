/** 非公開のリポジトリの PR を、ログインした人の権限で読めるかを確かめる仮のツール（U8）。確かめたら、trial.test.ts と一緒に消す */
import { type McpServer, requireScopes } from "@modelcontextprotocol/server";
import * as z from "zod";
import { isSameOrg, LOGIN_SCOPES, type Login } from "./github-verifier.js";

const QUERY = `query ($q: String!) {
  search(query: $q, type: ISSUE, first: 1) {
    issueCount
    nodes {
      ... on PullRequest {
        url title createdAt mergedAt changedFiles additions deletions
        repository { isPrivate }
        commits(first: 1) { nodes { commit { authoredDate committedDate } } }
      }
    }
  }
}`;

export function registerTrialTool(server: McpServer, login: Login): void {
  server.registerTool(
    "trial_private_pr",
    {
      description:
        "動作確認用の仮のツール。org の非公開のリポジトリにある、マージ済みの PR の件数と、最近更新された 1 件を返す。",
      inputSchema: z.object({
        org: z.string().describe("GitHub の org の名前"),
      }),
      annotations: { readOnlyHint: true },
      scopeChallenge: requireScopes(...LOGIN_SCOPES),
    },
    async ({ org }, ctx) => {
      const found = login.orgs.find(({ name }) => isSameOrg(name, org));
      if (!found) throw new Error(`${org} は使えません`);
      const auth = ctx.http?.authInfo;
      const res = await fetch("https://api.github.com/graphql", {
        method: "POST",
        headers: {
          authorization: `Bearer ${auth?.token}`,
          "user-agent": "tre-mcp-apps",
        },
        body: JSON.stringify({
          query: QUERY,
          variables: {
            q: `org:${found.name} is:pr is:merged is:private sort:updated-desc`,
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      // 読めなかった理由も見たいので、解釈せずにそのまま返す
      const text = [
        `トークンの権限: ${auth?.scopes.join(", ")}`,
        `GitHub の応答: ${res.status}`,
        await res.text(),
      ].join("\n");
      return { content: [{ type: "text", text }] };
    },
  );
}
