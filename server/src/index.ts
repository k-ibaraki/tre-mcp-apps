/** MCP サーバーの入口。手元でも AWS でも同じ（決定19・21）。環境変数は start.ts の Env に書く */
import { readFileSync } from "node:fs";
import { start } from "./start.js";

/* v8 ignore start -- 読み込むとサーバーが起動したままになる。中身は start.test.ts と bundle.test.ts で確かめている */
await start(
  process.env,
  readFileSync(new URL("./home.html", import.meta.url), "utf8"),
  console.log,
);
/* v8 ignore stop */
