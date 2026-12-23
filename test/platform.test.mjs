import test from "node:test";
import assert from "node:assert/strict";
import { freshPool, startStubMcp } from "./helpers.mjs";
import {
  ValidationError,
  contractDigest,
  validateContract,
  upsertContract,
  getContract,
  getContractVersion,
  listContractVersions,
  listContracts,
  deleteContract,
  pinContract,
  listContractPins,
  unpinContract,
  validateBundle,
  upsertBundle,
  getBundle,
  listBundles,
  patchBundle,
  deleteBundle,
  bundleAllows,
  upsertServer,
} from "../src/catalog.mjs";
import { Gateway } from "../src/gateway.mjs";
import { createGatewayServer } from "../src/server.mjs";

// ── contracts：catalog ─────────────────────────────────────────────────────

test("contracts：校验（非法名 / 空 body / 坏 kind）", () => {
  assert.throws(() => validateContract({ name: "Bad Upper", body: "x" }), ValidationError);
  assert.throws(() => validateContract({ name: "ds/atoms", body: "x" }), ValidationError);
  assert.throws(() => validateContract({ name: "ok", body: "" }), ValidationError);
  assert.throws(() => validateContract({ name: "ok", body: "x", kind: "Bad Kind" }), ValidationError);
  const c = validateContract({ name: "ds.atoms", body: "x" });
  assert.equal(c.kind, "doc");
  assert.deepEqual(c.tags, []);
});

test("contracts：digest 与版本演进（同 body 不升版，改 body 升一版，旧版可取回）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());

  const a = await upsertContract(pool, { name: "ds.atoms", kind: "component", description: "ds 原子件契约", body: "v1 body" });
  assert.equal(a.changed, true);
  assert.equal(a.contract.version, "1");
  assert.equal(a.contract.digest, contractDigest("v1 body"));
  assert.equal(a.contract.body, "v1 body");

  // 同 body 再 POST → 不升版
  const b = await upsertContract(pool, { name: "ds.atoms", kind: "component", description: "改了描述", body: "v1 body" });
  assert.equal(b.changed, false);
  assert.equal(b.contract.version, "1");
  assert.equal(b.contract.description, "改了描述");

  // 改 body → 升到 2
  const c = await upsertContract(pool, { name: "ds.atoms", kind: "component", body: "v2 body" });
  assert.equal(c.changed, true);
  assert.equal(c.contract.version, "2");
  assert.notEqual(c.contract.digest, a.contract.digest);

  const versions = await listContractVersions(pool, "ds.atoms");
  assert.deepEqual(versions.map((v) => v.version), ["2", "1"]);
  assert.equal((await getContractVersion(pool, "ds.atoms", "1")).body, "v1 body");
  assert.equal((await getContract(pool, "ds.atoms")).body, "v2 body");

  const list = await listContracts(pool);
  assert.equal(list.length, 1);
  assert.equal(list[0].body, undefined, "列表不带正文");

  // 删除会级联清掉 versions
  assert.equal(await deleteContract(pool, "ds.atoms"), true);
  assert.equal(await getContract(pool, "ds.atoms"), null);
  assert.deepEqual(await listContractVersions(pool, "ds.atoms"), []);
});

test("contracts：pin 消费方（默认 head / 指定版本 / behind / 解 pin）", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  await upsertContract(pool, { name: "api.content", body: "v1" });
  const p1 = await pinContract(pool, "api.content", "fd-wire");
  assert.equal(p1.version, "1");
  assert.equal(p1.behind, false);

  await upsertContract(pool, { name: "api.content", body: "v2" });
  const pins = await listContractPins(pool, "api.content");
  assert.equal(pins.length, 1);
  assert.equal(pins[0].consumer, "fd-wire");
  assert.equal(pins[0].version, "1");
  assert.equal(pins[0].behind, true);

  const p2 = await pinContract(pool, "api.content", "fd-wire", "2");
  assert.equal(p2.version, "2");
  assert.equal(p2.behind, false);

  await assert.rejects(() => pinContract(pool, "api.content", "fd-wire", "9"), ValidationError);
  assert.equal(await pinContract(pool, "nope", "x"), null);

  assert.equal(await unpinContract(pool, "api.content", "fd-wire"), true);
  assert.deepEqual(await listContractPins(pool, "api.content"), []);
});

// ── bundles：catalog ───────────────────────────────────────────────────────

