#!/bin/sh
# どのパッケージにも test・typecheck・lint があるかを確かめる。無いと、pnpm -r は何もせずに成功するため
pnpm -r exec node -e '
  const { name, scripts = {} } = require(process.cwd() + "/package.json");
  const missing = ["test", "typecheck", "lint"].filter((s) => !scripts[s]);
  if (missing.length > 0) {
    console.error(`${name} の package.json に、次の scripts がありません: ${missing.join(", ")}`);
    process.exit(1);
  }
'
