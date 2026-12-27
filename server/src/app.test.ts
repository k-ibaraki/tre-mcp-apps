import { describe, expect, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { createApp } from "./app.js";

const ORIGIN = "http://127.0.0.1:3000";
const app = createApp({ pathToken: "test-token" });

function post(path: string, method: string, params: object = {}) {
  return app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("/mcp/<PATH_TOKEN>", () => {
  test("正しいトークンのパスは、MCP の initialize に名前とバージョンを返す", async () => {
    const res = await post("/mcp/test-token", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });

    expect(res.status).toBe(200);
    const data = /^data: (.*)$/m.exec(await res.text())?.[1] ?? "";
    expect(JSON.parse(data).result.serverInfo).toEqual({
      name: "tre",
      version: packageJson.version,
    });
  });

  test.each(["/mcp/wrong-token", "/mcp/", "/mcp", "/", "/mcp/test-token/x"])(
    "トークンが違うパス %s は 404 を返す",
    async (path) => {
      const res = await post(path, "tools/list");

      expect(res.status).toBe(404);
    },
  );

  test.each(["", "*", ":x", "a/b", "a b"])(
    "パスに使えないトークン「%s」では、アプリを作らずにエラーにする",
    (pathToken) => {
      expect(() => createApp({ pathToken })).toThrow("PATH_TOKEN");
    },
  );
});
