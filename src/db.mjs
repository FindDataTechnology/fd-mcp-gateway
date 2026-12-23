// ── 存储：一个 PostgreSQL database + schema mcp_gateway ─────────────────────
//
// 连接串唯一真源 FD_GATEWAY_PG_URL；未设时退 PG* 离散变量，再退本地默认
// （本地 facet 的 PG 实例 5432，库 fd_mcp_gateway —— 和 facet 同一个实例、不同 database）。

import pg from "pg";

const { Pool, Client } = pg;

export const SCHEMA = "mcp_gateway";
export const DEFAULT_LOCAL_URL = "postgresql://localhost:5432/fd_mcp_gateway";

/** 环境变量 → 连接串。 */
export function gatewayPgUrl(env = process.env) {
  const direct = String(env.FD_GATEWAY_PG_URL ?? "").trim();
  if (direct) return direct;
  const host = env.PGHOST || env.PG_HOST;
  const db = env.PGDATABASE || env.PG_DATABASE;
  if (host && db) {
    const port = env.PGPORT || env.PG_PORT || "5432";
    const user = env.PGUSER || env.PG_USER || "";
    const pass = env.PGPASSWORD || env.PG_PASSWORD || "";
    const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ""}@` : "";
    return `postgresql://${auth}${host}:${port}/${db}`;
  }
  return DEFAULT_LOCAL_URL;
}

function quoteIdent(s) {
  return `"${String(s).replaceAll('"', '""')}"`;
}

/** 目标 database 不存在就建（连维护库 postgres）。幂等；并发创建撞 42P04 当成功。 */
export async function ensureDatabase(url) {
  const u = new URL(url);
  const dbName = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (!dbName) throw new Error(`连接串没带 database：${u.origin}${u.pathname}`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dbName)) throw new Error(`database 名不合法：${dbName}`);
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const r = await client.query("select 1 from pg_database where datname = $1", [dbName]);
    if (r.rowCount === 0) {
      try {
        await client.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
      } catch (e) {
        // 42P04 duplicate_database（或并发时的唯一键冲突）：别人刚建好，算成功
        if (e.code !== "42P04" && e.code !== "23505") throw e;
      }
    }
  } finally {
    await client.end();
  }
  return dbName;
}

const DDL = `
CREATE SCHEMA IF NOT EXISTS ${SCHEMA};

CREATE TABLE IF NOT EXISTS ${SCHEMA}.servers (
  name        text PRIMARY KEY,
  description text NOT NULL DEFAULT '',
  transport   text NOT NULL CHECK (transport IN ('http','stdio')),
  url         text,
  command     text,
  args        jsonb NOT NULL DEFAULT '[]'::jsonb,
  env         jsonb NOT NULL DEFAULT '{}'::jsonb,
  headers     jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled     boolean NOT NULL DEFAULT true,
  tags        text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.skills (
  name        text PRIMARY KEY,
  description text NOT NULL DEFAULT '',
  content     text NOT NULL,
  tags        text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.calls (
  id          bigserial PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  server      text NOT NULL,
  tool        text NOT NULL,
  ok          boolean NOT NULL,
  duration_ms integer NOT NULL,
  error       text,
  subject     text
);
CREATE INDEX IF NOT EXISTS calls_ts_desc ON ${SCHEMA}.calls (ts DESC);
-- 老库补列（2026-12-24 auth 落地：审计带调用方 subject）
ALTER TABLE ${SCHEMA}.calls ADD COLUMN IF NOT EXISTS subject text;

-- ── 统一平台目录：contracts（契约，带版本/digest/消费方 pin）＋ bundles（≡ virtual server）──
CREATE TABLE IF NOT EXISTS ${SCHEMA}.contracts (
  name        text PRIMARY KEY,
  kind        text NOT NULL DEFAULT 'doc',
  description text NOT NULL DEFAULT '',
  version     text NOT NULL,
  digest      text NOT NULL,
  body        text NOT NULL,
  tags        text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.contract_versions (
  id         bigserial PRIMARY KEY,
  name       text NOT NULL REFERENCES ${SCHEMA}.contracts(name) ON DELETE CASCADE,
  version    text NOT NULL,
  digest     text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.contract_pins (
  contract   text NOT NULL REFERENCES ${SCHEMA}.contracts(name) ON DELETE CASCADE,
  consumer   text NOT NULL,
  version    text NOT NULL,
  digest     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contract, consumer)
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.bundles (
  name        text PRIMARY KEY,
  description text NOT NULL DEFAULT '',
  servers     text[] NOT NULL DEFAULT '{}',
  tools       jsonb,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ── 旧 registry 兼容表（2026-12-24 退休过渡期；照见 src/compat.mjs） ──
-- agents / legacy_virtual_servers 存旧文档原样（path = 旧 _id）；patch_keys 是
-- 旧 wgk- 前缀 key 的 sha256 + status，鉴权用（见 auth.mjs patchKeyLookup）。
CREATE TABLE IF NOT EXISTS ${SCHEMA}.agents (
  path       text PRIMARY KEY,
  doc        jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.legacy_virtual_servers (
  path       text PRIMARY KEY,
  doc        jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ${SCHEMA}.patch_keys (
  key_hash   text PRIMARY KEY,
  name       text,
  username   text,
  groups     text[] NOT NULL DEFAULT '{}',
  status     text NOT NULL DEFAULT 'active',
  doc        jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

/** 幂等建 schema + 三张表。并发安全：advisory lock 串行化（CREATE SCHEMA IF NOT EXISTS 会竞态）。 */
export async function ensureSchema(pool) {
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [727_001]);
    await client.query(DDL);
  } finally {
    await client.query("select pg_advisory_unlock($1)", [727_001]).catch(() => {});
    client.release();
  }
}

export function createPool(url = gatewayPgUrl()) {
  return new Pool({ connectionString: url, max: 4, idleTimeoutMillis: 10_000 });
}

/** 一步到位：建库（如需）→ 连接池 → 建表。 */
export async function openStore(url = gatewayPgUrl()) {
  await ensureDatabase(url);
  const pool = createPool(url);
  await ensureSchema(pool);
  return pool;
}