import { configDefaults, defineConfig } from "vitest/config";
import base from "./vitest.config.js";

// 時間のかかる統計のテスト。pnpm test では、main から変えたファイルに関係するものだけを走らせる（決定27）。
// カバレッジは、ほかのテストだけで 100% になるので測らない。測ると、時間が約 2 倍になる
export default defineConfig({
  test: {
    ...base.test,
    globalSetup: [],
    include: ["test/statistical/**/*.test.ts"],
    exclude: configDefaults.exclude,
    // GitHub Actions では、手元の 2 倍以上かかることがある
    testTimeout: 60_000,
  },
});
