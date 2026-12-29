import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Window } from "happy-dom";
import { afterAll, beforeAll, expect, test } from "vitest";
import { startFakeSecretsManager } from "../test/fake-secrets-manager.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tre-bundle-"));
  execFileSync(process.execPath, ["scripts/build.ts", dir]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("AWS に置くサーバーが、node_modules の無い所で、Lambda と同じ設定で起動する", async () => {
  await using fake = await startFakeSecretsManager({ "my/secret": "value-1" });
  const child = spawn(process.execPath, ["index.mjs"], {
    cwd: dir,
    env: {
      ...fake.env,
      AWS_LAMBDA_HTTP_ENDPOINT: "127.0.0.1:0",
      GITHUB_CLIENT_ID: "client-1",
      GITHUB_CLIENT_SECRET_ID: "my/secret",
      ALLOWED_ORGS: "my-org",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const { value: line } = await createInterface(child.stdout)
      [Symbol.asyncIterator]()
      .next();
    const url = String(line).replace("MCP: ", "");
    const res = await fetch(url, { method: "POST" });

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/mcp",
    );
  } finally {
    child.kill();
  }
});

test("画面が、外のファイルを読まずに動き出し、claude.ai とつなごうとする", async () => {
  const html = readFileSync(join(dir, "home.html"), "utf8");
  expect(html).not.toMatch(/<(script|link|img)[^>]*(src|href)=/);
  // zod を import { z } で読み込むと、使わない言語のエラー文が入り、倍以上に膨らむ
  expect(html.length).toBeLessThan(400_000);

  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: true,
      // 動かすのは、自分でまとめた画面だけ
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  const sent = new Promise((resolve) => {
    window.addEventListener("message", (event) =>
      resolve((event as unknown as MessageEvent).data),
    );
  });
  window.document.write(html);

  expect(await sent).toMatchObject({ method: "ui/initialize" });
  expect(window.document.body.textContent).toContain("読み込んでいます…");
  await window.happyDOM.close();
});
