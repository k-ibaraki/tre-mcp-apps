/** 手元での起動。AWS と同じものにまとめてから起動する。src が変わるたびに、tsx watch がやり直す */
import "./build.js";

await import(new URL("../dist/index.mjs", import.meta.url).href);
