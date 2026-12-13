#!/usr/bin/env node
// A workspace's own engine credential (docs/c4-identity-plan.md, C4 step 10; src/credentials.rs). Makes the workspace's service
// account on its engine, gives it a secret, and keeps the secret in webx-control, which hands it to Studio for the calls Studio makes
// there for someone. Rotates it with no downtime, and takes it away (Studio then uses the shared account again: the rollback).
//
//   node tools/engine-credentials.mjs provision --tenant acme --engine strapi|wordpress [--dry-run]
//   node tools/engine-credentials.mjs rotate    --tenant acme --engine strapi|wordpress [--grace 300] [--dry-run]
//   node tools/engine-credentials.mjs remove    --tenant acme --engine strapi|wordpress|rust [--dry-run]
//   node tools/engine-credentials.mjs rust      --tenant acme --label studio --token <what `webx-read-engine token` printed> [--dry-run]
//
// webx-control: WEBX_CONTROL_URL and WEBX_CONTROL_ADMIN_TOKEN (the operator's).
// Strapi: STRAPI_URL and an operator's Super Admin account, STRAPI_OPERATOR_EMAIL and STRAPI_OPERATOR_PASSWORD (STRAPI_INTERNAL_SECRET
//   too where Strapi asks a second factor of /admin); WEBX_SERVICE_ACCOUNT_DOMAIN as Strapi has it (svc.webx.internal unless set).
//   The account is `svc-<key>@<domain>`, an Editor; the engines take its workspace from that name.
// WordPress: WORDPRESS_URL (ending /wp-json) and an administrator's application password, WORDPRESS_OPERATOR_USER and
//   WORDPRESS_OPERATOR_APP_PASSWORD. The account is the user `svc-<key>`, an editor, with an application password of its own.
//
// Rotation: a new secret is made at the engine and given to webx-control first; the old one is withdrawn after --grace seconds
// (WordPress; 300 unless set), longer than Studio keeps a credential (2 minutes), so no call fails in between. A Strapi password
// change leaves the sessions Studio already holds working until they end (30 minutes), so it needs no wait.
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

const DEFAULT_DOMAIN = "svc.webx.internal";

/** A password every engine takes: long, random, with the lower case, upper case and digit Strapi's rule asks for. */
export function newSecret() {
  return crypto.randomBytes(24).toString("base64url") + "Aa1";
}

function validTenant(t) {
  return typeof t === "string" && /^[a-z0-9-]{2,32}$/.test(t);
}

/** The service account a workspace has on an engine. */
export function principalOf(engine, tenant, env = process.env) {
  if (engine === "strapi") return `svc-${tenant}@${(env.WEBX_SERVICE_ACCOUNT_DOMAIN || DEFAULT_DOMAIN).trim().toLowerCase()}`;
  if (engine === "wordpress") return `svc-${tenant}`;
  throw new Error(`no service account is made on ${engine}`);
}

