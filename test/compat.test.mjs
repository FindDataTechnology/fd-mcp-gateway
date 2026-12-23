// ── 旧 registry 兼容面（src/compat.mjs + server.mjs 的 legacy 路由） ──────────
// 每个断言都对着旧 registry 的真实响应形状（2026-12-24 抓包，见 docs/registry-legacy-compat.md）。

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { freshPool, startStubMcp } from "./helpers.mjs";
import { createGatewayServer } from "../src/server.mjs";
import { grantJwks, patchKeyHash } from "../src/compat.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

const jsonPost = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("compat：/healthz + /api/jwks（同 GRANT_MASTER_SEED 派生）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const server = createGatewayServer({ pool, token: "", logto: null });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  const hz = await fetch(`${base}/healthz`);
  assert.equal(hz.status, 200);
  assert.deepEqual(await hz.json(), { status: "ok" });

  process.env.FD_GATEWAY_GRANT_MASTER_SEED = Buffer.alloc(32, 7).toString("base64");
  t.after(() => delete process.env.FD_GATEWAY_GRANT_MASTER_SEED);

  const none = await fetch(`${base}/api/jwks`);
  assert.equal(none.status, 400);
  assert.match((await none.json()).detail, /at least one \?aud=/);

  const jw = await (await fetch(`${base}/api/jwks?aud=erp-vertical-api`)).json();
  assert.equal(jw.keys.length, 1);
  assert.equal(jw.keys[0].kid, "erp-vertical-api:1");
  assert.equal(jw.keys[0].kty, "OKP");
  assert.equal(jw.keys[0].crv, "Ed25519");
  assert.equal(jw.keys[0].x, grantJwks(process.env.FD_GATEWAY_GRANT_MASTER_SEED, ["erp-vertical-api"]).keys[0].x);

  // 旧 registry 的 /.well-known/grant-jwks.json 是同一 handler
  const wk = await (await fetch(`${base}/.well-known/grant-jwks.json?aud=erp-vertical-api`)).json();
  assert.equal(wk.keys[0].kid, "erp-vertical-api:1");
});

test("compat：servers/skills/virtual-servers 旧行形状", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const server = createGatewayServer({ pool, token: "", logto: null });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  await jsonPost(`${base}/api/servers`, { name: "alpha", transport: "http", url: "http://127.0.0.1:1/mcp", description: "A" });
  await jsonPost(`${base}/api/servers`, { name: "beta", transport: "http", url: "http://127.0.0.1:1/mcp", enabled: false });
  await jsonPost(`${base}/api/skills`, { name: "mission-protocol", description: "d", content: "# 规程\n正文" });

  // /api/servers：旧形状（path / is_enabled / display_name）叠新字段 total
  const list = await (await fetch(`${base}/api/servers`)).json();
  assert.equal(list.total_count, 2);
  assert.equal(list.has_next, false);
  assert.equal(list.servers.length, 2);
  const alpha = list.servers.find((s) => s.name === "alpha");
  assert.equal(alpha.path, "/alpha");
  assert.equal(alpha.display_name, "alpha");
  assert.equal(alpha.is_enabled, true);
  assert.equal(list.servers.find((s) => s.name === "beta").is_enabled, false);

  // 分页
  const page = await (await fetch(`${base}/api/servers?limit=1&offset=1`)).json();
  assert.equal(page.servers.length, 1);
  assert.equal(page.limit, 1);
  assert.equal(page.offset, 1);
  assert.equal(page.has_next, false);

  // /api/skills：旧行要 path=/skills/<name> + 分页字段
  const sk = await (await fetch(`${base}/api/skills?limit=10`)).json();
  assert.equal(sk.total_count, 1);
  assert.equal(sk.has_next, false);
  assert.equal(sk.skills[0].path, "/skills/mission-protocol");
  assert.equal(sk.skills[0].is_enabled, true);

  // /api/skills/<name>/content：旧形状 {content, source, path}（旧栈这块一直 502，这里直接给正文）
  const content = await (await fetch(`${base}/api/skills/mission-protocol/content`)).json();
  assert.deepEqual(content, { content: "# 规程\n正文", source: "inline", path: "/skills/mission-protocol" });

  // /api/virtual-servers：list + detail（tool_mappings 原样）
  const vsDoc = {
    path: "/virtual/wire-customer",
    server_name: "Wire Customer",
    description: "wire face",
    is_enabled: true,
    tool_mappings: [
      { tool_name: "t1", alias: "a1", backend_server_path: "/wire-ops-mcp" },
      { tool_name: "t2", alias: "a2", backend_server_path: "/wire-ops-mcp" },
      { tool_name: "t3", alias: "a3", backend_server_path: "/fd-info" },
    ],
  };
  await pool.query("insert into mcp_gateway.legacy_virtual_servers (path, doc) values ($1, $2::jsonb)", [vsDoc.path, JSON.stringify(vsDoc)]);
  const vsList = await (await fetch(`${base}/api/virtual-servers`)).json();
  assert.equal(vsList.total_count, 1);
  assert.equal(vsList.virtual_servers[0].path, "/virtual/wire-customer");
  assert.equal(vsList.virtual_servers[0].tool_count, 3);
  assert.equal(vsList.virtual_servers[0].backend_count, 2);
  assert.deepEqual(vsList.virtual_servers[0].backend_paths.sort(), ["/fd-info", "/wire-ops-mcp"]);
  assert.equal(vsList.virtual_servers[0].tool_mappings, undefined);

  const vsOne = await (await fetch(`${base}/api/virtual-servers/virtual/wire-customer`)).json();
  assert.equal(vsOne.path, "/virtual/wire-customer");
  assert.equal(vsOne.tool_mappings.length, 3);
  assert.equal((await fetch(`${base}/api/virtual-servers/virtual/nope`)).status, 404);
});

