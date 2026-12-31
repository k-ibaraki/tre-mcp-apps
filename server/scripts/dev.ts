/** 手元での起動。AWS と同じものにまとめてから起動する。src か skills が変わるたびに、tsx watch がやり直す */
import "./build.js";
import {
  createLocalTable,
  LOCAL_ENV,
  startLocalDynamoDb,
} from "./local-dynamodb.js";

const TABLE_NAME = "dev";
await startLocalDynamoDb();
await createLocalTable(TABLE_NAME);
for (const [key, value] of Object.entries({ ...LOCAL_ENV, TABLE_NAME })) {
  // undefined を入れると "undefined" という文字になる
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

await import(new URL("../dist/index.mjs", import.meta.url).href);
