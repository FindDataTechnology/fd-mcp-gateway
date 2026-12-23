import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { freshPool, startStubMcp } from "./helpers.mjs";
import {
  createAuthenticator,
  permissionsOfLogto,
  logtoConfigFromEnv,
  authConfigFromEnv,
  DEFAULT_LOGTO_AUDIENCES,
} from "../src/auth.mjs";
import { createGatewayServer } from "../src/server.mjs";
import { upsertServer, listCalls } from "../src/catalog.mjs";

// ── 桩 JWKS ────────────────────────────────────────────────────────────────

async function startJwks(jwks) {
  const server = http.createServer((req, res) => {
    if (req.url === "/oidc/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(jwks));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function keyMaterial(alg, kid) {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.alg = alg;
  jwk.use = "sig";
  return { jwk, privateKey };
}

async function signWith(key, alg, kid, { claims = {}, issuer, audience, exp = "5m", sub = "user-1" }) {
  let jwt = new SignJWT(claims).setProtectedHeader({ alg, kid }).setIssuer(issuer).setSubject(sub).setIssuedAt();
  if (audience) jwt = jwt.setAudience(audience);
  jwt = jwt.setExpirationTime(exp);
  return jwt.sign(key);
}

// ── 权限映射（纯函数）──────────────────────────────────────────────────────

test("permissionsOfLogto：无 gateway scope → read+call；显式 scope 只认显式的", () => {
  const p0 = permissionsOfLogto({});
  assert.deepEqual([...p0].sort(), ["call", "read"]);

  const p2 = permissionsOfLogto({ scope: "openid profile email" });
  assert.deepEqual([...p2].sort(), ["call", "read"]);

  const p1 = permissionsOfLogto({ scope: "gateway:read" });
  assert.deepEqual([...p1].sort(), ["read"]);

  const p3 = permissionsOfLogto({ scope: "gateway:write" });
  assert.deepEqual([...p3].sort(), ["read", "write"]);

  const p4 = permissionsOfLogto({ scope: "gateway:admin" });
  assert.deepEqual([...p4].sort(), ["call", "read", "write"]);

  const p5 = permissionsOfLogto({ roles: ["gateway-admin"] });
  assert.deepEqual([...p5].sort(), ["call", "read", "write"]);

  const p6 = permissionsOfLogto({ scope: "gateway:read gateway:call" });
  assert.deepEqual([...p6].sort(), ["call", "read"]);
});

test("env 解析：端点/audience/issuer/jwks 默认值", () => {
  assert.equal(logtoConfigFromEnv({}), null);
  const cfg = logtoConfigFromEnv({ FD_GATEWAY_LOGTO_ENDPOINT: "https://auth.finddatatech.cloud/" });
  assert.equal(cfg.issuer, "https://auth.finddatatech.cloud/oidc");
  assert.equal(cfg.jwksUrl, "https://auth.finddatatech.cloud/oidc/jwks");
  assert.deepEqual(cfg.audiences, DEFAULT_LOGTO_AUDIENCES.split(","));
  const cfg2 = logtoConfigFromEnv({ FD_GATEWAY_LOGTO_ENDPOINT: "https://auth.x", FD_GATEWAY_LOGTO_AUDIENCE: "aud-a, aud-b" });
  assert.deepEqual(cfg2.audiences, ["aud-a", "aud-b"]);
  const a = authConfigFromEnv({ FD_GATEWAY_TOKEN: " t ", FD_GATEWAY_LOGTO_ENDPOINT: "https://auth.x" });
  assert.equal(a.token, "t");
  assert.equal(a.logto.issuer, "https://auth.x/oidc");
});

// ── Logto JWT 验签 ──────────────────────────────────────────────────────────

test("Logto：ES384 有效 token 通过（含 scope 权限、subject）", async (t) => {
  const es = await keyMaterial("ES384", "k1");
  const { server, base } = await startJwks({ keys: [es.jwk] });
  t.after(() => new Promise((r) => server.close(r)));
  const issuer = `${base}/oidc`;
  const auth = createAuthenticator({ logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["https://mcp.finddatatech.cloud/api"] } });
  assert.equal(auth.mode, "logto");

  const token = await signWith(es.privateKey, "ES384", "k1", {
    issuer,
    audience: "https://mcp.finddatatech.cloud/api",
    claims: { scope: "gateway:write", client_id: "m2m-1" },
    sub: "client-1",
  });
  const r = await auth.authenticate(`Bearer ${token}`);
  assert.equal(r.ok, true);
  assert.equal(r.identity.kind, "logto");
  assert.equal(r.identity.subject, "client-1");
  assert.equal(r.identity.clientId, "m2m-1");
  assert.ok(r.identity.perms.has("write"));
  assert.ok(r.identity.perms.has("read"));
});

test("Logto：RS256 也认（同一 JWKS 多 key，按 kid 选）", async (t) => {
  const es = await keyMaterial("ES384", "k1");
  const rs = await keyMaterial("RS256", "k2");
  const { server, base } = await startJwks({ keys: [es.jwk, rs.jwk] });
  t.after(() => new Promise((r) => server.close(r)));
  const issuer = `${base}/oidc`;
  const auth = createAuthenticator({ logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["aud"] } });
  const token = await signWith(rs.privateKey, "RS256", "k2", { issuer, audience: "aud" });
  const r = await auth.authenticate(`Bearer ${token}`);
  assert.equal(r.ok, true);
});

test("Logto：过期 / aud 不对 / iss 不对 / 签名被改 → 401 invalid_token", async (t) => {
  const es = await keyMaterial("ES384", "k1");
  const { server, base } = await startJwks({ keys: [es.jwk] });
  t.after(() => new Promise((r) => server.close(r)));
  const issuer = `${base}/oidc`;
  const auth = createAuthenticator({ logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["aud-good"] } });

  const expired = await signWith(es.privateKey, "ES384", "k1", { issuer, audience: "aud-good", exp: Math.floor(Date.now() / 1000) - 120 });
  assert.equal((await auth.authenticate(`Bearer ${expired}`)).ok, false);

  const wrongAud = await signWith(es.privateKey, "ES384", "k1", { issuer, audience: "aud-other" });
  assert.equal((await auth.authenticate(`Bearer ${wrongAud}`)).ok, false);

  const wrongIss = await signWith(es.privateKey, "ES384", "k1", { issuer: "https://evil.example/oidc", audience: "aud-good" });
  assert.equal((await auth.authenticate(`Bearer ${wrongIss}`)).ok, false);

  const good = await signWith(es.privateKey, "ES384", "k1", { issuer, audience: "aud-good" });
  const tampered = good.slice(0, -4) + (good.slice(-4) === "AAAA" ? "BBBB" : "AAAA");
  assert.equal((await auth.authenticate(`Bearer ${tampered}`)).ok, false);

  assert.equal((await auth.authenticate("")).ok, false);
  assert.equal((await auth.authenticate("Basic dXNlcjpwYXNz")).ok, false);
});