test("bundles：校验 + CRUD + bundleAllows", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());

  assert.throws(() => validateBundle({ name: "core", servers: [] }), ValidationError);
  assert.throws(() => validateBundle({ name: "core", servers: ["Bad Name"] }), ValidationError);
  assert.throws(() => validateBundle({ name: "core", servers: ["a"], tools: { a: "echo" } }), ValidationError);
  assert.throws(() => validateBundle({ name: "a__b", servers: ["a"] }), ValidationError);

  const b = await upsertBundle(pool, { name: "core", description: "核心", servers: ["a", "b"], tools: { a: ["echo"] } });
  assert.deepEqual(b.servers, ["a", "b"]);
  assert.deepEqual(b.tools, { a: ["echo"] });
  assert.equal((await listBundles(pool)).length, 1);

  const p = await patchBundle(pool, "core", { description: "改过" });
  assert.equal(p.description, "改过");
  assert.deepEqual(p.servers, ["a", "b"]);
  assert.deepEqual(p.tools, { a: ["echo"] });

  assert.equal(await deleteBundle(pool, "core"), true);
  assert.equal(await getBundle(pool, "core"), null);

  assert.equal(bundleAllows({ servers: ["a"], tools: null }, "a", "anything"), true);
  assert.equal(bundleAllows({ servers: ["a"], tools: {} }, "a", "anything"), true);
  assert.equal(bundleAllows({ servers: ["a"], tools: { a: ["echo"] } }, "a", "echo"), true);
  assert.equal(bundleAllows({ servers: ["a"], tools: { a: ["echo"] } }, "a", "other"), false);
  assert.equal(bundleAllows({ servers: ["a"], tools: { a: ["echo"] } }, "b", "echo"), false);
  assert.equal(bundleAllows({ servers: ["a", "b"], tools: { a: ["echo"] } }, "b", "ping"), true);
});

// ── gateway：bundle 端点 ───────────────────────────────────────────────────

test("gateway：bundle 聚合 + 白名单拒绝 + 缺失 server 带 _errors", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const alpha = await startStubMcp({ tools: [{ name: "echo", description: "回声" }] });
  t.after(() => alpha.close());
  const beta = await startStubMcp({ tools: [{ name: "ping", description: "ping" }] });
  t.after(() => beta.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: alpha.url });
  await upsertServer(pool, { name: "beta", transport: "http", url: beta.url });

  await upsertBundle(pool, { name: "core", servers: ["alpha", "beta"], tools: { alpha: ["echo"] } });
  await upsertBundle(pool, { name: "narrow", servers: ["alpha"], tools: { alpha: ["nope"] } });
  await upsertBundle(pool, { name: "ghosty", servers: ["ghost"] });

  const gw = new Gateway(pool);
  t.after(() => gw.closeAll());

  const init = await gw.handleRpc({ id: 1, method: "initialize", params: {} }, { bundleName: "core" });
  assert.equal(init.result.serverInfo.name, "fd-mcp-gateway:bundle:core");

  const list = await gw.handleRpc({ id: 2, method: "tools/list" }, { bundleName: "core" });
  assert.deepEqual(list.result.tools.map((x) => x.name).sort(), ["alpha__echo", "beta__ping"]);

  const okCall = await gw.handleRpc(
    { id: 3, method: "tools/call", params: { name: "alpha__echo", arguments: { text: "hi" } } },
    { bundleName: "core" },
  );
  assert.equal(okCall.result.content[0].text, "echo:hi");
  const okCall2 = await gw.handleRpc(
    { id: 31, method: "tools/call", params: { name: "beta__ping", arguments: { text: "x" } } },
    { bundleName: "core" },
  );
  assert.equal(okCall2.result.content[0].text, "echo:x");

  // 白名单外的工具：列表里没有，调用被拒
  const narrowList = await gw.handleRpc({ id: 4, method: "tools/list" }, { bundleName: "narrow" });
  assert.deepEqual(narrowList.result.tools, []);
  const denied = await gw.handleRpc({ id: 5, method: "tools/call", params: { name: "alpha__echo", arguments: {} } }, { bundleName: "narrow" });
  assert.equal(denied.error.code, -32602);
  assert.match(denied.error.message, /bundle narrow/);

  // 不在 bundle 里的 server
  const notIn = await gw.handleRpc({ id: 6, method: "tools/call", params: { name: "beta__ping", arguments: {} } }, { bundleName: "narrow" });
  assert.equal(notIn.error.code, -32602);

  // 未知 bundle
  const unknown = await gw.handleRpc({ id: 7, method: "tools/list" }, { bundleName: "nope" });
  assert.equal(unknown.error.code, -32602);
  assert.match(unknown.error.message, /未知 bundle/);

  // 引用不存在的 server → _errors 带出，不整体 500
  const ghost = await gw.handleRpc({ id: 8, method: "tools/list" }, { bundleName: "ghosty" });
  assert.deepEqual(ghost.result.tools, []);
  assert.equal(ghost.result._errors[0].server, "ghost");
});

