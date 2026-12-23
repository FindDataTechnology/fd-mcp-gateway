// ── HTTP 面：/health、/mcp、/mcp/<server>、/api/* ───────────────────────────
// node:http 手写分发（十来个端点，引框架不划算）。

import http from "node:http";
import { Gateway, GATEWAY_VERSION } from "./gateway.mjs";
import { authenticatorFromEnv, createAuthenticator, logtoConfigFromEnv } from "./auth.mjs";
import {
  ValidationError,
  listServers,
  getServer,
  upsertServer,
  patchServer,
  deleteServer,
  getSkill,
  upsertSkill,
  deleteSkill,
  listCalls,
  listContracts,
  getContract,
  getContractVersion,
  listContractVersions,
  upsertContract,
  deleteContract,
  listContractPins,
  pinContract,
  unpinContract,
  listBundles,
  getBundle,
  upsertBundle,
  patchBundle,
  deleteBundle,
} from "./catalog.mjs";
import {
  legacyServerView,
  normalizeAgentPath,
  listAgents,
  getAgent,
  upsertAgent,
  registerAgent,
  listVirtualServers,
  getVirtualServer,
  listSkillsLegacy,
  skillLegacyView,
  patchKeyLookupFromPool,
  grantJwks,
} from "./compat.mjs";

const MAX_BODY = 8 * 1024 * 1024;

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

function isPublicPath(path) {
  return (
    path === "/health" ||
    path === "/healthz" ||
    path === "/api/jwks" ||
    path === "/.well-known/grant-jwks.json" ||
    path === "/.well-known/oauth-protected-resource" ||
    path.startsWith("/.well-known/oauth-protected-resource/")
  );
}

function requestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
  return `${proto}://${req.headers.host ?? "localhost"}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new ValidationError("body 太大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) throw new ValidationError("body 为空");
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError("body 不是合法 JSON");
  }
}

export function createGatewayServer({ pool, token, logto, auth, gateway } = {}) {
  const g = gateway ?? new Gateway(pool);
  // auth 优先；没传就按 env 建（显式传 token 的旧调用方式仍然成立：token 优先于 env）
  const authenticator =
    auth ??
    createAuthenticator({
      token: token === undefined ? (process.env.FD_GATEWAY_TOKEN ?? "") : token,
      logto: logto === undefined ? logtoConfigFromEnv(process.env) : logto,
      // 旧 registry 的 wgk- patch key（退休过渡期兼容；无 pool 或表不存在时自动不认）
      patchKeyLookup: pool ? patchKeyLookupFromPool(pool) : null,
    });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost");
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";
    const origin = requestOrigin(req);

    try {
      if (path === "/health" && method === "GET") {
        try {
          const r = await pool.query(
            `select (select count(*)::int from mcp_gateway.servers where enabled) as servers,
                    (select count(*)::int from mcp_gateway.skills) as skills,
                    (select count(*)::int from mcp_gateway.contracts) as contracts,
                    (select count(*)::int from mcp_gateway.bundles) as bundles`,
          );
          const row = r.rows[0];
          return sendJson(res, 200, {
            ok: true,
            servers: row.servers,
            skills: row.skills,
            contracts: row.contracts,
            bundles: row.bundles,
            version: GATEWAY_VERSION,
          });
        } catch (e) {
          return sendJson(res, 503, { ok: false, error: e.message });
        }
      }

      // 旧 registry 的健康探针打的是 /healthz（退休过渡期兼容；免鉴权）
      if (path === "/healthz" && method === "GET") return sendJson(res, 200, { status: "ok" });

      // 旧 registry grant plane 的公开 JWKS（platform 的 ERP_GRANT_JWKS_URL 在读）。
      // 同一把 GRANT_MASTER_SEED 走同一套 HKDF 派生，别处签的 grant 仍可验证。
      if ((path === "/api/jwks" || path === "/.well-known/grant-jwks.json") && method === "GET") {
        const auds = u.searchParams.getAll("aud");
        if (auds.length === 0) return sendJson(res, 400, { detail: "at least one ?aud= is required (no public key dump)" });
        try {
          const seed = process.env.FD_GATEWAY_GRANT_MASTER_SEED ?? process.env.GRANT_MASTER_SEED ?? "";
          const generation = Number.parseInt(process.env.FD_GATEWAY_GRANT_KEY_GENERATION ?? "1", 10) || 1;
          return sendJson(res, 200, grantJwks(seed, auds, { generation }), { "cache-control": "public, max-age=300" });
        } catch (e) {
          return sendJson(res, 503, { detail: `grant signing unavailable: ${e.message}` });
        }
      }

      // RFC 9728：MCP 客户端靠它发现 Logto 授权服务器（无需鉴权）
      if (path === "/.well-known/oauth-protected-resource" || path.startsWith("/.well-known/oauth-protected-resource/")) {
        if (method !== "GET") return sendJson(res, 405, { error: "只支持 GET" });
        const suffix = path.slice("/.well-known/oauth-protected-resource".length);
        return sendJson(res, 200, authenticator.resourceMetadata(`${origin}${suffix}`), { "cache-control": "public, max-age=300" });
      }

      // ── 鉴权：除 /health 与 RFC 9728 元数据外，一切要有效凭据 ──
      let identity = null;
      if (!isPublicPath(path)) {
        const result = await authenticator.authenticate(req.headers.authorization);
        if (!result.ok) {
          const header = authenticator.challenge(origin, {
            error: result.error === "invalid_token" ? "invalid_token" : undefined,
            description: result.message,
          });
          return sendJson(res, 401, { error: "unauthorized", detail: result.message }, { "www-authenticate": header });
        }
        identity = result.identity;

        // 目录写面要 gateway:write；读面要 read
        if (path.startsWith("/api/")) {
          const need = method === "GET" || method === "HEAD" ? "read" : "write";
          if (!identity.perms.has(need)) {
            const scope = need === "write" ? "gateway:write" : "gateway:read";
            return sendJson(
              res,
              403,
              { error: "insufficient_scope", required: scope },
              { "www-authenticate": authenticator.challenge(origin, { error: "insufficient_scope", scope }) },
            );
          }
        }
      }

      // ── MCP 端点 ──
      // 新形状：/mcp（全量）、/mcp/<server>、/mcp/bundle/<name>；
      // 旧 registry 裸前缀形状（退休过渡期兼容）：/<server>/mcp、/virtual/<name>/mcp。
      let mcpServer = null;
      let mcpBundle = null;
      let mcpHit = false;
      if (path === "/mcp" || path.startsWith("/mcp/")) {
        mcpHit = true;
        if (path.startsWith("/mcp/bundle/")) mcpBundle = decodeURIComponent(path.slice("/mcp/bundle/".length));
        else if (path !== "/mcp") mcpServer = decodeURIComponent(path.slice("/mcp/".length));
      } else if (path.endsWith("/mcp")) {
        const prefix = path.slice(0, -"/mcp".length);
        if (prefix.startsWith("/virtual/")) {
          mcpHit = true;
          mcpBundle = decodeURIComponent(prefix.slice("/virtual/".length));
        } else if (/^\/[^/]+$/.test(prefix)) {
          mcpHit = true;
          mcpServer = decodeURIComponent(prefix.slice(1));
        }
      }
      if (mcpHit && method === "POST") {
        const serverName = mcpServer;
        const bundleName = mcpBundle;
        const raw = await readBody(req);
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        }
        const batch = Array.isArray(payload);
        const messages = batch ? payload : [payload];
        const need = messages.some((m) => m && m.method === "tools/call") ? "call" : "read";
        if (!identity.perms.has(need)) {
          const scope = need === "call" ? "gateway:call" : "gateway:read";
          return sendJson(
            res,
            403,
            { error: "insufficient_scope", required: scope },
            { "www-authenticate": authenticator.challenge(origin, { error: "insufficient_scope", scope }) },
          );
        }
        const responses = [];
        for (const m of messages) {
          const r = await g.handleRpc(m, { serverName, bundleName, subject: identity.subject ?? null });
          if (r) responses.push(r);
        }
        if (responses.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        return sendJson(res, 200, batch ? responses : responses[0]);
      }

      // ── servers（GET 行带旧 registry 字段：path/is_enabled/display_name/…，见 compat.mjs） ──
      if (path === "/api/servers") {
        if (method === "GET") {
          const servers = (await listServers(pool)).map(legacyServerView);
          const rawLimit = Number.parseInt(u.searchParams.get("limit") ?? "", 10);
          const offset = Math.max(Number.parseInt(u.searchParams.get("offset") ?? "0", 10) || 0, 0);
          const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : servers.length;
          const page = servers.slice(offset, offset + limit);
          // 旧形状（total_count/limit/offset/has_next + servers）叠在新字段 total 上
          return sendJson(res, 200, {
            servers: page,
            total: servers.length,
            total_count: servers.length,
            limit,
            offset,
            has_next: offset + page.length < servers.length,
          });
        }
        if (method === "POST") {
          const s = await upsertServer(pool, await readJson(req));
          g.invalidate(s.name);
          return sendJson(res, 201, { server: s });
        }
      }
      if (path.startsWith("/api/servers/")) {
        const name = decodeURIComponent(path.slice("/api/servers/".length));
        if (method === "GET") {
          const s = await getServer(pool, name);
          if (!s) return sendJson(res, 404, { error: `未知 server：${name}` });
          return sendJson(res, 200, { server: legacyServerView(s) });
        }
        if (method === "PATCH") {
          const s = await patchServer(pool, name, await readJson(req));
          if (!s) return sendJson(res, 404, { error: `未知 server：${name}` });
          g.invalidate(name);
          return sendJson(res, 200, { server: s });
        }
        if (method === "DELETE") {
          const deleted = await deleteServer(pool, name);
          g.invalidate(name);
          if (!deleted) return sendJson(res, 404, { error: `未知 server：${name}` });
          return sendJson(res, 200, { deleted: true });
        }
      }

      // ── 旧 registry 兼容面：agents / virtual-servers（退休过渡期，见 compat.mjs） ──
      // 消费方：wanxing-facade、fleet-observer、agent-runner-serving、facet registry-bridge。
      if (path === "/api/agents" && method === "GET") {
        return sendJson(
          res,
          200,
          await listAgents(pool, {
            limit: u.searchParams.get("limit") ?? undefined,
            offset: u.searchParams.get("offset") ?? undefined,
          }),
        );
      }
      if (path === "/api/agents/register" && method === "POST") {
        return sendJson(res, 200, await registerAgent(pool, await readJson(req)));
      }
      if (path.startsWith("/api/agents/")) {
        const rest = decodeURIComponent(path.slice("/api/agents/".length));
        if (method === "POST" && rest.endsWith("/health")) {
          const p = normalizeAgentPath(rest.slice(0, -"/health".length).replace(/^\/+/, ""));
          const doc = await getAgent(pool, p);
          if (!doc) return sendJson(res, 404, { detail: `agent not found: ${p}` });
          return sendJson(res, 200, { ...doc, health_status: doc.health_status ?? "healthy", last_health_check: new Date().toISOString() });
        }
        const agentPath = normalizeAgentPath(rest.replace(/^\/+/, ""));
        if (method === "GET") {
          const doc = await getAgent(pool, agentPath);
          if (!doc) return sendJson(res, 404, { detail: `agent not found: ${agentPath}` });
          return sendJson(res, 200, doc);
        }
        if (method === "PUT") {
          const existing = await getAgent(pool, agentPath);
          if (!existing) return sendJson(res, 404, { detail: `agent not found: ${agentPath}` });
          return sendJson(res, 200, await upsertAgent(pool, agentPath, await readJson(req)));
        }
        if (method === "DELETE") {
          const r = await pool.query("delete from mcp_gateway.agents where path = $1", [agentPath]);
          if (r.rowCount === 0) return sendJson(res, 404, { detail: `agent not found: ${agentPath}` });
          return sendJson(res, 200, { deleted: true });
        }
      }

      if (path === "/api/virtual-servers" && method === "GET") {
        const rows = await listVirtualServers(pool);
        return sendJson(res, 200, { virtual_servers: rows, total_count: rows.length });
      }
      if (path.startsWith("/api/virtual-servers/") && method === "GET") {
        const name = decodeURIComponent(path.slice("/api/virtual-servers/".length));
        const doc = await getVirtualServer(pool, name);
        if (!doc) return sendJson(res, 404, { detail: `virtual server not found: ${name}` });
        return sendJson(res, 200, doc);
      }

      // ── skills（GET 列表与 /content 走旧形状；写面保持新形状） ──
      if (path === "/api/skills") {
        if (method === "GET") {
          const legacy = await listSkillsLegacy(pool, {
            limit: u.searchParams.get("limit") ?? undefined,
            offset: u.searchParams.get("offset") ?? undefined,
          });
          return sendJson(res, 200, { ...legacy, total: legacy.total_count });
        }
        if (method === "POST") {
          const s = await upsertSkill(pool, await readJson(req));
          return sendJson(res, 201, { skill: s });
        }
      }
      if (path.startsWith("/api/skills/")) {
        const rest = decodeURIComponent(path.slice("/api/skills/".length));
        if (rest.endsWith("/content") && method === "GET") {
          // 旧 registry 的 GET /api/skills/<name>/content → {content, source, path}
          const name = rest.slice(0, -"/content".length).replace(/^skills\//, "");
          const s = await getSkill(pool, name);
          if (!s) return sendJson(res, 404, { detail: `Skill not found: /skills/${name}` });
          return sendJson(res, 200, { content: s.content ?? "", source: "inline", path: `/skills/${name}` });
        }
        const name = rest;
        if (method === "GET") {
          const s = await getSkill(pool, name);
          if (!s) return sendJson(res, 404, { error: `未知 skill：${name}` });
          // 新字段（content 等）全保留，再叠旧形状字段（path/id/is_enabled/…）
          return sendJson(res, 200, { skill: { ...s, ...skillLegacyView(s) } });
        }
        if (method === "DELETE") {
          const deleted = await deleteSkill(pool, name);
          if (!deleted) return sendJson(res, 404, { error: `未知 skill：${name}` });
          return sendJson(res, 200, { deleted: true });
        }
      }

      // ── contracts ──
      if (path === "/api/contracts") {
        if (method === "GET") {
          const contracts = await listContracts(pool);
          return sendJson(res, 200, { contracts, total: contracts.length });
        }
        if (method === "POST") {
          const { contract, changed } = await upsertContract(pool, await readJson(req));
          return sendJson(res, changed ? 201 : 200, { contract, changed });
        }
      }
      if (path.startsWith("/api/contracts/")) {
        const segs = path.slice("/api/contracts/".length).split("/").map((x) => decodeURIComponent(x));
        const name = segs[0];
        const sub = segs[1] ?? null;

        if (!sub) {
          if (method === "GET") {
            const head = await getContract(pool, name);
            if (!head) return sendJson(res, 404, { error: `未知 contract：${name}` });
            const version = u.searchParams.get("version");
            if (version) {
              const v = await getContractVersion(pool, name, version);
              if (!v) return sendJson(res, 404, { error: `contract ${name} 没有版本 ${version}` });
              return sendJson(res, 200, { contract: { ...head, ...v } });
            }
            const consumer = u.searchParams.get("consumer");
            if (consumer) {
              const pins = await listContractPins(pool, name);
              const pin = pins?.find((p) => p.consumer === consumer);
              if (pin) {
                const v = await getContractVersion(pool, name, pin.version);
                if (v) return sendJson(res, 200, { contract: { ...head, ...v }, pinned: true });
              }
              return sendJson(res, 200, { contract: head, pinned: false });
            }
            return sendJson(res, 200, { contract: head });
          }
          if (method === "DELETE") {
            const deleted = await deleteContract(pool, name);
            if (!deleted) return sendJson(res, 404, { error: `未知 contract：${name}` });
            return sendJson(res, 200, { deleted: true });
          }
        }

        if (sub === "versions" && segs.length === 2 && method === "GET") {
          const head = await getContract(pool, name);
          if (!head) return sendJson(res, 404, { error: `未知 contract：${name}` });
          return sendJson(res, 200, { versions: await listContractVersions(pool, name) });
        }

        if (sub === "pins") {
          if (segs.length === 2 && method === "GET") {
            const pins = await listContractPins(pool, name);
            if (pins === null) return sendJson(res, 404, { error: `未知 contract：${name}` });
            return sendJson(res, 200, { pins });
          }
          if (segs.length === 3) {
            const consumer = segs[2];
            if (method === "PUT") {
              const raw = await readBody(req);
              let body = {};
              if (raw.trim()) {
                try {
                  body = JSON.parse(raw);
                } catch {
                  throw new ValidationError("body 不是合法 JSON");
                }
              }
              const pin = await pinContract(pool, name, consumer, body?.version ?? null);
              if (!pin) return sendJson(res, 404, { error: `未知 contract：${name}` });
              return sendJson(res, 200, { pin });
            }
            if (method === "DELETE") {
              const deleted = await unpinContract(pool, name, consumer);
              if (!deleted) return sendJson(res, 404, { error: `没有这个 pin：${consumer}` });
              return sendJson(res, 200, { deleted: true });
            }
          }
        }
      }

      // ── bundles ──
      if (path === "/api/bundles") {
        if (method === "GET") {
          const bundles = await listBundles(pool);
          return sendJson(res, 200, { bundles, total: bundles.length });
        }
        if (method === "POST") {
          const b = await upsertBundle(pool, await readJson(req));
          return sendJson(res, 201, { bundle: b });
        }
      }
      if (path.startsWith("/api/bundles/")) {
        const name = decodeURIComponent(path.slice("/api/bundles/".length));
        if (method === "GET") {
          const b = await getBundle(pool, name);
          if (!b) return sendJson(res, 404, { error: `未知 bundle：${name}` });
          return sendJson(res, 200, { bundle: b });
        }
        if (method === "PATCH") {
          const b = await patchBundle(pool, name, await readJson(req));
          if (!b) return sendJson(res, 404, { error: `未知 bundle：${name}` });
          return sendJson(res, 200, { bundle: b });
        }
        if (method === "DELETE") {
          const deleted = await deleteBundle(pool, name);
          if (!deleted) return sendJson(res, 404, { error: `未知 bundle：${name}` });
          return sendJson(res, 200, { deleted: true });
        }
      }

      // ── calls ──
      if (path === "/api/calls" && method === "GET") {
        const limit = Number(u.searchParams.get("limit") ?? 50);
        const calls = await listCalls(pool, limit);
        return sendJson(res, 200, { calls, total: calls.length });
      }

      return sendJson(res, 404, { error: `not found：${method} ${path}` });
    } catch (e) {
      if (e instanceof ValidationError) return sendJson(res, 400, { error: e.message });
      return sendJson(res, 500, { error: e?.message ?? String(e) });
    }
  });

  server.gateway = g;
  server.auth = authenticator;
  return server;
}