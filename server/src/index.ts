/**
 * 手元で動かす試験用の MCP サーバー（決定19・21）。
 *
 * 環境変数:
 * - PATH_TOKEN: /mcp/<PATH_TOKEN> の推測しにくい部分。無ければ起動ごとに作って表示する
 * - PORT: 既定は 3000。127.0.0.1 だけで待ち受ける（外へはトンネルで出す）
 */
import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";

const pathToken = process.env.PATH_TOKEN ?? randomBytes(16).toString("hex");
const port = Number(process.env.PORT ?? 3000);

const app = createApp({
  pathToken,
  // 数値と項目名だけを 1 行の JSON で出す。実績の値は出さない
  onMeasure: (measurement) =>
    console.log(
      JSON.stringify({
        server: "measure_records",
        at: new Date().toISOString(),
        ...measurement,
      }),
    ),
});

serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`MCP: http://127.0.0.1:${port}/mcp/${pathToken}`);
  console.log(
    "トンネルの URL の後ろに /mcp/<上のトークン> を付けてコネクタに登録する",
  );
});