// ── HTTP：contracts / bundles / /mcp/bundle/<name> ─────────────────────────

test("HTTP：contracts（版本/pin/consumer 解析）+ bundles + /mcp/bundle/<name>", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: stub.url });
  const server = createGatewayServer({ pool, token: "" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(r)));

  const post = (p, body) =>
    fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  // 建契约
  const c1 = await post("/api/contracts", { name: "ds.atoms", kind: "component", body: "v1" });
  assert.equal(c1.status, 201);
  assert.equal((await c1.json()).contract.version, "1");
  // 同 body → 200 changed:false
  const c1b = await post("/api/contracts", { name: "ds.atoms", body: "v1" });
  assert.equal(c1b.status, 200);
  assert.equal((await c1b.json()).changed, false);
  // pin 到 v1（空 body → head）
  const pin = await fetch(`${base}/api/contracts/ds.atoms/pins/fd-wire`, { method: "PUT" });
  assert.equal(pin.status, 200);
  assert.equal((await pin.json()).pin.version, "1");
  // 升级到 v2
  const c2 = await post("/api/contracts", { name: "ds.atoms", body: "v2" });
  assert.equal(c2.status, 201);
  assert.equal((await c2.json()).contract.version, "2");
  // consumer 解析 → 仍然 v1（pin 住的）
  const resolved = await (await fetch(`${base}/api/contracts/ds.atoms?consumer=fd-wire`)).json();
  assert.equal(resolved.pinned, true);
  assert.equal(resolved.contract.version, "1");
  assert.equal(resolved.contract.body, "v1");
  // 不带 consumer → head v2；带 version=1 → v1
  assert.equal((await (await fetch(`${base}/api/contracts/ds.atoms`)).json()).contract.version, "2");
  assert.equal((await (await fetch(`${base}/api/contracts/ds.atoms?version=1`)).json()).contract.body, "v1");
  // versions / pins
  assert.equal((await (await fetch(`${base}/api/contracts/ds.atoms/versions`)).json()).versions.length, 2);
  const pins = await (await fetch(`${base}/api/contracts/ds.atoms/pins`)).json();
  assert.equal(pins.pins[0].behind, true);
  // unpin
  assert.equal((await fetch(`${base}/api/contracts/ds.atoms/pins/fd-wire`, { method: "DELETE" })).status, 200);
  // 非法 → 400
  assert.equal((await post("/api/contracts", { name: "Bad Name", body: "x" })).status, 400);

  // bundle
  const b = await post("/api/bundles", { name: "nb", servers: ["alpha"] });
  assert.equal(b.status, 201);
  assert.equal((await (await fetch(`${base}/api/bundles`)).json()).total, 1);
  assert.equal((await (await fetch(`${base}/api/bundles/nb`)).json()).bundle.name, "nb");

  const mcpPost = (p, body) =>
    fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const init = await (await mcpPost("/mcp/bundle/nb", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).json();
  assert.equal(init.result.serverInfo.name, "fd-mcp-gateway:bundle:nb");
  const tl = await (await mcpPost("/mcp/bundle/nb", { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.equal(tl.result.tools[0].name, "alpha__echo");
  const tc = await (
    await mcpPost("/mcp/bundle/nb", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "alpha__echo", arguments: { text: "hi" } } })
  ).json();
  assert.equal(tc.result.content[0].text, "echo:hi");

  // /health 计数
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.contracts, 1);
  assert.equal(h.bundles, 1);

  // 删除
  assert.equal((await fetch(`${base}/api/bundles/nb`, { method: "DELETE" })).status, 200);
  assert.equal((await fetch(`${base}/api/bundles/nb`)).status, 404);
  assert.equal((await fetch(`${base}/api/contracts/ds.atoms`, { method: "DELETE" })).status, 200);
  assert.equal((await fetch(`${base}/api/contracts/ds.atoms`)).status, 404);
});