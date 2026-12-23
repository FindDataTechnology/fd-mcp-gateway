// ── 后端传输 1：Streamable HTTP（MCP 客户端侧）──────────────────────────────
//
// POST JSON-RPC 到 server.url；响应 application/json 或 text/event-stream 都吃。
// 记住 Mcp-Session-Id，initialize 后补发 notifications/initialized。
// 会话过期（400/404）清会话重来一次。

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message ?? `JSON-RPC error ${code}`);
    this.name = "RpcError";
    this.code = code;
    this.rpcData = data;
  }
}

const CLIENT_INFO = { name: "fd-mcp-gateway", version: "0.1.0" };

export class HttpTransport {
  constructor(server, { timeoutMs = 30_000 } = {}) {
    this.server = server;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.protocolVersion = null;
    this.initialized = false;
    this.nextId = 1;
  }

  close() {
    this.initialized = false;
    this.sessionId = null;
    this.protocolVersion = null;
  }

  #headers() {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.server.headers ?? {}),
    };
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) h["mcp-protocol-version"] = this.protocolVersion;
    return h;
  }

  async #post(payload) {
    const res = await fetch(this.server.url, {
      method: "POST",
      headers: this.#headers(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    return res;
  }

  /** 从一次响应里取出 id 匹配的 JSON-RPC 响应对象。 */
  async #readRpc(res, id) {
    const ct = String(res.headers.get("content-type") ?? "").toLowerCase();
    const text = await res.text();
    if (ct.includes("text/event-stream")) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        let obj;
        try {
          obj = JSON.parse(payload);
        } catch {
          continue;
        }
        const hit = Array.isArray(obj) ? obj.find((m) => m && m.id === id) : obj;
        if (hit && hit.id === id) return hit;
      }
      throw new Error("SSE 响应里没有 id 匹配的 JSON-RPC 响应");
    }
    if (!text.trim()) return null;
    const obj = JSON.parse(text);
    if (Array.isArray(obj)) return obj.find((m) => m && m.id === id) ?? null;
    return obj;
  }

  async #initialize() {
    const id = this.nextId++;
    const res = await this.#post({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`initialize HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const msg = await this.#readRpc(res, id);
    if (!msg) throw new Error("initialize 返回空响应");
    if (msg.error) throw new RpcError(msg.error.code, msg.error.message, msg.error.data);
    this.protocolVersion = msg.result?.protocolVersion ?? MCP_PROTOCOL_VERSION;
    this.initialized = true;
    // 通知：不需要响应（202 空 body 是正常）
    const nres = await this.#post({ jsonrpc: "2.0", method: "notifications/initialized" });
    await nres.text().catch(() => {});
  }

  async request(method, params = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.initialized) await this.#initialize();
      const id = this.nextId++;
      const res = await this.#post({ jsonrpc: "2.0", id, method, params });
      if (res.status === 400 || res.status === 404) {
        await res.text().catch(() => {});
        this.close(); // 会话过期：清掉重来一次
        if (attempt === 1) throw new Error(`HTTP ${res.status}（重建会话后仍失败）`);
        continue;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`后端 HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      const msg = await this.#readRpc(res, id);
      if (!msg) throw new Error("后端返回空响应");
      if (msg.error) throw new RpcError(msg.error.code, msg.error.message, msg.error.data);
      return msg.result;
    }
    throw new Error("unreachable");
  }
}