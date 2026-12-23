# mcp-gateway Specification

## Purpose

本地优先的 MCP 网关与目录存储：单进程、单 PostgreSQL database、无人类控制台。
本地（用户电脑，facet 必带 PG）与云端跑同一份代码，只靠环境变量区分。低频、省资源、可用即可 —— 不做高可用。

## Requirements

### Requirement: 单进程单库

网关 SHALL 是单个 Node 进程，唯一存储是 PostgreSQL 的一个 database（schema `mcp_gateway`，表
`servers` / `skills` / `calls`）。它 MUST NOT 依赖 MongoDB、Keycloak/Logto、K8s 编排、Redis 或任何第二个数据库。
连接串唯一真源是 `FD_GATEWAY_PG_URL`；未设置时 SHALL 依次回退到 `PG*` 离散变量、再回退到
`postgresql://localhost:5432/fd_mcp_gateway`。

#### Scenario: 空库首次启动自动建 schema

- **WHEN** 进程启动时目标 database 里没有 `mcp_gateway` schema
- **THEN** 网关自动 `CREATE SCHEMA IF NOT EXISTS mcp_gateway` 并建三张表（幂等），不需要人工执行迁移

#### Scenario: 启动命令本地与云端同形

- **WHEN** 在本地或云端执行 `node src/cli.mjs serve`
- **THEN** 唯一区别是 `FD_GATEWAY_PG_URL` / `FD_GATEWAY_PORT` 环境变量；代码路径完全一致

### Requirement: 目录存储：servers 与 skills

`servers` SHALL 存 MCP server 定义（`name`、`description`、`transport`、`url`、`command`、`args`、`env`、`headers`、`enabled`、`tags`），
`skills` SHALL 存技能原文（`name`、`description`、`content`、`tags`）。
两者 SHALL 通过 HTTP JSON API 增删查改；API 形状见 design D7。写操作 SHALL 校验：
server `name` 匹配 `^[a-z0-9][a-z0-9-]*$`（不含 `__`，因为它是工具名分隔符）；
`transport` 只能是 `http` 或 `stdio`；`http` 必须有 `url`，`stdio` 必须有 `command`。非法请求返回 400 且不落库。

#### Scenario: 增删查 server

- **WHEN** `POST /api/servers` 写入 `{name:"demo", transport:"http", url:"http://127.0.0.1:9000/mcp"}`
- **THEN** 返回 201；`GET /api/servers` 列出它；`DELETE /api/servers/demo` 后列出为空

#### Scenario: 非法 server 被拒

- **WHEN** `POST /api/servers` 写 `name:"a__b"` 或 `transport:"stdio"` 但无 `command`
- **THEN** 400，库里没有这一行

#### Scenario: skill 内容原样存取

- **WHEN** `POST /api/skills` 写入 `{name:"demo-skill", content:"# 标题\n正文"}`
- **THEN** `GET /api/skills/demo-skill` 的 `content` 与写入逐字符相同

### Requirement: 聚合 MCP 端点 `POST /mcp`

网关 SHALL 在 `POST /mcp` 提供 MCP Streamable HTTP 端点，处理 `initialize`、
`notifications/initialized`、`ping`、`tools/list`、`tools/call`（其余方法返回 JSON-RPC error `-32601`）。
`tools/list` SHALL 聚合所有 `enabled` server 的工具，工具名规范为 `<server>__<tool>`。
`tools/call` SHALL 按 `__` 前缀把调用路由到对应 server，并保持 `arguments` 原样透传。

#### Scenario: initialize 握手

- **WHEN** 客户端 `POST /mcp` 发 `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`
- **THEN** 返回 `result.protocolVersion`、`result.capabilities.tools`、`result.serverInfo.name`

#### Scenario: tools/list 是聚合的

- **WHEN** 有两个 enabled server A（工具有 `echo`）与 B（工具有 `ping`），`tools/list` 被调用
- **THEN** 返回的工具名含 `A__echo` 与 `B__ping`，且每个工具的 `inputSchema` 来自后端

#### Scenario: tools/call 路由正确

- **WHEN** `tools/call` 的 `params.name` 是 `A__echo`、`params.arguments` 是 `{"text":"hi"}`
- **THEN** 后端 A 收到名为 `echo`、arguments 为 `{"text":"hi"}` 的调用；结果原样返回给客户端

#### Scenario: 单个后端失败不拖垮聚合表

- **WHEN** server B 不可达而 A 正常，客户端调 `tools/list`
- **THEN** 返回 A 的工具（不是整体 500），并带 `result._errors:[{server:"B", message:...}]`

#### Scenario: 未知 server 前缀

