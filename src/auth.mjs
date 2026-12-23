// ── 鉴权：Logto access token（OIDC JWT，JWKS 验签）+ 静态 Bearer 兜底 ────────
//
// 两种凭据：
//   1. Logto access token（JWT，RS256 / ES384 / ES256）—— 用 `<endpoint>/oidc/jwks` 验签，
//      校验 iss（`<endpoint>/oidc`）、aud（API resource）、exp。任何有效 token 默认
//      read + call（兼容存量 M2M 客户端，它们没有 gateway:* scope）；写目录要
//      scope `gateway:write`，admin 要 `gateway:admin` 或 Logto role `gateway-admin`。
//   2. FD_GATEWAY_TOKEN 静态 token —— 全权（本地开发/运维兜底，constant-time 比较）。
//   3. 旧 registry 的 wgk- 前缀 patch key（sha256 → mcp_gateway.patch_keys）—— 退休
//      过渡期兼容，只由 server.mjs 传 patchKeyLookup 时启用（见 compat.mjs）。
// 都没配 = open（只该在本地开发用，serve 启动时会打 warning 行）。

import { createHash, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, jwtVerify } from "jose";

export const DEFAULT_LOGTO_AUDIENCES = "https://mcp.finddatatech.cloud/api,https://mcp.finddatatech.cloud";
export const LOGTO_ALGORITHMS = ["RS256", "ES384", "ES256"];
export const GATEWAY_SCOPES = ["gateway:read", "gateway:call", "gateway:write"];
const ALL_PERMS = ["read", "call", "write"];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** env → logto 段：{issuer, jwksUrl, audiences}；没配 FD_GATEWAY_LOGTO_ENDPOINT 返回 null。 */
export function logtoConfigFromEnv(env = process.env) {
  const endpoint = String(env.FD_GATEWAY_LOGTO_ENDPOINT ?? "").trim().replace(/\/+$/, "");
  if (!endpoint) return null;
  const issuer = String(env.FD_GATEWAY_LOGTO_ISSUER ?? "").trim() || `${endpoint}/oidc`;
  const jwksUrl = String(env.FD_GATEWAY_LOGTO_JWKS_URL ?? "").trim() || `${endpoint}/oidc/jwks`;
  const audiences = String(env.FD_GATEWAY_LOGTO_AUDIENCE ?? DEFAULT_LOGTO_AUDIENCES)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { issuer, jwksUrl, audiences };
}

export function authConfigFromEnv(env = process.env) {
  return { token: String(env.FD_GATEWAY_TOKEN ?? "").trim(), logto: logtoConfigFromEnv(env) };
}

/**
 * Logto access token 的 claim → 权限集（read / call / write）。
 * - 没有 gateway:* scope：默认 read+call（兼容没有配 scope 的 M2M app）
 * - 有 gateway:* scope：只认显式给的（gateway:admin = 全部；gateway:write 隐含 read）
 * - roles 含 gateway-admin / gateway_admin：全部
 */
export function permissionsOfLogto(payload) {
  const scopes = String(payload?.scope ?? "").split(/\s+/).filter(Boolean);
  const roles = Array.isArray(payload?.roles) ? payload.roles.map(String) : [];
  const perms = new Set();
  const gatewayScopes = scopes.filter((s) => s.startsWith("gateway:"));
  if (gatewayScopes.length === 0) {
    perms.add("read");
    perms.add("call");
  } else {
    for (const s of gatewayScopes) {
      const name = s.slice("gateway:".length);
      if (name === "admin") for (const p of ALL_PERMS) perms.add(p);
      else if (name === "read" || name === "call" || name === "write") perms.add(name);
    }
    if (perms.has("write")) perms.add("read");
  }
  if (roles.includes("gateway-admin") || roles.includes("gateway_admin")) {
    for (const p of ALL_PERMS) perms.add(p);
  }
  return perms;
}

/**
 * JWKS 拉取器：成功缓存 ttlMs；失败后 failCooldownMs 内直接抛（不再重试）——
 * jose 的远程 JWKS 不缓存失败，IdP 挂了时每个带 JWT 的请求都会等满 timeout。
 */
function createJwksProvider({ jwksUrl, timeoutMs = 5000, ttlMs = 600_000, failCooldownMs = 30_000, minRefreshMs = 5_000 }) {
  let local = null;
  let fetchedAt = 0;
  let failedAt = 0;
  let failReason = "";

  function unavailable() {
    const e = new Error(`jwks_unavailable: ${failReason}`);
    e.code = "JWKS_UNAVAILABLE";
    return e;
  }

  async function load(force = false) {
    const now = Date.now();
    if (local && now - fetchedAt < ttlMs && !(force && now - fetchedAt >= minRefreshMs)) return local;
    if (now - failedAt < failCooldownMs) throw unavailable();
    try {
      const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body || !Array.isArray(body.keys)) throw new Error("JWKS 响应没有 keys");
      local = createLocalJWKSet(body);
      fetchedAt = Date.now();
      failedAt = 0;
      failReason = "";
      return local;
    } catch (e) {
      failedAt = Date.now();
      failReason = String(e?.message ?? e);
      throw unavailable();
    }
  }

  return { load };
}

