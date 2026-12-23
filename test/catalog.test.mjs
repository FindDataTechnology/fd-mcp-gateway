import test from "node:test";
import assert from "node:assert/strict";
import { freshPool } from "./helpers.mjs";
import {
  ValidationError,
  validateServer,
  upsertServer,
  listServers,
  getServer,
  patchServer,
  deleteServer,
  upsertSkill,
  getSkill,
  listSkills,
  deleteSkill,
} from "../src/catalog.mjs";

test("catalog：server 校验（非法拒绝）", () => {
  assert.throws(() => validateServer({ name: "a__b", transport: "http", url: "http://x/mcp" }), ValidationError);
  assert.throws(() => validateServer({ name: "A", transport: "http", url: "http://x/mcp" }), ValidationError);
  assert.throws(() => validateServer({ name: "x", transport: "stdio" }), ValidationError);
  assert.throws(() => validateServer({ name: "x", transport: "grpc" }), ValidationError);
  assert.throws(() => validateServer({ name: "x", transport: "http", url: "ftp://x" }), ValidationError);
  const s = validateServer({ name: "demo", transport: "http", url: "https://example.com/mcp" });
  assert.equal(s.enabled, true);
  assert.deepEqual(s.headers, {});
  assert.deepEqual(s.tags, []);
});

test("catalog：server CRUD 走真 PG", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());

  const created = await upsertServer(pool, {
    name: "demo",
    description: "样例",
    transport: "http",
    url: "http://127.0.0.1:9000/mcp",
    headers: { authorization: "Bearer x" },
  });
  assert.equal(created.name, "demo");
  assert.equal(created.headers.authorization, "Bearer x");

  const list = await listServers(pool);
  assert.equal(list.length, 1);
  assert.equal(list[0].url, "http://127.0.0.1:9000/mcp");

  const patched = await patchServer(pool, "demo", { description: "改了", enabled: false });
  assert.equal(patched.description, "改了");
  assert.equal(patched.enabled, false);
  assert.equal(patched.url, "http://127.0.0.1:9000/mcp", "未 patch 的字段要保留");

  assert.equal(await deleteServer(pool, "demo"), true);
  assert.equal(await getServer(pool, "demo"), null);
  assert.equal(await deleteServer(pool, "demo"), false);
});

test("catalog：stdio server 的 args/env 存取", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const s = await upsertServer(pool, {
    name: "local-echo",
    transport: "stdio",
    command: "node",
    args: ["server.mjs", "--flag"],
    env: { FOO: "bar" },
  });
  assert.deepEqual(s.args, ["server.mjs", "--flag"]);
  assert.deepEqual(s.env, { FOO: "bar" });
  const got = await getServer(pool, "local-echo");
  assert.equal(got.command, "node");
});

test("catalog：skill 内容逐字符存取", async (t) => {
  const pool = await freshPool();
  t.after(() => pool.end());
  const content = "# 标题\n正文\n  - 保留空格\n";
  const s = await upsertSkill(pool, { name: "demo-skill", content, description: "说明" });
  assert.equal(s.content, content);
  const got = await getSkill(pool, "demo-skill");
  assert.equal(got.content, content);
  assert.equal((await listSkills(pool)).length, 1);
  assert.equal(await deleteSkill(pool, "demo-skill"), true);
  assert.equal(await getSkill(pool, "demo-skill"), null);
});

test("catalog：skill 校验", async () => {
  await assert.rejects(() => upsertSkill({}, {}), ValidationError);
});