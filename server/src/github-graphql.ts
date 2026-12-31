import { inspect } from "node:util";
import * as z from "zod";

const ENDPOINT = "https://api.github.com/graphql";

const Response = z.object({
  data: z.unknown(),
  errors: z
    .array(z.object({ type: z.string().optional(), message: z.string() }))
    .default([]),
});
/** 見つからないか、読む権限が無いもの。その所の data が null になる */
const UNREADABLE = ["NOT_FOUND", "FORBIDDEN"];

export interface GitHubOptions {
  fetch?: typeof fetch;
  /** 読めなかった理由の出力先。トークンは渡さない */
  log: (line: string) => void;
}

/** 1 回の問い合わせ。schema は data の形。signal で、呼び出し全体の時間を限る */
export type Query = <T extends z.ZodType>(
  document: string,
  variables: object,
  schema: T,
) => Promise<z.infer<T>>;

/**
 * GitHub の GraphQL API から読む。書き込みの問い合わせは作らない（決定34）。
 * 投げるエラーの文は、そのまま会話に出してよいものにする。詳しい理由はログにだけ書く
 */
export function createQuery(
  { fetch: request = fetch, log }: GitHubOptions,
  token: string,
  signal: AbortSignal,
): Query {
  function failed(reason: string, message: string): Error {
    log(`GitHub から読めない: ${reason}`);
    return new Error(message);
  }

  return async (document, variables, schema) => {
    let status: number;
    let body: unknown;
    try {
      const res = await request(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "tre-mcp-apps",
        },
        body: JSON.stringify({ query: document, variables }),
        signal,
      });
      status = res.status;
      body = res.ok ? await res.json() : await res.text();
    } catch (error) {
      if (signal.aborted) {
        throw failed(
          "時間切れ",
          "GitHub から読み終わらないので、途中で止めました。リポジトリの数を減らすか、期間を短くして、呼び直してください。",
        );
      }
      throw failed(inspect(error), "GitHub につながりませんでした。");
    }
    const limited =
      "GitHub の呼び出し制限に当たりました。数分待ってから、もう一度試してください。";
    if (status === 403 || status === 429) {
      throw failed(`${status} ${body}`, limited);
    }
    if (status !== 200) {
      throw failed(
        `${status} ${body}`,
        `GitHub が ${status} を返しました。時間をおいて、もう一度試してください。`,
      );
    }
    const { data, errors } = Response.parse(body);
    const fatal = errors.filter(({ type = "" }) => !UNREADABLE.includes(type));
    if (fatal.length > 0) {
      throw failed(
        JSON.stringify(fatal),
        fatal.some(({ type }) => type?.startsWith("RATE_LIMIT"))
          ? limited
          : "GitHub が問い合わせをエラーにしました。時間をおいて、もう一度試してください。",
      );
    }
    return schema.parse(data);
  };
}
