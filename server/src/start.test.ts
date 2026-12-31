import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startFakeSecretsManager } from "../test/fake-secrets-manager.js";
import { useLocalTable } from "../test/local-table.js";
import { mcpRequest, mcpResult } from "../test/mcp-request.js";
import { orgId } from "../test/org-id.js";
import { createRecordStore } from "./records.js";
import { readSkills } from "./skills.js";
import { type Env, readAllowedOrgs, readListen, start } from "./start.js";

const GITHUB = {
  GITHUB_CLIENT_ID: "client-1",
  GITHUB_CLIENT_SECRET: "secret-1",
  ALLOWED_ORGS: "my-org",
  TABLE_NAME: "table-1",
};

const CONTENT = {
  homeHtml: "<p>home</p>",
  skills: await readSkills("skills"),
};

let server: Awaited<ReturnType<typeof start>> | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
  vi.unstubAllEnvs();
});

/** 空いているポートで起動し、待ち受け先と、表示された文を返す */
async function run(env: Env) {
  const lines: string[] = [];
  server = await start(env, CONTENT, (line) => lines.push(line));
  await once(server, "listening");
  return { address: server.address() as AddressInfo, output: lines.join("\n") };
}

describe("start", () => {
  test("127.0.0.1 だけで待ち受けて URL を表示し、トークンの無い要求は 401 にする", async () => {
    const { address, output } = await run({ ...GITHUB, PORT: "0" });

    expect(address.address).toBe("127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    expect(output).toContain(url);
    expect(output).toContain("skill://collect-records/SKILL.md");
    expect(output).not.toContain("secret-1");
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
  });

  test("Lambda が渡した host で待ち受ける", async () => {
    const { address } = await run({
      ...GITHUB,
      AWS_LAMBDA_HTTP_ENDPOINT: "0.0.0.0:0",
    });
    expect(address.address).toBe("0.0.0.0");
  });

  test.each([
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "ALLOWED_ORGS",
    "TABLE_NAME",
  ] as const)("%s が無いか空なら、起動せずにエラーにする", async (name) => {
    const env = { ...GITHUB, PORT: "0" };
    await expect(
      start({ ...env, [name]: undefined }, CONTENT, () => {}),
    ).rejects.toThrow(name);
    await expect(
      start({ ...env, [name]: "" }, CONTENT, () => {}),
    ).rejects.toThrow(name);
  });

  test("環境変数の値を、GitHub への問い合わせと、使わせる org と、読む表に使い、渡された画面を配る", async () => {
    const sent: Request[] = [];
    const TABLE_NAME = await useLocalTable();
    await createRecordStore(TABLE_NAME).save(orgId(0), 42, [
      {
        project: "案件 A",
        title: "t",
        summary: "s",
        source: "document",
      },
    ]);
    server = await start(
      { ...GITHUB, TABLE_NAME, PORT: "0" },
      CONTENT,
      () => {},
      async (input, init) => {
        const request = new Request(input, init);
        sent.push(request);
        return Response.json(
          request.method === "POST"
            ? {
                app: { client_id: "client-1" },
                user: { id: 42 },
                scopes: ["read:org"],
                expires_at: new Date(Date.now() + 60_000).toISOString(),
              }
            : ["my-org", "other-org"].map((login, id) => ({
                role: "member",
                organization: { id, login },
              })),
        );
      },
    );
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    const call = async (method: string, params: object) =>
      mcpResult(
        await fetch(
          mcpRequest(`http://127.0.0.1:${port}/mcp`, "token-1", method, params),
        ),
      );

    expect(
      await call("tools/call", { name: "open_home", arguments: {} }),
    ).toMatchObject({
      structuredContent: { org: "my-org" },
      content: [{ text: expect.stringContaining("案件 A") }],
    });
    expect(
      await call("resources/read", { uri: "ui://tre/home.html" }),
    ).toMatchObject({ contents: [{ text: CONTENT.homeHtml }] });
    expect(sent[0]?.url).toContain("/applications/client-1/token");
    expect(sent[0]?.headers.get("authorization")).toBe(
      `Basic ${btoa("client-1:secret-1")}`,
    );
  });

  test("ALLOWED_ORGS が org の名前として読めなければ、起動せずにエラーにする", async () => {
    const env = { ...GITHUB, PORT: "0", ALLOWED_ORGS: "https://github.com/a" };
    await expect(start(env, CONTENT, () => {})).rejects.toThrow("ALLOWED_ORGS");
  });

  test.each(["", "abc", "-1", "3000.5", "1e3", "65536"])(
    "PORT が「%s」なら、起動せずにエラーにする",
    async (PORT) => {
      await expect(
        start({ ...GITHUB, PORT }, CONTENT, () => {}),
      ).rejects.toThrow("PORT");
    },
  );

  test("GITHUB_CLIENT_SECRET_ID があれば、その名前のシークレットを読んで使う", async () => {
    await using fake = await startFakeSecretsManager({
      "my/secret": "secret-2",
    });
    for (const [key, value] of Object.entries(fake.env)) vi.stubEnv(key, value);
    let authorization: string | null = null;
    server = await start(
      {
        ...GITHUB,
        GITHUB_CLIENT_SECRET: undefined,
        GITHUB_CLIENT_SECRET_ID: "my/secret",
        PORT: "0",
      },
      CONTENT,
      () => {},
      async (input, init) => {
        authorization = new Request(input, init).headers.get("authorization");
        return new Response(null, { status: 404 });
      },
    );
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer token-1" },
    });

    expect(res.status).toBe(401);
    expect(authorization).toBe(`Basic ${btoa("client-1:secret-2")}`);
  });
});

describe("readListen", () => {
  test("手元では 127.0.0.1 で待ち受ける。ポートは省くと 3000、上限は 65535", () => {
    expect(readListen({})).toEqual({ hostname: "127.0.0.1", port: 3000 });
    expect(readListen({ PORT: "65535" }).port).toBe(65535);
  });

  test("Lambda では、渡された host:port で待ち受ける", () => {
    const env = { AWS_LAMBDA_HTTP_ENDPOINT: "0.0.0.0:8080", PORT: "3000" };
    expect(readListen(env)).toEqual({ hostname: "0.0.0.0", port: 8080 });
  });

  test.each(["", "8080", ":8080", "0.0.0.0", "0.0.0.0:", "0.0.0.0:http"])(
    "AWS_LAMBDA_HTTP_ENDPOINT が「%s」なら、読めないのでエラーにする",
    (value) => {
      expect(() => readListen({ AWS_LAMBDA_HTTP_ENDPOINT: value })).toThrow(
        "AWS_LAMBDA_HTTP_ENDPOINT",
      );
    },
  );
});

describe("readAllowedOrgs", () => {
  test("カンマで区切った org だけを許す。前後の空白は除く", () => {
    expect(readAllowedOrgs("org-a, org-b")).toEqual(["org-a", "org-b"]);
  });

  test("* なら、すべての org を許す", () => {
    expect(readAllowedOrgs("*")).toBe("all");
  });

  test.each([
    "",
    " ",
    "org-a,",
    "org-a,*",
    "org a",
    "https://github.com/org-a",
  ])("「%s」は、org の名前として読めないのでエラーにする", (value) => {
    expect(() => readAllowedOrgs(value)).toThrow("ALLOWED_ORGS");
  });
});
