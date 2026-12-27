import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { type Env, readPort, start } from "./start.js";

let server: ReturnType<typeof start> | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

/** 空いているポートで起動し、待ち受け先と、表示された文を返す */
async function run(env: Env) {
  const lines: string[] = [];
  server = start(env, (line) => lines.push(line));
  await once(server, "listening");
  return { address: server.address() as AddressInfo, output: lines.join("\n") };
}

describe("start", () => {
  test("127.0.0.1 だけで待ち受け、つながる URL を表示する", async () => {
    const { address, output } = await run({ PORT: "0", PATH_TOKEN: "abc" });

    expect(address.address).toBe("127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/mcp/abc`;
    expect(output).toContain(url);
    // MCP の形でない要求なので 404 以外のエラーになる。404 ならパスが違う
    expect((await fetch(url, { method: "POST" })).status).not.toBe(404);
    expect((await fetch(`${url}x`, { method: "POST" })).status).toBe(404);
  });

  test("PATH_TOKEN を省くと、起動ごとに違う 32 文字のトークンを作る", async () => {
    const token = (output: string) =>
      /\/mcp\/([0-9a-f]{32})$/m.exec(output)?.[1];
    const first = token((await run({ PORT: "0" })).output);
    server?.close();
    const second = token((await run({ PORT: "0" })).output);

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
  });

  test("PATH_TOKEN が空なら、作り直さずにエラーにする", () => {
    expect(() => start({ PORT: "0", PATH_TOKEN: "" }, () => {})).toThrow(
      "PATH_TOKEN",
    );
  });

  test.each(["", "abc", "-1", "3000.5", "1e3", "65536"])(
    "PORT が「%s」なら、起動せずにエラーにする",
    (PORT) => {
      expect(() => start({ PORT }, () => {})).toThrow("PORT");
    },
  );
});

describe("readPort", () => {
  test("省くと 3000、上限は 65535", () => {
    expect(readPort(undefined)).toBe(3000);
    expect(readPort("65535")).toBe(65535);
  });
});
