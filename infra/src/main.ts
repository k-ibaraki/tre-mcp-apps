/** cdk コマンドの入口。値は parameter.json から、サーバーは server の build が作ったものを使う */
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { readParameter } from "./parameter.js";
import { createStack } from "./stack.js";

/* v8 ignore start -- 手元の parameter.json と、まとめたサーバーが要る。中身は stack.test.ts と parameter.test.ts で確かめている */
const path = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));
createStack(
  new App(),
  readParameter(path("../parameter.json")),
  path("../../server/dist"),
  new Date().toISOString(),
);
/* v8 ignore stop */
