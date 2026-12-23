// ── 目录存储：servers（MCP server 定义）与 skills（技能原文）────────────────
//
// 校验在这里，SQL 也在这里。server 名禁 `__`（聚合端点的工具名分隔符）。

import { createHash } from "node:crypto";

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

// ── contracts（契约：一等公民，带版本 + digest + 消费方 pin）──────────────────
//
// upsert：body 的 sha256 = digest。同 digest 不动版本；body 变了 → version+1 并 append
// 到 contract_versions（历史只增不改）。消费方（repo/服务）可用 pin 钉住某一版。

const CONTRACT_NAME_RE = /^[a-z0-9][a-z0-9._:-]*$/;
const CONTRACT_KIND_RE = /^[a-z][a-z0-9_-]*$/;

export function contractDigest(body) {
  return createHash("sha256").update(String(body), "utf8").digest("hex");
}

export function validateContract(input) {
  if (!input || typeof input !== "object") throw new ValidationError("body 必须是 JSON 对象");
  const name = str(input.name, "name");
  if (name.length > 200 || !CONTRACT_NAME_RE.test(name)) {
    throw new ValidationError(`name 不合法（^[a-z0-9][a-z0-9._:-]*$，≤200）：${name}`);
  }
  const kind = input.kind === undefined ? "doc" : str(input.kind, "kind");
  if (!CONTRACT_KIND_RE.test(kind)) throw new ValidationError(`kind 不合法（^[a-z][a-z0-9_-]*$）：${kind}`);
  if (typeof input.body !== "string" || input.body.length === 0) throw new ValidationError("body 必须是非空字符串");
  return {
    name,
    kind,
    description: input.description === undefined ? "" : String(input.description),
    body: input.body,
    tags: input.tags === undefined ? [] : strArray(input.tags, "tags"),
  };
}

const CONTRACT_COLS = "name, kind, description, version, digest, tags, created_at, updated_at";

