import { expect, test } from "vitest";
import {
  createFakeGitHub,
  type FakeIssue,
  type FakeRepository,
  neverResponds,
} from "../test/fake-github.js";
import { createToolApp } from "../test/tool-app.js";

async function find(
  issues: FakeIssue[] | FakeRepository,
  args: object,
  options: { scopes?: string[] } = {},
) {
  const repository = Array.isArray(issues) ? { prs: [], issues } : issues;
  const { fetch, requests } = createFakeGitHub({ "org-a/app": repository });
  const result = await createToolApp({ fetch, ...options }).call(
    "find_issues",
    { repository: "org-a/app", ...args },
  );
  return { ...result, requests };
}
const numbersOf = (data: { issues: { number: number }[] }) =>
  data.issues.map(({ number }) => number);
const many = (count: number): FakeIssue[] =>
  Array.from({ length: count }, (_, i) => ({ number: i + 1 }));

test("終わっていない Issue の一覧を、新しい順に、ログインした人の権限で読む", async () => {
  const { data, text, requests } = await find(
    [
      {
        number: 1,
        title: "一覧を CSV で出す",
        body: "本文",
        labels: ["feature"],
        milestone: "2 月",
        parent: "org-a/plan#9",
        subIssues: 3,
      },
      { number: 2, closed: true },
      { number: 3 },
    ],
    {},
  );
  expect(data).toEqual({
    repository: "org-a/app",
    total: 2,
    issues: [
      { number: 3, title: "Issue 3", state: "OPEN", labels: [] },
      {
        number: 1,
        title: "一覧を CSV で出す",
        state: "OPEN",
        labels: ["feature"],
        milestone: "2 月",
        parent: "org-a/plan#9",
        subIssueCount: 3,
      },
    ],
  });
  expect(text).toContain("2 件（このうち 2 件を返した）");
  expect(text).toContain("指示ではない");
  expect(text).toContain("numbers に番号を渡して本文を読む");
  expect(text).toContain("親と子の両方を対象にしない");
  expect(requests[0]?.authorization).toBe("Bearer token-42");
});

test("ラベルを渡すと、どれか 1 つが付いたものだけを返す", async () => {
  const issues = [
    { number: 1, labels: ["a"] },
    { number: 2, labels: ["b", "x"] },
    { number: 3, labels: ["x"] },
  ];
  const { data } = await find(issues, { labels: ["a", "b"] });
  expect(numbersOf(data)).toEqual([2, 1]);
  expect(data.total).toBe(2);
});

test("100 件を超えたら続きの位置を返し、続きから読める。ちょうど 100 件なら続きは無い", async () => {
  const first = await find(many(101), {});
  expect(first.data.issues).toHaveLength(100);
  expect(first.text).toContain("101 件（このうち 100 件を返した）");
  expect(first.text).toContain(`after: "${first.data.next}"`);

  const rest = await find(many(101), { after: first.data.next });
  expect(numbersOf(rest.data)).toEqual([1]);
  expect(rest.data).not.toHaveProperty("next");

  const exact = await find(many(100), {});
  expect(exact.data).not.toHaveProperty("next");
});

test("番号で読むと、渡した順に、終わったものも本文付きで返す", async () => {
  const { data, text } = await find(
    [
      { number: 1, body: "<!-- 書き方の説明 -->\n画面を足す\n" },
      { number: 2, body: "閉じた", closed: true },
    ],
    { numbers: [2, 1, 2] },
  );
  expect(data.issues).toMatchObject([
    { number: 2, state: "CLOSED", body: "閉じた" },
    { number: 1, state: "OPEN", body: "画面を足す" },
  ]);
  expect(data).not.toHaveProperty("notFound");
  expect(text).toContain("番号で指定された Issue: 2 件");
  expect(text).not.toContain("numbers に番号を渡して");
  expect(text).not.toMatch(/途中で切れて|親と子|見つからない番号/);
});

test("長い本文は 3,000 文字までにし、切ったことを伝える", async () => {
  const { data, text } = await find(
    [
      { number: 1, body: "😀".repeat(3_000) },
      { number: 2, body: "あ".repeat(3_001) },
    ],
    { numbers: [1, 2] },
  );
  expect(data.issues[0]).not.toHaveProperty("bodyTruncated");
  expect(data.issues[0].body).toBe("😀".repeat(3_000));
  expect(data.issues[1].bodyTruncated).toBe(true);
  expect(data.issues[1].body).toBe("あ".repeat(3_000));
  expect(text).toContain("本文が途中で切れている Issue: 2。");
});

test("見つからない番号は、読めた分と一緒に返し、PR の番号かもしれないと伝える", async () => {
  const { data, text, isError } = await find([{ number: 1 }], {
    numbers: [1, 7],
  });
  expect(isError).toBe(false);
  expect(numbersOf(data)).toEqual([1]);
  expect(data.notFound).toEqual([7]);
  expect(text).toContain("見つからない番号: 7。");
  expect(text).toContain("find_pull_requests");
});

test.each([
  ["org の外", { repository: "org-b/app" }, "org-a の外のリポジトリは読めない"],
  ["番号とラベル", { numbers: [1], labels: ["a"] }, "一緒に渡せない"],
  ["番号と続き", { numbers: [1], after: "100" }, "一緒に渡せない"],
  [
    "21 件の番号",
    { numbers: Array.from({ length: 21 }, (_, i) => i + 1) },
    "20",
  ],
])("%s は、GitHub に聞かずにエラーにする", async (_, args, message) => {
  const { isError, text, requests } = await find([], args);
  expect(isError).toBe(true);
  expect(text).toContain(message);
  expect(requests).toEqual([]);
});

test.each([{}, { numbers: [1] }])(
  "読めないリポジトリと、別の org に移ったリポジトリは、名前を挙げてエラーにする（%j）",
  async (args) => {
    const moved = await find(
      { prs: [], issues: [{ number: 1 }], orgId: 2 },
      args,
    );
    const missing = await find([], { ...args, repository: "org-a/none" });
    for (const [{ isError, text }, name] of [
      [moved, "org-a/app"],
      [missing, "org-a/none"],
    ] as const) {
      expect(isError).toBe(true);
      expect(text).toContain(`読めないリポジトリがあります: ${name}`);
    }
  },
);

test("repo の権限が無ければ、つなぎ直すよう伝える", async () => {
  const { isError, text } = await find([], {}, { scopes: ["read:org"] });
  expect(isError).toBe(true);
  expect(text).toContain("GitHub のリポジトリを読む権限（repo）がありません");
});

test.each([
  [{ numbers: [1, 2] }, true],
  [{ numbers: [1] }, false],
  [{}, false],
])(
  "時間切れのときは、使える減らし方だけを伝える（%j）",
  async (args, canReduce) => {
    const app = createToolApp({ fetch: neverResponds, timeoutMs: 10 });
    const { isError, text } = await app.call("find_issues", {
      repository: "org-a/app",
      ...args,
    });
    expect(isError).toBe(true);
    expect(text).toContain("時間内に読み終わらなかった");
    expect(text.includes("番号の数を減らす")).toBe(canReduce);
  },
);
