import { afterEach, describe, expect, test, vi } from "vitest";
import { startFakeSecretsManager } from "../test/fake-secrets-manager.js";
import { readSecret } from "./secret.js";

afterEach(() => vi.unstubAllEnvs());

describe("readSecret", () => {
  test("Secrets Manager から、名前で値を読む", async () => {
    await using fake = await startFakeSecretsManager({
      "my/secret": "value-1",
    });
    for (const [key, value] of Object.entries(fake.env)) vi.stubEnv(key, value);

    expect(await readSecret("my/secret")).toBe("value-1");
  });

  test("値が無ければ、名前を添えてエラーにする", async () => {
    await using fake = await startFakeSecretsManager({ "my/secret": "" });
    for (const [key, value] of Object.entries(fake.env)) vi.stubEnv(key, value);

    await expect(readSecret("my/secret")).rejects.toThrow("my/secret");
  });
});
