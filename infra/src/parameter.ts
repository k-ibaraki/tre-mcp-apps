import { readFileSync } from "node:fs";
import { z } from "zod";

/** 環境ごとの値。parameter.json に書き、Git には入れない（決定17） */
const Parameter = z.strictObject({
  /** デプロイ先の AWS アカウント。違うアカウントにログインしていたら、デプロイが止まる */
  account: z.string().regex(/^\d{12}$/),
  /** ログインに使う GitHub の OAuth App のクライアント ID */
  githubClientId: z.string().min(1),
  /** 使わせる GitHub の org。サーバーの readAllowedOrgs が読める形だけを通す。読めない値だと、デプロイの後に起動しなくなる */
  allowedOrgs: z.string().regex(/^(\*|\s*[\w-]+\s*(,\s*[\w-]+\s*)*)$/),
});
export type Parameter = z.infer<typeof Parameter>;

export function readParameter(path: string): Parameter {
  return Parameter.parse(JSON.parse(readFileSync(path, "utf8")));
}
