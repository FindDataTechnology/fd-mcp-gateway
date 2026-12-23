// ── 后端传输 2：stdio 子进程 ─────────────────────────────────────────────────
//
// 按需 spawn；JSON-RPC 以换行分隔 JSON 走 stdin/stdout（MCP stdio 口径）。
// 请求串行化（一次一条）；空闲 idleMs 自动回收子进程；超时杀进程并拒绝。

import { spawn } from "node:child_process";
import { RpcError, MCP_PROTOCOL_VERSION } from "./transport-http.mjs";

const CLIENT_INFO = { name: "fd-mcp-gateway", version: "0.1.0" };

export class StdioTransport {
  constructor(server, { timeoutMs = 30_000, idleMs = 300_000 } = {}) {
    this.server = server;
    this.timeoutMs = timeoutMs;
    this.idleMs = idleMs;
    this.child = null;
    this.initialized = false;
    this.nextId = 1;
    this.buf = "";
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.stderrTail = "";
  }

  /** 串行入口：同一子进程上不并发写。 */
  request(method, params = {}) {
    const p = this.queue.then(() => this.#requestInner(method, params));
    this.queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  close() {
    this.#kill();
  }

  #kill() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const c = this.child;
    this.child = null;
    this.initialized = false;
    this.buf = "";
    if (c && c.exitCode === null) {
      try {
        c.kill("SIGTERM");
      } catch {}
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error("stdio 子进程已关闭"));
    }
    this.pending.clear();
  }

  #ensureChild() {
    if (this.child && this.child.exitCode === null) return this.child;
    const c = spawn(this.server.command, this.server.args ?? [], {
      env: { ...process.env, ...(this.server.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = c;
    this.initialized = false;
    this.buf = "";
    this.stderrTail = "";
    c.stdout.setEncoding("utf8");
    c.stderr.setEncoding("utf8");
    c.stdout.on("data", (chunk) => this.#onStdout(chunk));
    c.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    c.on("exit", () => {
      if (this.child === c) this.child = null;
      this.initialized = false;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`stdio 子进程退出${this.stderrTail ? `：${this.stderrTail.slice(-200)}` : ""}`));
      }
      this.pending.clear();
    });
    c.on("error", (err) => {
      if (this.child === c) this.child = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`stdio 子进程起不来（${this.server.command}）：${err.message}`));
      }
      this.pending.clear();
    });
    return c;
  }

  #onStdout(chunk) {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 非 JSON 的日志行忽略
      }
      const id = msg?.id;
      if (id === undefined || id === null) continue; // 后端通知忽略
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result);
    }
  }

  #sendRaw(payload) {
    const id = payload.id;
    return new Promise((resolve, reject) => {
      const c = this.child;
      if (!c || c.exitCode !== null) return reject(new Error("stdio 子进程不在"));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stdio 调用超时（${this.timeoutMs}ms）`));
        this.#kill(); // 超时的进程不可信，杀掉等下一条重建
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        c.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  async #requestInner(method, params = {}) {
    this.#ensureChild();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.initialized) {
      const initId = this.nextId++;
      const initRes = await this.#sendRaw({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      });
      void initRes;
      this.initialized = true;
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    }
    const id = this.nextId++;
    const result = await this.#sendRaw({ jsonrpc: "2.0", id, method, params });
    if (this.idleMs > 0) {
      this.idleTimer = setTimeout(() => this.#kill(), this.idleMs);
      this.idleTimer.unref?.();
    }
    return result;
  }
}