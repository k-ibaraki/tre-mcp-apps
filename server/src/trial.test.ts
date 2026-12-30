/** 仮のツールのテスト。U8 を確かめたら、trial.ts と一緒に消す */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mcpRequest, mcpResult } from "../test/mcp-request.js";
import { createApp } from "./app.js";
import { readSkills } from "./skills.js";

const ORIGIN = "https://tre.example.com";

/** トークンの名前を、そのまま権限の一覧として扱う */
const app = createApp({
  homeHtml: "",
  skills: await readSkills("skills"),
  verifier: {
    async verifyAccessToken(token) {
      return {
        token,
        clientId: "client-1",
        scopes: token.split("+"),
        expiresAt: Math.floor(Date.now() / 1000) + 60,
        extra: { githubUserId: 42, orgs: [{ id: 1, name: "Org-A" }] },
      };
    },
  },
});

/** GitHub の代わり。届いた要求を記録し、決めた応答を返す */
let requests: Request[];
let response: Response;

beforeEach(() => {
  requests = [];
  response = Response.json({ data: { search: { issueCount: 7 } } });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init));
    return response;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const call = (token: string, name: string, args: object) =>
  app.request(
    mcpRequest(`${ORIGIN}/mcp`, token, "tools/call", { name, arguments: args }),
  );

test("repo の無いトークンでは、GitHub に聞かずに 403 で、要る権限をすべて示す", async () => {
  const res = await call("read:org", "trial_private_pr", { org: "org-a" });

  expect(res.status).toBe(403);
  const challenge = res.headers.get("www-authenticate");
  expect(challenge).toContain('error="insufficient_scope"');
  expect(challenge).toContain('scope="read:org repo"');
  expect(challenge).toContain(
    `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
  );
  expect(requests).toHaveLength(0);
});

test("repo の無いトークンでも、ほかのツールは使える", async () => {
  const res = await call("read:org", "open_home", {});

  expect((await mcpResult(res)).structuredContent).toEqual({ org: "Org-A" });
});

test("repo があれば、本人のトークンで、その org の非公開のマージ済み PR を探し、応答をそのまま返す", async () => {
  const res = await call("read:org+repo", "trial_private_pr", { org: "org-a" });

  const [request] = requests;
  expect(requests).toHaveLength(1);
  expect(request?.url).toBe("https://api.github.com/graphql");
  expect(request?.headers.get("authorization")).toBe("Bearer read:org+repo");
  expect(await request?.json()).toHaveProperty(
    "variables.q",
    "org:Org-A is:pr is:merged is:private sort:updated-desc",
  );
  const [{ text }] = (await mcpResult(res)).content;
  expect(text).toContain("トークンの権限: read:org, repo");
  expect(text).toContain("GitHub の応答: 200");
  expect(text).toContain('{"data":{"search":{"issueCount":7}}}');
});

test("GitHub が断ったときも、理由が分かるように応答をそのまま返す", async () => {
  response = Response.json({ message: "Forbidden" }, { status: 403 });

  const res = await call("read:org+repo", "trial_private_pr", { org: "org-a" });

  const [{ text }] = (await mcpResult(res)).content;
  expect(text).toContain("GitHub の応答: 403");
  expect(text).toContain("Forbidden");
});

test("使えない org なら、GitHub に聞かずにエラーにする", async () => {
  const res = await call("read:org+repo", "trial_private_pr", { org: "org-b" });

  const { isError, content } = await mcpResult(res);
  expect(isError).toBe(true);
  expect(content[0].text).toContain("org-b は使えません");
  expect(requests).toHaveLength(0);
});
