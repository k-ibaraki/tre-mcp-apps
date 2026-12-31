import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";

/** /mcp に送る要求を作る。token を省くと、ログインしていない要求になる */
export function mcpRequest(
  url: string,
  token: string | undefined,
  method: string,
  params: object = {},
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** 新しい版（2026-07-28）でツールを呼ぶ要求を作る。確認への答えは、params の inputResponses に入れる */
export function modernToolCall(
  url: string,
  token: string,
  params: { name: string; arguments: object; inputResponses?: object },
  capabilities: object,
): Request {
  const request = mcpRequest(url, token, "tools/call", {
    ...params,
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: { name: "test", version: "0" },
      [CLIENT_CAPABILITIES_META_KEY]: capabilities,
    },
  });
  request.headers.set("mcp-protocol-version", "2026-07-28");
  request.headers.set("mcp-method", "tools/call");
  request.headers.set("mcp-name", params.name);
  return request;
}

/** 応答の本文から、JSON-RPC の result を取り出す */
export async function mcpResult(res: Response) {
  const body = await res.text();
  const data = /^data: (.*)$/m.exec(body)?.[1] ?? body;
  return JSON.parse(data).result;
}
