#!/usr/bin/env node
// ── CLI：serve / init / server add|list|rm / skill add|list|rm ───────────────

import { readFileSync } from "node:fs";
import { openStore, gatewayPgUrl } from "./db.mjs";
import {
  listServers,
  upsertServer,
  deleteServer,
  listSkills,
  upsertSkill,
  deleteSkill,
  getServer,
  listContracts,
  getContract,
  getContractVersion,
  listContractVersions,
  upsertContract,
  deleteContract,
  listContractPins,
  pinContract,
  unpinContract,
  listBundles,
  getBundle,
  upsertBundle,
  deleteBundle,
} from "./catalog.mjs";
import { createGatewayServer } from "./server.mjs";
import { authConfigFromEnv, createAuthenticator } from "./auth.mjs";
import { patchKeyLookupFromPool } from "./compat.mjs";

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  const multi = new Set(["header", "arg", "env"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    let key = a.slice(2);
    let val;
    const eq = key.indexOf("=");
    if (eq > 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }
    if (multi.has(key)) {
      flags[key] = [...(flags[key] ?? []), val];
    } else {
      flags[key] = val;
    }
  }
  return { pos, flags };
}

function kv(list = []) {
  const out = {};
  for (const item of list) {
    const i = String(item).indexOf(":");
    if (i < 0) throw new Error(`格式应为 "K: V"：${item}`);
    out[String(item).slice(0, i).trim()] = String(item).slice(i + 1).trim();
  }
  return out;
}

function kvEnv(list = []) {
  const out = {};
  for (const item of list) {
    const i = String(item).indexOf("=");
    if (i < 0) throw new Error(`格式应为 "K=V"：${item}`);
    out[String(item).slice(0, i)] = String(item).slice(i + 1);
  }
  return out;
}

