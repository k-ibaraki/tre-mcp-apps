import { describe, expect, test } from "vitest";
import { createApp } from "./app.js";

const ORIGIN = "http://127.0.0.1:3000";
const app = createApp({ pathToken: "test-token" });

describe("/mcp/<PATH_TOKEN>", () => {
  test("トークンが違うパスは 404 を返す", async () => {
    const res = await app.request(`${ORIGIN}/mcp/wrong-token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(404);
  });
});
