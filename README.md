# fd-mcp-gateway

本地优先的 **MCP 网关 + 目录存储**，用来替代 `fd-mcp-registry`。

- **一个 Node 进程、一个 PostgreSQL database、没有人类控制台**（AI-native：HTTP API + CLI 就是全部界面）
- **本地与云端是同一份代码、同一个启动命令**，只靠环境变量区分
- 本地直接吃 facet 必带的那个 PG 实例（同一个 5432，独立 database `fd_mcp_gateway`，schema `mcp_gateway`）
- 不需要高可用：单副本，坏了重启；访问批次不高，省资源
- 运行时依赖只有两个：`pg` + `jose`（`node_modules` 15 个包，1.2M）
- 统一平台管三样东西：**mcp（怎么调）/ skills（怎么用）/ contracts（守什么规矩）**，外加 **bundles**（≡ virtual server：把若干 server 的工具聚成一个端点，可带工具白名单）

## 快速开始

```bash
npm install
node src/cli.mjs init     # 建库 fd_mcp_gateway + schema（幂等）
node src/cli.mjs serve    # 监听 http://127.0.0.1:7391
```

`npm link` 之后可以直接用 `fd-mcp-gateway serve`。

### 注册后端 MCP server

```bash
# Streamable HTTP 后端
node src/cli.mjs server add fd-docs --url https://docs.example.com/mcp \
  --header "authorization: Bearer xxx" --desc "文档检索"

# stdio 后端（按需 spawn，空闲回收）
node src/cli.mjs server add local-echo --cmd node --arg /path/to/server.mjs

node src/cli.mjs server list
node src/cli.mjs server show local-echo
node src/cli.mjs server rm local-echo
```

### skill 目录

```bash
node src/cli.mjs skill add demo --file ./SKILL.md
node src/cli.mjs skill list
node src/cli.mjs skill rm demo
```

### contract 契约（版本 + 消费方 pin）

每项能力有三件套：`mcp`（怎么调）/ `skill`（怎么用）/ `contract`（守什么规矩：kind、version、digest、正文），外加组合体 `bundle`（≡ virtual server）。

```bash
node src/cli.mjs contract add ds.usage --kind guide --desc "ds 使用规矩" --file ./usage.md   # 正文不变不升版，变了 version+1 并留旧版
node src/cli.mjs contract show ds.usage [--version 1]
node src/cli.mjs contract versions ds.usage
node src/cli.mjs contract pin ds.usage fd-wire          # 省略 --version = 钉 head
node src/cli.mjs contract pins ds.usage                 # 带 behind: pin 住的版本落后于 head
node src/cli.mjs contract unpin ds.usage fd-wire
node src/cli.mjs contract rm ds.usage
```

消费方读取时用 `?consumer=<name>`：有 pin 回钉住的那一版（`pinned:true`），没有 pin 回 head（`pinned:false`）。

### bundle（≡ virtual server：把若干 server 的工具聚成一个端点）

```bash
node src/cli.mjs bundle add core --servers fd-docs,fd-wire --tools '{"fd-docs":["search"]}' --desc "核心工具"
node src/cli.mjs bundle list
node src/cli.mjs bundle show core
node src/cli.mjs bundle rm core
```

`tools` 省略（`null`）或没给某个 server 的条目 → 该 server 的工具全放行；给了 → 白名单。客户端连 `POST /mcp/bundle/<name>`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `FD_GATEWAY_PG_URL` | 未设 → 用 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` 拼 → 再退 `postgresql://localhost:5432/fd_mcp_gateway` | 连接串唯一真源 |
| `FD_GATEWAY_PORT` | `7391` | |
| `FD_GATEWAY_HOST` | `127.0.0.1` | 云端设 `0.0.0.0` |
| `FD_GATEWAY_TOKEN` | 空 = 开放 | 静态 bearer 兜底（全权）；设了之后 `/mcp*` 与 `/api/*` 要 `Authorization: Bearer <token>`；`/health` 始终开放 |
| `FD_GATEWAY_LOGTO_ENDPOINT` | 空（不开 Logto） | 设了即开 Logto access token 验签，如 `https://auth.finddatatech.cloud`（issuer=`<endpoint>/oidc`，JWKS=`<endpoint>/oidc/jwks`） |
| `FD_GATEWAY_LOGTO_AUDIENCE` | `https://mcp.finddatatech.cloud/api,https://mcp.finddatatech.cloud` | 接受的 `aud`（逗号分隔；与 registry 时代 advert 的 resource/origin 一致） |
| `FD_GATEWAY_LOGTO_ISSUER` | `<endpoint>/oidc` | 覆盖 issuer |
| `FD_GATEWAY_LOGTO_JWKS_URL` | `<endpoint>/oidc/jwks` | 覆盖 JWKS 地址（内网走内部地址时用） |
| `FD_GATEWAY_CALL_TIMEOUT_MS` | `30000` | 单次后端调用超时 |
| `FD_GATEWAY_STDIO_IDLE_MS` | `300000` | stdio 子进程空闲多久回收（0 = 不回收） |

