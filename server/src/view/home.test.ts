// @vitest-environment happy-dom
import {
  AppBridge,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import {
  type CallToolResult,
  InMemoryTransport,
} from "@modelcontextprotocol/server";
import type { Window as HappyWindow } from "happy-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { runHome } from "./home.js";

let host: AppBridge;
let root: HTMLElement;

beforeEach(() => {
  root = document.createElement("main");
  document.body.replaceChildren(root);
});
/** 動いている処理が、すべて終わるまで待つ */
const settle = () =>
  (window as unknown as HappyWindow).happyDOM.waitUntilComplete();

afterEach(() => {
  vi.restoreAllMocks();
});

/** claude.ai の役の相手とつないで、画面を開く。onOpen は、つながった直後に相手が行うこと */
async function open(
  hostContext: McpUiHostContext = {},
  onOpen: () => void = () => {},
) {
  const [viewSide, hostSide] = InMemoryTransport.createLinkedPair();
  host = new AppBridge(
    null,
    { name: "host", version: "0" },
    { message: {}, serverTools: {} },
    { hostContext },
  );
  onTestFinished(async () => {
    // 画面の大きさの知らせが遅れて出るので、出きってから閉じる
    await settle();
    await host.close();
  });
  host.oninitialized = onOpen;
  await host.connect(hostSide);
  await runHome(root, viewSide);
}

const home = (org: string): CallToolResult => ({
  content: [{ type: "text", text: "Claude 向けの文" }],
  structuredContent: { org },
});

const button = (name: string) => {
  const found = [...root.querySelectorAll("button")].find(
    (b) => b.textContent === name,
  );
  if (!found) throw new Error(`ボタン「${name}」が無い`);
  return found;
};
const text = () => root.textContent;
/** 読み上げの対象になる、知らせの欄の文 */
const status = () => root.querySelector('[role="status"]')?.textContent;

/** 画面を開き、org-a のホームが出るまで待つ */
async function openOrgA() {
  await open();
  await host.sendToolResult(home("org-a"));
  await expect.poll(text).toContain("実績がまだありません");
}

describe("ホームの画面", () => {
  test("結果が届くまでは、読み込み中と出す", async () => {
    await open();
    expect(root.textContent).toBe("読み込んでいます…");
  });

  test("どの org のものかと、実績を集めることの勧めを出す", async () => {
    await open();
    await host.sendToolResult(home("org-a"));

    await expect.poll(text).toContain("org-a");
    expect(root.textContent).toContain("実績がまだありません");
    expect(root.textContent).not.toContain("Claude 向けの文");
    expect(root.textContent).not.toContain("読み込んでいます");
  });

  test("つながった直後に届いた結果も、取りこぼさない", async () => {
    await open({}, () => host.sendToolResult(home("org-a")));
    await expect.poll(text).toContain("実績がまだありません");
  });

  test("つなげなかったら、開けなかったと出し、理由をエラーとして残す", async () => {
    const [viewSide, hostSide] = InMemoryTransport.createLinkedPair();
    const opening = runHome(root, viewSide);
    await hostSide.close();

    await expect(opening).rejects.toThrow();
    expect(root.textContent).toContain("画面を開けませんでした");
  });

  test("org の名前を、HTML として解釈しない", async () => {
    await open();
    await host.sendToolResult(home("<img src=x>"));

    await expect.poll(text).toContain("<img src=x>");
    expect(root.querySelector("img")).toBeNull();
  });

  test("使える org が複数あれば、一覧を出し、会話で伝えてもらう", async () => {
    await open();
    await host.sendToolResult({
      content: [],
      structuredContent: { orgs: ["org-a", "org-b"] },
    });

    await expect
      .poll(text)
      .toContain("どの org で使うかを、会話で伝えてください");
    expect([...root.querySelectorAll("li")].map((e) => e.textContent)).toEqual([
      "org-a",
      "org-b",
    ]);
    expect(root.querySelector("button")).toBeNull();
  });

  test("ツールがエラーを返したら、その文を出す", async () => {
    await open();
    await host.sendToolResult({
      isError: true,
      content: [
        { type: "text", text: "org-x は使えません" },
        { type: "image", data: "", mimeType: "image/png" },
      ],
    });

    await expect.poll(text).toMatch(/^org-x は使えません$/);
  });

  test("知らない形の結果なら、読めなかったと出す", async () => {
    await open();
    await host.sendToolResult({ content: [], structuredContent: { a: 1 } });

    await expect.poll(text).toContain("結果を読めませんでした");
  });

  test("途中で止められたら、そう出す", async () => {
    await open();
    await host.sendToolCancelled({ reason: "user" });

    await expect.poll(text).toContain("中断されました");
  });
});

describe("実績を集めるボタン", () => {
  test("開いている org の実績を集めるよう、会話に送る", async () => {
    await openOrgA();
    const sent: unknown[] = [];
    host.onmessage = async (params) => {
      sent.push(params);
      return {};
    };
    button("実績を集める").click();

    await expect.poll(text).toContain("会話に送りました");
    expect(sent).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "org-a の GitHub の実績を集めてください。" },
        ],
      },
    ]);
  });

  test.each([
    ["断られた", async () => ({ isError: true })],
    [
      "失敗した",
      async () => {
        throw new Error("x");
      },
    ],
  ])("%sら、送れなかったと出し、もう一度押せる", async (_, onmessage) => {
    await openOrgA();
    host.onmessage = onmessage;
    button("実績を集める").click();

    await expect.poll(text).toContain("会話に送れませんでした");
    expect(button("実績を集める").disabled).toBe(false);
  });
});

