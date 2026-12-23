// ── 旧 mcp-registry API 兼容层（2026-12-24，退休过渡期） ────────────────────
//
// 旧 registry 下线前还有消费方读它的旧形状。新网关仍是唯一真源（PG），
// 这里只做「形状翻译」：把网关自己的行翻成旧 registry 的响应字段；外加三张
// legacy 表承接没进新模型的旧对象（agents / virtual-servers / patch_keys），
// 以及 grant plane 的公开 JWKS（由同一把 GRANT_MASTER_SEED 派生，别处签出来的
// grant 仍然能被验证）。
//
// 旧形状来源：真实响应抓包 + fd-mcp-registry/registry/api/*.py。
// 消费方依赖见 paas/registry-bridge.js、fd-wanxing/services/{wanxing-facade,fleet-observer}。

import { createHash, createPrivateKey, createPublicKey, hkdfSync } from "node:crypto";
import { ValidationError } from "./catalog.mjs";

// ── servers：旧行形状（bridge 的 mapServer 只认带 path + is_enabled 的行） ──
export function legacyServerView(row) {
  if (!row) return null;
  return {
    ...row,
    id: row.name,
    path: `/${row.name}`,
    display_name: row.name,
    is_enabled: row.enabled !== false,
    proxy_pass_url: row.url ?? null,
    mcp_endpoint: null,
    num_tools: null,
    license: "N/A",
    health_status: "healthy",
    deployment: "remote",
    visibility: "public",
    allowed_groups: [],
    tool_list: null,
    provider_organization: null,
    metadata: {},
  };
}

// ── agents：旧 mcp_agents_default 文档整存整取（path = 旧 _id） ──
export function normalizeAgentPath(p) {
  const s = String(p ?? "").trim();
  if (!s) return "";
  return s.startsWith("/") ? s : `/${s}`;
}

export async function listAgents(pool, { limit, offset } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(limit ?? "20", 10) || 20, 1), 2000);
  const off = Math.max(Number.parseInt(offset ?? "0", 10) || 0, 0);
  const total = (await pool.query("select count(*)::int as n from mcp_gateway.agents")).rows[0].n;
  const r = await pool.query("select doc from mcp_gateway.agents order by path offset $1 limit $2", [off, lim]);
  return { agents: r.rows.map((x) => x.doc), total_count: total, limit: lim, offset: off, has_next: off + r.rows.length < total };
}

export async function getAgent(pool, agentPath) {
  const key = normalizeAgentPath(agentPath);
  if (!key) return null;
  const r = await pool.query("select doc from mcp_gateway.agents where path = $1", [key]);
  return r.rows[0]?.doc ?? null;
}

export async function upsertAgent(pool, agentPath, doc) {
  const key = normalizeAgentPath(agentPath || doc?.path || doc?.name);
  if (!key) throw new ValidationError("agent path 不能为空");
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new ValidationError("agent 必须是 JSON 对象");
  const now = new Date().toISOString();
  const merged = { ...doc, path: key, updated_at: now };
  const r = await pool.query(
    `insert into mcp_gateway.agents (path, doc, updated_at) values ($1, $2::jsonb, now())
     on conflict (path) do update set doc = excluded.doc, updated_at = now()
     returning doc`,
    [key, JSON.stringify(merged)],
  );
  return r.rows[0].doc;
}

export async function registerAgent(pool, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ValidationError("body 必须是 JSON 对象");
  const path = normalizeAgentPath(body.path ?? body.name);
  if (!path) throw new ValidationError("agent 需要 path 或 name");
  const now = new Date().toISOString();
  const doc = { registered_at: now, registered_by: "gateway-compat", is_enabled: true, visibility: "public", status: "active", ...body, path };
  return upsertAgent(pool, path, doc);
}

// ── virtual-servers：旧 virtual_servers_default 文档（list 行要计数派生字段） ──
export function virtualServerListView(doc) {
  const { tool_mappings: mappings, ...rest } = doc ?? {};
  const tm = Array.isArray(mappings) ? mappings : [];
  const backends = [...new Set(tm.map((m) => m?.backend_server_path).filter(Boolean))];
  return { ...rest, backend_count: backends.length, backend_paths: backends, tool_count: tm.length };
}

