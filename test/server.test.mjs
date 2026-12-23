import test from "node:test";
import assert from "node:assert/strict";
import { freshPool, startStubMcp } from "./helpers.mjs";
import { createGatewayServer } from "../src/server.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

const jsonPost = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("server：/api 目录 + /mcp 端点全链路", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  const server = createGatewayServer({ pool, token: "" });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  // health
  const h = await fetch(`${base}/health`);
  assert.equal(h.status, 200);
  assert.equal((await h.json()).ok, true);

  // 写 server → 201
  const created = await jsonPost(`${base}/api/servers`, { name: "alpha", transport: "http", url: stub.url });
  assert.equal(created.status, 201);

  // 非法 server → 400 且不落库
  const bad = await jsonPost(`${base}/api/servers`, { name: "a__b", transport: "http", url: stub.url });
  assert.equal(bad.status, 400);
  const list = await (await fetch(`${base}/api/servers`)).json();
  assert.equal(list.total, 1);
  assert.equal(list.servers[0].name, "alpha");

  // MCP：initialize
  const init = await jsonPost(`${base}/mcp`, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  assert.equal(init.status, 200);
  const initBody = await init.json();
  assert.equal(initBody.result.serverInfo.name, "fd-mcp-gateway");

  // 通知 → 202 空 body
  const note = await jsonPost(`${base}/mcp`, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);

  // tools/list 聚合
  const tl = await (await jsonPost(`${base}/mcp`, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.equal(tl.result.tools[0].name, "alpha__echo");

  // tools/call
  const tc = await (
    await jsonPost(`${base}/mcp`, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "alpha__echo", arguments: { text: "hi" } },
    })
  ).json();
  assert.equal(tc.result.content[0].text, "echo:hi");

  // 单 server 直通端点
  const tl2 = await (await jsonPost(`${base}/mcp/alpha`, { jsonrpc: "2.0", id: 4, method: "tools/list" })).json();
  assert.equal(tl2.result.tools[0].name, "echo");

  // 审计
  const calls = await (await fetch(`${base}/api/calls?limit=5`)).json();
  assert.equal(calls.total, 1);
  assert.equal(calls.calls[0].server, "alpha");

  // skills
  const sk = await jsonPost(`${base}/api/skills`, { name: "demo-skill", content: "# 标题\n正文" });
  assert.equal(sk.status, 201);
  const skGot = await (await fetch(`${base}/api/skills/demo-skill`)).json();
  assert.equal(skGot.skill.content, "# 标题\n正文");

  // PATCH server：改描述
  const patched = await fetch(`${base}/api/servers/alpha`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ description: "改过" }),
  });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).server.description, "改过");

  // DELETE server
  const del = await fetch(`${base}/api/servers/alpha`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal((await (await fetch(`${base}/api/servers`)).json()).total, 0);
});

test("server：FD_GATEWAY_TOKEN 生效（/health 除外）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const server = createGatewayServer({ pool, token: "t" });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  assert.equal((await fetch(`${base}/api/servers`)).status, 401);
  assert.equal((await jsonPost(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await fetch(`${base}/api/servers`, { headers: { authorization: "Bearer t" } })).status, 200);
  assert.equal((await jsonPost(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer t" })).status, 200);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});