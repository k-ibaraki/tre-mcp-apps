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

/** 応答の本文から、JSON-RPC の result を取り出す */
export async function mcpResult(res: Response) {
  const data = /^data: (.*)$/m.exec(await res.text())?.[1] ?? "";
  return JSON.parse(data).result;
}
