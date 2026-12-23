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
  error text,
  subject text
)

contracts(
  name text primary key,            -- ^[a-z0-9][a-z0-9._:-]*$（≤200，不含 "/"）
  kind text not null default 'doc', -- ^[a-z][a-z0-9_-]*$
  description text not null default '',
  version text not null,            -- head 版本号（整数串），从 '1' 起
  digest text not null,             -- sha256(body) hex
  body text not null,
  tags text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
)

contract_versions(
  id bigserial primary key,
  name text not null references contracts(name) on delete cascade,
  version text not null, digest text not null, body text not null,
  created_at timestamptz not null default now(),
  unique (name, version)
)

contract_pins(
  contract text not null references contracts(name) on delete cascade,
  consumer text not null,           -- 消费方名字（如 fd-wire / 某个 agent 实例）
  version text not null, digest text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (contract, consumer)
)

bundles(                            -- ≡ virtual server
  name text primary key,            -- 同 server 规则（不含 "__"）
  description text not null default '',
  servers text[] not null,          -- 成员 server 名
  tools jsonb,                      -- null = 全放行；{server:[tool,...]} = 给了的 server 按白名单
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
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
- bundle 端点 `POST /mcp/bundle/<name>`：只聚合 bundle 里的 server，`tools/list` 经 `bundleAllows` 过滤；
  `tools/call` 先过白名单（不过 → `-32602` 并写审计）；未知/停用 bundle → `-32602`；
  `serverInfo.name = fd-mcp-gateway:bundle:<name>`；缺失/停用的成员 server 走 `_errors` 不拖垮整表。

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
| GET | `/health` | `{ok:true, servers:n, skills:m, contracts:k, bundles:b, version}`（不鉴权） |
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
| GET/POST | `/api/contracts` | 列表（不带 body）/ upsert 契约（`changed ? 201 : 200`） |
| GET/DELETE | `/api/contracts/<name>` | 读（`?version=N` 指定版本；`?consumer=<c>` 按 pin 解析）/ 删（级联 versions+pins） |
| GET | `/api/contracts/<name>/versions` | 版本历史（新→旧） |
| GET | `/api/contracts/<name>/pins` | pin 列表（带 `behind`） |
| PUT/DELETE | `/api/contracts/<name>/pins/<consumer>` | 钉版本（body 可省 `{version}`，省略=head）/ 解 pin |
| GET/POST | `/api/bundles` | 列表 / upsert bundle |
| GET/PATCH/DELETE | `/api/bundles/<name>` | 读 / 局部改 / 删 |

## D9 — 统一能力目录：contracts + bundles（2026-12-24 追加）

每项能力三件套：`mcp`（servers，怎么调）/ `skill`（怎么用）/ `contract`（守什么规矩）。
contract 的存储模型：

- **版本由 digest 驱动**：`digest = sha256(body)`。upsert 时正文没变 → 不升版、只更新 kind/description/tags；
  变了 → `version = max+1` 并 append `contract_versions` 一行留旧版。所以「改描述」不制造无意义版本。
- **消费方 pin**：`contract_pins(contract, consumer)` 记住某消费方钉住的 version+digest；
  读时 `GET /api/contracts/<name>?consumer=<c>`：有 pin 回钉住那版（`pinned:true`），无 pin 回 head（`pinned:false`）。
  `GET .../pins` 的 `behind` = 钉住版本 ≠ head，用来发现「该升级了」的消费方。
- **平台只做存 / 发 / 记**：不解析契约正文、不做校验器、不做渲染；怎么守规矩是消费方/agent 的事。
- **bundle ≡ virtual server**：成员 `servers[]` + 可选 `tools` 白名单；`tools=null` 或没给某 server 条目 = 全放行。
- 契约名不允许 `/`（`^[a-z0-9][a-z0-9._:-]*$`）——路径按 `/` 切段解析，免得编码歧义。

## D8 — 与 facet 的关系（本 change 不接）

- facet `mcp-local` 插件今天读本地目录投影（`facet/mcp-catalog-local.js`）；将来它的来源可以是
  `GET /api/servers`（字段映射是后续 change）。
- facet 的 `registry-bridge` 消费的 `/api/servers`、`/api/skills` 字段形状更杂
  （`path` / `display_name` / `is_enabled` / `health_status` / `status` …）；本网关先给干净形状，
  兼容别名在切换 change 里加，不在本仓硬塞旧形状。