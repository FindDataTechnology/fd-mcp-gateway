# Design: local-first-mcp-gateway

## D1 — 形态：单 Node 进程 + 一个 PG database

- **语言/运行时**：Node ESM（与 facet 同栈）。运行时依赖只有 `pg`，其余用 Node 内置（`node:http`、
  `node:child_process`）。不引 express — 路由面只有十来个端点，手写分发比引框架轻。
- **存储**：同一个 PG 实例（本地就是 facet 必带的那台 5432），**独立 database `fd_mcp_gateway`**，
  schema `mcp_gateway`。连接串唯一真源 `FD_GATEWAY_PG_URL`；未设时由 `PGHOST/PGUSER/...` 拼，
  再退到 `postgresql://localhost:5432/fd_mcp_gateway`（本地零配置）。
- **为什么不是 facet 库里的一个 schema**：网关是独立组件、独立生命周期（云上也要跑），
  按「role + database + schema 逻辑隔离」它拿自己的 database。同一个实例 = 本地零新增基础设施。
- **启动**：`node src/cli.mjs serve`（或 `npx fd-mcp-gateway serve`）。

## D2 — 表（schema `mcp_gateway`）

```sql
servers(
  name text primary key,            -- ^[a-z0-9][a-z0-9-]*$，不含 "__"
  description text not null default '',
  transport text not null,          -- 'http' | 'stdio'
  url text,                         -- http
  command text, args jsonb, env jsonb,   -- stdio
  headers jsonb not null default '{}'::jsonb,  -- http（含鉴权头；本地库，不加密）
  enabled boolean not null default true,
  tags text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
)

skills(
  name text primary key,
  description text not null default '',
  content text not null,            -- SKILL.md 原文
  tags text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
)

calls(
  id bigserial primary key,
  ts timestamptz not null default now(),
  server text not null,
  tool text not null,
  ok boolean not null,
  duration_ms integer not null,
  error text
)
```

`calls` 只有 insert 和「最近 N 条」读；索引 `(ts desc)` 一个。

## D3 — 聚合命名

- 工具名 `<server>__<tool>`：server 名正则禁 `__`，所以 `indexOf("__")` 切分唯一可逆。
- `tools/list` 聚合全部 `enabled` server：并发拉、单 server 失败**不**拖垮整表 —— 该 server 的工具缺席，
  并在响应里带 `_errors: [{server, message}]`（MCP 客户端不认识就忽略这个键）。
- 后端分页（`nextCursor`）循环拉完，带页数上限（32）防死循环。
- `tools/call` 按前缀找 server：找不到 → JSON-RPC error `-32602`（invalid params，消息里点名 server）。
  后端返回 `isError: true` 的 MCP 结果原样透传（那是工具级结果，不是协议错误）。
- 单 server 端点 `POST /mcp/<server>` 工具名不加前缀、也不接受前缀（直通，给「我知道我要哪个 server」的客户端）。

## D4 — 传输

**http（Streamable HTTP，客户端侧）**
- `POST <url>`，`Content-Type: application/json`，`Accept: application/json, text/event-stream`。
- 响应 `application/json` → 直接读 body；`text/event-stream` → 逐行取 `data:` 里第一条 JSON-RPC 响应。
- 会话：`initialize` 响应头有 `Mcp-Session-Id` 就存内存（按 server），后续请求带上；
  `initialize` 后补发 `notifications/initialized`。遇到 404/400（会话过期）清缓存重来一次。
- 不主动轮询、不订阅 listChanged（低频场景无必要）。

**stdio（本地子进程）**
- 按需 spawn（`command` + `args` + `env`），JSON-RPC 以**换行分隔 JSON** 走 stdin/stdout（MCP stdio 口径）。
- 进程内串行化请求（一次一条，等响应），带超时（默认 30s，`FD_GATEWAY_CALL_TIMEOUT_MS` 可调）。
- 空闲 5 分钟自动 kill（`FD_GATEWAY_STDIO_IDLE_MS`）；server 记录变更时 kill 旧进程。

## D5 — 鉴权（Logto 兼容）

- **Logto access token**：`FD_GATEWAY_LOGTO_ENDPOINT` 设置即开；`jose` 远程 JWKS
  （`<endpoint>/oidc/jwks`，缓存 10min）验签，校验 `iss=<endpoint>/oidc`、
  `aud ∈ FD_GATEWAY_LOGTO_AUDIENCE`（默认 `https://mcp.finddatatech.cloud/api,https://mcp.finddatatech.cloud`）、`exp`；
  算法 RS256 / ES384 / ES256（Logto 现用 ES384）。
- **静态兜底**：`FD_GATEWAY_TOKEN`（constant-time 比较，全权）。
- **权限**：read / call / write。有效 Logto token 无 `gateway:*` scope → 默认 read+call（兼容存量 M2M）；
  有 `gateway:*` scope → 只认显式（`gateway:read` / `gateway:call` / `gateway:write`(隐含 read) / `gateway:admin`）；
  role `gateway-admin` → 全权。GET `/api/*` 要 read；非 GET `/api/*` 要 write；MCP `tools/call` 要 call，其余要 read。
- **挑战**：401 `WWW-Authenticate: Bearer realm="fd-mcp-gateway", resource_metadata="<origin>/.well-known/oauth-protected-resource"`；
  403 `Bearer error="insufficient_scope", scope="gateway:write|gateway:call|gateway:read"`。
- **RFC 9728 元数据**：`GET /.well-known/oauth-protected-resource` 公开，`authorization_servers:[issuer]`、
  `scopes_supported:["gateway:read","gateway:call","gateway:write"]`。
- 不实现 OAuth 授权码流程（那是 Logto 的事）；网关只做资源服务器（resource server）。

## D6 — 审计

- 每次 `tools/call`（无论成功、工具级失败、协议失败）插一行 `calls`；失败带 `error` 文本（截断 500 字符）；
  `subject` 记调用方（Logto `sub` / `static-token` / null）。
- 写审计失败**不**影响调用结果（swallow + 打印）。
- 低频：单次调用一次 insert，无批量任务。

## D7 — HTTP 路由（全部 JSON）

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | `{ok:true, servers:n, skills:m, version}`（不鉴权） |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 元数据（不鉴权） |
| POST | `/mcp` | MCP 聚合端点（Streamable HTTP） |
| POST | `/mcp/<server>` | MCP 单 server 端点 |
| GET | `/api/servers` | 列表（`{servers, total}`） |
| POST | `/api/servers` | 新增/upsert（同名覆盖） |
| GET/PATCH/DELETE | `/api/servers/<name>` | 读 / 改 / 删 |
| GET | `/api/skills` | 列表（`{skills, total}`） |
| POST | `/api/skills` | 新增/upsert |
| GET/DELETE | `/api/skills/<name>` | 读 / 删 |
| GET | `/api/calls?limit=50` | 最近调用（默认 50，上限 500） |

## D8 — 与 facet 的关系（本 change 不接）

- facet `mcp-local` 插件今天读本地目录投影（`facet/mcp-catalog-local.js`）；将来它的来源可以是
  `GET /api/servers`（字段映射是后续 change）。
- facet 的 `registry-bridge` 消费的 `/api/servers`、`/api/skills` 字段形状更杂
  （`path` / `display_name` / `is_enabled` / `health_status` / `status` …）；本网关先给干净形状，
  兼容别名在切换 change 里加，不在本仓硬塞旧形状。