async function call(method, url, { headers = {}, body } = {}) {
  const r = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, json };
}
function must(r, what) {
  if (!r.ok) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.json?.error ?? r.json ?? "")}`.slice(0, 400));
  return r.json;
}

// ---- webx-control ------------------------------------------------------------------------------------------------------------
function control(env) {
  const base = (env.WEBX_CONTROL_URL || "").replace(/\/$/, "");
  const token = env.WEBX_CONTROL_ADMIN_TOKEN || "";
  if (!base || !token) throw new Error("set WEBX_CONTROL_URL and WEBX_CONTROL_ADMIN_TOKEN");
  const auth = { Authorization: `Bearer ${token}` };
  return {
    put: async (tenant, kind, principal, secret) =>
      must(await call("PUT", `${base}/admin/engines/${tenant}/credential`, { headers: auth, body: { kind, principal, secret } }), "webx-control kept no credential"),
    list: async (tenant) => must(await call("GET", `${base}/admin/engines/${tenant}/credential`, { headers: auth }), "webx-control's list")?.data ?? [],
    remove: async (tenant, kind) => {
      const r = await call("DELETE", `${base}/admin/engines/${tenant}/credential/${kind}`, { headers: auth });
      if (r.status === 404) return false;
      must(r, "webx-control did not remove it");
      return true;
    },
  };
}

// ---- Strapi --------------------------------------------------------------------------------------------------------------------
async function strapiOperator(env) {
  const base = (env.STRAPI_URL || "").replace(/\/$/, "");
  if (!base || !env.STRAPI_OPERATOR_EMAIL || !env.STRAPI_OPERATOR_PASSWORD) throw new Error("set STRAPI_URL, STRAPI_OPERATOR_EMAIL and STRAPI_OPERATOR_PASSWORD");
  const internal = env.STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": env.STRAPI_INTERNAL_SECRET } : {};
  const login = must(await call("POST", `${base}/admin/login`, { headers: internal, body: { email: env.STRAPI_OPERATOR_EMAIL, password: env.STRAPI_OPERATOR_PASSWORD } }), "the operator's Strapi sign-in");
  const auth = { Authorization: `Bearer ${login?.data?.token}`, ...internal };
  return {
    async find(email) {
      const j = must(await call("GET", `${base}/admin/users?pageSize=20&_q=${encodeURIComponent(email)}`, { headers: auth }), "Strapi's user list");
      return (j?.data?.results ?? []).find((u) => String(u.email || "").toLowerCase() === email) ?? null;
    },
    async editorRole() {
      const j = must(await call("GET", `${base}/admin/roles`, { headers: auth }), "Strapi's roles");
      const role = (j?.data ?? []).find((r) => r.code === "strapi-editor" || r.name === "Editor");
      if (!role) throw new Error("Strapi has no Editor role");
      return role.id;
    },
    async create(email, tenant, password, roleId) {
      const made = must(await call("POST", `${base}/admin/users`, { headers: auth, body: { email, firstname: "WebX service", lastname: tenant, roles: [roleId] } }), "making the service account")?.data;
      must(await call("PUT", `${base}/admin/users/${made.id}`, { headers: auth, body: { password, isActive: true } }), "giving the service account its password");
      return made.id;
    },
    async setPassword(id, password) {
      must(await call("PUT", `${base}/admin/users/${id}`, { headers: auth, body: { password, isActive: true } }), "the service account's new password");
    },
  };
}

// ---- WordPress -----------------------------------------------------------------------------------------------------------------
function wordpressOperator(env) {
  const base = (env.WORDPRESS_URL || "").replace(/\/$/, "");
  if (!base || !env.WORDPRESS_OPERATOR_USER || !env.WORDPRESS_OPERATOR_APP_PASSWORD) throw new Error("set WORDPRESS_URL, WORDPRESS_OPERATOR_USER and WORDPRESS_OPERATOR_APP_PASSWORD");
  const auth = { Authorization: `Basic ${Buffer.from(`${env.WORDPRESS_OPERATOR_USER}:${env.WORDPRESS_OPERATOR_APP_PASSWORD}`).toString("base64")}` };
  return {
    async find(login) {
      const j = must(await call("GET", `${base}/wp/v2/users?context=edit&per_page=100&search=${encodeURIComponent(login)}`, { headers: auth }), "WordPress's user list");
      return (Array.isArray(j) ? j : []).find((u) => u.username === login) ?? null;
    },
    async create(login, email, tenant) {
      const u = must(await call("POST", `${base}/wp/v2/users`, { headers: auth, body: { username: login, email, password: newSecret(), roles: ["editor"], name: `WebX service (${tenant})` } }), "making the service account");
      return u.id;
    },
    async newAppPassword(id) {
      const j = must(await call("POST", `${base}/wp/v2/users/${id}/application-passwords`, { headers: auth, body: { name: `webx-control ${new Date().toISOString()}` } }), "the service account's application password");
      return { password: j.password, uuid: j.uuid };
    },
    async appPasswords(id) {
      return must(await call("GET", `${base}/wp/v2/users/${id}/application-passwords`, { headers: auth }), "the service account's application passwords") ?? [];
    },
    async dropAppPassword(id, uuid) {
      must(await call("DELETE", `${base}/wp/v2/users/${id}/application-passwords/${uuid}`, { headers: auth }), "withdrawing an old application password");
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Makes (or takes up) the workspace's service account on `engine`, gives it a new secret and keeps that in webx-control. */
export async function provision({ tenant, engine, env = process.env, dryRun = false, log = console.log }) {
  if (!validTenant(tenant)) throw new Error("--tenant is a workspace key");
  const principal = principalOf(engine, tenant, env);
  const ctl = control(env);
  if (engine === "strapi") {
    const s = await strapiOperator(env);
    const existing = await s.find(principal);
    if (dryRun) return log(`would ${existing ? "give the existing" : "make the"} Strapi account ${principal} (Editor) a new password and keep it in webx-control`), null;
    const secret = newSecret();
    if (existing) await s.setPassword(existing.id, secret);
    else await s.create(principal, tenant, secret, await s.editorRole());
    await ctl.put(tenant, "strapi", principal, secret);
    log(`${principal}: ${existing ? "taken up" : "made"}, its password kept in webx-control`);
    return { principal };
  }
  if (engine === "wordpress") {
    const wp = wordpressOperator(env);
    const existing = await wp.find(principal);
    if (dryRun) return log(`would ${existing ? "give the existing" : "make the"} WordPress user ${principal} (editor) an application password and keep it in webx-control`), null;
    const id = existing ? existing.id : await wp.create(principal, `${principal}@${(env.WEBX_SERVICE_ACCOUNT_DOMAIN || DEFAULT_DOMAIN).trim().toLowerCase()}`, tenant);
    const { password, uuid } = await wp.newAppPassword(id);
    await ctl.put(tenant, "wordpress", principal, password);
    log(`${principal}: ${existing ? "taken up" : "made"}, its application password kept in webx-control`);
    return { principal, id, uuid };
  }
  throw new Error("--engine is strapi or wordpress (a Rust engine's token is made by webx-read-engine: use the rust command)");
}

/** A new secret for the workspace's service account, given to webx-control before the old one is withdrawn. */
export async function rotate({ tenant, engine, env = process.env, dryRun = false, graceSecs = 300, log = console.log }) {
  if (!validTenant(tenant)) throw new Error("--tenant is a workspace key");
  const principal = principalOf(engine, tenant, env);
  const ctl = control(env);
  if (engine === "strapi") {
    const s = await strapiOperator(env);
    const existing = await s.find(principal);
    if (!existing) throw new Error(`${principal} does not exist: provision it first`);
    if (dryRun) return log(`would give ${principal} a new password and keep it in webx-control`), null;
    const secret = newSecret();
    await s.setPassword(existing.id, secret);
    await ctl.put(tenant, "strapi", principal, secret);
    log(`${principal}: rotated (the sessions Studio holds keep working until they end)`);
    return { principal };
  }
  if (engine === "wordpress") {
    const wp = wordpressOperator(env);
    const existing = await wp.find(principal);
    if (!existing) throw new Error(`${principal} does not exist: provision it first`);
    const before = await wp.appPasswords(existing.id);
    if (dryRun) return log(`would give ${principal} a new application password, keep it in webx-control, and withdraw ${before.length} old one(s) after ${graceSecs} s`), null;
    const { password, uuid } = await wp.newAppPassword(existing.id);
    await ctl.put(tenant, "wordpress", principal, password);
    log(`${principal}: new application password kept in webx-control; withdrawing the old one(s) in ${graceSecs} s`);
    if (graceSecs > 0) await sleep(graceSecs * 1000);
    for (const p of before) if (p.uuid !== uuid) await wp.dropAppPassword(existing.id, p.uuid);
    log(`${principal}: rotated`);
    return { principal, uuid, withdrawn: before.map((p) => p.uuid).filter((u) => u !== uuid) };
  }
  throw new Error("--engine is strapi or wordpress (a Rust engine's token: make a new one with webx-read-engine, keep it with the rust command, then revoke the old one)");
}

/** Takes the workspace's credential away in webx-control: Studio uses the shared account there again. The account stays (it can do
 * nothing without webx-control's token). */
export async function remove({ tenant, engine, env = process.env, dryRun = false, log = console.log }) {
  if (!validTenant(tenant)) throw new Error("--tenant is a workspace key");
  if (!["strapi", "wordpress", "rust"].includes(engine)) throw new Error("--engine is strapi, wordpress or rust");
  if (dryRun) return log(`would take ${tenant}'s ${engine} credential away in webx-control`), false;
  const removed = await control(env).remove(tenant, engine);
  log(removed ? `${tenant}'s ${engine} credential taken away: Studio uses the shared account there` : `${tenant} had no ${engine} credential`);
  return removed;
}