test("compat：/api/agents CRUD（register / list 分页 / get / PUT / health）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const server = createGatewayServer({ pool, token: "", logto: null });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  // register
  const a1 = await jsonPost(`${base}/api/agents/register`, {
    name: "ChatLaw(北大)",
    path: "/chatlaw",
    description: "d1",
    url: "http://127.0.0.1:1",
    is_enabled: true,
    metadata: { paused: false, packId: "p1" },
    tags: ["legal"],
  });
  assert.equal(a1.status, 200);
  assert.equal((await a1.json()).path, "/chatlaw");

  // 带斜杠的 pack path
  const a2 = await jsonPost(`${base}/api/agents/register`, { name: "intro-guide", path: "/packs/abc/intro-guide", supported_protocol: "a2a" });
  assert.equal(a2.status, 200);

  // list：旧信封
  const list = await (await fetch(`${base}/api/agents?limit=1&offset=0`)).json();
  assert.equal(list.total_count, 2);
  assert.equal(list.limit, 1);
  assert.equal(list.offset, 0);
  assert.equal(list.has_next, true);
  assert.equal(list.agents.length, 1);

  const all = await (await fetch(`${base}/api/agents?limit=500`)).json();
  assert.equal(all.agents.length, 2);
  const chatlaw = all.agents.find((x) => x.path === "/chatlaw");
  assert.equal(chatlaw.metadata.packId, "p1");

  // get one（含带斜杠的 path）
  assert.equal((await (await fetch(`${base}/api/agents/chatlaw`)).json()).name, "ChatLaw(北大)");
  assert.equal((await (await fetch(`${base}/api/agents/packs/abc/intro-guide`)).json()).supported_protocol, "a2a");
  assert.equal((await fetch(`${base}/api/agents/nope`)).status, 404);

  // PUT：改 metadata.paused（wanxing-facade 的暂停/恢复动作）—— 不存在则 404
  const put = await fetch(`${base}/api/agents/chatlaw`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...chatlaw, metadata: { ...chatlaw.metadata, paused: true } }),
  });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).metadata.paused, true);
  assert.equal((await (await fetch(`${base}/api/agents/chatlaw`)).json()).metadata.paused, true);
  const putMissing = await fetch(`${base}/api/agents/nope`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(putMissing.status, 404);

  // POST /api/agents/<path>/health
  const health = await jsonPost(`${base}/api/agents/chatlaw/health`, {});
  assert.equal(health.status, 200);
  assert.ok((await health.json()).last_health_check);
});

