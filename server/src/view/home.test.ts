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
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runHome } from "./home.js";

let host: AppBridge;
let root: HTMLElement;

beforeEach(() => {
  root = document.createElement("main");
  document.body.replaceChildren(root);
});
afterEach(async () => {
  // 画面の大きさの知らせが遅れて出るので、出きってから閉じる
  await (window as unknown as HappyWindow).happyDOM.waitUntilComplete();
  await host.close();
});

/** claude.ai の役の相手とつないで、画面を開く */
async function open(hostContext: McpUiHostContext = {}) {
  const [viewSide, hostSide] = InMemoryTransport.createLinkedPair();
  host = new AppBridge(
    null,
    { name: "host", version: "0" },
    { message: {}, serverTools: {} },
    { hostContext },
  );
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
    await open();
    const sent: unknown[] = [];
    host.onmessage = async (params) => {
      sent.push(params);
      return {};
    };
    await host.sendToolResult(home("org-a"));
    await expect.poll(text).toContain("org-a");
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
    await open();
    host.onmessage = onmessage;
    await host.sendToolResult(home("org-a"));
    await expect.poll(text).toContain("org-a");
    button("実績を集める").click();

    await expect.poll(text).toContain("会話に送れませんでした");
    expect(button("実績を集める").disabled).toBe(false);
  });
});

describe("最新の状態に更新ボタン", () => {
  test("サーバーのツールを直接呼び、届いた結果に描き直す。待つ間はボタンを押せない", async () => {
    await open();
    const called: unknown[] = [];
    let reply: (result: CallToolResult) => void = () => {};
    host.oncalltool = (params) => {
      called.push(params);
      return new Promise((resolve) => {
        reply = resolve;
      });
    };
    await host.sendToolResult(home("org-a"));
    await expect.poll(text).toContain("org-a");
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

  test("呼べなかったら、いまの画面を残して知らせ、もう一度押せる", async () => {
    await open();
    host.oncalltool = async () => {
      throw new Error("x");
    };
    await host.sendToolResult(home("org-a"));
    await expect.poll(text).toContain("org-a");
    button("最新の状態に更新").click();

    await expect.poll(text).toContain("更新できませんでした");
    expect(root.textContent).toContain("org-a");
    expect(button("最新の状態に更新").disabled).toBe(false);
  });

  test("ツールがエラーを返したら、その文を出す", async () => {
    await open();
    host.oncalltool = async () => ({
      isError: true,
      content: [{ type: "text", text: "org-a は使えません" }],
    });
    await host.sendToolResult(home("org-a"));
    await expect.poll(text).toContain("実績がまだありません");
    button("最新の状態に更新").click();

    await expect.poll(text).toMatch(/^org-a は使えません$/);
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