云端形态就是同一句：

```bash
FD_GATEWAY_HOST=0.0.0.0 FD_GATEWAY_TOKEN=... FD_GATEWAY_PG_URL=postgresql://... node src/cli.mjs serve
```

## 鉴权（Logto 兼容）

三种模式，由环境变量决定：`open`（都没配，只该本地开发） / `token`（`FD_GATEWAY_TOKEN`） / `logto` / `token+logto`。`serve` 启动时会打印当前模式。

| 凭据 | 怎么来 | 权限 |
|---|---|---|
| Logto access token | Logto 签的 OIDC JWT（`Authorization: Bearer <jwt>`） | 默认 read+call；写目录要 scope `gateway:write`；`gateway:admin` 或 Logto role `gateway-admin` = 全权 |
| 静态 token | 运维/本地 `FD_GATEWAY_TOKEN` | 全权 |

- 验签：`jose` 远程 JWKS（`<endpoint>/oidc/jwks`，缓存 10 分钟），检查 `iss=<endpoint>/oidc`、`aud ∈ FD_GATEWAY_LOGTO_AUDIENCE`、`exp`；算法 RS256 / ES384 / ES256（Logto 现用 ES384）。
- JWKS 拉不到时冷却 30s（之后 401 `detail` 是 `jwks_unavailable: ...`，不会每个请求都等满超时）；kid 轮换会强制刷新一次（最小间隔 5s）。
- scope 模型：token 不带任何 `gateway:*` scope → 默认 `read`+`call`（兼容存量没配 scope 的 M2M app）；带了 `gateway:*` → 只认显式的 `gateway:read` / `gateway:call` / `gateway:write`（隐含 read）/ `gateway:admin`。
- 权限表：`GET /api/*` → read；`POST/PATCH/DELETE /api/*` → write；MCP `tools/list` 等 → read；MCP `tools/call` → call。
- 401 带 `WWW-Authenticate: Bearer realm="fd-mcp-gateway", resource_metadata="<origin>/.well-known/oauth-protected-resource"`；403 带 `Bearer error="insufficient_scope", scope="gateway:write"`。
- `GET /.well-known/oauth-protected-resource`（RFC 9728，公开）：`authorization_servers: ["<issuer>"]`、`scopes_supported: ["gateway:read","gateway:call","gateway:write"]`。
- 每次 `tools/call` 的审计行带 `subject`（Logto `sub` / `static-token`）。

开 Logto 的云端形态：

```bash
FD_GATEWAY_HOST=0.0.0.0 \
FD_GATEWAY_LOGTO_ENDPOINT=https://auth.finddatatech.cloud \
FD_GATEWAY_PG_URL=postgresql://... \
node src/cli.mjs serve
```

### 云端 Logto M2M 接线（2026-12-24）

旧 registry 的 `LOGTO_M2M_CLIENT_*` 在 Logto 重建后已不存在（`invalid_client`），网关的 M2M 客户端是新建的：

- API resource `https://mcp.finddatatech.cloud/api`（默认租户），scope：`gateway:read` `gateway:call` `gateway:write` `gateway:admin`
- role `mcp-gateway-caller`（MachineToMachine）绑上四个 scope
- M2M app `fd-mcp-gateway`（client_id `i5v14gib0974dmb4fb06w`）+ 角色绑定；client secret 走 `/api/applications/<id>/secrets` 新建
- 凭据落 `fd-prod` Secret `fd-mcp-gateway-logto-m2m`（`FD_GATEWAY_LOGTO_CLIENT_ID/SECRET/TOKEN_ENDPOINT/RESOURCE/SCOPES`）

换 token（Logto `token_endpoint_auth_method=client_secret_basic`，必须 HTTP Basic，body 里传 client_secret 会 `invalid_client`）：

```bash
curl -s -X POST https://auth.finddatatech.cloud/oidc/token \
  -u "$FD_GATEWAY_LOGTO_CLIENT_ID:$FD_GATEWAY_LOGTO_CLIENT_SECRET" \
  --data-urlencode grant_type=client_credentials \
  --data-urlencode resource=https://mcp.finddatatech.cloud/api \
  --data-urlencode 'scope=gateway:read gateway:call gateway:write gateway:admin'
```

