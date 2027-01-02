import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
} from "@modelcontextprotocol/server";
import { describe, expect, test, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { useLocalTable } from "../test/local-table.js";
import { mcpRequest, mcpResult } from "../test/mcp-request.js";
import { orgId } from "../test/org-id.js";
import { createApp } from "./app.js";
import { createIssueReader } from "./issues.js";
import { createPullRequestReader } from "./pull-requests.js";
import { createRecordStore } from "./records.js";
import { readSkills } from "./skills.js";

const ORIGIN = "https://tre.example.com";
const METADATA_URL = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

function authInfo(extra?: Record<string, unknown>): AuthInfo {
  return {
    token: "x",
    clientId: "client-1",
    // repo は無くても通す（決定34）
    scopes: ["read:org"],
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    ...(extra && { extra }),
  };
}

const MEMBER = {
  githubUserId: 42,
  orgs: [
    { id: 1, name: "org-a" },
    { id: 2, name: "org-b" },
  ],
};

const records = createRecordStore(await useLocalTable());

const logs: string[] = [];

const github = vi.fn<typeof fetch>();

const app = createApp({
  log: (line) => logs.push(line),
  records,
  issues: createIssueReader({ log: () => {}, fetch: github }),
  pullRequests: createPullRequestReader({ log: () => {}, fetch: github }),
  homeHtml: "<p>home</p>",
  skills: await readSkills("skills"),
  verifier: {
    async verifyAccessToken(token) {
      switch (token) {
        case "member":
          return authInfo(MEMBER);
        case "one-org":
          return authInfo({ ...MEMBER, orgs: [{ id: 1, name: "org-a" }] });
        case "org-4":
          return authInfo({ ...MEMBER, orgs: [{ id: 4, name: "org-d" }] });
        case "outsider":
          return authInfo({ ...MEMBER, orgs: [] });
        case "no-login":
          return authInfo();
        case "no-scope":
          return { ...authInfo(MEMBER), scopes: [] };
        case "expired":
          return { ...authInfo(MEMBER), expiresAt: 1 };
        case "github-down":
          throw new Error("GitHub につながらない");
        default:
          throw new OAuthError(OAuthErrorCode.InvalidToken, "invalid");
      }
    },
  },
});

const post = (token: string | undefined, method: string, params?: object) =>
  app.request(mcpRequest(`${ORIGIN}/mcp`, token, method, params));

describe("/mcp", () => {
  test("使える org がある人には、MCP の initialize に名前とバージョンを返す", async () => {
    const res = await post("member", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });

    expect(res.status).toBe(200);
    expect((await mcpResult(res)).serverInfo).toEqual({
      name: "tre",
      version: packageJson.version,
    });
  });

  test.each([undefined, "unknown", "expired"])(
    "トークンが %s なら 401 で、ログイン先の調べ方と、求める権限をすべて示す",
    async (token) => {
      const res = await post(token, "tools/list");

      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(
        `resource_metadata="${METADATA_URL}"`,
      );
      expect(res.headers.get("www-authenticate")).toContain(
        'scope="read:org repo"',
      );
    },
  );

  test.each(["outsider", "no-login"])(
    "使える org を確かめられていない %s は 403 で、ログインし直しを求めない",
    async (token) => {
      const res = await post(token, "tools/list");

      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.text()).toMatch(
        /使える org がありません.*このエラーが出るときは/,
      );
    },
  );

  test("所属を読む許可が無いトークンは 403 で、求める権限をすべて示す", async () => {
    const res = await post("no-scope", "tools/list");

    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope"',
    );
    expect(res.headers.get("www-authenticate")).toContain(
      'scope="read:org repo"',
    );
  });

  test("GitHub に確かめられないときは 500 で、通さない", async () => {
    expect((await post("github-down", "tools/list")).status).toBe(500);
  });
});

