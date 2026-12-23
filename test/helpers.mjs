// 测试辅助：测试库、桩 MCP 后端（HTTP JSON / SSE / 需会话）、桩 stdio 服务。

import http from "node:http";
import { openStore } from "../src/db.mjs";

export const TEST_PG_URL = process.env.FD_GATEWAY_TEST_PG_URL || "postgresql://localhost:5432/fd_mcp_gateway_test";

export async function freshPool() {
  const pool = await openStore(TEST_PG_URL);
  await pool.query(
    "truncate mcp_gateway.servers, mcp_gateway.skills, mcp_gateway.calls, mcp_gateway.contracts, mcp_gateway.contract_versions, mcp_gateway.contract_pins, mcp_gateway.bundles, mcp_gateway.agents, mcp_gateway.legacy_virtual_servers, mcp_gateway.patch_keys restart identity cascade",
  );
  return pool;
}

/**
 * 桩 MCP 后端。
 * @param {{ sse?: boolean, requireSession?: boolean, tools?: Array<{name:string,description?:string}> }} opts
 */
export async function startStubMcp({ sse = false, requireSession = false, tools = [{ name: "echo", description: "回声" }] } = {}) {
  const sessions = new Set();
  let initializedCount = 0;
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (msg.method === "initialize") {
        initializedCount++;
        const sid = `sess-${initializedCount}`;
        sessions.add(sid);
        const result = {
          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "stub-mcp", version: "0.0.1" },
        };
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (requireSession && !sessions.has(String(req.headers["mcp-session-id"] ?? ""))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "missing or unknown session" }));
        return;
      }
      if (msg.method === "tools/list") {
        const result = { tools: tools.map((t) => ({ ...t, inputSchema: { type: "object", properties: {} } })) };
        respond(res, msg.id, result);
        return;
      }
      if (msg.method === "tools/call") {
        calls.push({ name: msg.params?.name, arguments: msg.params?.arguments });
        const text = `echo:${msg.params?.arguments?.text ?? ""}`;
        respond(res, msg.id, { content: [{ type: "text", text }] });
        return;
      }
      respondErr(res, msg.id, -32601, `no such method ${msg.method}`);
    });
  });

  function respond(res, id, result) {
    const payload = { jsonrpc: "2.0", id, result };
    if (sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    }
  }
  function respondErr(res, id, code, message) {
    const payload = { jsonrpc: "2.0", id, error: { code, message } };
    if (sse) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(payload)}\n\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    }
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    get initializedCount() {
      return initializedCount;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}