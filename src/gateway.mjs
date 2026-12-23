// ── 网关核心：initialize / tools/list 聚合 / tools/call 路由 ─────────────────
//
// 聚合端点：工具名 `<server>__<tool>`；单 server 端点工具名不加前缀。
// 单个后端失败不拖垮聚合表（_errors 带出，不算协议错误）。

import { getServer, listServers, recordCall, getBundle, bundleAllows } from "./catalog.mjs";
import { HttpTransport, RpcError, MCP_PROTOCOL_VERSION } from "./transport-http.mjs";
import { StdioTransport } from "./transport-stdio.mjs";

export const GATEWAY_VERSION = "0.1.0";

function ok(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function fail(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function splitToolName(name) {
  if (typeof name !== "string") return null;
  const i = name.indexOf("__");
  if (i <= 0 || i + 2 >= name.length) return null;
  return { server: name.slice(0, i), tool: name.slice(i + 2) };
}

export class Gateway {
  constructor(pool, opts = {}) {
    this.pool = pool;
    this.timeoutMs = opts.timeoutMs ?? (Number(process.env.FD_GATEWAY_CALL_TIMEOUT_MS) || 30_000);
    this.idleMs = opts.idleMs ?? (Number(process.env.FD_GATEWAY_STDIO_IDLE_MS) || 300_000);
    this.audit = opts.audit ?? true;
    this.transports = new Map();
  }

  transportFor(server) {
    let t = this.transports.get(server.name);
    if (t) return t;
    t =
      server.transport === "stdio"
        ? new StdioTransport(server, { timeoutMs: this.timeoutMs, idleMs: this.idleMs })
        : new HttpTransport(server, { timeoutMs: this.timeoutMs });
    this.transports.set(server.name, t);
    return t;
  }

  /** server 定义变了（PATCH/DELETE）→ 丢掉旧连接（stdio 会 kill 子进程）。 */
  invalidate(name) {
    const t = this.transports.get(name);
    if (t) {
      t.close?.();
      this.transports.delete(name);
    }
  }

  closeAll() {
    for (const t of this.transports.values()) t.close?.();
    this.transports.clear();
  }

  async #audit(row) {
    if (!this.audit) return;
    try {
      await recordCall(this.pool, row);
    } catch (e) {
      console.error(`[fd-mcp-gateway] 审计写入失败（不影响调用）：${e.message}`);
    }
  }

  async #listServerTools(server) {
    const transport = this.transportFor(server);
    const tools = [];
    let cursor;
    for (let page = 0; page < 32; page++) {
      const res = await transport.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(res?.tools)) tools.push(...res.tools);
      cursor = res?.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async #aggregateTools() {
    const servers = (await listServers(this.pool)).filter((s) => s.enabled);
    return this.#toolsFromServers(servers, null);
  }

  async #toolsFromServers(servers, bundle = null) {
    const settled = await Promise.allSettled(servers.map((s) => this.#listServerTools(s)));
    const tools = [];
    const errors = [];
    settled.forEach((r, i) => {
      const name = servers[i].name;
      if (r.status === "rejected") {
        errors.push({ server: name, message: String(r.reason?.message ?? r.reason) });
        return;
      }
      for (const t of r.value) {
        if (bundle && !bundleAllows(bundle, name, t.name)) continue;
        tools.push({ ...t, name: `${name}__${t.name}` });
      }
    });
    return { tools, errors };
  }

  /** bundle 的 server 列表：存在的 enabled server 才可用；缺失/停用的记进 errors。 */
  async #bundleServers(bundle) {
    const servers = [];
    const errors = [];
    for (const n of bundle.servers) {
      const s = await getServer(this.pool, n);
      if (!s) {
        errors.push({ server: n, message: "server 不存在" });
        continue;
      }
      if (!s.enabled) {
        errors.push({ server: n, message: "server 已停用" });
        continue;
      }
      servers.push(s);
    }
    return { servers, errors };
  }

  async #handleCall(id, params, serverName, subject = null, bundle = null) {
    const started = Date.now();
    const audit = (row) => this.#audit({ ...row, subject });
    const rawName = params?.name;
    const args = params?.arguments ?? {};
    let target = serverName;
    let tool = rawName;

    if (!serverName) {
      const split = splitToolName(rawName);
      if (!split) {
        await audit({
          server: "?",
          tool: String(rawName ?? "?"),
          ok: false,
          durationMs: Date.now() - started,
          error: "工具名必须形如 <server>__<tool>",
        });
        return fail(id, -32602, `工具名必须形如 <server>__<tool>：${String(rawName)}`);
      }
      target = split.server;
      tool = split.tool;
    }
    if (typeof tool !== "string" || tool.length === 0) {
      return fail(id, -32602, "tools/call 缺 params.name");
    }

    if (bundle && !bundleAllows(bundle, target, tool)) {
      await audit({ server: target, tool, ok: false, durationMs: Date.now() - started, error: "bundle 不允许" });
      return fail(id, -32602, `bundle ${bundle.name} 不允许调用 ${target}__${tool}`);
    }

    const server = await getServer(this.pool, target);
    if (!server) {
      await audit({ server: target, tool, ok: false, durationMs: Date.now() - started, error: "未知 server" });
      return fail(id, -32602, `未知 server：${target}`);
    }
    if (!server.enabled) {
      await audit({ server: target, tool, ok: false, durationMs: Date.now() - started, error: "server 已停用" });
      return fail(id, -32602, `server 已停用：${target}`);
    }

    try {
      const result = await this.transportFor(server).request("tools/call", { name: tool, arguments: args });
      const isErr = result?.isError === true;
      await audit({
        server: target,
        tool,
        ok: !isErr,
        durationMs: Date.now() - started,
        error: isErr ? "工具返回 isError" : null,
      });
      return ok(id, result ?? {});
    } catch (e) {
      await audit({
        server: target,
        tool,
        ok: false,
        durationMs: Date.now() - started,
        error: e?.message ?? String(e),
      });
      if (e instanceof RpcError) return fail(id, e.code ?? -32603, e.message);
      return fail(id, -32603, e?.message ?? String(e));
    }
  }

  /**
   * 处理一条 JSON-RPC 请求。
   * @param {{id?:any,method?:string,params?:object}} msg
   * @param {{serverName?: string|null, bundleName?: string|null}} ctx  null = 聚合端点；serverName = 单 server 直通；bundleName = bundle 端点
   * @returns {Promise<object|null>} 通知类（notifications/*）返回 null（不回包）
   */
  async handleRpc(msg, { serverName = null, bundleName = null, subject = null } = {}) {
    const id = msg?.id ?? null;
    const method = msg?.method;
    const params = msg?.params ?? {};
    if (typeof method !== "string" || method.length === 0) {
      return fail(id, -32600, "invalid request：缺 method");
    }
    if (method.startsWith("notifications/")) return null;

    if (method === "initialize") {
      return ok(id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: bundleName ? `fd-mcp-gateway:bundle:${bundleName}` : serverName ? `fd-mcp-gateway:${serverName}` : "fd-mcp-gateway",
          version: GATEWAY_VERSION,
        },
      });
    }
    if (method === "ping") return ok(id, {});

    if (method === "tools/list") {
      if (serverName) {
        const server = await getServer(this.pool, serverName);
        if (!server) return fail(id, -32602, `未知 server：${serverName}`);
        if (!server.enabled) return fail(id, -32602, `server 已停用：${serverName}`);
        try {
          return ok(id, { tools: await this.#listServerTools(server) });
        } catch (e) {
          if (e instanceof RpcError) return fail(id, e.code ?? -32603, e.message);
          return fail(id, -32603, e?.message ?? String(e));
        }
      }
      if (bundleName) {
        const bundle = await getBundle(this.pool, bundleName);
        if (!bundle) return fail(id, -32602, `未知 bundle：${bundleName}`);
        if (!bundle.enabled) return fail(id, -32602, `bundle 已停用：${bundleName}`);
        try {
          const { servers, errors: missing } = await this.#bundleServers(bundle);
          const { tools, errors } = await this.#toolsFromServers(servers, bundle);
          const result = { tools };
          const all = [...missing, ...errors];
          if (all.length) result._errors = all;
          return ok(id, result);
        } catch (e) {
          return fail(id, -32603, e?.message ?? String(e));
        }
      }
      try {
        const { tools, errors } = await this.#aggregateTools();
        const result = { tools };
        if (errors.length) result._errors = errors;
        return ok(id, result);
      } catch (e) {
        return fail(id, -32603, e?.message ?? String(e));
      }
    }

    if (method === "tools/call") {
      let bundle = null;
      if (bundleName) {
        bundle = await getBundle(this.pool, bundleName);
        if (!bundle) return fail(id, -32602, `未知 bundle：${bundleName}`);
        if (!bundle.enabled) return fail(id, -32602, `bundle 已停用：${bundleName}`);
      }
      return this.#handleCall(id, params, serverName, subject, bundle);
    }

    return fail(id, -32601, `method not found：${method}`);
  }
}