describe("最新の状態に更新ボタン", () => {
  test("押し直したら、返事を待つ間、前の知らせを消しておく", async () => {
    await openOrgA();
    let fail = true;
    host.oncalltool = async () => {
      if (fail) throw new Error("x");
      return new Promise<CallToolResult>(() => {});
    };
    button("最新の状態に更新").click();
    await expect.poll(status).toContain("更新できませんでした");

    fail = false;
    button("最新の状態に更新").click();
    expect(status()).toBe("");
  });

  test("サーバーのツールを直接呼び、届いた結果に描き直す。待つ間はボタンを押せない", async () => {
    await openOrgA();
    const called: unknown[] = [];
    let reply: (result: CallToolResult) => void = () => {};
    host.oncalltool = (params) => {
      called.push(params);
      return new Promise((resolve) => {
        reply = resolve;
      });
    };
    button("最新の状態に更新").click();

    await vi.waitFor(() => expect(called).toHaveLength(1));
    expect(called).toMatchObject([
      { name: "open_home", arguments: { org: "org-a" } },
    ]);
    expect(button("最新の状態に更新").disabled).toBe(true);
    expect(button("実績を集める").disabled).toBe(true);

    reply(home("org-renamed"));
    await expect.poll(text).toContain("org-renamed");
    expect(root.textContent).toMatch(/更新しました（\d\d:\d\d）/);
    expect(button("最新の状態に更新").disabled).toBe(false);
  });

  test("描き直しても、知らせの欄を残し、押したボタンにキーボードの位置を戻す", async () => {
    await openOrgA();
    host.oncalltool = async () => home("org-renamed");
    const status = root.querySelector('[role="status"]');
    button("最新の状態に更新").focus();
    button("最新の状態に更新").click();

    await expect.poll(text).toContain("org-renamed");
    expect(status?.textContent).toContain("更新しました");
    expect(root.querySelector('[role="status"]')).toBe(status);
    await expect
      .poll(() => document.activeElement)
      .toBe(button("最新の状態に更新"));
  });

  test("ユーザーが画面の外にいるときは、キーボードの位置を奪わない", async () => {
    await openOrgA();
    host.oncalltool = async () => home("org-renamed");
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    button("最新の状態に更新").click();

    await expect.poll(text).toContain("org-renamed");
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  test("呼べなかったら、いまの画面を残して知らせ、もう一度押せる", async () => {
    await openOrgA();
    host.oncalltool = async () => {
      throw new Error("x");
    };
    button("最新の状態に更新").click();

    await expect.poll(text).toContain("更新できませんでした");
    expect(root.textContent).toContain("org-a");
    expect(button("最新の状態に更新").disabled).toBe(false);
  });

  test("ツールがエラーを返したら、その文を出し、読み上げにも伝える", async () => {
    await openOrgA();
    host.oncalltool = async () => ({
      isError: true,
      content: [{ type: "text", text: "org-a は使えません" }],
    });
    button("最新の状態に更新").click();

    await expect.poll(text).toMatch(/^org-a は使えません$/);
    expect(status()).toBe("org-a は使えません");
  });

  test("結果を読めなかったら、更新したとは出さない", async () => {
    await openOrgA();
    host.oncalltool = async () => ({
      content: [],
      structuredContent: { a: 1 },
    });
    button("最新の状態に更新").click();

    await expect.poll(text).toContain("結果を読めませんでした");
    await settle();
    expect(root.textContent).toMatch(/^結果を読めませんでした。$/);
  });
});

// U6 を確かめたら消す
describe("仮のボタン", () => {
  test.each([
    ["（試し）画面専用のツール", "trial_app_only"],
    ["（試し）途中で確認", "trial_confirm"],
  ])("「%s」は %s を直接呼び、届いた文を知らせる", async (label, name) => {
    await openOrgA();
    const called: unknown[] = [];
    host.oncalltool = async (params) => {
      called.push(params.name);
      return { content: [{ type: "text", text: "届いた文" }] };
    };
    button(label).click();

    await expect.poll(status).toBe("届いた文");
    expect(called).toEqual([name]);
    expect(root.textContent).toContain("org-a");
  });

  test.each<[string, CallToolResult, string]>([
    [
      "エラー",
      { isError: true, content: [{ type: "text", text: "断った理由" }] },
      "エラー: 断った理由",
    ],
    ["文の無い", { content: [] }, '{"content":[]}'],
  ])("%s結果も、見分けられるように出す", async (_, result, expected) => {
    await openOrgA();
    host.oncalltool = async () => result;
    button("（試し）途中で確認").click();

    await expect.poll(status).toBe(expected);
  });

  test("ユーザーが確認に答えるまで、5 分かかっても待つ", async () => {
    await openOrgA();
    let answer = (_: CallToolResult) => {};
    host.oncalltool = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    button("（試し）途中で確認").click();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(status()).toBe("返事を待っています（最長 10 分）…");
    vi.useRealTimers();
    answer({ content: [{ type: "text", text: "答えた" }] });

    await expect.poll(status).toBe("答えた");
  });

  test("呼べなかったら、原因を調べられるように理由を出す", async () => {
    await openOrgA();
    host.oncalltool = async () => {
      throw new Error("調べたい理由");
    };
    button("（試し）途中で確認").click();

    await expect.poll(status).toContain("調べたい理由");
  });
});

describe("見た目", () => {
  test("claude.ai の明暗・色・文字に合わせ、途中で変わっても付いていく", async () => {
    await open({
      theme: "dark",
      styles: {
        variables: { "--color-text-primary": "#eee" } as never,
        css: { fonts: "@font-face{font-family:Test}" },
      },
    });
    const html = document.documentElement;
    expect(html.getAttribute("data-theme")).toBe("dark");
    expect(html.style.getPropertyValue("--color-text-primary")).toBe("#eee");
    expect(document.head.innerHTML).toContain("font-family:Test");

    host.setHostContext({ theme: "light" });
    await vi.waitFor(() =>
      expect(html.getAttribute("data-theme")).toBe("light"),
    );
  });
});
