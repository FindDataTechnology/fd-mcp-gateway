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

### Requirement: 可选静态 bearer 鉴权

`FD_GATEWAY_TOKEN` 设置时，`/mcp*` 与 `/api/*` MUST 校验 `Authorization: Bearer <token>`（不匹配 401）；
`/health` 始终开放。未设置时全部开放（本地默认）。

#### Scenario: 未设 token 时开放

- **WHEN** `FD_GATEWAY_TOKEN` 未设置
- **THEN** `POST /mcp` 无 Authorization 头也能用

#### Scenario: 设了 token 就拒无头请求

- **WHEN** `FD_GATEWAY_TOKEN=t`，请求没有 Authorization 头或值不对
- **THEN** 401；带 `Authorization: Bearer t` 才通过

### Requirement: 调用审计 `calls`

每次 `tools/call` SHALL 往 `calls` 插一行（`server`、`tool`、`ok`、`duration_ms`、`error`），
成功与失败都记；审计写失败 MUST NOT 改变调用结果。`GET /api/calls?limit=N` 返回最近 N 条（默认 50，上限 500，按 `id desc`）。

#### Scenario: 成功调用留痕

- **WHEN** 一次 `tools/call` 成功返回
- **THEN** `calls` 多一行：`ok=true`、`server`/`tool` 为真实名（工具名去掉命名空间前缀）、`duration_ms` 非负

#### Scenario: 调用留痕查得到

- **WHEN** `GET /api/calls?limit=5`
- **THEN** 返回 ≤5 条，按 id 降序

### Requirement: 健康检查

`GET /health` SHALL 返回 200 与 JSON `{ok:true, servers:<enabled server 数>, skills:<skill 数>, version}`。
DB 不可达时 SHALL 返回 503 与 `{ok:false, error}`（不伪造成功）。

#### Scenario: 健康可用

- **WHEN** 进程在跑且 DB 可达
- **THEN** `GET /health` → 200 `{ok:true,...}`