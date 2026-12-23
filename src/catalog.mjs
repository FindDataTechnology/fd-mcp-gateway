// ── 目录存储：servers（MCP server 定义）与 skills（技能原文）────────────────
//
// 校验在这里，SQL 也在这里。server 名禁 `__`（聚合端点的工具名分隔符）。

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.status = 400;
  }
}

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

function str(v, where) {
  if (typeof v !== "string" || v.length === 0) throw new ValidationError(`${where} 必须是非空字符串`);
  return v;
}

function strArray(v, where) {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ValidationError(`${where} 必须是字符串数组`);
  return v;
}

function strMap(v, where) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ValidationError(`${where} 必须是对象`);
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== "string") throw new ValidationError(`${where}.${k} 必须是字符串`);
  }
  return v;
}

/** 校验并归一一条 server 定义（create 时全量；patch 先 merge 再走这里）。 */
export function validateServer(input) {
  if (!input || typeof input !== "object") throw new ValidationError("body 必须是 JSON 对象");
  const name = str(input.name, "name");
  if (!SERVER_NAME_RE.test(name)) throw new ValidationError(`name 不合法（^[a-z0-9][a-z0-9_-]*$）：${name}`);
  if (name.includes("__")) throw new ValidationError(`name 不能含 "__"（工具名分隔符）：${name}`);
  const transport = input.transport;
  if (transport !== "http" && transport !== "stdio") throw new ValidationError("transport 只能是 http 或 stdio");
  const out = {
    name,
    description: input.description === undefined ? "" : String(input.description),
    transport,
    url: null,
    command: null,
    args: [],
    env: {},
    headers: {},
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    tags: input.tags === undefined ? [] : strArray(input.tags, "tags"),
  };
  if (transport === "http") {
    const url = str(input.url, "url");
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new ValidationError(`url 不合法：${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ValidationError("url 必须是 http(s)");
    out.url = url;
    out.headers = input.headers === undefined ? {} : strMap(input.headers, "headers");
  } else {
    out.command = str(input.command, "command");
    out.args = input.args === undefined ? [] : strArray(input.args, "args");
    out.env = input.env === undefined ? {} : strMap(input.env, "env");
  }
  return out;
}

export function validateSkill(input) {
  if (!input || typeof input !== "object") throw new ValidationError("body 必须是 JSON 对象");
  const name = str(input.name, "name");
  if (!SKILL_NAME_RE.test(name)) throw new ValidationError(`name 不合法（^[a-z0-9][a-z0-9._-]*$）：${name}`);
  if (typeof input.content !== "string" || input.content.length === 0) {
    throw new ValidationError("content 必须是非空字符串");
  }
  return {
    name,
    description: input.description === undefined ? "" : String(input.description),
    content: input.content,
    tags: input.tags === undefined ? [] : strArray(input.tags, "tags"),
  };
}

const SERVER_COLS =
  "name, description, transport, url, command, args, env, headers, enabled, tags, created_at, updated_at";
const SKILL_COLS = "name, description, content, tags, created_at, updated_at";

function iso(v) {
  return v instanceof Date ? v.toISOString() : v;
}

export function rowToServer(r) {
  return {
    name: r.name,
    description: r.description,
    transport: r.transport,
    ...(r.url ? { url: r.url } : {}),
    ...(r.command ? { command: r.command } : {}),
    ...(r.transport === "http" ? { headers: r.headers ?? {} } : {}),
    ...(r.transport === "stdio" ? { args: r.args ?? [], env: r.env ?? {} } : {}),
    enabled: r.enabled,
    tags: r.tags ?? [],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export function rowToSkill(r) {
  return {
    name: r.name,
    description: r.description,
    content: r.content,
    tags: r.tags ?? [],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

// ── servers ──────────────────────────────────────────────────────────────────

export async function listServers(pool) {
  const r = await pool.query(`select ${SERVER_COLS} from mcp_gateway.servers order by name`);
  return r.rows.map(rowToServer);
}

export async function getServer(pool, name) {
  const r = await pool.query(`select ${SERVER_COLS} from mcp_gateway.servers where name = $1`, [name]);
  return r.rowCount ? rowToServer(r.rows[0]) : null;
}

export async function upsertServer(pool, input) {
  const s = validateServer(input);
  const r = await pool.query(
    `insert into mcp_gateway.servers (name, description, transport, url, command, args, env, headers, enabled, tags)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10)
     on conflict (name) do update set
       description = excluded.description, transport = excluded.transport, url = excluded.url,
       command = excluded.command, args = excluded.args, env = excluded.env, headers = excluded.headers,
       enabled = excluded.enabled, tags = excluded.tags, updated_at = now()
     returning ${SERVER_COLS}`,
    [
      s.name, s.description, s.transport, s.url, s.command,
      JSON.stringify(s.args), JSON.stringify(s.env), JSON.stringify(s.headers), s.enabled, s.tags,
    ],
  );
  return rowToServer(r.rows[0]);
}

export async function patchServer(pool, name, patch) {
  const cur = await getServer(pool, name);
  if (!cur) return null;
  const merged = { ...cur, ...patch, name };
  // validateServer 只看 http/stdio 自己的字段：先从当前值补齐再校验
  const input = { ...merged };
  if (input.transport === "http") {
    input.url = merged.url ?? cur.url;
    input.headers = patch.headers ?? cur.headers ?? {};
  } else {
    input.command = merged.command ?? cur.command;
    input.args = patch.args ?? cur.args ?? [];
    input.env = patch.env ?? cur.env ?? {};
  }
  const s = validateServer(input);
  const r = await pool.query(
    `update mcp_gateway.servers set
       description=$2, transport=$3, url=$4, command=$5, args=$6::jsonb, env=$7::jsonb,
       headers=$8::jsonb, enabled=$9, tags=$10, updated_at=now()
     where name=$1
     returning ${SERVER_COLS}`,
    [
      s.name, s.description, s.transport, s.url, s.command,
      JSON.stringify(s.args), JSON.stringify(s.env), JSON.stringify(s.headers), s.enabled, s.tags,
    ],
  );
  return rowToServer(r.rows[0]);
}

export async function deleteServer(pool, name) {
  const r = await pool.query("delete from mcp_gateway.servers where name = $1", [name]);
  return r.rowCount > 0;
}

// ── skills ───────────────────────────────────────────────────────────────────

export async function listSkills(pool) {
  const r = await pool.query(`select ${SKILL_COLS} from mcp_gateway.skills order by name`);
  return r.rows.map(rowToSkill);
}

export async function getSkill(pool, name) {
  const r = await pool.query(`select ${SKILL_COLS} from mcp_gateway.skills where name = $1`, [name]);
  return r.rowCount ? rowToSkill(r.rows[0]) : null;
}

export async function upsertSkill(pool, input) {
  const s = validateSkill(input);
  const r = await pool.query(
    `insert into mcp_gateway.skills (name, description, content, tags)
     values ($1,$2,$3,$4)
     on conflict (name) do update set
       description = excluded.description, content = excluded.content, tags = excluded.tags, updated_at = now()
     returning ${SKILL_COLS}`,
    [s.name, s.description, s.content, s.tags],
  );
  return rowToSkill(r.rows[0]);
}

export async function deleteSkill(pool, name) {
  const r = await pool.query("delete from mcp_gateway.skills where name = $1", [name]);
  return r.rowCount > 0;
}

// ── calls（审计）─────────────────────────────────────────────────────────────

export async function recordCall(pool, { server, tool, ok, durationMs, error = null, subject = null }) {
  const msg = error == null ? null : String(error).slice(0, 500);
  await pool.query(
    "insert into mcp_gateway.calls (server, tool, ok, duration_ms, error, subject) values ($1,$2,$3,$4,$5,$6)",
    [server, tool, ok, Math.max(0, Math.round(durationMs)), msg, subject == null ? null : String(subject).slice(0, 200)],
  );
}

export async function listCalls(pool, limit = 50) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const r = await pool.query(
    "select id, ts, server, tool, ok, duration_ms, error, subject from mcp_gateway.calls order by id desc limit $1",
    [n],
  );
  return r.rows.map((x) => ({
    id: Number(x.id),
    ts: iso(x.ts),
    server: x.server,
    tool: x.tool,
    ok: x.ok,
    durationMs: x.duration_ms,
    error: x.error ?? null,
    subject: x.subject ?? null,
  }));
}