坑：Logto 的 Management API 也分租户——`auth-admin` 端点的 `m-admin` token 建出来的 resource/app 落在 `admin` 租户，default 租户的 OIDC 看不见（token 换出来就是 `invalid_client`）；默认租户的资源要在 default 租户里建（本仓这批对象已把 tenant 改回 `default`）。

## 迁移旧 registry 数据

```bash
node scripts/migrate-from-registry.mjs --dry-run              # 读 migrations/registry-export-2026-12-24/
FD_GATEWAY_PG_URL=... node scripts/migrate-from-registry.mjs  # 幂等 upsert（servers/skills/bundles）
```

- 快照：`migrations/registry-export-2026-12-24/`（旧 mongo 的 servers/virtual-servers/skills/agents + spine replica 的 38 servers/249 skills）
- 迁移结果：37 server（`airegistry-tools` 跳过）、9 bundle（≡ virtual server）、110 skill（有正文的）
- 后端 `Authorization`：401 的 8 条线用 `fd-prod` 的 `*-line-token` secret 写进了 `servers.headers`（不经 git）

## HTTP API

设了 `FD_GATEWAY_TOKEN` 时，除 `/health` 外都要带 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok, servers, skills, contracts, bundles, version}`；DB 不可达 → 503 `{ok:false,error}` |
| GET | `/.well-known/oauth-protected-resource` | RFC 9728 元数据（公开） |
| GET | `/api/servers` | `{servers, total}` |
| POST | `/api/servers` | 201 `{server}`；校验失败 400 `{error}` |
| GET | `/api/servers/<name>` | `{server}`，不存在 404 |
| PATCH | `/api/servers/<name>` | 局部更新（改完要过同样的校验） |
| DELETE | `/api/servers/<name>` | `{deleted:true}`，不存在 404 |
| GET | `/api/skills` | `{skills, total}`（列表不带正文） |
| POST | `/api/skills` | 201 `{skill}` |
| GET | `/api/skills/<name>` | `{skill}`（含 `content`） |
| DELETE | `/api/skills/<name>` | `{deleted:true}` |
| GET | `/api/contracts` | `{contracts, total}`（不含 `body`） |
| POST | `/api/contracts` | `{name, kind?, description?, body, tags?}`；新版 201 `{contract, changed:true}`，同 body 200 `{changed:false}` |
| GET | `/api/contracts/<name>` | `{contract}`；`?version=N` 取指定版本；`?consumer=<c>` 按 pin 解析（多 `pinned` 字段） |
| DELETE | `/api/contracts/<name>` | `{deleted:true}`（连带 versions/pins） |
| GET | `/api/contracts/<name>/versions` | `{versions:[{version,digest,createdAt}]}` 新→旧 |
| GET | `/api/contracts/<name>/pins` | `{pins:[{consumer,version,digest,behind,updatedAt}]}` |
| PUT | `/api/contracts/<name>/pins/<consumer>` | body 可选 `{version}`，空 body = 钉 head；`{pin}`；version 不存在 400 |
| DELETE | `/api/contracts/<name>/pins/<consumer>` | `{deleted:true}` |
| GET | `/api/bundles` | `{bundles, total}` |
| POST | `/api/bundles` | `{name, servers[], tools?, description?, enabled?}` → 201 `{bundle}` |
| GET | `/api/bundles/<name>` | `{bundle}` |
| PATCH | `/api/bundles/<name>` | 局部更新 |
| DELETE | `/api/bundles/<name>` | `{deleted:true}` |
| GET | `/api/calls?limit=N` | `{calls, total}`，默认 50、上限 500，按 id 倒序 |
| POST | `/mcp` | 聚合 MCP 端点（JSON-RPC） |
| POST | `/mcp/<name>` | 单 server 直通 MCP 端点 |
| POST | `/mcp/bundle/<name>` | bundle 端点：只聚合 bundle 内的 server + 工具白名单 |

## MCP 端点

`POST /mcp` 聚合所有 `enabled` 的后端：

```bash
curl -s -X POST http://127.0.0.1:7391/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

curl -s -X POST http://127.0.0.1:7391/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

