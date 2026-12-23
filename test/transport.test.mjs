import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startStubMcp } from "./helpers.mjs";
import { HttpTransport } from "../src/transport-http.mjs";
import { StdioTransport } from "../src/transport-stdio.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STDIO_FIXTURE = path.join(HERE, "fixtures", "stdio-mcp-server.mjs");

test("HttpTransport：JSON 响应 + 会话 id + 只 initialize 一次", async (t) => {
  const stub = await startStubMcp({ requireSession: true });
  t.after(() => stub.close());
  const tr = new HttpTransport({ name: "stub", url: stub.url });
  const list = await tr.request("tools/list");
  assert.equal(list.tools[0].name, "echo");
  const call = await tr.request("tools/call", { name: "echo", arguments: { text: "hi" } });
  assert.equal(call.content[0].text, "echo:hi");
  assert.equal(stub.initializedCount, 1);
});

test("HttpTransport：SSE 响应也读得出", async (t) => {
  const stub = await startStubMcp({ sse: true });
  t.after(() => stub.close());
  const tr = new HttpTransport({ name: "stub-sse", url: stub.url });
  const list = await tr.request("tools/list");
  assert.equal(list.tools[0].name, "echo");
});

test("StdioTransport：spawn 子进程，换行分隔 JSON 往返", async (t) => {
  const tr = new StdioTransport(
    { name: "stdio-stub", command: process.execPath, args: [STDIO_FIXTURE], env: {} },
    { timeoutMs: 5000, idleMs: 0 },
  );
  t.after(() => tr.close());
  const list = await tr.request("tools/list");
  assert.equal(list.tools[0].name, "add");
  const call = await tr.request("tools/call", { name: "add", arguments: { a: 2, b: 3 } });
  assert.equal(call.content[0].text, "5");
});

test("StdioTransport：空闲到期回收子进程", async (t) => {
  const tr = new StdioTransport(
    { name: "stdio-idle", command: process.execPath, args: [STDIO_FIXTURE], env: {} },
    { timeoutMs: 5000, idleMs: 60 },
  );
  t.after(() => tr.close());
  await tr.request("tools/list");
  assert.ok(tr.child, "调用期间应有子进程");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(tr.child, null, "空闲到期后子进程应被回收");
});