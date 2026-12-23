// ── HTTP 面：/health、/mcp、/mcp/<server>、/api/* ───────────────────────────
// node:http 手写分发（十来个端点，引框架不划算）。

import http from "node:http";
import { Gateway, GATEWAY_VERSION } from "./gateway.mjs";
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
} from "./catalog.mjs";

const MAX_BODY = 8 * 1024 * 1024;

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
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

export function createGatewayServer({ pool, token = process.env.FD_GATEWAY_TOKEN ?? "", gateway } = {}) {
  const g = gateway ?? new Gateway(pool);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost");
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";

    try {
      if (path === "/health" && method === "GET") {
        try {
          const r = await pool.query(
            `select (select count(*)::int from mcp_gateway.servers where enabled) as servers,
                    (select count(*)::int from mcp_gateway.skills) as skills`,
          );
          return sendJson(res, 200, { ok: true, servers: r.rows[0].servers, skills: r.rows[0].skills, version: GATEWAY_VERSION });
        } catch (e) {
          return sendJson(res, 503, { ok: false, error: e.message });
        }
      }

      if (token && path !== "/health") {
        const auth = String(req.headers.authorization ?? "");
        if (auth !== `Bearer ${token}`) return sendJson(res, 401, { error: "unauthorized" });
      }

      // ── MCP 端点 ──
      if ((path === "/mcp" || path.startsWith("/mcp/")) && method === "POST") {
        const serverName = path === "/mcp" ? null : decodeURIComponent(path.slice("/mcp/".length));
        const raw = await readBody(req);
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        }
        const batch = Array.isArray(payload);
        const messages = batch ? payload : [payload];
        const responses = [];
        for (const m of messages) {
          const r = await g.handleRpc(m, { serverName });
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
  return server;
}