curl -s -X POST http://127.0.0.1:7391/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"local-echo__add","arguments":{"a":19,"b":23}}}'
```

行为约定：

- 工具命名空间：`<server>__<tool>`（server 名不允许含 `__`，按第一个 `__` 切）
- `initialize` 回 `serverInfo.name = fd-mcp-gateway`，`capabilities.tools.listChanged = false`
- 通知（`notifications/*`）→ 202 空 body
- `tools/list` 聚合：单个后端挂了不拖垮整张表，仍 200，失败项放 `result._errors: [{server, message}]`
- `tools/call` 路由：未知前缀 → JSON-RPC `-32602`（消息点名），未知方法 → `-32601`；后端 `isError:true` 原样透传
- `POST /mcp/<name>` 直通该 server，工具名**不加**前缀
- `POST /mcp/bundle/<name>`：`serverInfo.name = fd-mcp-gateway:bundle:<name>`；`tools/list` 只列 bundle 内（白名单过滤后的）工具，未知/停用 bundle → `-32602`；缺失/停用的 server 也走 `result._errors`；`tools/call` 白名单外 → `-32602`（消息点名 `bundle <name> 不允许调用 <server>__<tool>`），同样写审计
- 每次 `tools/call` 往 `calls` 写一行审计（成功失败都记；审计写失败不影响调用）

后端传输：

- **http**：Streamable HTTP，POST JSON，`Accept: application/json, text/event-stream`，响应 JSON 或 SSE 都取 id 匹配项；记住 `Mcp-Session-Id`，initialize 后发 `notifications/initialized`；会话过期（400/404）清会话重试一次
- **stdio**：按需 spawn，换行分隔 JSON，请求串行化，超时 kill，空闲回收

## 数据模型

schema `mcp_gateway`（全量 DDL 在 `src/db.mjs`，幂等）：

- `servers(name pk, description, transport, url, headers jsonb, command, args jsonb, env jsonb, enabled, tags jsonb, created_at, updated_at)`
- `skills(name pk, description, content, tags jsonb, created_at, updated_at)`
- `calls(id bigserial pk, ts, server, tool, ok, duration_ms, error, subject)`
- `contracts(name pk, kind default 'doc', description, version text, digest text, body text, tags text[], created_at, updated_at)` —— `version` 是 head 的版本号（整数串），`digest` 是 `sha256(body)` hex
- `contract_versions(id bigserial pk, name → contracts on delete cascade, version, digest, body, created_at, unique(name,version))`
- `contract_pins(contract → contracts on delete cascade, consumer, version, digest, created_at, updated_at, pk(contract,consumer))`
- `bundles(name pk, description, servers text[], tools jsonb null, enabled, created_at, updated_at)` —— `tools=null` 或没给某 server 条目 = 全放行，给了 = 该 server 工具白名单

contract name 规则：`^[a-z0-9][a-z0-9._:-]*$`（≤200，不含 `/`，因为路径按段解析）；bundle name 同 server 规则（不含 `__`）。

## 测试

```bash
npm test   # node --test，串行
```

需要本机 PG（默认连 `postgresql://localhost:5432/fd_mcp_gateway_test`，可用 `FD_GATEWAY_TEST_PG_URL` 覆盖），测试会 `truncate` schema 里的全部表。HTTP 后端用本机起桩 server，stdio 后端用 `test/fixtures/stdio-mcp-server.mjs`，不出外网。

## 资源实测（2026-12-24，本机 macOS / Node 26.13）

- 网关进程 RSS ≈ **50 MB**（serve 空载 51.3 MB；注册 1 个 stdio server 并调用后 50.9 MB）
- `node_modules` 832K / 14 包

## 部署（云端）

- 镜像：`.github/workflows/image.yml` → `fd-ci/image-build.yml`（`hkccr.ccs.tencentyun.com/finddata/fd-mcp-gateway:sha-<7>`，tcr-relay 回灌 `ccr.ccs.tencentyun.com/finddata/fd-mcp-gateway:sha-<7>`）。`Dockerfile` 只拷 `src/` + 生产依赖，`CMD node src/cli.mjs serve`，`FD_GATEWAY_HOST=0.0.0.0`。
- 清单：`fd-infra-deploy` 的 `all-services/prod/fd-mcp-gateway.yaml`（`fd-prod` ns，`all-services-prod` Argo app 自动同步）。库位：cheap 集群共享 PG `postgres.postgres.svc.cluster.local:5432`，database `fd_mcp_gateway`、role `fd_gateway`。
- 凭据：`fd-prod/fd-mcp-gateway-pg-env` 的 `FD_GATEWAY_PG_URL`（带外 Secret，不进 git）；`FD_GATEWAY_LOGTO_ENDPOINT=https://auth.finddatatech.cloud` 在清单里。
- 探针：`GET /health`（始终开放，不鉴权）；单副本 `Recreate`、`runAsNonRoot`。

## 非目标

- 不做 OAuth（有 token 就够）
- 不做人类 UI / 控制台
- 不做多副本 HA、反亲和、K8s 专属配置
- 不做语义检索（那是 registry 的旧包袱）
- 不做契约正文的渲染/校验器（只存、发、记 digest 与版本；怎么守规矩由消费方/agent 自己执行）