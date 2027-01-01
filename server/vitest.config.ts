import { configDefaults, defineConfig } from "vitest/config";

const EXT = "{ts,tsx,mts,cts}";

export default defineConfig({
  test: {
    // 見積りの計算を何度も走らせるテストは、GitHub Actions が混むと、既定の 5 秒を超えることがある
    testTimeout: 30_000,
    // DynamoDB を使うテストの相手を起動する
    globalSetup: "test/global-setup.ts",
    // vitest.config.statistical.ts で走らせる
    exclude: [...configDefaults.exclude, "test/statistical/**"],
    // アサーションが 1 つも走らないテストを失敗にする（決定27）
    expect: { requireAssertions: true },
    // 既定では CI でだけ失敗になる。手元でも気づけるようにする
    allowOnly: false,
    reporters: [
      "default",
      {
        // 飛ばす書き方はいくつもあるので、書き方ではなく結果で見て失敗にする
        onTestRunEnd(modules) {
          const skipped = modules.flatMap((m) => [
            ...m.children.allTests("skipped"),
          ]);
          if (skipped.length > 0) {
            console.error(
              "飛ばしたテストがあります:",
              skipped.map((t) => t.fullName),
            );
            process.exitCode = 1;
          }
        },
      },
    ],
    coverage: {
      provider: "v8",
      // テストから読み込まれないファイルも数える
      include: [`src/**/*.${EXT}`],
      exclude: [`src/**/*.test.${EXT}`],
      thresholds: { 100: true },
    },
  },
});
