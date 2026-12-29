import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
} from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { createApp } from "./app.js";

const ORIGIN = "https://tre.example.com";
const METADATA_URL = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

function authInfo(extra?: Record<string, unknown>): AuthInfo {
  return {
    token: "x",
    clientId: "client-1",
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

const app = createApp({
  homeHtml: "<p>home</p>",
  verifier: {
    async verifyAccessToken(token) {
      switch (token) {
        case "member":
          return authInfo(MEMBER);
        case "one-org":
          return authInfo({ ...MEMBER, orgs: [{ id: 1, name: "org-a" }] });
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

function post(token: string | undefined, method: string, params: object = {}) {
  return app.request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function result(res: Response) {
  const data = /^data: (.*)$/m.exec(await res.text())?.[1] ?? "";
  return JSON.parse(data).result;
}

describe("/mcp", () => {
  test("使える org がある人には、MCP の initialize に名前とバージョンを返す", async () => {
    const res = await post("member", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });

    expect(res.status).toBe(200);
    expect((await result(res)).serverInfo).toEqual({
      name: "tre",
      version: packageJson.version,
    });
  });

  test.each([undefined, "unknown", "expired"])(
    "トークンが %s なら 401 で、ログイン先の調べ方を示す",
    async (token) => {
      const res = await post(token, "tools/list");

      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(
        `resource_metadata="${METADATA_URL}"`,
      );
    },
  );

  test.each(["outsider", "no-login"])(
    "使える org を確かめられていない %s は 403 で、ログインし直しを求めない",
    async (token) => {
      const res = await post(token, "tools/list");

      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.text()).toContain("使える org がありません");
    },
  );

  test("所属を読む許可が無いトークンは 403 で、必要な許可を示す", async () => {
    const res = await post("no-scope", "tools/list");

    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope"',
    );
    expect(res.headers.get("www-authenticate")).toContain('scope="read:org"');
  });

  test("GitHub に確かめられないときは 500 で、通さない", async () => {
    expect((await post("github-down", "tools/list")).status).toBe(500);
  });
});

describe("open_home", () => {
  async function openHome(token: string, args: object) {
    return result(
      await post(token, "tools/call", { name: "open_home", arguments: args }),
    );
  }

  test("ホームの画面と結び付き、読むだけだと示す", async () => {
    const { tools } = await result(await post("member", "tools/list"));
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: "open_home",
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: "ui://tre/home.html" } },
    });

    const { contents } = await result(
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
    expect(home.structuredContent).toEqual({ org: "org-a" });
    expect(home.content[0].text).toContain("org-a");
    expect(home.content[0].text).toContain("次にできること");
  });

  test("使える org が複数なら、省くと一覧を返して、選んでもらう", async () => {
    const home = await openHome("member", {});
    expect(home.structuredContent).toEqual({ orgs: ["org-a", "org-b"] });
    expect(home.content[0].text).toContain("org-a, org-b");
    expect(home.content[0].text).toMatch(/次にできること: .*ユーザーに尋ね/);
  });

  test("渡された org で開く。GitHub と同じく、大文字と小文字は区別しない", async () => {
    const home = await openHome("member", { org: "ORG-B" });
    expect(home.structuredContent).toEqual({ org: "org-b" });
  });

  test("使えない org なら、開かずに、使える org を伝える", async () => {
    const home = await openHome("one-org", { org: "org-b" });
    expect(home.isError).toBe(true);
    expect(home.structuredContent).toBeUndefined();
    expect(home.content[0].text).toContain("org-b は使えません");
    expect(home.content[0].text).toContain("使える org: org-a");
  });
});

describe("ログイン先の案内", () => {
  test("保護リソースの情報に、公開の URL と GitHub を載せる。TLS が手前で終わり http で届いても https にする", async () => {
    const res = await app.request(METADATA_URL.replace("https:", "http:"));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: ["https://github.com/login/oauth"],
      scopes_supported: ["read:org"],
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
