import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createGitHubVerifier } from "./github-verifier.js";

export interface Env {
  /** ログインに使う GitHub の OAuth App のクライアント ID */
  GITHUB_CLIENT_ID?: string | undefined;
  /** ログインに使う GitHub の OAuth App のクライアントシークレット */
  GITHUB_CLIENT_SECRET?: string | undefined;
  /** 使わせる GitHub の org。カンマで区切る。* なら、すべての org（決定29） */
  ALLOWED_ORGS?: string | undefined;
  /** 既定は 3000。0 なら空いているポートを使う */
  PORT?: string | undefined;
}

/** ポート番号として読めない値は、既定値に置き換えずにエラーにする */
export function readPort(value = "3000"): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65535) {
    throw new Error(`PORT は 0〜65535 の整数で指定する: "${value}"`);
  }
  return port;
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

/** 127.0.0.1 だけで待ち受ける（外へはトンネルで出す。決定19）。request は GitHub への問い合わせに使う */
export function start(
  env: Env,
  log: (line: string) => void,
  request: typeof fetch = fetch,
) {
  const port = readPort(env.PORT);
  const app = createApp({
    verifier: createGitHubVerifier({
      clientId: required(env, "GITHUB_CLIENT_ID"),
      clientSecret: required(env, "GITHUB_CLIENT_SECRET"),
      allowedOrgs: readAllowedOrgs(required(env, "ALLOWED_ORGS")),
      log,
      fetch: request,
    }),
  });

  return serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
    log(`MCP: http://127.0.0.1:${info.port}/mcp`);
    log("claude.ai には、トンネルの URL の後ろに /mcp を付けて登録する");
  });
}
