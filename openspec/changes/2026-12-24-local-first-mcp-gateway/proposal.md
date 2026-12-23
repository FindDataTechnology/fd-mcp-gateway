# Proposal: local-first-mcp-gateway

## Why（用户 2026-12-24 定调）

> 「我们的用户需要自己在本地启动 mcp，本地电脑也启动 mcp 网关……所以我才需要把 registry 替换的，
> 因为它阻碍了我们构造自己的 mcp 网关和存储系统。AI native 的方式的系统，它基本还是以人的方式去构建的，
> 而且要好几个数据库，这并不是我们要的东西。我们需要用户本地和云端都可以直接启动的，
> 访问批次并不需要很高，但是要省资源，也不需要高可用，但是要可用。」
>
> 「本地也用 postgres 呗，本地一定会启动 postgres 的，因为 postgres 是 facet 的必带了。」

fd-mcp-registry 的结构假设和「用户自己能起」正交：

- **四 pod K8s 栈**（registry / auth-server / mcpgw / mongodb）+ Keycloak/Logto IAM + 279 条路由 +
  179 个前端组件（人类控制台）。终端用户不可能在自己电脑上起这一套。
- **多数据库**：目录、审计、会话、凭证分在不同存储（MongoDB/DocumentDB + 若干边界），
  和我们「一个 PG 实例 + role/database/schema 逻辑隔离」的原则相反。
- **生产是单点**：`replicas=1` + `Recreate` + `nodeSelector: cheap-6`（一台 99 个 pod 的机器），
  容器没声明 ephemeral-storage request；2026-12-19 整机离线 37.7h 全栈消失；
  2026-12-24 当天实测被连续 Evicted 两次（exit 137）。
- **它今天实际只剩两件事**：目录读取（agents/skills/virtual-servers，等价物 54/54 对拍）与
  `POST /mcp` 网关（3252 次/24h、27 个 fd-prod 消费方）。

所以我们不是去修它，是**用我们自己的形状重做一个 MCP 网关 + 目录存储**：
单进程、单库、无人类控制台、本地与云端同一份代码。

## What Changes

- 新建仓 `fd-mcp-gateway`（本仓）。
- **统一能力目录**（PostgreSQL 一个 database、schema `mcp_gateway`）：`servers`（mcp，怎么调）/
  `skills`（怎么用）/ `contracts` + `contract_versions` + `contract_pins`（守什么规矩：digest 驱动版本 + 消费方 pin）/
  `bundles`（≡ virtual server：server 组合 + 工具白名单）/ `calls`（审计）。
  CRUD 走 HTTP API + CLI。没有 UI —— 第一公民是 agent，配置是数据。
- **鉴权（2026-12-24 追加，用户要求「必须兼容 Logto」）**：Logto access token 验签（JWKS，iss/aud/exp）+
  静态 `FD_GATEWAY_TOKEN` 兜底；scope `gateway:read|call|write|admin`；RFC 9728 元数据。
- **聚合网关**：MCP Streamable HTTP 端点
  - `POST /mcp` —— 聚合全部 enabled server：`initialize` / `tools/list`（命名空间 `<server>__<tool>`）/
    `tools/call`（按前缀路由回后端）
  - `POST /mcp/<server>` —— 单 server 直通（工具名不加前缀）
  - `POST /mcp/bundle/<name>` —— bundle 端点（只聚合 bundle 内 server + 工具白名单）
- **后端传输**：`http`（Streamable HTTP；响应 JSON 或 SSE 都吃）与 `stdio`（本地子进程，按需拉起、空闲回收）。
- **鉴权**：Logto 兼容（见上）+ 可选静态 bearer token；两者都不设即开放（仅本地开发）。不做 OAuth 授权码流。
- **审计**：`calls` 表，一行一次 `tools/call`（时间、server、tool、ok、耗时、错因）。
- **健康**：`GET /health`。
- 本地与云端**同一份代码、同一个启动命令**，只靠环境变量区分：
  `FD_GATEWAY_PG_URL` / `FD_GATEWAY_PORT` / `FD_GATEWAY_TOKEN`。

## Non-goals（明确不做，不是以后做）

- 高可用 / 多副本 / 反亲和 / K8s 编排 —— 用户原话「也不需要高可用，但是要可用」：坏了重启。
- 人类控制台 UI / 任何前端。
- A2A discovery（federation / ANS / well-known / ARD）。
- quota 管理面、egress-auth PAT 注入、IAM 用户组管理。
- MCP OAuth 授权流（L1 车道）/ 用户凭据池。

## Capabilities

### New Capabilities

- `mcp-gateway`：本地优先的 MCP 网关与目录存储的完整契约（单进程单库、目录 CRUD、聚合端点、
  传输、鉴权、审计、健康）。

### Modified Capabilities

（无 —— facet 侧的 `registry-bridge` / `mcp-local` 切换是后续 change，本 change 不动 facet 代码。）

## Impact

- 新仓 `fd-mcp-gateway`：`src/`（db / catalog / mcp / transport / gateway / server / cli）+ `test/`。
- 依赖：`pg` + `jose` + Node 内置模块。
- 后续（不在本 change）：facet `mcp-local` 插件指向本网关的目录面；云上 `mcp.finddatatech.cloud`
  的 27 个消费方按六面台账逐面迁移。