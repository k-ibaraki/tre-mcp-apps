import { beforeEach, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import type { Measurement } from "./measure.js";

const ORIGIN = "http://127.0.0.1:3000";
const PATH_TOKEN = "test-token";

/** onMeasure に渡された計測の結果。ターミナルに出す内容を確かめる */
let measured: Measurement[] = [];
const app = createApp({
  pathToken: PATH_TOKEN,
  onMeasure: (measurement) => measured.push(measurement),
});

beforeEach(() => {
  measured = [];
});

/** MCP の JSON-RPC を送る（2025 年の版のクライアントと同じ形） */
async function rpc(body: unknown, path = `/mcp/${PATH_TOKEN}`) {
  return app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify(body),
  });
}

/** JSON か SSE の応答から、JSON-RPC の結果を取り出す */
async function rpcResult(res: Response): Promise<unknown> {
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .at(-1)
    : text;
  return JSON.parse(json ?? "null").result;
}

describe("/mcp/<PATH_TOKEN>", () => {
  test("トークンが違うパスは 404 を返す", async () => {
    const res = await rpc(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      "/mcp/wrong-token",
    );

    expect(res.status).toBe(404);
  });

  test("tools/list に measure_records があり、引数は records を取る", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const { tools } = (await rpcResult(res)) as {
      tools: { name: string; inputSchema: { properties: object } }[];
    };

    const tool = tools.find((t) => t.name === "measure_records");
    expect(tool?.inputSchema.properties).toHaveProperty("records");
  });

  test("measure_records は件数・大きさ・項目ごとの件数を返し、同じものを onMeasure に渡す", async () => {
    const records = [
      { id: "acme/api#1", title: "秘密の機能名", merged_at: "2026-12-01" },
      { id: "acme/api#2", title: "別の機能名", merged_at: null },
    ];

    const res = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "measure_records", arguments: { records } },
    });
    const result = (await rpcResult(res)) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };

    expect(result.isError).toBeFalsy();
    const returned = JSON.parse(result.content[0]?.text ?? "{}");
    expect(returned).toMatchObject({
      count: 2,
      fields: { id: 2, merged_at: 1, title: 2 },
    });
    expect(measured).toEqual([returned]);
  });

  test("measure_records は実績の値そのものを返さず、ターミナルにも渡さない", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "measure_records",
        arguments: { records: [{ title: "秘密の機能名" }] },
      },
    });
    const text = JSON.stringify(await rpcResult(res));

    expect(text).not.toContain("秘密の機能名");
    expect(JSON.stringify(measured)).not.toContain("秘密の機能名");
  });
});
