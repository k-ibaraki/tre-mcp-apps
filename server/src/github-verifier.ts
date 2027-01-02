import { createHash } from "node:crypto";
import {
  type AuthInfo,
  OAuthError,
  OAuthErrorCode,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import * as z from "zod";

const API = "https://api.github.com";
/** 所属を読むのに要る、GitHub の OAuth のスコープ */
export const READ_ORG = "read:org";
/** ログインのときに求めるスコープ。repo は無くても通し、GitHub の PR か Issue を読むツールでだけ必須にする（決定34） */
export const LOGIN_SCOPES = [READ_ORG, "repo"];
/** 確かめた結果を覚えておく時間。org から外した人は、この時間がたつと使えなくなる（決定28） */
const REMEMBER_MS = 5 * 60 * 1000;

/** POST /applications/{client_id}/token の応答のうち使うもの */
const TokenInfo = z.object({
  app: z.object({ client_id: z.string() }),
  user: z.object({ id: z.number() }),
  scopes: z.array(z.string()),
  // 期限の無いトークンだと null になる。設定の間違いなので通さない
  expires_at: z.iso.datetime({ offset: true }),
});
/** GET /user/memberships/orgs の応答のうち使うもの */
const Memberships = z.array(
  z.object({
    role: z.string(),
    organization: z.object({ id: z.number(), login: z.string() }),
  }),
);
const PAGE_SIZE = 100;
/** 請求だけを扱う billing_manager は、リポジトリを読めないので通さない（決定28） */
const MEMBER_ROLES = ["admin", "member"];

/** ログインした人。使える org が 1 つも無ければ、この形にならない */
export const Login = z.object({
  githubUserId: z.number(),
  /** 使える org。名前は変わりうるので、保存には id を使う（決定29） */
  orgs: z
    .array(z.object({ id: z.number().brand<"OrgId">(), name: z.string() }))
    .min(1),
});
export type Login = z.infer<typeof Login>;
/** 使える org の ID。Login を通したものだけが、この型になる。表の読み書きは、この型でしか頼めない（決定36） */
export type OrgId = Login["orgs"][number]["id"];
type LoginInput = z.input<typeof Login>;

/** GitHub の org の名前は、大文字と小文字を区別しない */
export function isSameOrg(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** ツールの引数で受け取る org の名前（決定29） */
export const OrgName = z
  .string()
  .describe(
    "作業する GitHub の org の名前。ユーザーがこの会話で伝えた org を渡す。伝えられていなければ、open_home で使える org を確かめてから渡す。過去の会話やリポジトリの一覧から推測しない。確かめた結果、使える org が複数あれば、どれにするかをユーザーに尋ねる",
  );

/** 渡された名前の org。使えなければ、何もせずにエラーにする（決定29） */
export function findOrg(login: Login, name: string): Login["orgs"][number] {
  const org = login.orgs.find((o) => isSameOrg(o.name, name));
  if (org === undefined) {
    const names = login.orgs.map((o) => o.name).join(", ");
    // 投げたエラーは、SDK が isError の結果にして返す
    throw new Error(`${name} は使えません。使える org: ${names}`);
  }
  return org;
}

/** 確かめて分かったこと。トークンは、覚えるものに混ざらないよう、入れることを型で禁じる（決定34） */
interface Verified extends Omit<AuthInfo, "token"> {
  token?: never;
  extra: LoginInput;
}

export interface GitHubVerifierOptions {
  clientId: string;
  clientSecret: string;
  /** 使わせる org の名前。"all" なら、すべての org（決定29） */
  allowedOrgs: "all" | readonly string[];
  /** 確かめられなかった理由の出力先。トークンとシークレットは渡さない */
  log: (line: string) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** GitHub の応答を待つ上限。1 回の問い合わせごとに数える */
  timeoutMs?: number;
}

/**
 * GitHub のトークンを確かめる（決定28）。このアプリ向けに発行されたものだけを受け付け、
 * 誰かと、使える org を extra に入れて返す（形は Login。使える org が無ければ orgs は空）。
 * 確かめられないときは、トークンのせいにせず、OAuthError ではないエラーにする
 */
export function createGitHubVerifier(
  options: GitHubVerifierOptions,
): OAuthTokenVerifier {
  const { clientId, clientSecret, allowedOrgs, log } = options;
  const {
    fetch: request = fetch,
    now = Date.now,
    timeoutMs = 10_000,
  } = options;
  const remembered = new Map<string, { verified: Verified; until: number }>();

  async function call(path: string, authorization: string, body?: object) {
    return request(`${API}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization,
        "user-agent": "tre-mcp-apps",
        "x-github-api-version": "2022-11-28",
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async function checkToken(token: string) {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const res = await call(
      `/applications/${encodeURIComponent(clientId)}/token`,
      `Basic ${basic}`,
      { access_token: token },
    );
    // 失効・別のアプリ・でたらめのどれも 404 になる。422 は呼びすぎのこともあるので、トークンのせいにしない
    if (res.status === 404) throw invalidToken();
    if (!res.ok) throw new Error(`トークンの確認が ${res.status} を返した`);
    const info = TokenInfo.parse(await res.json());
    if (info.app.client_id !== clientId) throw invalidToken();
    return info;
  }

  async function listOrgs(token: string): Promise<LoginInput["orgs"]> {
    const orgs: LoginInput["orgs"] = [];
    for (let page = 1; ; page++) {
      // 招待に応じていない org は、active だけに絞ると入らない
      const res = await call(
        `/user/memberships/orgs?state=active&per_page=${PAGE_SIZE}&page=${page}`,
        `Bearer ${token}`,
      );
      if (res.status === 401) throw invalidToken();
      if (!res.ok) throw new Error(`所属の確認が ${res.status} を返した`);
      const memberships = Memberships.parse(await res.json());
      for (const { role, organization } of memberships) {
        if (MEMBER_ROLES.includes(role)) {
          orgs.push({ id: organization.id, name: organization.login });
        }
      }
      if (memberships.length < PAGE_SIZE) return orgs;
    }
  }

  function isAllowed(name: string): boolean {
    return (
      allowedOrgs === "all" || allowedOrgs.some((org) => isSameOrg(org, name))
    );
  }

  async function verify(token: string): Promise<Verified> {
    const info = await checkToken(token);
    // read:org が許可されていないトークンで GitHub に所属を問い合わせると、返るエラーが、許可の不足のためか、設定の間違いのためかを見分けられないので、問い合わせない。read:org が足りないことは、app.ts が、接続してきたクライアントに返す
    const orgs = info.scopes.includes(READ_ORG) ? await listOrgs(token) : [];
    const extra = {
      githubUserId: info.user.id,
      orgs: orgs.filter(({ name }) => isAllowed(name)),
    };
    return {
      clientId,
      scopes: info.scopes,
      expiresAt: Math.floor(Date.parse(info.expires_at) / 1000),
      extra,
    };
  }

  return {
    async verifyAccessToken(token) {
      const time = now();
      for (const [key, { until }] of remembered) {
        if (until <= time) remembered.delete(key);
      }
      const key = createHash("sha256").update(token).digest("hex");
      const known = remembered.get(key);
      if (known) return { ...known.verified, token };

      try {
        const verified = await verify(token);
        // 使える org が無い結果は覚えない。org に入れた人が、すぐ使えるようにするため
        if (verified.extra.orgs.length > 0) {
          remembered.set(key, { verified, until: time + REMEMBER_MS });
        }
        return { ...verified, token };
      } catch (error) {
        if (!(error instanceof OAuthError)) {
          log(`GitHub でログインを確かめられない: ${error}`);
        }
        throw error;
      }
    },
  };
}

function invalidToken(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, "Invalid access token");
}
