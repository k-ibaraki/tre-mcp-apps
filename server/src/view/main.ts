/** ホームの画面の入口。scripts/build.ts が、home.html に埋め込んで 1 つの HTML にする */
import { runHome } from "./home.js";

/* v8 ignore next -- 読み込むと、claude.ai の枠とつなごうとする。中身は home.test.ts と bundle.test.ts で確かめている */
runHome(document.body);
