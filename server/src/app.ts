import {
  type AuthInfo,
  type AuthMetadataOptions,
  bearerAuthChallengeResponse,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  type OAuthTokenVerifier,
  oauthMetadataResponse,
  verifyBearerToken,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { LOGIN_SCOPES, Login, READ_ORG } from "./github-verifier.js";
import { type Content, createMcpServer } from "./mcp.js";
import type { Services } from "./services.js";

export interface AppOptions extends Content, Services {
  /** トークンの検証器。誰かと、使える org を extra に入れて返す（Login の形。決定28） */
  verifier: OAuthTokenVerifier;
}

/** GitHub が https://github.com/.well-known/oauth-authorization-server/login/oauth で公開している値のうち、ログインに使うもの */
const GITHUB_OAUTH = {
  issuer: "https://github.com/login/oauth",
  authorization_endpoint: "https://github.com/login/oauth/authorize",
  token_endpoint: "https://github.com/login/oauth/access_token",
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  // クライアントはこれを見て、期限とリフレッシュトークンの付いたトークンを求める
  scopes_supported: ["offline_access"],
  authorization_response_iss_parameter_supported: true,
};

/** MCP サーバーの公開の URL。TLS は手前で終わり、要求は http で届くので、手元のほかは https にする */
function mcpUrl(request: Request): URL {
  const url = new URL("/mcp", request.url);
  if (url.hostname !== "127.0.0.1") url.protocol = "https:";
  return url;
}

/**
 * HTTP アプリ。listen は start.ts が持つ。
 * ログイン無しで届くのは、ログイン先を案内する /.well-known/ の 2 つだけ
 */
export function createApp(options: AppOptions): Hono {
  const app = new Hono();
  const mcpHandler = createMcpHandler(({ authInfo }) =>
    createMcpServer(Login.parse(authInfo?.extra), options, options),
  );

  app.all("/.well-known/*", (c) => {
    const metadata: AuthMetadataOptions = {
      resourceServerUrl: mcpUrl(c.req.raw),
      oauthMetadata: GITHUB_OAUTH,
      scopesSupported: LOGIN_SCOPES,
    };
    return oauthMetadataResponse(c.req.raw, metadata) ?? c.notFound();
  });

  app.all("/mcp", async (c) => {
    const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(
      mcpUrl(c.req.raw),
    );
    let auth: AuthInfo;
    try {
      auth = await verifyBearerToken(c.req.header("authorization"), {
        verifier: options.verifier,
        requiredScopes: [READ_ORG],
        resourceMetadataUrl,
      });
    } catch (error) {
      // 接続に必須のスコープ（read:org）と、ログインで求めるスコープが違う。requireBearerAuth は両方を同じにするので使えない
      return bearerAuthChallengeResponse(error, {
        requiredScopes: LOGIN_SCOPES,
        resourceMetadataUrl,
      });
    }
    // 401 にすると、ログインし直しても同じことがくり返される
    if (!Login.safeParse(auth.extra).success) {
      return c.json(
        {
          error: "access_denied",
          error_description:
            "使える org がありません。GitHub の org のメンバーなのにこのエラーが出るときは、org の管理者がこのアプリの利用を承認しているかを確かめてください",
        },
        403,
      );
    }
    return mcpHandler.fetch(c.req.raw, { authInfo: auth });
  });

  return app;
}