function out(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0] ?? "help";

  if (cmd === "help" || cmd === "--help" || flags.help) {
    console.log(`fd-mcp-gateway — local-first MCP gateway + catalog store

用法:
  fd-mcp-gateway init                                     建库/建表（幂等）
  fd-mcp-gateway serve [--port 7391] [--host 127.0.0.1]   起网关
  fd-mcp-gateway server list
  fd-mcp-gateway server add <name> --url <url> [--header "K: V"]...
  fd-mcp-gateway server add <name> --cmd <exe> [--arg a]... [--env K=V]...
  fd-mcp-gateway server rm <name>
  fd-mcp-gateway skill list
  fd-mcp-gateway skill add <name> --file SKILL.md [--desc "..."]
  fd-mcp-gateway skill rm <name>
  fd-mcp-gateway contract list
  fd-mcp-gateway contract add <name> --file <path> [--kind doc] [--desc "..."]
  fd-mcp-gateway contract show <name> [--version N]
  fd-mcp-gateway contract versions <name>
  fd-mcp-gateway contract pin <name> <consumer> [--version N]
  fd-mcp-gateway contract pins <name>
  fd-mcp-gateway contract unpin <name> <consumer>
  fd-mcp-gateway contract rm <name>
  fd-mcp-gateway bundle list
  fd-mcp-gateway bundle add <name> --servers a,b [--tools '{"a":["echo"]}'] [--desc "..."]
  fd-mcp-gateway bundle show <name>
  fd-mcp-gateway bundle rm <name>

环境变量:
  FD_GATEWAY_PG_URL    PG 连接串（默认 postgresql://localhost:5432/fd_mcp_gateway）
  FD_GATEWAY_PORT      端口（默认 7391）
  FD_GATEWAY_HOST      监听地址（默认 127.0.0.1；云端设 0.0.0.0）
  FD_GATEWAY_TOKEN     设置后 /mcp 与 /api/* 要 Authorization: Bearer <token>（静态兜底，全权）
  FD_GATEWAY_LOGTO_ENDPOINT   Logto 公网地址（如 https://auth.finddatatech.cloud）→ 开 Logto access token 验签
  FD_GATEWAY_LOGTO_AUDIENCE   接受的 aud（逗号分隔；默认 https://mcp.finddatatech.cloud/api,https://mcp.finddatatech.cloud）
  FD_GATEWAY_LOGTO_ISSUER     覆盖 issuer（默认 <endpoint>/oidc）
  FD_GATEWAY_LOGTO_JWKS_URL   覆盖 JWKS 地址（默认 <endpoint>/oidc/jwks）

鉴权权限：有效 Logto token 默认 read+call；写目录（POST/PATCH/DELETE）要 scope gateway:write（或 gateway:admin / role gateway-admin）。`);
    return;
  }

  if (cmd === "init") {
    const pool = await openStore();
    const r = await pool.query("select count(*)::int as n from mcp_gateway.servers");
    console.log(`ok: schema mcp_gateway 就绪（${gatewayPgUrl()}），servers=${r.rows[0].n}`);
    await pool.end();
    return;
  }

  if (cmd === "serve") {
    const port = Number(flags.port ?? process.env.FD_GATEWAY_PORT ?? 7391);
    const host = String(flags.host ?? process.env.FD_GATEWAY_HOST ?? "127.0.0.1");
    const pool = await openStore();
    // 和 createGatewayServer 里的默认建法一致：env 给 Logto/静态 token，再挂 wgk- patch key 查询
    const auth = createAuthenticator({ ...authConfigFromEnv(process.env), patchKeyLookup: patchKeyLookupFromPool(pool) });
    const server = createGatewayServer({ pool, auth });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    console.log(`fd-mcp-gateway listening on http://${host}:${port}  (db ${gatewayPgUrl()})`);
    console.log(
      auth.mode === "open"
        ? `auth: open（未设 FD_GATEWAY_TOKEN / FD_GATEWAY_LOGTO_ENDPOINT —— 只该本地开发用）`
        : `auth: ${auth.mode}${auth.hasLogto ? `  logto issuer=${auth.issuer} aud=${auth.audiences.join(",")}` : ""}`,
    );
    const stop = async () => {
      server.gateway?.closeAll?.();
      server.close();
      await pool.end().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  if (cmd === "server") {
    const sub = pos[1];
    const pool = await openStore();
    try {
      if (sub === "list") return out({ servers: await listServers(pool) });
      if (sub === "add") {
        const name = pos[2];
        if (!name) throw new Error("server add 需要 name");
        const input = { name, description: flags.desc === undefined ? "" : String(flags.desc) };
        if (flags.url) {
          input.transport = "http";
          input.url = String(flags.url);
          if (flags.header) input.headers = kv(flags.header);
        } else if (flags.cmd) {
          input.transport = "stdio";
          input.command = String(flags.cmd);
          if (flags.arg) input.args = flags.arg.map(String);
          if (flags.env) input.env = kvEnv(flags.env);
        } else {
          throw new Error("server add 需要 --url 或 --cmd");
        }
        out({ server: await upsertServer(pool, input) });
        return;
      }
      if (sub === "rm") {
        const name = pos[2];
        if (!name) throw new Error("server rm 需要 name");
        const deleted = await deleteServer(pool, name);
        out({ deleted });
        return;
      }
      if (sub === "show") {
        out({ server: await getServer(pool, pos[2]) });
        return;
      }
    } finally {
      await pool.end();
    }
    return;
  }

  if (cmd === "skill") {
    const sub = pos[1];
    const pool = await openStore();
    try {
      if (sub === "list") return out({ skills: (await listSkills(pool)).map(({ content, ...rest }) => ({ ...rest, contentBytes: Buffer.byteLength(content) })) });
      if (sub === "add") {
        const name = pos[2];
        if (!name) throw new Error("skill add 需要 name");
        if (!flags.file) throw new Error("skill add 需要 --file <path>");
        const content = readFileSync(String(flags.file), "utf8");
        out({ skill: await upsertSkill(pool, { name, content, description: flags.desc === undefined ? "" : String(flags.desc) }) });
        return;
      }
      if (sub === "rm") {
        out({ deleted: await deleteSkill(pool, pos[2]) });
        return;
      }
    } finally {
      await pool.end();
    }
    return;
  }

  if (cmd === "contract") {
    const sub = pos[1];
    const pool = await openStore();
    try {
      if (sub === "list") return out({ contracts: await listContracts(pool) });
      if (sub === "add") {
        const name = pos[2];
        if (!name) throw new Error("contract add 需要 name");
        if (!flags.file) throw new Error("contract add 需要 --file <path>");
        const input = { name, body: readFileSync(String(flags.file), "utf8") };
        if (flags.kind !== undefined) input.kind = String(flags.kind);
        if (flags.desc !== undefined) input.description = String(flags.desc);
        const r = await upsertContract(pool, input);
        const { body, ...meta } = r.contract;
        out({ changed: r.changed, contract: { ...meta, bytes: Buffer.byteLength(body) } });
        return;
      }
      if (sub === "show") {
        const name = pos[2];
        if (!name) throw new Error("contract show 需要 name");
        if (flags.version !== undefined) {
          out({ contract: await getContractVersion(pool, name, String(flags.version)) });
          return;
        }
        out({ contract: await getContract(pool, name), versions: await listContractVersions(pool, name) });
        return;
      }
      if (sub === "versions") {
        out({ versions: await listContractVersions(pool, pos[2]) });
        return;
      }
      if (sub === "pin") {
        const [name, consumer] = [pos[2], pos[3]];
        if (!name || !consumer) throw new Error("contract pin 需要 <name> <consumer>");
        out({ pin: await pinContract(pool, name, consumer, flags.version ?? null) });
        return;
      }
      if (sub === "pins") {
        out({ pins: await listContractPins(pool, pos[2]) });
        return;
      }
      if (sub === "unpin") {
        const [name, consumer] = [pos[2], pos[3]];
        if (!name || !consumer) throw new Error("contract unpin 需要 <name> <consumer>");
        out({ deleted: await unpinContract(pool, name, consumer) });
        return;
      }
      if (sub === "rm") {
        out({ deleted: await deleteContract(pool, pos[2]) });
        return;
      }
    } finally {
      await pool.end();
    }
    return;
  }

  if (cmd === "bundle") {
    const sub = pos[1];
    const pool = await openStore();
    try {
      if (sub === "list") return out({ bundles: await listBundles(pool) });
      if (sub === "add") {
        const name = pos[2];
        if (!name) throw new Error("bundle add 需要 name");
        if (!flags.servers) throw new Error("bundle add 需要 --servers a,b");
        const input = { name, servers: String(flags.servers).split(",").map((x) => x.trim()).filter(Boolean) };
        if (flags.desc !== undefined) input.description = String(flags.desc);
        if (flags.tools !== undefined) input.tools = JSON.parse(String(flags.tools));
        out({ bundle: await upsertBundle(pool, input) });
        return;
      }
      if (sub === "show") {
        out({ bundle: await getBundle(pool, pos[2]) });
        return;
      }
      if (sub === "rm") {
        out({ deleted: await deleteBundle(pool, pos[2]) });
        return;
      }
    } finally {
      await pool.end();
    }
    return;
  }

  console.error(`未知命令：${cmd}（fd-mcp-gateway help 看用法）`);
  process.exitCode = 2;
}

main().catch((e) => {
  console.error(`fd-mcp-gateway: ${e?.message ?? e}`);
  process.exitCode = 1;
});