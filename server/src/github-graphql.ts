import { inspect } from "node:util";
import * as z from "zod";

const ENDPOINT = "https://api.github.com/graphql";

function parseJson(text: string, ctx: z.RefinementCtx): unknown {
  try {
    return JSON.parse(text);
  } catch {
    ctx.addIssue("JSON ではない");
    return z.NEVER;
  }
}
const Body = z
  .string()
  .transform(parseJson)
  .pipe(
    z.object({
      data: z.unknown(),
      errors: z
        .array(z.object({ type: z.string().optional(), message: z.string() }))
        .default([]),
    }),
  );
/** 見つからないか、読む権限が無いもの。data のうち、それを読むはずだった項目が null になる */
const UNREADABLE = ["NOT_FOUND", "FORBIDDEN"];

export interface GitHubOptions {
  fetch?: typeof fetch;
  /** 読めなかった理由の出力先。トークンは渡さない */
  log: (line: string) => void;
}

/** 1 回の問い合わせ。schema は data の形 */
export type Query = <T extends z.ZodType>(
  document: string,
  variables: object,
  schema: T,
) => Promise<z.infer<T>>;

const LIMITED =
  "GitHub の呼び出し制限に当たりました。数分待ってから、もう一度試してください。";
const RECONNECT =
  "このコネクタの接続を解除して、つなぎ直すよう、ユーザーに頼んでください。";

/** 200 でないときの、会話に出す文 */
function describeStatus({ status, headers }: Response, body: string): string {
  const isLimited =
    status === 429 ||
    (status === 403 &&
      (headers.get("x-ratelimit-remaining") === "0" ||
        /rate limit/i.test(body)));
  if (isLimited) return LIMITED;
  if (status === 401) return `GitHub のログインが切れています。${RECONNECT}`;
  if (status === 403) {
    return `GitHub が読み取りを断りました（403）。待っても直りません。org の管理者がこのアプリの利用を承認しているかを確かめ、承認済みなら、${RECONNECT}`;
  }
  return `GitHub が ${status} を返しました。時間をおいて、もう一度試してください。`;
}

/**
 * GitHub の GraphQL API から読む。書き込みの問い合わせは作らない（決定34）。
 * 投げるエラーの文は、そのまま会話に出してよいものにする。詳しい理由はログにだけ書く。
 * 1 度失敗したら、続けて頼まれても、もう GitHub には問い合わせない
 */
export function createQuery(
  { fetch: request = fetch, log }: GitHubOptions,
  token: string,
  timeoutMs: number,
  /** 時間切れのときに案内する、読む量を減らす方法。その呼び出しで使えるものだけを渡す */
  waysToLighten: string[],
): Query {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = new AbortController();
  let failure: Error | undefined;

  /** 同時に走っているものも止まるので、最初の理由だけを残す */
  function failed(reason: string, message: string): Error {
    if (failure === undefined) {
      log(`GitHub から読めない: ${reason}`);
      failure = new Error(message);
      stop.abort();
    }
    return failure;
  }

  async function send(body: string): Promise<string> {
    let res: Response;
    let text: string;
    try {
      res = await request(ENDPOINT, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "tre-mcp-apps",
        },
        body,
        signal: AbortSignal.any([timeout, stop.signal]),
      });
      text = await res.text();
    } catch (error) {
      throw failed(
        inspect(error),
        timeout.aborted
          ? `GitHub から時間内に読み終わらなかったので、途中で止めました。${
              waysToLighten.length > 0
                ? `読む量を減らして、もう一度試してください。減らし方: ${waysToLighten.join("、")}`
                : "時間をおいて、もう一度試してください。"
            }`
          : "GitHub につながりませんでした。時間をおいて、もう一度試してください。",
      );
    }
    if (res.status !== 200) {
      throw failed(`${res.status} ${text}`, describeStatus(res, text));
    }
    return text;
  }

  return async (document, variables, schema) => {
    if (failure) throw failure;
    const text = await send(JSON.stringify({ query: document, variables }));
    const unexpected = (error: unknown) =>
      failed(
        `応答の形が違う: ${inspect(error)}`,
        "GitHub の応答を読み取れませんでした。もう一度試してください。",
      );
    const body = Body.safeParse(text);
    if (!body.success) throw unexpected(body.error);
    const { data, errors } = body.data;
    const fatal = errors.filter(({ type = "" }) => !UNREADABLE.includes(type));
    if (fatal.length > 0) {
      throw failed(
        JSON.stringify(fatal),
        fatal.some(({ type }) => type?.startsWith("RATE_LIMIT"))
          ? LIMITED
          : fatal.some(({ type }) => type === "INVALID_CURSOR_ARGUMENTS")
            ? "続きの位置（after）が正しくありません。前の結果の next を同じ条件と一緒に渡すか、after を省いて最初から探してください。"
            : "GitHub が問い合わせをエラーにしました。時間をおいて、もう一度試してください。",
      );
    }
    if (errors.length > 0) {
      log(`GitHub で見つからないか、読めない: ${JSON.stringify(errors)}`);
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw unexpected(parsed.error);
    return parsed.data;
  };
}