test("鉴权模式：token+logto（静态 token 全权兜底）；open（无配置）", async () => {
  const open = createAuthenticator({});
  assert.equal(open.mode, "open");
  const r0 = await open.authenticate(undefined);
  assert.equal(r0.ok, true);
  assert.equal(r0.identity.kind, "open");
  assert.ok(r0.identity.perms.has("write"));

  const both = createAuthenticator({ token: "s3cret", logto: { issuer: "https://x/oidc", jwksUrl: "https://x/oidc/jwks", audiences: ["a"] } });
  assert.equal(both.mode, "token+logto");
  const r1 = await both.authenticate("Bearer s3cret");
  assert.equal(r1.ok, true);
  assert.equal(r1.identity.kind, "token");
  assert.ok(r1.identity.perms.has("write"));
  assert.equal((await both.authenticate("Bearer wrong")).ok, false);
});

// ── HTTP 集成：Logto 鉴权 + scope + RFC 9728 + 审计 subject ─────────────────

test("server：Logto token 走全链路（401→200→403→201），审计带 subject", async (t) => {
  const es = await keyMaterial("ES384", "k1");
  const { server: jwksSrv, base } = await startJwks({ keys: [es.jwk] });
  t.after(() => new Promise((r) => jwksSrv.close(r)));
  const issuer = `${base}/oidc`;

  const pool = await freshPool();
  t.after(() => pool.end());
  const stub = await startStubMcp();
  t.after(() => stub.close());
  await upsertServer(pool, { name: "alpha", transport: "http", url: stub.url });

  const auth = createAuthenticator({ logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["https://mcp.finddatatech.cloud/api"] } });
  const server = createGatewayServer({ pool, auth });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const gbase = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(r)));

  const mint = (claims) => signWith(es.privateKey, "ES384", "k1", { issuer, audience: "https://mcp.finddatatech.cloud/api", claims, sub: "sub-from-logto" });
  const plain = await mint({});
  const writer = await mint({ scope: "gateway:write" });
  const readOnly = await mint({ scope: "gateway:read" });

  // 无 token → 401 + WWW-Authenticate 带 resource_metadata
  const noauth = await fetch(`${gbase}/api/servers`);
  assert.equal(noauth.status, 401);
  const www = noauth.headers.get("www-authenticate");
  assert.match(www, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);

  // 有效 token（无 scope）→ read+call
  assert.equal((await fetch(`${gbase}/api/servers`, { headers: { authorization: `Bearer ${plain}` } })).status, 200);

  // 无 gateway:write → 写 403
  const denied = await fetch(`${gbase}/api/servers`, {
    method: "POST",
    headers: { authorization: `Bearer ${plain}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "beta", transport: "http", url: stub.url }),
  });
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("www-authenticate") ?? "", /scope="gateway:write"/);

  // 带 gateway:write → 201
  const created = await fetch(`${gbase}/api/servers`, {
    method: "POST",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "beta", transport: "http", url: stub.url }),
  });
  assert.equal(created.status, 201);

  // MCP：read-only token 可以 tools/list，但 tools/call 403
  const list = await fetch(`${gbase}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${readOnly}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(list.status, 200);
  const call = await fetch(`${gbase}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${readOnly}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "alpha__echo", arguments: { text: "x" } } }),
  });
  assert.equal(call.status, 403);
  assert.match(call.headers.get("www-authenticate") ?? "", /scope="gateway:call"/);

  // 普通 token 可以 tools/call，审计里 subject 是 Logto sub
  const okCall = await fetch(`${gbase}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${plain}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "alpha__echo", arguments: { text: "hi" } } }),
  });
  assert.equal(okCall.status, 200);
  const calls = await listCalls(pool, 10);
  assert.equal(calls[0].subject, "sub-from-logto");
  assert.equal(calls[0].tool, "echo");

  // RFC 9728 元数据：公开（不要 token）
  const meta = await fetch(`${gbase}/.well-known/oauth-protected-resource`);
  assert.equal(meta.status, 200);
  const mj = await meta.json();
  assert.deepEqual(mj.authorization_servers, [issuer]);
  assert.ok(mj.scopes_supported.includes("gateway:write"));

  // /health 仍公开
  assert.equal((await fetch(`${gbase}/health`)).status, 200);
});

