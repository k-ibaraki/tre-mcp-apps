/** 画面・スキル・サーバーを、置き場所（省くと dist）にまとめる。使い方: node scripts/build.ts [置き場所] */
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const outdir = process.argv[2] ?? "dist";

await build({
  entryPoints: ["src/index.ts"],
  outfile: join(outdir, "index.mjs"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: "warning",
});

// 画面は外のファイルを読めないので、スクリプトを HTML に埋め込む
const view = await build({
  entryPoints: ["src/view/main.ts"],
  bundle: true,
  minify: true,
  target: "es2022",
  write: false,
  logLevel: "warning",
});
writeFileSync(
  join(outdir, "home.html"),
  // 置き換える文を関数で渡さないと、スクリプトの中の $ が特別な意味に取られる
  readFileSync("src/view/home.html", "utf8").replace(
    "/* script */",
    () => view.outputFiles[0].text,
  ),
);

// 名前を変えたり消したりしたスキルが、残って配られないようにする
rmSync(join(outdir, "skills"), { recursive: true, force: true });
cpSync("skills", join(outdir, "skills"), { recursive: true });
