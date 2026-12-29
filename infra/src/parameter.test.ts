import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readParameter } from "./parameter.js";

const VALID = {
  account: "000000000000",
  githubClientId: "client-1",
  allowedOrgs: "org-a",
};

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tre-parameter-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function read(value: object) {
  const path = join(dir, "parameter.json");
  writeFileSync(path, JSON.stringify(value));
  return readParameter(path);
}

describe("readParameter", () => {
  test("書いた値を読む", () => {
    expect(read(VALID)).toEqual(VALID);
  });

  test.each(["*", "org-a,org-b", " org-a , org_b "])(
    "allowedOrgs が「%s」なら、サーバーが読めるので通す",
    (allowedOrgs) => {
      expect(read({ ...VALID, allowedOrgs }).allowedOrgs).toBe(allowedOrgs);
    },
  );

  test("ひな形の項目は、過不足が無い", () => {
    const sample = fileURLToPath(
      new URL("../parameter.sample.json", import.meta.url),
    );
    expect(Object.keys(readParameter(sample))).toEqual(Object.keys(VALID));
  });

  test.each([
    ["account", ""],
    ["account", "12345"],
    ["githubClientId", ""],
    ["allowedOrgs", ""],
    ["allowedOrgs", "org-a,"],
    ["allowedOrgs", "org-a,*"],
    ["allowedOrgs", "https://github.com/org-a"],
    // 知らない項目。書き間違いに気づけるようにする
    ["allowedOrg", "org-a"],
  ])("%s が「%s」なら、項目の名前を添えてエラーにする", (name, value) => {
    expect(() => read({ ...VALID, [name]: value })).toThrow(name);
  });
});