export async function listVirtualServers(pool) {
  const r = await pool.query("select doc from mcp_gateway.legacy_virtual_servers order by path");
  return r.rows.map((x) => virtualServerListView(x.doc));
}

export async function getVirtualServer(pool, nameOrPath) {
  const s = String(nameOrPath ?? "").trim();
  if (!s) return null;
  // 三个调用形状都认：/virtual/<name>、virtual/<name>（路由切掉 /api/virtual-servers/ 之后）、<name>
  const tail = s.replace(/^\/?virtual\//, "").replace(/^\/+/, "");
  const path = `/virtual/${tail}`;
  const r = await pool.query("select doc from mcp_gateway.legacy_virtual_servers where path = $1", [path]);
  return r.rows[0]?.doc ?? null;
}

// ── skills：旧列表字段 + /content 返回 {content, source, path} ──
export function skillLegacyView(row) {
  return {
    id: `skill:${row.name}`,
    path: `/skills/${row.name}`,
    name: row.name,
    description: row.description ?? "",
    tags: row.tags ?? [],
    is_enabled: true,
    visibility: "public",
    status: "active",
    allowed_groups: [],
  };
}

export async function listSkillsLegacy(pool, { limit, offset } = {}) {
  const lim = Math.min(Math.max(Number.parseInt(limit ?? "50", 10) || 50, 1), 2000);
  const off = Math.max(Number.parseInt(offset ?? "0", 10) || 0, 0);
  const total = (await pool.query("select count(*)::int as n from mcp_gateway.skills")).rows[0].n;
  const r = await pool.query("select name, description, tags from mcp_gateway.skills order by name offset $1 limit $2", [off, lim]);
  const skills = r.rows.map(skillLegacyView);
  return { skills, total_count: total, limit: lim, offset: off, has_next: off + skills.length < total };
}

// ── patch keys（wgk- 前缀）：sha256(token) == key_hash 且 status=active ──
export function patchKeyHash(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function patchKeyLookupFromPool(pool) {
  return async (keyHash) => {
    try {
      const r = await pool.query(
        `select name, username, groups from mcp_gateway.patch_keys where key_hash = $1 and status = 'active'`,
        [keyHash],
      );
      return r.rows[0] ?? null;
    } catch {
      return null; // 表还没建（旧库/首次部署）：只是不认 patch key，不影响其它凭据
    }
  };
}

// ── grant plane 公开 JWKS：与旧 registry 同一把 seed、同一套 HKDF 派生 ────
// 旧实现：registry/auth/grant.py::_derive_private_key
//   info = b"grant-signing-v1:" + f"{aud}:{generation}".encode()
//   HKDF(SHA256, length=32, salt=None).derive(seed) → Ed25519 private bytes
const GRANT_INFO_PREFIX = "grant-signing-v1:";
// RFC 8410 Ed25519 PKCS#8 前缀（16 字节）+ 32 字节 seed = 48 字节 DER
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function grantJwks(seedB64, auds, { generation = 1, includePrevious = 1 } = {}) {
  const seed = Buffer.from(String(seedB64 ?? ""), "base64");
  if (seed.length < 32) throw new ValidationError("GRANT_MASTER_SEED 缺失或不足 32 字节");
  const list = [...new Set(auds.map((a) => String(a ?? "").trim()).filter(Boolean))];
  if (list.length === 0) throw new ValidationError("at least one ?aud= is required (no public key dump)");
  const gen = Math.max(1, Number.parseInt(generation, 10) || 1);
  const keys = [];
  for (const aud of list) {
    for (const g of [gen, ...Array.from({ length: includePrevious }, (_, i) => gen - (i + 1))]) {
      if (g < 1) continue;
      const derived = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), Buffer.from(`${GRANT_INFO_PREFIX}${aud}:${g}`, "utf8"), 32));
      const priv = createPrivateKey({
        key: Buffer.concat([ED25519_PKCS8_PREFIX, derived]),
        format: "der",
        type: "pkcs8",
      });
      const jwk = createPublicKey(priv).export({ format: "jwk" });
      keys.push({ kty: "OKP", crv: "Ed25519", x: jwk.x, kid: `${aud}:${g}`, use: "sig", alg: "EdDSA" });
    }
  }
  return { keys };
}