- **WHEN** `tools/call` 的 `name` 是 `nope__x`
- **THEN** 返回 JSON-RPC error（code `-32602`），消息里点名 `nope`

### Requirement: 单 server 直通端点 `POST /mcp/<server>`

网关 SHALL 支持 `POST /mcp/<name>`，只暴露该 server 的工具：`tools/list` 的 `name` 不加前缀，
`tools/call` 的 `name` 直接作为该 server 的工具名。

#### Scenario: 直通不加前缀

- **WHEN** `POST /mcp/A` 的 `tools/list`
- **THEN** 返回的工具名是 `echo`（不是 `A__echo`）；`tools/call` `{name:"echo"}` 路由到 A 的 `echo`

### Requirement: 后端传输 http 与 stdio

`http` 传输 SHALL 向 server 的 `url` 发 Streamable HTTP `POST`（`Accept: application/json, text/event-stream`），
响应为 `application/json` 或 `text/event-stream` 时都能取出 JSON-RPC 响应；响应的 `Mcp-Session-Id` 头
SHALL 被记住并在后续请求带上，`initialize` 后 SHALL 发 `notifications/initialized`。
`stdio` 传输 SHALL 按需 spawn 子进程（`command` + `args` + `env`），用**换行分隔 JSON** 在 stdin/stdout 上通 JSON-RPC；
请求串行化；空闲超过 `FD_GATEWAY_STDIO_IDLE_MS`（默认 300000）自动 kill 子进程。
单次后端调用超时 `FD_GATEWAY_CALL_TIMEOUT_MS`（默认 30000），超时返回 JSON-RPC error。

#### Scenario: SSE 响应也能读

- **WHEN** 后端以 `text/event-stream` 返回 `data: {"jsonrpc":"2.0","id":2,"result":{...}}`
- **THEN** 网关解析出该 result 并返回给客户端

#### Scenario: stdio 后端起、用、收

- **WHEN** 配置了 `transport:"stdio"` 的 server 且被 `tools/call` 命中
- **THEN** 网关 spawn 它、完成一次 JSON-RPC 往返、把结果返回；空闲到期后进程被回收

### Requirement: 鉴权：Logto 兼容 + 静态 bearer 兜底

网关 SHALL 同时支持两种凭据：Logto 签发的 OIDC access token（JWT，用 `<endpoint>/oidc/jwks`
验签，校验 iss / aud / exp，算法 RS256/ES384/ES256）与静态 `FD_GATEWAY_TOKEN`。
除 `/health` 与 `/.well-known/oauth-protected-resource*` 外，所有路径 MUST 先过鉴权：无凭据或凭据无效 401。
两者都未配置时 SHALL 开放（本地开发）。

