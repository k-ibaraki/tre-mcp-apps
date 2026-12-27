import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";

export interface Env {
  /** /mcp/<PATH_TOKEN> の推測しにくい部分。無ければ起動ごとに作って表示する */
  PATH_TOKEN?: string | undefined;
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

/** 127.0.0.1 だけで待ち受ける（外へはトンネルで出す。決定19・21） */
export function start(env: Env, log: (line: string) => void) {
  const port = readPort(env.PORT);
  const pathToken = env.PATH_TOKEN ?? randomBytes(16).toString("hex");
  const app = createApp({ pathToken });

  return serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
    log(
      "トンネルの URL の後ろに /mcp/<下のトークン> を付けてコネクタに登録する",
    );
    log(`MCP: http://127.0.0.1:${info.port}/mcp/${pathToken}`);
  });
}