/** Keeps a Rust engine's per-tenant write token (made by `webx-read-engine token --tenant <key>`) as the workspace's credential. */
export async function keepRustToken({ tenant, label, token, env = process.env, dryRun = false, log = console.log }) {
  if (!validTenant(tenant) || !label || !token) throw new Error("--tenant, --label and --token are required");
  if (dryRun) return log(`would keep the Rust token labelled ${label} as ${tenant}'s credential`), null;
  await control(env).put(tenant, "rust", label, token);
  log(`${tenant}: the Rust token ${label} kept in webx-control`);
  return { principal: label };
}

// ---- the command line --------------------------------------------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (n) => {
    const i = rest.indexOf(`--${n}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const opts = { tenant: flag("tenant"), engine: flag("engine"), dryRun: rest.includes("--dry-run") };
  const run = {
    provision: () => provision(opts),
    rotate: () => rotate({ ...opts, graceSecs: Number(flag("grace") ?? 300) }),
    remove: () => remove(opts),
    rust: () => keepRustToken({ ...opts, label: flag("label"), token: flag("token") }),
  }[cmd];
  if (!run) {
    console.error("usage: engine-credentials.mjs provision|rotate|remove --tenant <key> --engine strapi|wordpress [--grace s] [--dry-run]\n       engine-credentials.mjs rust --tenant <key> --label <label> --token <token>");
    process.exit(2);
  }
  run().catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
}
