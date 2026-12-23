# 旧 registry API 兼容层（退休过渡期）

2026-12-24 起，`mcp.finddatatech.cloud` 的消费面按「先兼容、后切流、再停旧栈」推进。
新网关 `fd-mcp-gateway` 是唯一真源（PG `mcp_gateway`），旧 `mcp-registry` 栈（registry /
mcpgw / auth-server / mongodb）在 7 天零流量闸满足后停掉。

兼容实现：`src/compat.mjs` + `src/server.mjs` 的 legacy 路由 + `src/auth.mjs` 的 wgk- patch key。
测试：`test/compat.test.mjs`。旧形状来源：2026-12-24 用 `wanxing-fleet.registry_token`（wgk-）
对旧栈的抓包 + `fd-mcp-registry/registry/api/*.py`。

## 面 → 消费方（旧审计 `audit_events_default` 2026-12-22 起 149,718 条聚合）

| 旧面 | 消费方 | 网关端点 | 备注 |
|---|---|---|---|
| `GET /api/agents`（分页）| agent-runner-serving（21.7k）、facet registry-bridge（1.1k）、wanxing-facade、fleet-observer | `GET /api/agents?limit&offset` | 57 条迁自 `mcp_agents_default`，整文档存 `agents.doc` |
| `GET/PUT /api/agents/<path>`、`POST /api/agents/register`、`POST /api/agents/<path>/health` | wanxing-facade（暂停/恢复 `metadata.paused`）、platform（`/packs/<id>/intro-guide`）| 同左 | `path` 可带斜杠（packs）|
| `GET /api/virtual-servers`、`GET /api/virtual-servers/virtual/<name>` | facet registry-bridge（9 face × 3.4k）| 同左 | 9 条迁自 `virtual_servers_default` → `legacy_virtual_servers`，detail 原样带 `tool_mappings` |
| `GET /api/servers?limit=` | facet registry-bridge（2.8k） | `GET /api/servers` | 行上补 `path=/<name>`、`is_enabled`、`display_name`、`mcp_endpoint` 等旧字段；信封带 `total_count/limit/offset/has_next` |
| `GET /api/skills`、`GET /api/skills/<name>/content` | facet registry-bridge、agent-runner-serving | 同左 | content 接口在旧栈一直 502（它去 facet 取），网关直接给库里的正文 `{content, source:"inline", path}` |
| `POST /<server>/mcp`、`POST /virtual/<name>/mcp` | 消费方按旧 registry 派生出来的 endpoint | 同左（`mcp.mjs` 分发到 server / bundle） | `/virtual/<name>/mcp` → bundle `<name>`（9 个 bundle 同名） |
| `GET /healthz` | 探针（12.8k）| 同左 | 免鉴权 `{status:"ok"}` |
| `GET /api/jwks?aud=`、`GET /.well-known/grant-jwks.json` | platform（`ERP_GRANT_JWKS_URL=https://mcp.finddatatech.cloud/api/jwks?aud=erp-vertical-api`）| 同左 | 用同一把 `GRANT_MASTER_SEED`（env `FD_GATEWAY_GRANT_MASTER_SEED`）同一套 HKDF 派生 Ed25519 公钥，输出与旧栈逐字节一致（测试覆盖）|
| wgk- patch key 鉴权 | 以上消费方的 `registry_token`（`wanxing-fleet.registry_token` 等 31 条 active）| `src/auth.mjs` | `sha256(token) → mcp_gateway.patch_keys.key_hash where status='active'` → read+call+write |

## 不迁的旧面（有实证）

- `POST /api/internal/egress-token`（26.7k 次，匿名）：旧栈自己调自己（audit `client_ip` 全是
  `127.0.0.1`，auth-server 的 mcp_proxy → `http://127.0.0.1:8091/_egress_internal/egress-token`），
  是旧代理给上游 vend PAT 的内部回路。新网关不做这条代理路径，没有外部消费方。
- `POST /fd-wire-cell-<customer>/mcp`（3.97k 次 × 3）：旧栈返回 **405**（`audit_events_default`
  `response.status_code=405`，且不在 `mcp_servers_default` 27 条里）——上游 cell-manager 的无效重试，
  不是可用服务面。
- `GET /api/skills/<name>/content` 旧栈本来就 502（见上）。

## 已知降级（后续可补）

- `servers` 行的 `num_tools` 恒 null/0、`tool_list` null、`metadata.surface` 缺 → facet 的
  registry-bridge 读到的 `commercialTools` 为 null（`surfaceCountsOnly=false`，publish gate 会
  跳过闭包并给可观察 note）。要补的话给网关 `servers` 加 `metadata jsonb` 即可。
- 无 `visibility != public` 的 server（旧 27 条里 25 public + 2 null，均落到 registry-groups.json 兜底），
  网关行统一 `visibility:"public"`。
- 旧栈的 `agents.status` 全是 `draft`、多数 `is_enabled=false`（例如 `/chatlaw`），原样保留未清理。