权限模型：有效 Logto token 默认 read+call；写目录（POST/PATCH/DELETE /api/*）MUST 有 scope
`gateway:write`（无则 403，`WWW-Authenticate: Bearer error="insufficient_scope", scope="gateway:write"`）；
`gateway:admin` 或 Logto role `gateway-admin` 全权；静态 token 全权。
token 带任何 `gateway:*` scope 时只认显式 scope（`gateway:read` / `gateway:call` / `gateway:write` / `gateway:admin`）。
调用方 subject（Logto `sub`）SHALL 写入 `calls.subject`。

#### Scenario: 无凭据 401

- **WHEN** 配了 `FD_GATEWAY_TOKEN` 或 `FD_GATEWAY_LOGTO_ENDPOINT`，请求没有 Authorization 头
- **THEN** 401，`WWW-Authenticate` 带 `resource_metadata="<origin>/.well-known/oauth-protected-resource"`（Logto 时）

#### Scenario: 有效 Logto token 通过

- **WHEN** 持有效 Logto access token（aud 命中 `FD_GATEWAY_LOGTO_AUDIENCE`）请求 `GET /api/servers`
- **THEN** 200

#### Scenario: 写目录要 gateway:write

- **WHEN** 无 gateway:write scope 的有效 token `POST /api/servers`
- **THEN** 403，`WWW-Authenticate` 带 `scope="gateway:write"`；带 `gateway:write` 的 token 才 201

#### Scenario: 无效 token 401

- **WHEN** token 过期 / aud 不对 / iss 不对 / 签名不符
- **THEN** 401 `{error:"unauthorized", detail:...}`

#### Scenario: RFC 9728 元数据公开

- **WHEN** `GET /.well-known/oauth-protected-resource` 不带凭据
- **THEN** 200，`authorization_servers: ["<issuer>"]`、`scopes_supported` 含 `gateway:write`

### Requirement: 调用审计 `calls`

每次 `tools/call` SHALL 往 `calls` 插一行（`server`、`tool`、`ok`、`duration_ms`、`error`、`subject`），
成功与失败都记；审计写失败 MUST NOT 改变调用结果。`GET /api/calls?limit=N` 返回最近 N 条（默认 50，上限 500，按 `id desc`）。

#### Scenario: 成功调用留痕

- **WHEN** 一次 `tools/call` 成功返回
- **THEN** `calls` 多一行：`ok=true`、`server`/`tool` 为真实名（工具名去掉命名空间前缀）、`duration_ms` 非负

#### Scenario: 调用留痕查得到

- **WHEN** `GET /api/calls?limit=5`
- **THEN** 返回 ≤5 条，按 id 降序

### Requirement: 契约目录 contracts（版本 + pin）

平台 SHALL 存储契约：`name`（`^[a-z0-9][a-z0-9._:-]*$`，≤200）、`kind`、`description`、`body`、`tags`、
`version`（整数串，从 `1` 起）、`digest = sha256(body)` hex。
`POST /api/contracts` upsert：`body` 的 digest 不变 MUST NOT 升版（回 200 `changed:false`）；
变了 MUST 升版（`max+1`，append `contract_versions`，回 201 `changed:true`）。
`GET /api/contracts/<name>?version=N` 取指定版本；`?consumer=<c>` 时有 pin 回钉住那版（`pinned:true`），
否则回 head（`pinned:false`）。`PUT /api/contracts/<name>/pins/<consumer>` 钉版本（body 可省 `{version}`，省略=钉 head；
version 不存在 → 400；契约不存在 → 404）；`DELETE .../pins/<consumer>` 解 pin。
`GET .../pins` 返回 `behind`＝钉住版本 ≠ head。`DELETE /api/contracts/<name>` 级联删 versions 与 pins。

#### Scenario: 同正文不升版、改正文升一版

- **WHEN** 同一 `name` 先 POST `body:"v1"` 再 POST `body:"v1"` 再 POST `body:"v2"`
- **THEN** 版本依次是 `"1"`（changed:true → 201）、`"1"`（changed:false → 200）、`"2"`（201）；`versions` 有两条；`?version=1` 仍取得到 `"v1"`

#### Scenario: 消费方钉住旧版，head 前进后看得到 behind

- **WHEN** 契约到 v2 时 `fd-wire` pin 的是 v1
- **THEN** `GET /api/contracts/<name>?consumer=fd-wire` 回 v1 且 `pinned:true`；不带 consumer 回 v2；`GET .../pins` 里 `fd-wire.behind=true`

#### Scenario: 非法契约被拒

- **WHEN** `POST /api/contracts` 的 `name` 不合法或 `body` 为空
- **THEN** 400 `{error}`

### Requirement: 组合体 bundles（≡ virtual server）

平台 SHALL 存储 bundle：`name`（同 server 命名规则，不含 `__`）、`servers[]`（非空、成员名合法）、
`tools`（`null` 或 `{server:[tool,...]}` 白名单）、`enabled`。
`POST /mcp/bundle/<name>` SHALL 只聚合 bundle 内 `enabled` server 的工具；`tools/list` MUST 只列白名单允许的工具；
`tools/call` 命中白名单外工具或不在 bundle 的 server MUST 返回 JSON-RPC `-32602` 并写审计；
未知/停用 bundle → `-32602`；成员 server 缺失/停用 → 进 `result._errors` 不拖垮整表；
`initialize` 的 `serverInfo.name = fd-mcp-gateway:bundle:<name>`。

#### Scenario: bundle 白名单过滤与拒绝

- **WHEN** bundle `narrow` 成员 `alpha` 且 `tools={"alpha":["nope"]}`
- **THEN** `tools/list` 经 bundle 看不到 `alpha__echo`；`tools/call alpha__echo` 回 `-32602`，消息点名 `bundle narrow`

#### Scenario: bundle 与全量聚合走通

- **WHEN** bundle `core` 含 `alpha`(echo) 与 `beta`(ping)
- **THEN** 经 `/mcp/bundle/core` 的 `initialize` 报 `fd-mcp-gateway:bundle:core`；`tools/list` 列出 `alpha__echo`、`beta__ping`；`tools/call alpha__echo` 结果透传

### Requirement: 健康检查

`GET /health` SHALL 返回 200 与 JSON `{ok:true, servers:<enabled server 数>, skills:<skill 数>, contracts:<contract 数>, bundles:<bundle 数>, version}`。
DB 不可达时 SHALL 返回 503 与 `{ok:false, error}`（不伪造成功）。

#### Scenario: 健康可用

- **WHEN** 进程在跑且 DB 可达
- **THEN** `GET /health` → 200 `{ok:true,...}`