import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createGitHubVerifier } from "./github-verifier.js";
import { createIssueReader } from "./issues.js";
import type { Content } from "./mcp.js";
import { createPullRequestReader } from "./pull-requests.js";
import { createRecordStore } from "./records.js";
import { readSecret } from "./secret.js";

export interface Env {
  /** ログインに使う GitHub の OAuth App のクライアント ID */
  GITHUB_CLIENT_ID?: string | undefined;
  /** ログインに使う GitHub の OAuth App のクライアントシークレット。手元で使う */
  GITHUB_CLIENT_SECRET?: string | undefined;
  /** クライアントシークレットを入れた、Secrets Manager のシークレットの名前。AWS で使う */
  GITHUB_CLIENT_SECRET_ID?: string | undefined;
  /** 使わせる GitHub の org。カンマで区切る。* なら、すべての org（決定29） */
  ALLOWED_ORGS?: string | undefined;
  /** 実績を保存する DynamoDB の表の名前。手元では scripts/dev.ts が入れる */
  TABLE_NAME?: string | undefined;
  /** 手元で待ち受けるポート。既定は 3000。0 なら空いているポートを使う */
  PORT?: string | undefined;
  /** Lambda が渡す、待ち受ける先（host:port）。あれば PORT より優先する */
  AWS_LAMBDA_HTTP_ENDPOINT?: string | undefined;
}

/** 手元では 127.0.0.1 だけで待ち受ける（外へはトンネルで出す。決定19）。読めない値は、既定値に置き換えずにエラーにする */
export function readListen(env: Env): { hostname: string; port: number } {
  const name =
    env.AWS_LAMBDA_HTTP_ENDPOINT === undefined
      ? "PORT"
      : "AWS_LAMBDA_HTTP_ENDPOINT";
  const value =
    env.AWS_LAMBDA_HTTP_ENDPOINT ?? `127.0.0.1:${env.PORT ?? "3000"}`;
  const [, hostname, port] = /^([^:]+):(\d+)$/.exec(value) ?? [];
  if (!hostname || Number(port) > 65535) {
    throw new Error(`${name} を待ち受ける先として読めない: "${env[name]}"`);
  }
  return { hostname, port: Number(port) };
}

/** 書き間違いで広く開いたり、誰も使えなくなったりしないよう、読めない値はエラーにする */
export function readAllowedOrgs(value: string): "all" | string[] {
  if (value === "*") return "all";
  const orgs = value.split(",").map((org) => org.trim());
  if (!orgs.every((org) => /^[\w-]+$/.test(org))) {
    throw new Error(
      `ALLOWED_ORGS は org の名前をカンマで区切るか、* だけにする: "${value}"`,
    );
  }
  return orgs;
}

function required(env: Env, name: keyof Env): string {
  const value = env[name];
  if (!value) throw new Error(`環境変数 ${name} が無い`);
  return value;
}

/** request は GitHub への問い合わせに使う */
export async function start(
  env: Env,
  content: Content,
  log: (line: string) => void,
  request: typeof fetch = fetch,
) {
  const { hostname, port } = readListen(env);
  const app = createApp({
    verifier: createGitHubVerifier({
      clientId: required(env, "GITHUB_CLIENT_ID"),
      clientSecret: env.GITHUB_CLIENT_SECRET_ID
        ? await readSecret(env.GITHUB_CLIENT_SECRET_ID)
        : required(env, "GITHUB_CLIENT_SECRET"),
      allowedOrgs: readAllowedOrgs(required(env, "ALLOWED_ORGS")),
      log,
      fetch: request,
    }),
    records: createRecordStore(required(env, "TABLE_NAME")),
    issues: createIssueReader({ log, fetch: request }),
    pullRequests: createPullRequestReader({ log, fetch: request }),
    log,
    ...content,
  });

  return serve({ fetch: app.fetch, port, hostname }, (info) => {
    log(`MCP: http://${hostname}:${info.port}/mcp`);
    log(`スキル: ${content.skills.entries.map((s) => s.uri).join(", ")}`);
  });
}
