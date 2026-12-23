#!/usr/bin/env node
// ── 从旧 mcp-registry 快照迁目录数据到 fd-mcp-gateway ───────────────────────
//
// 快照目录（默认 migrations/registry-export-2026-12-24）来自两处：
//   - spine-servers.json    旧 registry 的 spine 投影副本（38 条 mcp server，最全）
//   - virtual-servers.mongo.json / skills.mongo.json   旧 registry Mongo 的
//     virtual_servers（9）与带正文的 skills（110）
//
// 映射：
//   server  ：id 去斜杠 → name；proxy_pass_url 的 *.mesh.finddata.cn 换 tailnet IP
//             （云端网关 pod 解析不了 mesh 域名，实测 ENOTFOUND，IP 直连已验）
//   bundle  ：virtual server 的 tool_mappings 按 backend 归组成 {server:[tool]}；
//             name = path 最后一段（"Wire Customer" 这类带空格的名字不合法）
//   skill   ：name/description/skill_md_content(→content)/tags；无正文的跳过
//   agents  ：网关没有 agents 表——只计数，不迁（报告里列出来）
//
// 幂等：全部走 catalog.mjs 的 upsert*（同 name 覆盖），重复跑结果一致。
//
// 用法：FD_GATEWAY_PG_URL=postgresql://... node scripts/migrate-from-registry.mjs [--dry-run] [--dir <path>]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../src/db.mjs";
import { upsertServer, upsertSkill, upsertBundle, listServers, listBundles, listSkills } from "../src/catalog.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIR = join(HERE, "..", "migrations", "registry-export-2026-12-24");

// tailnet 机器名 → IP：本机 dscacheutil 实测值（2026-12-24）。网关 pod 里
// *.mesh.finddata.cn 不可解析（ENOTFOUND），所以迁移时把 URL 主机改成 IP。
const MESH_HOST_TO_IP = {
  "cheap4.mesh.finddata.cn": "100.64.0.8",
  "cheap5.mesh.finddata.cn": "100.64.0.9",
  "cheap6.mesh.finddata.cn": "100.64.0.13",
  "cheap7.mesh.finddata.cn": "100.64.0.14",
  "cheap8.mesh.finddata.cn": "100.64.0.15",
  "cheap9.mesh.finddata.cn": "100.64.0.17",
  "china-cheap-1.mesh.finddata.cn": "100.64.0.11",
  "china-cheap-2.mesh.finddata.cn": "100.64.0.16",
  "guangzhou-zihan.mesh.finddata.cn": "100.64.0.4",
};

// 旧 registry 自带的工具 server（调用旧 registry API 的 MCP 面）——退役后没有意义。
const SKIP_SERVERS = new Set(["airegistry-tools"]);

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