// ── JWKS 失败冷却 / 轮换刷新 ────────────────────────────────────────────────

test("Logto：JWKS 拉不到 → 冷却期内不再重打（快失败），恢复后能再认证", async (t) => {
  const es = await keyMaterial("ES384", "k1");
  let hits = 0;
  let healthy = false;
  const srv = http.createServer((req, res) => {
    hits++;
    if (!healthy) {
      res.writeHead(500).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [es.jwk] }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const issuer = `${base}/oidc`;
  const auth = createAuthenticator({
    logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["aud"], failCooldownMs: 120, timeoutMs: 1000 },
  });
  const token = await signWith(es.privateKey, "ES384", "k1", { issuer, audience: "aud" });

  const r1 = await auth.authenticate(`Bearer ${token}`);
  assert.equal(r1.ok, false);
  assert.match(r1.message, /jwks_unavailable/);
  assert.equal(hits, 1);

  // 冷却期内：不再打 JWKS
  const r2 = await auth.authenticate(`Bearer ${token}`);
  assert.equal(r2.ok, false);
  assert.equal(hits, 1);

  // 恢复后：重新拉 JWKS 并通过
  healthy = true;
  await new Promise((r) => setTimeout(r, 150));
  const r3 = await auth.authenticate(`Bearer ${token}`);
  assert.equal(r3.ok, true);
  assert.equal(hits, 2);
});

test("Logto：kid 轮换 → 强制刷新 JWKS 后通过", async (t) => {
  const k1 = await keyMaterial("ES384", "k1");
  const k2 = await keyMaterial("ES384", "k2");
  let keys = [k1.jwk];
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => srv.close(r)));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const issuer = `${base}/oidc`;
  const auth = createAuthenticator({
    logto: { issuer, jwksUrl: `${base}/oidc/jwks`, audiences: ["aud"], minRefreshMs: 0 },
  });
  const t1 = await signWith(k1.privateKey, "ES384", "k1", { issuer, audience: "aud" });
  assert.equal((await auth.authenticate(`Bearer ${t1}`)).ok, true);

  // 轮换：JWKS 多了 k2（旧 k1 还在），新 token 用 k2 签
  keys = [k1.jwk, k2.jwk];
  const t2 = await signWith(k2.privateKey, "ES384", "k2", { issuer, audience: "aud" });
  assert.equal((await auth.authenticate(`Bearer ${t2}`)).ok, true);
});