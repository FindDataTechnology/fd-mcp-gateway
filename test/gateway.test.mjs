import test from "node:test";
import assert from "node:assert/strict";
import { freshPool, startStubMcp } from "./helpers.mjs";
import { Gateway, splitToolName } from "../src/gateway.mjs";
import { upsertServer, listCalls } from "../src/catalog.mjs";

test("splitToolName：按第一个 __ 切，唯一可逆", () => {
  assert.deepEqual(splitToolName("alpha__echo"), { server: "alpha", tool: "echo" });
  assert.deepEqual(splitToolName("a-b__x_y"), { server: "a-b", tool: "x_y" });
  assert.equal(splitToolName("noSeparator"), null);
  assert.equal(splitToolName("__leading"), null);
  assert.equal(splitToolName("trailing__"), null);
});

test("Gateway：initialize / 聚合 tools/list / tools/call 路由 / 审计", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: stub.url });

  const gw = new Gateway(pool);
  t.after(() => gw.closeAll());

  const init = await gw.handleRpc({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "fd-mcp-gateway");
  assert.ok(init.result.capabilities.tools);

  const list = await gw.handleRpc({ id: 2, method: "tools/list" });
  assert.equal(list.result.tools.length, 1);
  assert.equal(list.result.tools[0].name, "alpha__echo");
  assert.ok(list.result.tools[0].inputSchema, "inputSchema 应来自后端");

  const call = await gw.handleRpc({
    id: 3,
    method: "tools/call",
    params: { name: "alpha__echo", arguments: { text: "hi" } },
  });
  assert.equal(call.result.content[0].text, "echo:hi");
  assert.deepEqual(stub.calls[0], { name: "echo", arguments: { text: "hi" } });

  // 审计：一行，工具名去掉命名空间前缀
  const calls = await listCalls(pool, 10);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].server, "alpha");
  assert.equal(calls[0].tool, "echo");
  assert.equal(calls[0].ok, true);
  assert.ok(calls[0].durationMs >= 0);

  // 未知 server 前缀
  const bad = await gw.handleRpc({ id: 4, method: "tools/call", params: { name: "nope__x" } });
  assert.equal(bad.error.code, -32602);
  assert.match(bad.error.message, /nope/);

  // 通知不回包
  assert.equal(await gw.handleRpc({ method: "notifications/initialized" }), null);
});

test("Gateway：单 server 直通端点不加前缀", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: stub.url });
  const gw = new Gateway(pool);
  t.after(() => gw.closeAll());

  const list = await gw.handleRpc({ id: 1, method: "tools/list" }, { serverName: "alpha" });
  assert.equal(list.result.tools[0].name, "echo");
  const call = await gw.handleRpc({ id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "z" } } }, { serverName: "alpha" });
  assert.equal(call.result.content[0].text, "echo:z");
});

test("Gateway：单个后端挂了不拖垮聚合表（_errors 带出）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: stub.url });
  await upsertServer(pool, { name: "dead", transport: "http", url: "http://127.0.0.1:1/mcp" });

  const gw = new Gateway(pool, { timeoutMs: 2000 });
  t.after(() => gw.closeAll());

  const list = await gw.handleRpc({ id: 1, method: "tools/list" });
  assert.equal(list.result.tools.length, 1);
  assert.equal(list.result.tools[0].name, "alpha__echo");
  assert.equal(list.result._errors.length, 1);
  assert.equal(list.result._errors[0].server, "dead");
});

test("Gateway：stdio 后端被聚合与调用", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const fixture = new URL("./fixtures/stdio-mcp-server.mjs", import.meta.url).pathname;
  await upsertServer(pool, {
    name: "local",
    transport: "stdio",
    command: process.execPath,
    args: [fixture],
  });
  const gw = new Gateway(pool);
  t.after(() => gw.closeAll());

  const list = await gw.handleRpc({ id: 1, method: "tools/list" });
  assert.equal(list.result.tools[0].name, "local__add");
  const call = await gw.handleRpc({ id: 2, method: "tools/call", params: { name: "local__add", arguments: { a: 4, b: 5 } } });
  assert.equal(call.result.content[0].text, "9");
});