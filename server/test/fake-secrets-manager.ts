import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

/** AWS SDK がつなぐ、偽の Secrets Manager。env を渡すと、本物の代わりにここへつながる */
export async function startFakeSecretsManager(secrets: Record<string, string>) {
  const server = createServer(async (req, res) => {
    const { SecretId } = (await json(req)) as { SecretId: string };
    res.setHeader("content-type", "application/x-amz-json-1.1");
    res.end(JSON.stringify({ SecretString: secrets[SecretId] }));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;
  return {
    env: {
      AWS_ENDPOINT_URL_SECRETS_MANAGER: `http://127.0.0.1:${port}`,
      AWS_REGION: "ap-northeast-1",
      // あると、ダミーの認証情報より優先され、使っている人の本物の AWS につなごうとする
      AWS_PROFILE: undefined,
      AWS_ACCESS_KEY_ID: "dummy",
      AWS_SECRET_ACCESS_KEY: "dummy",
    },
    [Symbol.asyncDispose]: async () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