test("どのツールも org を受け取り、使えない org なら、表も GitHub も読み書きせずにエラーにする", async () => {
  /** org のほかに必須の引数があるツールは、ここに足す。足し忘れると、org を確かめる前に止まり、このテストが落ちる */
  const args: Record<string, object> = {
    find_issues: { repository: "org-b/app" },
    collect_pull_requests: { repositories: ["org-b/app"] },
    draft_records: { draftId: randomUUID() },
    commit_records: { draftId: randomUUID() },
    delete_records: {
      pullRequests: [{ repository: "org-b/app", numbers: [1] }],
    },
    estimate: {
      name: "見積り",
      targets: [{ name: "対象", sizeClass: "中" }],
      sizeClasses: ["中"],
      ongoingProject: null,
      projects: [{ name: "A", repositories: ["org-b/app"], workUnits: [] }],
      correctionFactor: null,
    },
  };
  const send = vi.spyOn(DynamoDBDocumentClient.prototype, "send");
  const { tools } = await mcpResult(await post("one-org", "tools/list"));
  const results: Record<string, string> = {};
  for (const { name, inputSchema } of tools) {
    expect(inputSchema.properties, name).toHaveProperty("org");
    const { isError, content } = await mcpResult(
      await post("one-org", "tools/call", {
        name,
        arguments: { ...args[name], org: "org-b" },
      }),
    );
    results[name] = `${isError} ${content[0].text}`;
  }
  const calls = send.mock.calls.length;
  send.mockRestore();

  expect(Object.keys(results)).toEqual([
    "open_home",
    "find_issues",
    "find_pull_requests",
    "collect_pull_requests",
    "draft_records",
    "commit_records",
    "delete_records",
    "list_records",
    "estimate",
  ]);
  for (const [name, result] of Object.entries(results)) {
    expect(result, name).toMatch(/^true org-b は使えません/);
  }
  expect(calls).toBe(0);
  expect(github).not.toHaveBeenCalled();
});

test("open_home のほかのツールは、org が分からないときの確かめ方を説明に書く", async () => {
  const { tools } = await mcpResult(await post("one-org", "tools/list"));
  const unexplained = tools
    .filter(
      ({
        inputSchema,
      }: {
        inputSchema: { properties: { org: { description?: string } } };
      }) =>
        !inputSchema.properties.org.description?.includes(
          "伝えられていなければ、open_home で使える org を確かめてから渡す",
        ),
    )
    .map(({ name }: { name: string }) => name);
  expect(unexplained).toEqual(["open_home"]);
});

describe("open_home", () => {
  async function openHome(token: string, args: object) {
    return mcpResult(
      await post(token, "tools/call", { name: "open_home", arguments: args }),
    );
  }

  test("ホームの画面と結び付き、読むだけだと示す", async () => {
    const { tools } = await mcpResult(await post("member", "tools/list"));
    const tool = tools.find((t: { name: string }) => t.name === "open_home");
    expect(tool).toMatchObject({
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: "ui://tre/home.html" } },
    });

    const { contents } = await mcpResult(
      await post("member", "resources/read", { uri: "ui://tre/home.html" }),
    );
    expect(contents).toEqual([
      {
        uri: "ui://tre/home.html",
        mimeType: "text/html;profile=mcp-app",
        text: "<p>home</p>",
      },
    ]);
  });

  test("使える org が 1 つなら、省いてもその org で開き、次にできることを添える", async () => {
    const home = await openHome("one-org", {});
    expect(home.structuredContent).toEqual({ org: "org-a", records: [] });
    expect(home.content[0].text).toContain("org-a");
    expect(home.content[0].text).toContain("次にできること");
  });

  test("保存済みの実績が無ければ、無いと伝える", async () => {
    const home = await openHome("member", { org: "org-a" });
    expect(home.content[0].text).toContain("保存済みの実績は、まだありません");
  });

  test("その org の実績だけを、案件ごとに、件数・工数の分かる件数・日本時間の期間で伝える", async () => {
    const work = { summary: "s", source: "document" } as const;
    await records.save(orgId(2), 42, [
      {
        ...work,
        title: "1",
        project: "案件 A",
        endedAt: "2026-12-01T15:00:00Z",
        effortDays: 0,
      },
      {
        ...work,
        title: "2",
        project: "案件 A",
        endedAt: "2026-11-01T00:00:00Z",
      },
      { ...work, title: "3", project: "案件 A" },
      { ...work, title: "4", project: "案件 B" },
    ]);
    await records.save(orgId(3), 42, [
      { ...work, title: "5", project: "よその案件" },
    ]);

    const { content, structuredContent } = await openHome("member", {
      org: "org-b",
    });
    const { text } = content[0];
    expect(text).toContain("保存済みの実績は 4 件です");
    expect(text).toContain(
      "- 案件 A: 3 件（工数が分かるもの 1 件）、終わった日は 2026-11-01〜2026-12-02（不明なもの 1 件）",
    );
    expect(text).toContain(
      "- 案件 B: 1 件（工数が分かるもの 0 件）、終わった日は不明",
    );
    expect(text).not.toContain("よその案件");
    // 画面にも同じ状況を渡す
    expect(structuredContent.records).toHaveLength(2);
    expect(structuredContent.records).toEqual(
      expect.arrayContaining([
        {
          project: "案件 A",
          count: 3,
          effortCount: 1,
          period: { first: "2026-11-01", last: "2026-12-02" },
          unknownPeriodCount: 1,
        },
        {
          project: "案件 B",
          count: 1,
          effortCount: 0,
          unknownPeriodCount: 1,
        },
      ]),
    );
  });

  test("全件の終了日時が分かれば、不明な件数は出さない", async () => {
    await records.save(orgId(4), 42, [
      {
        title: "1",
        project: "案件 C",
        summary: "s",
        source: "document",
        endedAt: "2026-12-01T00:00:00Z",
      },
    ]);
    const { text } = (await openHome("org-4", {})).content[0];
    expect(text).toContain("終わった日は 2026-12-01〜2026-12-01\n");
  });

  test("実績を読めなければ、理由はログにだけ残し、会話には読めないことだけを返す", async () => {
    const list = vi
      .spyOn(records, "list")
      .mockRejectedValueOnce(new Error("arn:aws:sts::000000000000:x"));
    const home = await openHome("one-org", {});
    list.mockRestore();

    expect(home.isError).toBe(true);
    expect(home.content[0].text).toContain("実績を読めませんでした");
    expect(JSON.stringify(home)).not.toContain("arn:aws");
    expect(logs.join()).toContain("arn:aws:sts::000000000000:x");
  });

  test("使える org が複数なら、省くと一覧を返して、選んでもらう", async () => {
    const home = await openHome("member", {});
    expect(home.structuredContent).toEqual({ orgs: ["org-a", "org-b"] });
    expect(home.content[0].text).toContain("org-a, org-b");
    expect(home.content[0].text).toMatch(/次にできること: .*ユーザーに尋ね/);
  });

  test("渡された org で開く。GitHub と同じく、大文字と小文字は区別しない", async () => {
    const home = await openHome("member", { org: "ORG-B" });
    expect(home.structuredContent).toMatchObject({ org: "org-b" });
  });

  test("使えない org なら、開かずに、使える org を伝える", async () => {
    const home = await openHome("one-org", { org: "org-b" });
    expect(home.isError).toBe(true);
    expect(home.structuredContent).toBeUndefined();
    expect(home.content[0].text).toContain("org-b は使えません");
    expect(home.content[0].text).toContain("使える org: org-a");
  });
});

