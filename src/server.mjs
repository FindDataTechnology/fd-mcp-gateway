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
  listSkills,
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

const MAX_BODY = 8 * 1024 * 1024;

function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

function isPublicPath(path) {
  return path === "/health" || path === "/.well-known/oauth-protected-resource" || path.startsWith("/.well-known/oauth-protected-resource/");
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
      if ((path === "/mcp" || path.startsWith("/mcp/")) && method === "POST") {
        let serverName = null;
        let bundleName = null;
        if (path.startsWith("/mcp/bundle/")) bundleName = decodeURIComponent(path.slice("/mcp/bundle/".length));
        else if (path !== "/mcp") serverName = decodeURIComponent(path.slice("/mcp/".length));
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

      // ── servers ──
      if (path === "/api/servers") {
        if (method === "GET") {
          const servers = await listServers(pool);
          return sendJson(res, 200, { servers, total: servers.length });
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
          return sendJson(res, 200, { server: s });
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

      // ── skills ──
      if (path === "/api/skills") {
        if (method === "GET") {
          const skills = await listSkills(pool);
          return sendJson(res, 200, { skills, total: skills.length });
        }
        if (method === "POST") {
          const s = await upsertSkill(pool, await readJson(req));
          return sendJson(res, 201, { skill: s });
        }
      }
      if (path.startsWith("/api/skills/")) {
        const name = decodeURIComponent(path.slice("/api/skills/".length));
        if (method === "GET") {
          const s = await getSkill(pool, name);
          if (!s) return sendJson(res, 404, { error: `未知 skill：${name}` });
          return sendJson(res, 200, { skill: s });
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