/**
 * @param {{token?: string, logto?: {issuer:string,jwksUrl:string,audiences:string[],ttlMs?:number,failCooldownMs?:number,timeoutMs?:number,minRefreshMs?:number}|null, patchKeyLookup?: ((keyHash:string)=>Promise<{name?:string,username?:string,groups?:string[]}|null>)|null}} cfg
 */
export function createAuthenticator({ token = "", logto = null, patchKeyLookup = null } = {}) {
  token = String(token ?? "").trim();
  const hasToken = token.length > 0;
  const hasLogto = Boolean(
    logto && logto.issuer && logto.jwksUrl && Array.isArray(logto.audiences) && logto.audiences.length > 0,
  );
  const mode = hasToken && hasLogto ? "token+logto" : hasLogto ? "logto" : hasToken ? "token" : "open";
  const jwks = hasLogto
    ? createJwksProvider({
        jwksUrl: logto.jwksUrl,
        ...(logto.ttlMs !== undefined ? { ttlMs: logto.ttlMs } : {}),
        ...(logto.failCooldownMs !== undefined ? { failCooldownMs: logto.failCooldownMs } : {}),
        ...(logto.timeoutMs !== undefined ? { timeoutMs: logto.timeoutMs } : {}),
        ...(logto.minRefreshMs !== undefined ? { minRefreshMs: logto.minRefreshMs } : {}),
      })
    : null;

  /** @returns {Promise<{ok:true,identity:{kind:string,subject:string|null,clientId?:string|null,scopes:string[],perms:Set<string>}}|{ok:false,error:string,message:string}>} */
  async function authenticate(authorization) {
    if (mode === "open") {
      return { ok: true, identity: { kind: "open", subject: null, perms: new Set(ALL_PERMS), scopes: [] } };
    }
    const m = /^Bearer\s+([^\s]+)\s*$/i.exec(String(authorization ?? ""));
    if (!m) return { ok: false, error: "missing_token", message: "missing bearer token" };
    const bearer = m[1];

    if (hasToken && safeEqual(bearer, token)) {
      return { ok: true, identity: { kind: "token", subject: "static-token", perms: new Set(ALL_PERMS), scopes: [] } };
    }

    // 旧 registry patch key（wgk- 前缀）：sha256 → patch_keys 表，status=active 才认
    if (patchKeyLookup && bearer.startsWith("wgk-")) {
      const row = await patchKeyLookup(createHash("sha256").update(bearer).digest("hex"));
      if (row) {
        return {
          ok: true,
          identity: {
            kind: "patch_key",
            subject: row.username || row.name || "patch-key",
            scopes: Array.isArray(row.groups) ? row.groups : [],
            perms: new Set(ALL_PERMS),
          },
        };
      }
      return { ok: false, error: "invalid_token", message: "invalid patch key" };
    }

    if (hasLogto && bearer.split(".").length === 3) {
      const options = { issuer: logto.issuer, audience: logto.audiences, algorithms: LOGTO_ALGORITHMS, clockTolerance: 5 };
      let payload;
      try {
        payload = (await jwtVerify(bearer, await jwks.load(), options)).payload;
      } catch (e) {
        if (e?.code === "ERR_JWKS_NO_MATCHING_KEY") {
          // 可能轮换了 key → 强制刷新一次 JWKS 再试
          try {
            payload = (await jwtVerify(bearer, await jwks.load(true), options)).payload;
          } catch (e2) {
            return { ok: false, error: "invalid_token", message: String(e2?.message ?? e2?.code ?? e2) };
          }
        } else {
          return { ok: false, error: "invalid_token", message: String(e?.message ?? e?.code ?? e) };
        }
      }
      return {
        ok: true,
        identity: {
          kind: "logto",
          subject: payload.sub != null ? String(payload.sub) : payload.client_id != null ? String(payload.client_id) : null,
          clientId: payload.client_id != null ? String(payload.client_id) : null,
          scopes: String(payload.scope ?? "").split(/\s+/).filter(Boolean),
          perms: permissionsOfLogto(payload),
        },
      };
    }
    return { ok: false, error: "invalid_token", message: "invalid credentials" };
  }

  /** 拼 WWW-Authenticate 头（RFC 6750 / RFC 9728）。 */
  function challenge(origin, { error, description, scope } = {}) {
    const parts = ['realm="fd-mcp-gateway"'];
    if (hasLogto) parts.push(`resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
    if (error) parts.push(`error="${error}"`);
    // header 只能带 ASCII（Node 会对非 latin1 抛 ERR_INVALID_CHAR）→ 非 ASCII 一律替换
    if (description) parts.push(`error_description="${String(description).replace(/[^\x20-\x7e]/g, "?").replaceAll('"', "'")}"`);
    if (scope) parts.push(`scope="${scope}"`);
    return `Bearer ${parts.join(", ")}`;
  }

  /** RFC 9728 protected resource metadata。 */
  function resourceMetadata(resource) {
    return {
      resource,
      authorization_servers: hasLogto ? [logto.issuer] : [],
      bearer_methods_supported: ["header"],
      scopes_supported: GATEWAY_SCOPES,
    };
  }

  return {
    mode,
    hasToken,
    hasLogto,
    issuer: hasLogto ? logto.issuer : null,
    audiences: hasLogto ? [...logto.audiences] : [],
    authenticate,
    challenge,
    resourceMetadata,
  };
}

/** 从 env 一步建。 */
export function authenticatorFromEnv(env = process.env) {
  return createAuthenticator(authConfigFromEnv(env));
}