function loadJson(dir, name) {
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

function stripPath(p) {
  return String(p ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
}

function translateUrl(raw) {
  const u = new URL(raw);
  const ip = MESH_HOST_TO_IP[u.hostname];
  if (ip) u.hostname = ip;
  return u.toString();
}

function boolOf(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return !["", "0", "false", "no"].includes(v.trim().toLowerCase());
  return true;
}

function buildServers(spineServers) {
  const out = [];
  const skipped = [];
  for (const p of spineServers) {
    const name = stripPath(p.id);
    if (SKIP_SERVERS.has(name)) {
      skipped.push({ name, reason: "legacy registry 自带的工具 server" });
      continue;
    }
    if (!SERVER_NAME_RE.test(name) || name.includes("__")) {
      skipped.push({ name, reason: "name 不合网关规则" });
      continue;
    }
    let url;
    try {
      url = translateUrl(p.proxy_pass_url);
    } catch {
      skipped.push({ name, reason: `proxy_pass_url 不合法：${p.proxy_pass_url}` });
      continue;
    }
    out.push({
      name,
      description: p.description ?? "",
      transport: "http",
      url,
      enabled: boolOf(p.is_enabled),
      tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
    });
  }
  return { out, skipped };
}

function buildBundles(virtualServers) {
  const out = [];
  const skipped = [];
  for (const v of virtualServers) {
    const name = stripPath(v.path ?? "").split("/").pop();
    if (!SERVER_NAME_RE.test(name) || name.includes("__")) {
      skipped.push({ name: v.path, reason: "name 不合网关规则" });
      continue;
    }
    const tools = {};
    for (const m of v.tool_mappings ?? []) {
      const backend = stripPath(m.backend_server_path);
      if (!backend || !m.tool_name) continue;
      (tools[backend] ??= []).push(String(m.tool_name));
    }
    for (const k of Object.keys(tools)) tools[k] = [...new Set(tools[k])];
    const servers = Object.keys(tools);
    if (servers.length === 0) {
      skipped.push({ name, reason: "tool_mappings 为空" });
      continue;
    }
    out.push({
      name,
      description: v.description ?? "",
      servers,
      tools,
      enabled: boolOf(v.is_enabled),
    });
  }
  return { out, skipped };
}

function buildSkills(mongoSkills) {
  const out = [];
  const skipped = [];
  for (const s of mongoSkills) {
    const name = String(s.name ?? "").trim();
    const content = s.skill_md_content;
    if (!name || typeof content !== "string" || content.length === 0) {
      skipped.push({ name: name || "(unnamed)", reason: "无 skill_md_content" });
      continue;
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
      skipped.push({ name, reason: "name 不合网关规则" });
      continue;
    }
    out.push({
      name,
      description: s.description ?? "",
      content,
      tags: Array.isArray(s.tags) ? s.tags.map(String) : [],
    });
  }
  return { out, skipped };
}

// 旧 registry 兼容表（退休过渡期）：agents / legacy_virtual_servers / patch_keys。
// 整文档原样入 jsonb，形状翻译在 src/compat.mjs；同 key 覆盖，幂等。
async function migrateLegacyCompat(pool, dir, mongoAgents, virtualServers) {
  let agents = 0;
  for (const raw of mongoAgents) {
    const { _id, ...rest } = raw;
    const path = rest.path ?? _id;
    if (!path) continue;
    await pool.query(
      `insert into mcp_gateway.agents (path, doc, updated_at) values ($1, $2::jsonb, now())
       on conflict (path) do update set doc = excluded.doc, updated_at = now()`,
      [path, JSON.stringify({ ...rest, path })],
    );
    agents += 1;
  }
  let legacyVirtualServers = 0;
  for (const v of virtualServers) {
    const path = v.path ?? v._id;
    if (!path) continue;
    await pool.query(
      `insert into mcp_gateway.legacy_virtual_servers (path, doc, updated_at) values ($1, $2::jsonb, now())
       on conflict (path) do update set doc = excluded.doc, updated_at = now()`,
      [path, JSON.stringify({ ...v, path })],
    );
    legacyVirtualServers += 1;
  }
  let patchKeys = 0;
  if (existsSync(join(dir, "patch-keys.mongo.json"))) {
    for (const k of loadJson(dir, "patch-keys.mongo.json")) {
      if (!k.key_hash) continue;
      await pool.query(
        `insert into mcp_gateway.patch_keys (key_hash, name, username, groups, status, doc, updated_at)
         values ($1, $2, $3, $4, $5, $6::jsonb, now())
         on conflict (key_hash) do update set name = excluded.name, username = excluded.username,
           groups = excluded.groups, status = excluded.status, doc = excluded.doc, updated_at = now()`,
        [k.key_hash, k.name ?? null, k.username ?? null, Array.isArray(k.groups) ? k.groups : [], k.status ?? "active", JSON.stringify(k)],
      );
      patchKeys += 1;
    }
  }
  return { agents, legacyVirtualServers, patchKeys };
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const di = argv.indexOf("--dir");
  const dir = di >= 0 ? resolve(argv[di + 1]) : DEFAULT_DIR;

  const spineServers = loadJson(dir, "spine-servers.json");
  const virtualServers = loadJson(dir, "virtual-servers.mongo.json");
  const mongoSkills = loadJson(dir, "skills.mongo.json");
  const mongoAgents = loadJson(dir, "agents.mongo.json");

  const servers = buildServers(spineServers);
  const bundles = buildBundles(virtualServers);
  const skills = buildSkills(mongoSkills);

  // 引用对账：bundle 引用的 server 必须都在迁入集合里
  const serverNames = new Set(servers.out.map((s) => s.name));
  const dangling = bundles.out.flatMap((b) => b.servers.filter((s) => !serverNames.has(s)).map((s) => ({ bundle: b.name, server: s })));

  const report = {
    dir,
    dryRun,
    servers: { total: servers.out.length, enabled: servers.out.filter((s) => s.enabled).length, skipped: servers.skipped },
    bundles: { total: bundles.out.length, skipped: bundles.skipped, dangling },
    skills: { total: skills.out.length, skipped: skills.skipped.length },
    agents: { inSnapshot: mongoAgents.length, migrated: "见 after.legacyCompat（compat.agents 表）" },
  };

  if (dryRun) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  if (dangling.length) {
    throw new Error(`bundle 引用了不在迁入集合里的 server：${JSON.stringify(dangling)}`);
  }

  const pool = await openStore();
  try {
    for (const s of servers.out) await upsertServer(pool, s);
    for (const b of bundles.out) await upsertBundle(pool, b);
    for (const k of skills.out) await upsertSkill(pool, k);

    const legacyCompat = await migrateLegacyCompat(pool, dir, mongoAgents, virtualServers);

    const after = {
      servers: (await listServers(pool)).length,
      bundles: (await listBundles(pool)).length,
      skills: (await listSkills(pool)).length,
      legacyCompat,
    };
    report.after = after;
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(`migrate-from-registry: ${e?.message ?? e}`);
  process.exitCode = 1;
});