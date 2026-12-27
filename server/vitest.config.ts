import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // アサーションが 1 つも走らないテストを失敗にする（決定27）
    expect: { requireAssertions: true },
    coverage: {
      provider: "v8",
      // テストから読み込まれないファイルも数える
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      thresholds: { 100: true },
    },
  },
});
