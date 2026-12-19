import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import { type Measurement, measureRecords } from "./measure.js";

export interface McpServerOptions {
  /** 計測の結果を受け取る。index.ts はターミナルに出し、テストでは差し替える */
  onMeasure: (measurement: Measurement) => void;
}

/** リクエストごとに作る MCP サーバー */
export function createMcpServer(options: McpServerOptions): McpServer {
  const server = new McpServer({ name: "tre", version: packageJson.version });

  // 計測用（決定21）。U1・U2 を確かめ終えたら外す
  server.registerTool(
    "measure_records",
    {
      title: "実績の量を測る（調査用）",
      description:
        "調査用のツール。受け取った実績の件数・JSON の大きさ・項目ごとの件数を返す。" +
        "実績は、1 件を 1 つのオブジェクトにした配列で渡す。項目は決まっておらず、" +
        "GitHub の PR や Issue から取れた値をそのまま入れてよい。実績の値そのものは保存も表示もしない。",
      inputSchema: z.object({
        records: z
          .array(z.record(z.string(), z.unknown()))
          .describe("実績の配列。1 件を 1 つのオブジェクトにする。項目は自由"),
      }),
    },
    async ({ records }) => {
      const measurement = measureRecords(records);
      options.onMeasure(measurement);
      return { content: [{ type: "text", text: JSON.stringify(measurement) }] };
    },
  );

  return server;
}
