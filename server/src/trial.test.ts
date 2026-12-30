/** 仮のツールのテスト。U6 を確かめたら、trial.ts と一緒に消す */
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { mcpRequest } from "../test/mcp-request.js";
import { createMcpServer } from "./mcp.js";

const handler = createMcpHandler(() =>
  createMcpServer({ githubUserId: 1, orgs: [{ id: 1, name: "org-a" }] }, ""),
);

async function send(request: Request) {
  const body = await (await handler.fetch(request)).text();
  return JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body).result;
}

/** 古い版で呼ぶ。version に null を渡すと、版を伝えない相手になる */
function legacy(
  method: string,
  params: object,
  version: string | null = "2025-11-25",
) {
  const request = mcpRequest(
    "https://tre.example.com/mcp",
    undefined,
    method,
    params,
  );
  if (version === null) request.headers.delete("mcp-protocol-version");
  else request.headers.set("mcp-protocol-version", version);
  return send(request);
}

/** 新しい版（2026-07-28）で呼ぶ。答えは inputResponses に入れて、もう一度呼ぶ */
function modern(name: string, capabilities: object, params: object = {}) {
  const request = mcpRequest(
    "https://tre.example.com/mcp",
    undefined,
    "tools/call",
    {
      name,
      arguments: {},
      ...params,
      _meta: {
        [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
        [CLIENT_INFO_META_KEY]: { name: "test", version: "0" },
        [CLIENT_CAPABILITIES_META_KEY]: capabilities,
      },
    },
  );
  request.headers.set("mcp-protocol-version", "2026-07-28");
  request.headers.set("mcp-method", "tools/call");
  request.headers.set("mcp-name", name);
  return send(request);
}

const ELICITATION = { elicitation: { form: {} } };

describe("画面専用の仮のツール", () => {
  test("画面からだけ呼べる印が付いている", async () => {
    const { tools } = await legacy("tools/list", {});
    expect(tools).toContainEqual(
      expect.objectContaining({
        name: "trial_app_only",
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ["app"] } },
      }),
    );
  });

  test.each([
    ["2025-11-25", "版: 2025-11-25"],
    [null, "版: 不明"],
  ])(
    "古い版（%s）では、確認への対応は分からないと伝える",
    async (version, expected) => {
      const res = await legacy(
        "tools/call",
        { name: "trial_app_only", arguments: {} },
        version,
      );
      expect(res.content[0].text).toContain(expected);
      expect(res.content[0].text).toContain("確認への対応: 分からない");
    },
  );

  test.each([
    ["文で聞く形", ELICITATION, "あり"],
    ["形の指定なし", { elicitation: {} }, "あり"],
    ["URL を開く形だけ", { elicitation: { url: {} } }, "無し"],
    ["対応なし", {}, "無し"],
  ])(
    "新しい版では、相手の対応（%s）を伝える",
    async (_, capabilities, expected) => {
      const res = await modern("trial_app_only", capabilities);
      expect(res.content[0].text).toContain("版: 2026-07-28");
      expect(res.content[0].text).toContain(`確認への対応: ${expected}`);
    },
  );
});

describe("途中で確認する仮のツール", () => {
  test("消す操作だと示し、エージェントからも画面からも呼べる", async () => {
    const { tools } = await legacy("tools/list", {});
    const tool = tools.find(
      (t: { name: string }) => t.name === "trial_confirm",
    );
    expect(tool.annotations).toEqual({ destructiveHint: true });
    expect(tool._meta).toBeUndefined();
  });

  test("確認に対応していない相手には、出せないことを伝える", async () => {
    const old = await legacy("tools/call", {
      name: "trial_confirm",
      arguments: {},
    });
    expect(old.content[0].text).toMatch(/確認を出せません.*対応: 分からない/);
    const none = await modern("trial_confirm", {});
    expect(none.content[0].text).toMatch(/確認を出せません.*対応: 無し/);
    const urlOnly = await modern("trial_confirm", { elicitation: { url: {} } });
    expect(urlOnly.content[0].text).toContain("確認を出せません");
  });

  test("対応している相手には、確認を求める", async () => {
    const res = await modern("trial_confirm", ELICITATION);
    expect(res.resultType).toBe("input_required");
    expect(res.inputRequests.confirm).toMatchObject({
      method: "elicitation/create",
      params: { message: expect.stringContaining("消してよいですか") },
    });
  });

  test.each([
    ["accept", "消したことにしました"],
    ["decline", "消していません（decline）"],
    ["cancel", "消していません（cancel）"],
  ])("%s と答えたら、「%s」と返す", async (action, expected) => {
    const res = await modern("trial_confirm", ELICITATION, {
      inputResponses: { confirm: { action, content: {} } },
    });
    expect(res.content[0].text).toContain(expected);
    expect(res.content[0].text).toContain("版: 2026-07-28、確認への対応: あり");
  });
});
