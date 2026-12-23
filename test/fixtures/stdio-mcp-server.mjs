#!/usr/bin/env node
// 桩 stdio MCP server：换行分隔 JSON 走 stdin/stdout。工具：add(a,b)。
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub-stdio", version: "0.0.1" } } });
    } else if (msg.method === "notifications/initialized") {
      // 通知不回包
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "add", description: "加法", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } }] } });
    } else if (msg.method === "tools/call") {
      const { a = 0, b = 0 } = msg.params?.arguments ?? {};
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(a + b) }] } });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `no such method ${msg.method}` } });
    }
  }
});
function send(o) {
  process.stdout.write(JSON.stringify(o) + "\n");
}
