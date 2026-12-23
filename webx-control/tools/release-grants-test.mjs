#!/usr/bin/env node
// Scheduled publishing on the Rust engine (release_grants.rs, and the "release" request of sessions.rs engine_token): the real
// webx-control binary, over HTTP. A release that falls due runs with nobody signed in, so the person who schedules it vouches for it
// with their own access token, and when it is due Studio asks for an engine token for it, made out to that person as they stand
// then. Checked: who may vouch, what a vouching does and does not allow, the token a due release gets (verified the way an engine
// does, with the key set), that the request cannot name anyone, that a change of person, role or standing is seen at once, that
// withdrawing, a restart and the person's deletion all do what they should, and the audit rows.
//
//   node tools/release-grants-test.mjs [--port 1405]
//
// Needs the release build.
import { spawn } from "node:child_process";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1405");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "rg-admin-token", SERVICE = "rg-service-token", AUTH = "rg-broker-token", ENGINE = "rg-engine-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

const ACME = "https://idp.example/realms/acme", INITECH = "https://idp.example/realms/initech";
const dir = mkdtempSync(join(tmpdir(), "webx-release-grants-"));
const db = join(dir, "control.db");
const seed = () => randomBytes(32).toString("base64");
const KEY = seed(), SECRET_KEY = seed();
let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, path, token, body) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
let server;
async function up() {
  const env = { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, WEBX_CONTROL_AUTH_TOKEN: AUTH, WEBX_CONTROL_ENGINE_TOKEN: ENGINE, WEBX_CONTROL_SIGNING_KEY: KEY, WEBX_CONTROL_SECRET_KEY: SECRET_KEY };
  server = spawn(exe, ["--port", PORT, "--db", db], { env, stdio: ["ignore", "ignore", "inherit"] });
  server.done = new Promise((ok) => server.on("exit", ok));
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    if (n > 100) throw new Error("webx-control did not start");
    await sleep(100);
  }
}
const down = async () => { server.kill("SIGTERM"); await server.done; };
const b64 = (s) => Buffer.from(s, "base64url");

/** what an engine does: fetch the key set, take the key the token names, check signature, issuer, audience and the times */
async function engineVerifies(token, aud) {
  const jwks = (await (await fetch(`${BASE}/.well-known/jwks.json`)).json()).keys;
  const [h, c, s] = token.split(".");
  const header = JSON.parse(b64(h).toString());
  const jwk = jwks.find((k) => k.kid === header.kid);
  if (header.alg !== "EdDSA" || !jwk) return null;
  if (!verify(null, Buffer.from(`${h}.${c}`), createPublicKey({ key: jwk, format: "jwk" }), b64(s))) return null;
  const claims = JSON.parse(b64(c).toString());
  const now = Date.now() / 1000;
  return claims.iss === "webx-control" && claims.aud === aud && claims.exp > now && claims.nbf <= now ? claims : null;
}

