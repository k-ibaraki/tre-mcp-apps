import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, test } from "vitest";
import { startFakeSecretsManager } from "../test/fake-secrets-manager.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tre-bundle-"));
  execFileSync("pnpm", ["build", `--outfile=${join(dir, "index.mjs")}`]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("AWS に置く 1 ファイルが、node_modules の無い所で、Lambda と同じ設定で起動する", async () => {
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
