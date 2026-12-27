import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { type Env, readAllowedOrgs, readPort, start } from "./start.js";

const GITHUB = {
  GITHUB_CLIENT_ID: "client-1",
  GITHUB_CLIENT_SECRET: "secret-1",
  ALLOWED_ORGS: "my-org",
};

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
  test("127.0.0.1 だけで待ち受けて URL を表示し、トークンの無い要求は 401 にする", async () => {
    const { address, output } = await run({ ...GITHUB, PORT: "0" });

    expect(address.address).toBe("127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    expect(output).toContain(url);
    expect(output).not.toContain("secret-1");
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
  });

  test.each([
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "ALLOWED_ORGS",
  ] as const)("%s が無いか空なら、起動せずにエラーにする", (name) => {
    const env = { ...GITHUB, PORT: "0" };
    expect(() => start({ ...env, [name]: undefined }, () => {})).toThrow(name);
    expect(() => start({ ...env, [name]: "" }, () => {})).toThrow(name);
  });

  test.each(["", "abc", "-1", "3000.5", "1e3", "65536"])(
    "PORT が「%s」なら、起動せずにエラーにする",
    (PORT) => {
      expect(() => start({ ...GITHUB, PORT }, () => {})).toThrow("PORT");
    },
  );
});

describe("readPort", () => {
  test("省くと 3000、上限は 65535", () => {
    expect(readPort(undefined)).toBe(3000);
    expect(readPort("65535")).toBe(65535);
  });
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