const reason = (r) => r.json?.error?.details?.reason;
const putUser = (email, body) => call("PUT", `/admin/users/${encodeURIComponent(email)}`, ADMIN, body);
const audit = async (filter) => (await call("GET", `/internal/audit?pageSize=200&sort=${encodeURIComponent("at:asc")}&filter=${encodeURIComponent(filter)}`, SERVICE)).json.data;
const signIn = (o) => call("POST", "/internal/sessions", AUTH, { issuer: ACME, subject: "sub-x", email: "x@example.org", emailVerified: true, tenantKey: "acme", amr: ["pwd"], ip: "203.0.113.7", userAgent: "release-grants-test", ...o });
const tokenOf = async (name, tenantKey = "acme") => (await signIn({ subject: `sub-${name}`, email: `${name}@example.org`, tenantKey, issuer: tenantKey === "initech" ? INITECH : ACME })).json.data.accessToken;
/** a change made for a person: the broker credential (or another, to see it refused) plus the person's own access token */
const asPerson = async (method, path, accessToken, body, bearer = AUTH) => {
  const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${bearer}`, ...(accessToken ? { "x-webx-access-token": accessToken } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
const grantPath = (id, tenant = "acme") => `/internal/tenants/${tenant}/release-grants/${id}`;
const iso = (ms) => new Date(ms).toISOString();
const vouch = (token, id, at, tenant = "acme", bearer = AUTH) => asPerson("PUT", grantPath(id, tenant), token, { scheduledAt: iso(at) }, bearer);
const releaseToken = (id, tenantKey = "acme", extra = {}) => call("POST", "/internal/engine-token", AUTH, { purpose: "release", releaseId: id, tenantKey, ...extra });
const ws = (issuer) => ({ mode: "both", issuer, clientId: "webx-studio" });
const person = (name, memberships, extra = {}) => ({ name, memberships, ...extra });
const editorIn = (tenantKey, role = "editor") => [{ tenantKey, role }];

const PAST = Date.now() - 60_000; // a time that has come
const LATER = Date.now() + 3_600_000; // one that has not

try {
  await up();
  check("the workspaces' sign-in settings are made", (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME))).status === 201 && (await call("PUT", "/admin/tenants/initech/identity", ADMIN, ws(INITECH))).status === 201);
  for (const [name, role, tenant] of [["ann", "editor", "acme"], ["lea", "admin", "acme"], ["dan", "author", "acme"], ["eve", "viewer", "acme"], ["kim", "editor", "acme"], ["bob", "editor", "initech"]]) {
    await putUser(`${name}@example.org`, person(name, editorIn(tenant, role)));
  }
  const [ann, lea, dan, eve, kim, bob] = [await tokenOf("ann"), await tokenOf("lea"), await tokenOf("dan"), await tokenOf("eve"), await tokenOf("kim"), await tokenOf("bob", "initech")];

  // ---- who may vouch for a release
  check("a vouching needs the person's own token, next to the broker credential: 401", reason(await asPerson("PUT", grantPath("due1"), null, { scheduledAt: iso(PAST) })) === "unauthenticated");
  check("the service credential does not do it, whatever token it carries", (await vouch(ann, "due1", PAST, "acme", SERVICE)).status === 401);
  check("an author may not (403 cannot_publish)", reason(await vouch(dan, "due1", PAST)) === "cannot_publish" && (await vouch(dan, "due1", PAST)).status === 403);
  check("nor a viewer", reason(await vouch(eve, "due1", PAST)) === "cannot_publish");
  check("nor an editor of another workspace, whose session is not in this one", reason(await vouch(bob, "due1", PAST)) === "other_workspace");
  check("a time is needed, and it has to be one: 400", (await asPerson("PUT", grantPath("due1"), ann, {})).status === 400 && (await asPerson("PUT", grantPath("due1"), ann, { scheduledAt: "tomorrow" })).status === 400);
  check("a release's id is letters, digits, hyphens and underscores: 400", (await vouch(ann, "has.dot", PAST)).status === 400);
  check("nobody has a grant after all that", (await call("GET", grantPath("due1"), AUTH)).status === 404);

  // ---- an editor vouches for two releases: one that is due, and one that is not
  const v = await vouch(ann, "due1", PAST);
  check("an editor vouches: 200, with who it publishes as and until when it works", v.status === 200 && v.json.data.ownerEmail === "ann@example.org" && v.json.data.tenantKey === "acme" && v.json.data.releaseId === "due1" && v.json.data.scheduledAt === iso(PAST) && Date.parse(v.json.data.expiresAt) > Date.now() + 6 * 86_400_000, JSON.stringify(v.json));
  check("another, for an hour from now", (await vouch(ann, "later1", LATER)).status === 200);
  const g = await call("GET", grantPath("due1"), AUTH);
  check("the broker reads a grant: who and when", g.status === 200 && g.json.data.ownerEmail === "ann@example.org" && g.json.data.scheduledAt === iso(PAST));
  check("and nothing else does", (await call("GET", grantPath("due1"), SERVICE)).status === 401 && (await call("GET", grantPath("due1"), ENGINE)).status === 401 && (await call("GET", grantPath("due1"), null)).status === 401);
  check("a release with none is a 404, so is another workspace's", (await call("GET", grantPath("nope1"), AUTH)).status === 404 && (await call("GET", grantPath("due1", "initech"), AUTH)).status === 404);

  // ---- the token a release gets
  const early = await releaseToken("later1");
  check("not before it is due (403 release_not_due)", early.status === 403 && reason(early) === "release_not_due", JSON.stringify(early.json));
  const t = await releaseToken("due1");
  check("a release that is due gets an engine token", t.status === 200 && typeof t.json.data.token === "string" && t.json.data.expiresAt > Date.now() / 1000, JSON.stringify(t.json));
  const claims = await engineVerifies(t.json.data.token, "engine");
  check("which an engine verifies with the key set, and names the person, their workspace and role", claims?.sub === "ann@example.org" && claims.tid === "acme" && claims.role === "editor", JSON.stringify(claims));
  check("as a job's token is made: no session, and the release as the job", claims?.purpose === "job" && claims.job === "release:due1" && !claims.sid && claims.scope === "full", JSON.stringify(claims));
  check("it is not a Studio token", (await engineVerifies(t.json.data.token, "webx-studio")) === null);
  const naming = await releaseToken("due1", "acme", { ownerEmail: "lea@example.org", sessionId: "S1" });
  check("a request cannot name the person: the grant does", naming.status === 200 && (await engineVerifies(naming.json.data.token, "engine")).sub === "ann@example.org");
  check("a release has no token in another workspace, or none at all, or with the wrong credential", reason(await releaseToken("due1", "initech")) === "grant_unknown" && reason(await releaseToken("nope1")) === "grant_unknown" && (await call("POST", "/internal/engine-token", SERVICE, { purpose: "release", releaseId: "due1", tenantKey: "acme" })).status === 401);
  check("both the release and its workspace are needed: 400", (await call("POST", "/internal/engine-token", AUTH, { purpose: "release", releaseId: "due1" })).status === 400 && (await call("POST", "/internal/engine-token", AUTH, { purpose: "release", tenantKey: "acme" })).status === 400);

  // ---- whoever vouched last is who it publishes as, and must be able to
  check("an author cannot take it over", reason(await vouch(dan, "due1", PAST)) === "cannot_publish" && (await call("GET", grantPath("due1"), AUTH)).json.data.ownerEmail === "ann@example.org");
  check("an administrator can: it is theirs now", (await vouch(lea, "due1", PAST)).status === 200 && (await engineVerifies((await releaseToken("due1")).json.data.token, "engine")).sub === "lea@example.org");
  check("and the editor again", (await vouch(ann, "due1", PAST)).status === 200 && (await engineVerifies((await releaseToken("due1")).json.data.token, "engine")).sub === "ann@example.org");

  // ---- the person as they stand when it is due, not as they were when they vouched
  await putUser("ann@example.org", person("Ann", editorIn("acme", "author")));
  check("someone who may no longer publish: no token (owner_cannot_publish)", reason(await releaseToken("due1")) === "owner_cannot_publish");
  await putUser("ann@example.org", person("Ann", editorIn("acme", "editor"), { disabled: true }));
  check("someone disabled: none (owner_revoked)", reason(await releaseToken("due1")) === "owner_revoked");
  await putUser("ann@example.org", person("Ann", editorIn("initech", "editor")));
  check("someone who left the workspace: none (owner_revoked)", reason(await releaseToken("due1")) === "owner_revoked");
  await putUser("ann@example.org", person("Ann", editorIn("acme", "editor")));
  check("and it works again once they are back", (await releaseToken("due1")).status === 200);

  // ---- withdrawing it, and a restart
  await vouch(lea, "keep1", PAST);
  await down();
  await up();
  const kept = await call("GET", grantPath("keep1"), AUTH);
  check("a restart keeps the grants", kept.status === 200 && kept.json.data.ownerEmail === "lea@example.org" && (await releaseToken("keep1")).status === 200);
  check("withdrawing needs the broker credential only", (await call("DELETE", grantPath("due1"), SERVICE)).status === 401 && (await call("DELETE", grantPath("due1"), AUTH)).status === 200);
  check("a second time it is a 404, and the release has no token", (await call("DELETE", grantPath("due1"), AUTH)).status === 404 && reason(await releaseToken("due1")) === "grant_unknown");

  // ---- the person's deletion takes what they vouched for with it
  await vouch(kim, "kim1", PAST);
  check("a release of someone to be deleted publishes while they are there", (await releaseToken("kim1")).status === 200);
  check("deleting the user: 200", (await call("DELETE", "/admin/users/kim@example.org", ADMIN)).status === 200);
  check("their grants are gone with them", (await call("GET", grantPath("kim1"), AUTH)).status === 404 && reason(await releaseToken("kim1")) === "grant_unknown");

  // ---- a workspace that signs in the legacy way: control acts for nobody there (and ends every session in it, so this goes last)
  await vouch(lea, "old1", PAST);
  check("a workspace that goes back to the legacy way gets no token for its releases", (await call("PUT", "/admin/tenants/acme/identity", ADMIN, { mode: "legacy", issuer: ACME })).status === 200 && reason(await releaseToken("old1")) === "workspace_legacy");
  check("and when it signs in through control again, they work", (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME))).status === 200 && (await releaseToken("old1")).status === 200);

  // ---- the audit log says who vouched, what was given and what was refused
  const saved = await audit("action:eq:release_grant_saved");
  check("each vouching is in the audit log, by the person", saved.some((r) => r.entryId === "due1" && r.adminEmail === "ann@example.org" && r.tenantKey === "acme") && saved.some((r) => r.entryId === "due1" && r.adminEmail === "lea@example.org") && !saved.some((r) => r.adminEmail === "dan@example.org"), JSON.stringify(saved.map((r) => [r.entryId, r.adminEmail])));
  const minted = await audit("action:eq:engine_token_release");
  check("each token given is, as the release's job, for the person", minted.some((r) => r.entryId === "release:due1" && r.adminEmail === "ann@example.org" && r.tenantKey === "acme") && minted.some((r) => r.entryId === "release:due1" && r.adminEmail === "lea@example.org"));
  const refused = await audit("action:eq:engine_token_refused");
  check("each refusal is there with its reason", ["release_not_due", "grant_unknown", "owner_cannot_publish", "owner_revoked", "workspace_legacy"].every((why) => refused.some((r) => r.actor === "release" && String(r.targetRef ?? "").includes(why))), JSON.stringify(refused.map((r) => [r.actor, r.targetRef])));
  const removed = await audit("action:eq:release_grant_removed");
  check("and the withdrawing", removed.some((r) => r.entryId === "due1" && r.tenantKey === "acme"));
} catch (e) {
  console.log("FAIL the test itself: " + (e?.stack ?? e));
  failures++;
} finally {
  try { await down(); } catch {}
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