function rowToContract(r) {
  return {
    name: r.name,
    kind: r.kind,
    description: r.description,
    version: r.version,
    digest: r.digest,
    tags: r.tags ?? [],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listContracts(pool) {
  const r = await pool.query(`select ${CONTRACT_COLS} from mcp_gateway.contracts order by name`);
  return r.rows.map(rowToContract);
}

export async function getContract(pool, name) {
  const r = await pool.query(`select ${CONTRACT_COLS}, body from mcp_gateway.contracts where name = $1`, [name]);
  return r.rowCount ? { ...rowToContract(r.rows[0]), body: r.rows[0].body } : null;
}

export async function getContractVersion(pool, name, version) {
  const r = await pool.query(
    "select name, version, digest, body, created_at from mcp_gateway.contract_versions where name = $1 and version = $2",
    [name, String(version)],
  );
  if (!r.rowCount) return null;
  return { name: r.rows[0].name, version: r.rows[0].version, digest: r.rows[0].digest, body: r.rows[0].body, createdAt: iso(r.rows[0].created_at) };
}

export async function listContractVersions(pool, name) {
  const r = await pool.query(
    "select version, digest, created_at from mcp_gateway.contract_versions where name = $1 order by version::int desc",
    [name],
  );
  return r.rows.map((x) => ({ version: x.version, digest: x.digest, createdAt: iso(x.created_at) }));
}

/** upsert 契约 → {contract（新的 head，含 body）, changed}。同 digest 不升版本。 */
export async function upsertContract(pool, input) {
  const c = validateContract(input);
  const digest = contractDigest(c.body);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const cur = await client.query("select version, digest from mcp_gateway.contracts where name = $1 for update", [c.name]);
    let version;
    let changed;
    if (cur.rowCount === 0) {
      version = "1";
      await client.query(
        `insert into mcp_gateway.contracts (name, kind, description, version, digest, body, tags)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [c.name, c.kind, c.description, version, digest, c.body, c.tags],
      );
      await client.query(
        "insert into mcp_gateway.contract_versions (name, version, digest, body) values ($1,$2,$3,$4)",
        [c.name, version, digest, c.body],
      );
      changed = true;
    } else if (cur.rows[0].digest === digest) {
      version = cur.rows[0].version;
      changed = false;
      await client.query(
        "update mcp_gateway.contracts set kind=$2, description=$3, tags=$4, updated_at=now() where name=$1",
        [c.name, c.kind, c.description, c.tags],
      );
    } else {
      const next = await client.query(
        "select coalesce(max(version::int), 0) + 1 as next from mcp_gateway.contract_versions where name = $1",
        [c.name],
      );
      version = String(next.rows[0].next);
      await client.query(
        `update mcp_gateway.contracts
            set kind=$2, description=$3, version=$4, digest=$5, body=$6, tags=$7, updated_at=now()
          where name=$1`,
        [c.name, c.kind, c.description, version, digest, c.body, c.tags],
      );
      await client.query(
        "insert into mcp_gateway.contract_versions (name, version, digest, body) values ($1,$2,$3,$4)",
        [c.name, version, digest, c.body],
      );
      changed = true;
    }
    await client.query("commit");
    return { contract: await getContract(pool, c.name), changed };
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function deleteContract(pool, name) {
  const r = await pool.query("delete from mcp_gateway.contracts where name = $1", [name]);
  return r.rowCount > 0;
}

export async function listContractPins(pool, name) {
  const head = await getContract(pool, name);
  if (!head) return null;
  const r = await pool.query(
    "select consumer, version, digest, updated_at from mcp_gateway.contract_pins where contract = $1 order by consumer",
    [name],
  );
  return r.rows.map((x) => ({
    consumer: x.consumer,
    version: x.version,
    digest: x.digest,
    behind: x.version !== head.version,
    updatedAt: iso(x.updated_at),
  }));
}

/** pin 契约到某消费方；version 省略 = 钉当前 head。contract 不存在 → null。 */
export async function pinContract(pool, name, consumer, version = null) {
  if (typeof consumer !== "string" || consumer.length === 0) throw new ValidationError("consumer 必须是非空字符串");
  const head = await getContract(pool, name);
  if (!head) return null;
  let target;
  if (version === null || version === undefined || version === "") {
    target = { version: head.version, digest: head.digest };
  } else {
    const v = await getContractVersion(pool, name, version);
    if (!v) throw new ValidationError(`contract ${name} 没有版本 ${version}`);
    target = { version: v.version, digest: v.digest };
  }
  const r = await pool.query(
    `insert into mcp_gateway.contract_pins (contract, consumer, version, digest)
     values ($1,$2,$3,$4)
     on conflict (contract, consumer) do update set version = excluded.version, digest = excluded.digest, updated_at = now()
     returning consumer, version, digest, updated_at`,
    [name, consumer, target.version, target.digest],
  );
  return {
    consumer: r.rows[0].consumer,
    version: r.rows[0].version,
    digest: r.rows[0].digest,
    behind: r.rows[0].version !== head.version,
    updatedAt: iso(r.rows[0].updated_at),
  };
}

export async function unpinContract(pool, name, consumer) {
  const r = await pool.query("delete from mcp_gateway.contract_pins where contract = $1 and consumer = $2", [name, consumer]);
  return r.rowCount > 0;
}

// ── bundles（≡ virtual server：具名的一组 server + 可选工具白名单）────────────

export function validateBundle(input) {
  if (!input || typeof input !== "object") throw new ValidationError("body 必须是 JSON 对象");
  const name = str(input.name, "name");
  if (!SERVER_NAME_RE.test(name)) throw new ValidationError(`name 不合法（^[a-z0-9][a-z0-9_-]*$）：${name}`);
  if (name.includes("__")) throw new ValidationError(`name 不能含 "__"：${name}`);
  const servers = input.servers === undefined ? [] : strArray(input.servers, "servers");
  if (servers.length === 0) throw new ValidationError("servers 不能为空");
  for (const s of servers) {
    if (!SERVER_NAME_RE.test(s)) throw new ValidationError(`servers 里有不合法的 server 名：${s}`);
  }
  let tools = null;
  if (input.tools !== undefined && input.tools !== null) {
    if (typeof input.tools !== "object" || Array.isArray(input.tools)) {
      throw new ValidationError("tools 必须是 {server:[tool,...]} 对象");
    }
    tools = {};
    for (const [k, v] of Object.entries(input.tools)) {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) {
        throw new ValidationError(`tools.${k} 必须是字符串数组`);
      }
      tools[k] = v;
    }
  }
  return {
    name,
    description: input.description === undefined ? "" : String(input.description),
    servers: [...new Set(servers)],
    tools,
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
  };
}

const BUNDLE_COLS = "name, description, servers, tools, enabled, created_at, updated_at";

function rowToBundle(r) {
  return {
    name: r.name,
    description: r.description,
    servers: r.servers ?? [],
    tools: r.tools ?? null,
    enabled: r.enabled,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listBundles(pool) {
  const r = await pool.query(`select ${BUNDLE_COLS} from mcp_gateway.bundles order by name`);
  return r.rows.map(rowToBundle);
}

export async function getBundle(pool, name) {
  const r = await pool.query(`select ${BUNDLE_COLS} from mcp_gateway.bundles where name = $1`, [name]);
  return r.rowCount ? rowToBundle(r.rows[0]) : null;
}

export async function upsertBundle(pool, input) {
  const b = validateBundle(input);
  const r = await pool.query(
    `insert into mcp_gateway.bundles (name, description, servers, tools, enabled)
     values ($1,$2,$3,$4::jsonb,$5)
     on conflict (name) do update set
       description = excluded.description, servers = excluded.servers, tools = excluded.tools,
       enabled = excluded.enabled, updated_at = now()
     returning ${BUNDLE_COLS}`,
    [b.name, b.description, b.servers, b.tools === null ? null : JSON.stringify(b.tools), b.enabled],
  );
  return rowToBundle(r.rows[0]);
}

export async function patchBundle(pool, name, patch) {
  const cur = await getBundle(pool, name);
  if (!cur) return null;
  const merged = { ...cur, ...patch, name };
  return upsertBundle(pool, merged);
}

export async function deleteBundle(pool, name) {
  const r = await pool.query("delete from mcp_gateway.bundles where name = $1", [name]);
  return r.rowCount > 0;
}

/** bundle 是否允许某个 server 的某个工具：server 在 servers 里；tools 为 null 或没给该 server 条目 → 全放行；给了 → 白名单。 */
export function bundleAllows(bundle, server, tool) {
  if (!bundle || !Array.isArray(bundle.servers) || !bundle.servers.includes(server)) return false;
  const filter = bundle.tools;
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return true;
  const list = filter[server];
  if (list === undefined) return true;
  return Array.isArray(list) && list.includes(tool);
}