test("compat：wgk- patch key 鉴权（active 放行，revoked 401）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const server = createGatewayServer({ pool, token: "static-secret", logto: null });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  const live = "wgk-live-test-token-0001";
  const dead = "wgk-revoked-test-token-0002";
  await pool.query(
    `insert into mcp_gateway.patch_keys (key_hash, name, username, groups, status) values ($1,'live','wanxing-agent-runner',$2,'active')`,
    [patchKeyHash(live), ["mcp-registry-admin"]],
  );
  await pool.query(`insert into mcp_gateway.patch_keys (key_hash, name, username, groups, status) values ($1,'dead','x','{}','revoked')`, [patchKeyHash(dead)]);

  // 无凭据 → 401
  assert.equal((await fetch(`${base}/api/agents`)).status, 401);
  // active patch key → 200
  const ok = await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${live}` } });
  assert.equal(ok.status, 200);
  // 静态 token 仍可用
  assert.equal((await fetch(`${base}/api/agents`, { headers: { authorization: "Bearer static-secret" } })).status, 200);
  // revoked → 401
  assert.equal((await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${dead}` } })).status, 401);
  // 伪造 wgk → 401
  assert.equal((await fetch(`${base}/api/agents`, { headers: { authorization: "Bearer wgk-forged" } })).status, 401);

  // 写面：patch key 有 write 权限（facade 的 PUT /api/agents/<path> 靠它）
  const reg = await fetch(`${base}/api/agents/register`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${live}` },
    body: JSON.stringify({ path: "/x", name: "x" }),
  });
  assert.equal(reg.status, 200);

  // sha256 哈希本身对得上（防回归：别改成别的摘要）
  assert.equal(patchKeyHash(live), createHash("sha256").update(live).digest("hex"));
});

test("compat：旧裸前缀 MCP 路径 /<server>/mcp 与 /virtual/<name>/mcp", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  const server = createGatewayServer({ pool, token: "", logto: null });
  const base = await listen(server);
  t.after(() => new Promise((r) => server.close(r)));

  await jsonPost(`${base}/api/servers`, { name: "fd-info", transport: "http", url: stub.url });
  await jsonPost(`${base}/api/bundles`, { name: "lex-legal", servers: ["fd-info"], tools: { "fd-info": ["echo"] } });

  // /fd-info/mcp（旧 registry 派生给消费方的 endpoint 形状）
  const init = await jsonPost(`${base}/fd-info/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(init.status, 200);
  assert.match((await init.json()).result.serverInfo.name, /fd-mcp-gateway:fd-info/);

  const tl = await (await jsonPost(`${base}/fd-info/mcp`, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.equal(tl.result.tools[0].name, "echo");

  // /virtual/lex-legal/mcp（旧 face 端点的形状）
  const vinit = await jsonPost(`${base}/virtual/lex-legal/mcp`, { jsonrpc: "2.0", id: 3, method: "initialize", params: {} });
  assert.equal(vinit.status, 200);
  assert.match((await vinit.json()).result.serverInfo.name, /fd-mcp-gateway:bundle:lex-legal/);

  const vtl = await (await jsonPost(`${base}/virtual/lex-legal/mcp`, { jsonrpc: "2.0", id: 4, method: "tools/list" })).json();
  assert.equal(vtl.result.tools[0].name, "fd-info__echo");

  // 不存在的 server：旧 registry 也是 JSON-RPC 错误，不崩
  const missing = await jsonPost(`${base}/nope/mcp`, { jsonrpc: "2.0", id: 5, method: "tools/list" });
  assert.equal(missing.status, 200);
  assert.ok((await missing.json()).error);
});