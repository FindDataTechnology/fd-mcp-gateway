# Tasks

## 1. 仓与存储

- [x] 1.1 仓骨架：`package.json`（type module，bin `fd-mcp-gateway`，唯一运行时依赖 `pg`）、`README.md`、`.gitignore`
- [x] 1.2 `src/db.mjs`：`FD_GATEWAY_PG_URL` 解析（PG* 回退 → localhost 默认）、连接池、`ensureSchema()`（幂等建 schema + 三表）
- [x] 1.3 `src/catalog.mjs`：servers/skills 校验 + CRUD SQL；验收：非法 name/transport 拒、skill 内容逐字符相同
  - **verify**: `node --test test/catalog.test.mjs`

## 2. 网关

- [x] 2.1 `src/transport-http.mjs`：Streamable HTTP 客户端（JSON 或 SSE 响应、会话 id、notifications/initialized、超时、会话过期重试一次）
- [x] 2.2 `src/transport-stdio.mjs`：stdio 子进程（换行分隔 JSON、串行化、超时、空闲回收、变更即 kill）
- [x] 2.3 `src/gateway.mjs`：`initialize` / `tools/list` 聚合（命名空间 `server__tool`、_errors 宽容）/ `tools/call` 路由
- [x] 2.4 `src/server.mjs`：`node:http` 路由（/health、/mcp、/mcp/<server>、/api/servers、/api/skills、/api/calls、bearer 鉴权）
- [x] 2.5 `src/cli.mjs`：`serve` / `server add|list|rm` / `skill add|list` （给本机用，非必须）
  - **verify**: `node --test test/gateway.test.mjs test/server.test.mjs test/transport.test.mjs`

## 3. 实测与收口

- [x] 3.1 单测全绿（node:test，无外部网络；HTTP 后端用本机起桩 server，stdio 后端用本机桩脚本）
- [x] 3.2 本地实测：真 PG（`fd_mcp_gateway` database）起网关 → 注册桩 MCP server → 走通 initialize / tools/list / tools/call → `calls` 有行 → `/health` 200
- [x] 3.3 资源实测：网关进程 RSS、常驻内存；记录数字
- [x] 3.4 README：本地启动（一条命令）、环境变量、API 表、MCP 端点说明

## 验收记录（2026-12-24）

- 单测：`npm test` → 16 pass / 0 fail（catalog 5、gateway 4、server 2、transport 4、另有 helpers 内断言）
- 本地实测：真 PG `fd_mcp_gateway` 库 + `serve --port 7391` → `POST /mcp initialize` 回 `serverInfo.name=fd-mcp-gateway`；`tools/list` 聚合出 `local-echo__add`；`tools/call` 19+23 → `"42"`；`/api/calls` 落 1 行；`/health` 200 `{ok:true,servers:1,skills:0,version:"0.1.0"}`；`skill add/list/rm` 往返通过
- 资源：网关进程 RSS 51.3 MB（空载）/ 50.9 MB（调用后）；node_modules 832K / 14 包
- 并发修：`CREATE SCHEMA IF NOT EXISTS` 会竞态 → `ensureSchema` 用 `pg_advisory_lock(727001)`；测试串行 `--test-concurrency=1`


## 4. Logto 兼容鉴权（2026-12-24 追加）

- [x] 4.1 `src/auth.mjs`：Logto access token 验签（jose 远程 JWKS，iss/aud/exp，RS256/ES384/ES256）+ 静态 token 兜底 + open 模式
- [x] 4.2 权限模型：read/call/write；无 `gateway:*` scope 默认 read+call；`gateway:write` 写目录；`gateway:admin` / role `gateway-admin` 全权
- [x] 4.3 `server.mjs` 接入：401 + `WWW-Authenticate`（resource_metadata / insufficient_scope）、403、`/.well-known/oauth-protected-resource`、`calls.subject`
- [x] 4.4 `cli.mjs serve` 从 env 建 authenticator 并打印 auth 模式；help 补 env 说明
- [x] 4.5 `test/auth.test.mjs` 9 条：权限映射 / env / ES384 / RS256 / 过期·错 aud·错 iss·改签名 / 模式 / HTTP 全链路（401→200→403→201+审计 subject）/ JWKS 失败冷却 / kid 轮换
  - **verify**: `node --test --test-concurrency=1 test/auth.test.mjs`

## 5. 统一能力目录：contracts + bundles（2026-12-24 追加）

- [x] 5.1 `src/db.mjs` 加四张表：`contracts` / `contract_versions` / `contract_pins` / `bundles`
- [x] 5.2 `src/catalog.mjs`：`contractDigest` / `validateContract` / `listContracts` / `getContract` / `getContractVersion` / `listContractVersions` / `upsertContract`（digest 驱动升版）/ `deleteContract` / `listContractPins` / `pinContract` / `unpinContract`；`validateBundle` / CRUD / `bundleAllows`
- [x] 5.3 `src/gateway.mjs`：bundle 聚合（`#bundleServers` / `#toolsFromServers` 过滤）、`tools/call` 白名单拒绝、`serverInfo.name=fd-mcp-gateway:bundle:<name>`
- [x] 5.4 `src/server.mjs`：`/api/contracts*`（版本 / consumer 解析 / pins）、`/api/bundles*`、`/mcp/bundle/<name>`、`/health` 加 `contracts`/`bundles` 计数
- [x] 5.5 `src/cli.mjs`：`contract list|add|show|versions|pin|pins|unpin|rm`、`bundle list|add|show|rm`
- [x] 5.6 `test/platform.test.mjs` 6 条：contracts 校验 / 升版；pin；bundle CRUD+allows；gateway bundle 聚合+白名单拒绝+_errors；HTTP 全链路
- [x] 5.7 README / design / spec / tasks 更新
  - **verify**: `npm test`（31 pass / 0 fail）

### 验收记录（2026-12-24）

- 单测：`npm test` → 31 pass / 0 fail（+platform 6 条）
- 真库冒烟：`contract add ds.usage --kind guide --file ...` v1 → `contract pin ds.usage fd-wire` → 改文件再 add 升 v2 → `contract pins` 显示 `behind:true`；`bundle add smoke-bundle --servers local-echo` → `serve --port 7391` →
  `/health` `{ok:true,servers:1,skills:0,contracts:1,bundles:1,version:"0.1.0"}`；
  `/mcp/bundle/smoke-bundle` initialize 报 `fd-mcp-gateway:bundle:smoke-bundle`；`tools/list` → `local-echo__add`；`tools/call` 19+23 → `42`；
  `GET /api/contracts/ds.usage?consumer=fd-wire` 回 v1 `pinned:true`；`?consumer=someone-else` 回 v2 `pinned:false`