describe("スキル", () => {
  test("スキルを配れると伝え、一覧と中身を返す", async () => {
    const { capabilities } = await mcpResult(
      await post("member", "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      }),
    );
    expect(capabilities.extensions).toHaveProperty([
      "io.modelcontextprotocol/skills",
    ]);

    const uri = "skill://collect-records/SKILL.md";
    expect(await mcpResult(await post("member", "skills/list"))).toMatchObject({
      skills: [{ uri }, { uri: "skill://estimate/SKILL.md" }],
    });
    const { contents } = await mcpResult(
      await post("member", "resources/read", { uri }),
    );
    expect(contents[0].text).toBe(
      readFileSync("skills/collect-records/SKILL.md", "utf8"),
    );
  });
});

describe("ログイン先の案内", () => {
  test("保護リソースの情報に、公開の URL と GitHub を載せる。TLS が手前で終わり http で届いても https にする", async () => {
    const res = await app.request(METADATA_URL.replace("https:", "http:"));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: ["https://github.com/login/oauth"],
      scopes_supported: ["read:org", "repo"],
    });
  });

  test("手元で直接つなぐときは http のままにする", async () => {
    const res = await app.request(
      "http://127.0.0.1:3000/.well-known/oauth-protected-resource/mcp",
    );

    expect(await res.json()).toHaveProperty(
      "resource",
      "http://127.0.0.1:3000/mcp",
    );
  });

  test("認可サーバーの情報は、GitHub のログインの URL と PKCE への対応を返す", async () => {
    const res = await app.request(
      `${ORIGIN}/.well-known/oauth-authorization-server`,
    );

    expect(await res.json()).toMatchObject({
      issuer: "https://github.com/login/oauth",
      authorization_endpoint: "https://github.com/login/oauth/authorize",
      token_endpoint: "https://github.com/login/oauth/access_token",
      code_challenge_methods_supported: ["S256"],
      // これを見たクライアントが、期限とリフレッシュトークンの付いたトークンを求める
      scopes_supported: ["offline_access"],
      authorization_response_iss_parameter_supported: true,
    });
  });
});

test.each(["/", "/mcp/", "/mcp/x", "/.well-known/other"])(
  "ほかのパス %s は、メンバーのトークンがあっても 404",
  async (path) => {
    const res = await app.request(`${ORIGIN}${path}`, {
      headers: { authorization: "Bearer member" },
    });

    expect(res.status).toBe(404);
  },
);
