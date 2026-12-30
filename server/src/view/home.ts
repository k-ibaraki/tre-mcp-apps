/** ホームの画面。claude.ai の中の枠で動き、App を通して会話やサーバーとやりとりする */
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import packageJson from "../../package.json" with { type: "json" };
import { HomeState } from "../home-state.js";

function element(tag: string, ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  e.append(...children);
  return e;
}

function applyContext({ theme, styles }: McpUiHostContext): void {
  if (theme) applyDocumentTheme(theme);
  if (styles?.variables) applyHostStyleVariables(styles.variables);
  if (styles?.css?.fonts) applyHostFonts(styles.css.fonts);
}

/** 結果のうち、文の部分だけをつなげる */
const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/** root に画面を描き、claude.ai とつなぐ。transport は、省くと claude.ai の枠とつなぐ */
export async function runHome(
  root: HTMLElement,
  transport?: Parameters<App["connect"]>[0],
): Promise<void> {
  const app = new App({ name: "tre-home", version: packageJson.version });

  const view = element("div");
  // 読み上げは、もとからある要素の文が変わったときに働くので、描き直しても残す
  const status = element("p");
  status.role = "status";
  root.replaceChildren(view, status);

  /** 画面を 1 つの文だけにする。読み上げでも伝わるように、知らせの欄に書く */
  function showText(text: string): void {
    view.replaceChildren();
    status.textContent = text;
  }

  /** 結果を描く。読めたら true を返す */
  function show(result: CallToolResult): boolean {
    status.textContent = "";
    if (result.isError) {
      showText(textOf(result));
      return false;
    }
    const state = HomeState.safeParse(result.structuredContent);
    if (!state.success) {
      showText("結果を読めませんでした。");
    } else if ("org" in state.data) {
      view.replaceChildren(...home(state.data.org));
    } else {
      view.replaceChildren(
        element("p", "どの org で使うかを、会話で伝えてください。"),
        element("ul", ...state.data.orgs.map((org) => element("li", org))),
      );
    }
    return state.success;
  }

  function home(org: string): HTMLElement[] {
    /** 押すと work を行う。終わるまでは、どのボタンも押せない。失敗したら failure を出す */
    function button(label: string, failure: string, work: () => Promise<void>) {
      const b = document.createElement("button");
      b.textContent = label;
      b.addEventListener("click", async () => {
        for (const each of buttons) each.disabled = true;
        status.textContent = "";
        try {
          await work();
        } catch {
          status.textContent = failure;
        }
        for (const each of buttons) each.disabled = false;
        // 押せなくしたり描き直したりすると、キーボードの位置が失われる。画面の外にいるときは奪わない
        if (document.hasFocus()) {
          [...view.querySelectorAll("button")]
            .find((each) => each.textContent === label)
            ?.focus();
        }
      });
      return b;
    }

    const buttons = [
      button("実績を集める", "会話に送れませんでした。", async () => {
        const { isError } = await app.sendMessage({
          role: "user",
          content: [
            { type: "text", text: `${org} の GitHub の実績を集めてください。` },
          ],
        });
        if (isError) throw new Error("会話への送信を断られた");
        status.textContent = "会話に送りました。";
      }),
      button(
        "最新の状態に更新",
        "更新できませんでした。もう一度お試しください。",
        async () => {
          const result = await app.callServerTool({
            name: "open_home",
            arguments: { org },
          });
          if (!show(result)) return;
          const time = new Date().toLocaleTimeString("ja-JP", {
            hour: "2-digit",
            minute: "2-digit",
          });
          status.textContent = `更新しました（${time}）`;
        },
      ),
      // 仮のボタン。確かめたら、trial.ts と一緒に消す（U6）
      ...[
        { label: "（試し）画面専用のツール", name: "trial_app_only" },
        { label: "（試し）途中で確認", name: "trial_confirm" },
      ].map(({ label, name }) =>
        button(label, "", async () => {
          status.textContent = "返事を待っています（最長 10 分）…";
          status.textContent = await app
            // ユーザーが確認に答えるのを待つので、既定の 60 秒より長くする
            .callServerTool({ name, arguments: {} }, { timeout: 10 * 60_000 })
            .then(
              (result) =>
                (result.isError ? "エラー: " : "") +
                (textOf(result) || JSON.stringify(result)),
              (error) => `呼べませんでした: ${error}`,
            );
        }),
      ),
    ];
    const actions = element("div", ...buttons);
    actions.className = "actions";
    return [
      element("h1", org),
      element("p", "実績がまだありません。まず、実績を集めましょう。"),
      actions,
    ];
  }

  showText("読み込んでいます…");
  app.ontoolresult = show;
  app.ontoolcancelled = () => showText("中断されました。");
  app.onhostcontextchanged = applyContext;
  try {
    await app.connect(transport);
  } catch (error) {
    showText(
      "画面を開けませんでした。もう一度、会話でホームを開くよう頼んでください。",
    );
    throw error;
  }
  applyContext({ ...app.getHostContext() });
}
