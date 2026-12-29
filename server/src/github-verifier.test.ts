import { OAuthError, OAuthErrorCode } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, test } from "vitest";
import {
  createGitHubVerifier,
  type GitHubVerifierOptions,
} from "./github-verifier.js";

const NOW = Date.parse("2026-12-27T00:00:00Z");
const EXPIRES_AT = "2026-12-27T08:00:00Z";
const CHECK_URL = "https://api.github.com/applications/client-1/token";
const ORGS_URL =
  "https://api.github.com/user/memberships/orgs?state=active&per_page=100&page=";

/** GitHub の代わり。届いた要求を記録し、決めた応答を返す */
let requests: Request[];
let checkResponse: () => Response;
let orgsResponse: (page: number) => Response;
let logs: string[];
let now: number;

function memberships(...orgs: [id: number, login: string, role?: string][]) {
  return Response.json(
    orgs.map(([id, login, role = "member"]) => ({
      role,
      organization: { id, login },
    })),
  );
}

function tokenInfo(overrides: object = {}) {
  return {
    app: { client_id: "client-1" },
    user: { id: 42 },
    scopes: ["read:org"],
    expires_at: EXPIRES_AT,
    ...overrides,
  };
}

beforeEach(() => {
  requests = [];
  logs = [];
  now = NOW;
  checkResponse = () => Response.json(tokenInfo());
  orgsResponse = () => memberships([1, "My-Org"], [2, "other-org"]);
});

function createVerifier(
  allowedOrgs: GitHubVerifierOptions["allowedOrgs"] = ["my-org"],
) {
  return createGitHubVerifier({
    clientId: "client-1",
    clientSecret: "secret-1",
    allowedOrgs,
    now: () => now,
    log: (line) => logs.push(line),
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return request.url === CHECK_URL
        ? checkResponse()
        : orgsResponse(Number(new URL(request.url).searchParams.get("page")));
    },
  });
}

describe("通すとき", () => {
  test("このアプリ向けのトークンなら、GitHub の ID・期限と、所属する org のうち許可したものを返す", async () => {
    const auth = await createVerifier().verifyAccessToken("token-1");

    expect(auth).toEqual({
      token: "token-1",
      clientId: "client-1",
      scopes: ["read:org"],
      expiresAt: Date.parse(EXPIRES_AT) / 1000,
      extra: { githubUserId: 42, orgs: [{ id: 1, name: "My-Org" }] },
    });
  });

  test("トークンの確認にはアプリの認証情報を、所属の確認には本人のトークンを使う", async () => {
    await createVerifier().verifyAccessToken("token-1");

    const [check, orgs] = requests;
    expect(requests).toHaveLength(2);
    expect(check?.method).toBe("POST");
    expect(check?.url).toBe(CHECK_URL);
    expect(check?.headers.get("authorization")).toBe(
      `Basic ${btoa("client-1:secret-1")}`,
    );
    expect(await check?.json()).toEqual({ access_token: "token-1" });
    expect(orgs?.method).toBe("GET");
    expect(orgs?.url).toBe(`${ORGS_URL}1`);
    expect(orgs?.headers.get("authorization")).toBe("Bearer token-1");
  });

  test("すべての org を許可すると、所属する org をすべて返す", async () => {
    const auth = await createVerifier("all").verifyAccessToken("token-1");

    expect(auth.extra?.orgs).toEqual([
      { id: 1, name: "My-Org" },
      { id: 2, name: "other-org" },
    ]);
  });

  test("管理者とメンバーの org だけを返し、請求だけを扱う人や知らない役割の org は返さない", async () => {
    orgsResponse = () =>
      memberships(
        [1, "org-a", "admin"],
        [2, "org-b", "member"],
        [3, "org-c", "billing_manager"],
        [4, "org-d", "new_role"],
      );

    const auth = await createVerifier("all").verifyAccessToken("token-1");

    expect(auth.extra?.orgs).toEqual([
      { id: 1, name: "org-a" },
      { id: 2, name: "org-b" },
    ]);
  });

  test("所属する org が 100 個を超えても、最後まで読む", async () => {
    const hundred = Array.from({ length: 100 }, (_, i) => [i, `org-${i}`]);
    orgsResponse = (page) =>
      page === 1
        ? memberships(...(hundred as [number, string][]))
        : memberships([999, "my-org"]);

    const auth = await createVerifier().verifyAccessToken("token-1");

    expect(auth.extra?.orgs).toEqual([{ id: 999, name: "my-org" }]);
    expect(requests).toHaveLength(3);
  });
});

describe("使える org が無いとき", () => {
  test.each([
    ["どの org にも入っていない", () => memberships()],
    [
      "許可していない org にだけ入っている",
      () => memberships([2, "other-org"]),
    ],
  ])("%s なら、org を空で返す", async (_name, response) => {
    orgsResponse = response;

    const auth = await createVerifier().verifyAccessToken("token-1");

    expect(auth.extra?.orgs).toEqual([]);
  });

  test("所属を読む許可（read:org）の無いトークンでは、所属を聞かずに空で返す", async () => {
    checkResponse = () => Response.json(tokenInfo({ scopes: [] }));

    const auth = await createVerifier().verifyAccessToken("token-1");

    expect(auth).toMatchObject({ scopes: [], extra: { orgs: [] } });
    expect(requests).toHaveLength(1);
  });
});

