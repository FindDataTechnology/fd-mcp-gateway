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
