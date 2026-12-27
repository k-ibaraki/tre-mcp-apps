/** 手元で動かす MCP サーバーの入口（決定19・21）。環境変数は start.ts の Env に書く */
import { start } from "./start.js";

/* v8 ignore next -- 読み込むとサーバーが起動したままになる。中身は start.test.ts で確かめている */
start(process.env, console.log);