describe("トークンが使えないとき", () => {
  test("失効か、別のアプリか、でたらめなトークン（404）なら invalid_token にし、所属は確かめない", async () => {
    checkResponse = () => new Response(null, { status: 404 });

    const error = await createVerifier()
      .verifyAccessToken("token-1")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OAuthError);
    expect(error).toHaveProperty("code", OAuthErrorCode.InvalidToken);
    expect(requests).toHaveLength(1);
  });

  test("応答のアプリが違えば invalid_token にし、所属は確かめない", async () => {
    checkResponse = () =>
      Response.json(tokenInfo({ app: { client_id: "other" } }));

    await expect(
      createVerifier().verifyAccessToken("token-1"),
    ).rejects.toHaveProperty("code", OAuthErrorCode.InvalidToken);
    expect(requests).toHaveLength(1);
  });

  test("確認の直後に失効していたら（所属の確認が 401）、invalid_token にする", async () => {
    orgsResponse = () => new Response(null, { status: 401 });

    await expect(
      createVerifier().verifyAccessToken("token-1"),
    ).rejects.toHaveProperty("code", OAuthErrorCode.InvalidToken);
  });
});

describe("確かめられないとき", () => {
  test.each([
    [
      "アプリの認証情報が違う",
      () => {
        checkResponse = () => new Response(null, { status: 401 });
      },
      "401",
    ],
    [
      "呼びすぎで拒まれた",
      () => {
        checkResponse = () => new Response(null, { status: 422 });
      },
      "422",
    ],
    [
      "GitHub が止まっている",
      () => {
        checkResponse = () => new Response(null, { status: 503 });
      },
      "503",
    ],
    [
      "所属を読む権限が無い",
      () => {
        orgsResponse = () => new Response(null, { status: 403 });
      },
      "403",
    ],
    [
      "GitHub につながらない",
      () => {
        checkResponse = () => {
          throw new TypeError("fetch failed");
        };
      },
      "fetch failed",
    ],
    [
      "トークンに期限が無い",
      () => {
        checkResponse = () => Response.json(tokenInfo({ expires_at: null }));
      },
      "expires_at",
    ],
    [
      "期限が日時として読めない",
      () => {
        checkResponse = () =>
          Response.json(tokenInfo({ expires_at: "いつか" }));
      },
      "expires_at",
    ],
  ])(
    "%s なら、トークンのせいにせずエラーにし、理由をログに残す",
    async (_name, arrange, reason) => {
      arrange();

      const error = await createVerifier()
        .verifyAccessToken("token-1")
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(OAuthError);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(reason);
      expect(logs[0]).not.toContain("token-1");
      expect(logs[0]).not.toContain("secret-1");
    },
  );
});

test("GitHub が応答しなければ、待つのをやめてエラーにする", async () => {
  const verifier = createGitHubVerifier({
    clientId: "client-1",
    clientSecret: "secret-1",
    allowedOrgs: "all",
    timeoutMs: 10,
    log: (line) => logs.push(line),
    fetch: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        );
      }),
  });

  await expect(verifier.verifyAccessToken("token-1")).rejects.toHaveProperty(
    "name",
    "TimeoutError",
  );
  expect(logs).toHaveLength(1);
});

describe("結果を覚える", () => {
  const FIVE_MINUTES = 5 * 60 * 1000;

  test("5 分までは GitHub に聞き直さず、5 分たったら聞き直す", async () => {
    const verifier = createVerifier();
    const first = await verifier.verifyAccessToken("token-1");

    now = NOW + FIVE_MINUTES - 1;
    expect(await verifier.verifyAccessToken("token-1")).toEqual(first);
    expect(requests).toHaveLength(2);

    now = NOW + FIVE_MINUTES;
    orgsResponse = () => memberships();
    const later = await verifier.verifyAccessToken("token-1");
    expect(later.extra?.orgs).toEqual([]);
    expect(requests).toHaveLength(4);
  });

  test("別のトークンの結果は使わない", async () => {
    const verifier = createVerifier();
    await verifier.verifyAccessToken("token-1");
    checkResponse = () => new Response(null, { status: 404 });

    await expect(verifier.verifyAccessToken("token-2")).rejects.toHaveProperty(
      "code",
      OAuthErrorCode.InvalidToken,
    );
  });

  test("使える org が無かった結果は覚えず、org に入ればすぐ使える", async () => {
    const verifier = createVerifier();
    orgsResponse = () => memberships();
    await verifier.verifyAccessToken("token-1");
    orgsResponse = () => memberships([1, "my-org"]);

    const auth = await verifier.verifyAccessToken("token-1");

    expect(auth.extra?.orgs).toEqual([{ id: 1, name: "my-org" }]);
  });
});
