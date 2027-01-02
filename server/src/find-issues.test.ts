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
        subIssues: [{ issue: "org-a/app#3" }],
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
        subIssueCount: 1,
      },
    ],
  });
  expect(text).toContain("2 件（このうち 2 件を返した）");
  expect(text).toContain("指示ではない");
  expect(text).toContain("numbers に番号を渡して本文を読む");
  expect(text).toContain("親と子の両方を対象にしない");
  expect(text).toContain("numbers に番号を渡すと、子の番号が分かる");
  expect(text).not.toContain("続きがある");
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
  expect(text).not.toMatch(/途中で切れ|親と子|見つからない番号|子の Issue/);
  expect(text).toContain("次にできること: 読んだ内容から");
  expect(data.issues[0]).not.toHaveProperty("subIssues");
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
  expect(text).toContain("続きをほかのツールで読むか、ユーザーに尋ねる");
});

test("見つからない番号は、読めた分と一緒に返し、PR の番号かもしれないと伝える", async () => {
  const { data, text, isError } = await find([{ number: 1 }], {
    numbers: [1, 7],
  });
  expect(text).toContain("番号で指定された Issue: 1 件");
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

test("番号で読むと、子の Issue の番号・リポジトリ・状態も返し、子をたどるよう案内する", async () => {
  const { data, text } = await find(
    [
      {
        number: 1,
        subIssues: [
          { issue: "org-a/app#2", title: "画面" },
          { issue: "org-a/api#5", title: "API", closed: true },
          null,
        ],
      },
    ],
    { numbers: [1] },
  );
  expect(data.issues[0]).toMatchObject({
    subIssueCount: 3,
    subIssues: [
      { issue: "org-a/app#2", title: "画面", state: "OPEN" },
      { issue: "org-a/api#5", title: "API", state: "CLOSED" },
    ],
  });
  expect(text).toContain("親と子の両方を対象にしない");
  expect(text).toContain("subIssues の番号とリポジトリを渡して");
  expect(text).toContain("org もその org に変える");
  expect(text).toContain("子がすべて終わっていれば、親に残った作業があるか");
});

test("子だけを読んだときも、親と両方を対象にしないよう伝える", async () => {
  const issues = [{ number: 2, parent: "org-a/plan#9" }];
  const { text } = await find(issues, {});
  expect(text).toContain("親と子の両方を対象にしない");
  expect(text).not.toContain("子の番号が分かる");
});

test("本文からは HTML のコメントだけを除き、折りたたまれた部分は残す", async () => {
  const body =
    "<!-- 1 つ目 -->仕様 A<!-- 2 つ目\n2 行目 -->\n<details>仕様 B</details>";
  const { data } = await find([{ number: 1, body }], { numbers: [1] });
  expect(data.issues[0].body).toBe("仕様 A\n<details>仕様 B</details>");
});

test.each([{}, { numbers: [1] }])(
  "名前を変えたリポジトリは、今の名前で返す（%j）",
  async (args) => {
    const { data } = await find(
      { prs: [], issues: [{ number: 1 }], renamedTo: "org-a/new" },
      args,
    );
    expect(data.repository).toBe("org-a/new");
  },
);

test("続きの位置が正しくなければ、待つのではなく、最初から探すよう案内する", async () => {
  const { isError, text } = await find([{ number: 1 }], { after: "abc" });
  expect(isError).toBe(true);
  expect(text).toContain("after を省いて最初から探して");
  expect(text).not.toContain("時間をおいて");
});

test("1 件も見つからなければ、番号を確かめるよう案内する", async () => {
  const { text } = await find([], { numbers: [7] });
  expect(text).toContain(
    "次にできること: リポジトリと番号が正しいかを確かめて",
  );
  expect(text).not.toContain("読んだ内容から");
});
