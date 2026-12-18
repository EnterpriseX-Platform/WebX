#!/usr/bin/env node
// C4 step 2, sessions: the real webx-control binary, over HTTP. Sign-in decisions (the workspace's own provider, a verified
// e-mail, who may be made on the spot, a second subject for a linked e-mail, super admins), refresh rotation with its grace and
// its theft rule, ending sessions (logout, disabling, taking a workspace away, deleting, changing a provider), the 60-second
// engine token, the separate credentials, a restart, a signing-key rotation, and (step 7) a workspace's administrator managing its
// people and how it signs in through the broker. Tokens are checked the way an engine would:
// with Node's own crypto and the keys from /.well-known/jwks.json, chosen by `kid`.
//
//   node tools/sessions-test.mjs [--port 1405]
//
// Needs the release build.
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1405");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "sess-admin-token", SERVICE = "sess-service-token", AUTH = "sess-broker-token", ENGINE = "sess-engine-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

const ACME = "https://idp.example/realms/acme", INITECH = "https://idp.example/realms/initech", PLATFORM = "https://id.platform.example/realms/ops";
const dir = mkdtempSync(join(tmpdir(), "webx-sessions-"));
const db = join(dir, "control.db");
const seed = () => randomBytes(32).toString("base64");
const KEY_A = seed(), KEY_B = seed(), SECRET_KEY = seed();
let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, path, token, body) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j, headers: r.headers };
};
let server;
const baseEnv = (extra = {}) => ({ ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, WEBX_CONTROL_AUTH_TOKEN: AUTH, WEBX_CONTROL_ENGINE_TOKEN: ENGINE, WEBX_CONTROL_SIGNING_KEY: KEY_A, WEBX_CONTROL_SECRET_KEY: SECRET_KEY, ...extra });
async function up(args = [], env = {}) {
  server = spawn(exe, ["--port", PORT, "--db", db, "--refresh-grace", "2", "--session-idle", "6", ...args], { env: baseEnv(env), stdio: ["ignore", "ignore", "inherit"] });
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
const kidOf = (token) => JSON.parse(b64(token.split(".")[0]).toString()).kid;

const signIn = (o = {}) => call("POST", "/internal/sessions", AUTH, { issuer: ACME, subject: "sub-ann", email: "ann@example.org", emailVerified: true, tenantKey: "acme", amr: ["pwd"], ip: "203.0.113.7", userAgent: "sessions-test", ...o });
const refresh = (refreshToken) => call("POST", "/internal/sessions/refresh", AUTH, { refreshToken });
const status = (sid) => call("GET", `/internal/sessions/${encodeURIComponent(sid)}`, AUTH);
const me = (token) => call("GET", "/api/auth/me", token);
const engineToken = (body) => call("POST", "/internal/engine-token", AUTH, body);
const putUser = (email, body) => call("PUT", `/admin/users/${encodeURIComponent(email)}`, ADMIN, body);
const audit = async (filter) => (await call("GET", `/internal/audit?pageSize=200&sort=${encodeURIComponent("at:asc")}&filter=${encodeURIComponent(filter)}`, SERVICE)).json.data;
const reason = (r) => r.json?.error?.details?.reason;
/** a job stored for `ownerEmail` in `tenantKey` and taken by a worker (the queue's own claim): its id */
async function runningJob(tenantKey, ownerEmail) {
  const id = (await call("POST", "/internal/jobs", SERVICE, { data: { tenantKey, ownerEmail, goal: "tidy the FAQ" } })).json.data.documentId;
  await call("POST", "/internal/jobs/claim", SERVICE, { workerId: "worker-" + id, limit: 50 });
  return id;
}
// a workspace that signs in through control (step 3: anything else is legacy, and has no sessions)
const ws = (issuer, extra = {}) => ({ mode: "both", issuer, clientId: "webx-studio", ...extra });
const HOOLI = "https://idp.example/realms/hooli";
const ANN = (disabled = false, initech = true) => ({ name: "Ann", disabled, memberships: [{ tenantKey: "acme", role: "editor" }, ...(initech ? [{ tenantKey: "initech", role: "viewer" }] : [])] });

try {
  // ---- a start-up that refuses to give two credentials the same value, and a seed for the signing key
  const clash = spawnSync(exe, ["--port", "1", "--db", join(dir, "clash.db")], { env: baseEnv({ WEBX_CONTROL_AUTH_TOKEN: SERVICE }), encoding: "utf8", timeout: 10_000 });
  check("a broker credential equal to the service token stops the start", clash.status !== 0 && /must not be the same value/.test(clash.stderr), clash.stderr);
  const spaced = spawnSync(exe, ["--port", "1", "--db", join(dir, "spaced.db")], { env: baseEnv({ WEBX_CONTROL_AUTH_TOKEN: SERVICE + " " }), encoding: "utf8", timeout: 10_000 });
  check("so does one that differs only by a space at the end (HTTP drops it, so it is the same credential)", spaced.status !== 0 && /must not be the same value/.test(spaced.stderr), spaced.stderr);
  const sameKey = spawnSync(exe, ["--port", "1", "--db", join(dir, "same.db")], { env: baseEnv({ WEBX_CONTROL_SECRET_KEY: KEY_A }), encoding: "utf8", timeout: 10_000 });
  check("a secret key equal to the signing key stops the start", sameKey.status !== 0 && /WEBX_CONTROL_SECRET_KEY must not be the same value/.test(sameKey.stderr), sameKey.stderr);
  const k1 = spawnSync(exe, ["keygen"], { encoding: "utf8" }), k2 = spawnSync(exe, ["keygen"], { encoding: "utf8" });
  check("keygen prints a new 32-byte seed each time", k1.status === 0 && Buffer.from(k1.stdout.trim(), "base64").length === 32 && k1.stdout !== k2.stdout);

  await up();
  const jwks = await call("GET", "/.well-known/jwks.json");
  check("the key set is public and may be cached five minutes", jwks.status === 200 && jwks.json.keys.length === 1 && /max-age=300/.test(jwks.headers.get("cache-control") ?? ""));

  // ---- who may call what
  check("the session routes refuse the service token, the admin token, the engine token and no token",
    [SERVICE, ADMIN, ENGINE, null].every(async () => true) &&
    (await Promise.all([SERVICE, ADMIN, ENGINE, null].map((t) => call("POST", "/internal/sessions", t, {})))).every((r) => r.status === 401));
  check("with the broker credential set, the service token no longer makes tokens", (await call("POST", "/internal/token", SERVICE, { email: "ann@example.org" })).status === 401);
  check("and the broker credential does not read the audit log or the queue", (await call("GET", "/internal/audit", AUTH)).status === 401 && (await call("GET", "/internal/jobs", AUTH)).status === 401 && (await call("GET", "/internal/audit", SERVICE)).status === 200);

  // ---- what a workspace accepts, and its people
  check("no settings, no sign-in: the settings are an admin matter", (await call("PUT", "/admin/tenants/acme/identity", SERVICE, ws(ACME))).status === 401);
  check("a workspace's provider is set (201), then changed (200)", (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME))).status === 201 && (await call("PUT", "/admin/tenants/initech/identity", ADMIN, ws(INITECH))).status === 201 && (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME))).status === 200 && (await call("PUT", "/admin/tenants/hooli/identity", ADMIN, ws(HOOLI))).status === 201);
  const got = await call("GET", "/admin/tenants/acme/identity", ADMIN);
  check("and read back: verified e-mail required, nobody made on the spot", got.json.data.issuer === ACME && got.json.data.mode === "both" && got.json.data.requireVerifiedEmail === true && got.json.data.allowJit === false);
  check("settings with only a provider are legacy, the default", (await call("PUT", "/admin/tenants/globex/identity", ADMIN, { issuer: ACME })).status === 201 && (await call("GET", "/admin/tenants/globex/identity", ADMIN)).json.data.mode === "legacy");
  check("both and control need a provider and a client", (await call("PUT", "/admin/tenants/globex/identity", ADMIN, { mode: "both", issuer: ACME })).status === 400 && (await call("PUT", "/admin/tenants/globex/identity", ADMIN, { mode: "control", clientId: "x" })).status === 400);
  check("a provider given by its discovery document's address is refused (an OIDC mix-up: that document could claim another provider)",
    (await call("PUT", "/admin/tenants/acme/identity", ADMIN, { issuer: "https://idp.example/x/.well-known/openid-configuration" })).status === 400);
  check("a provider that is not an https URL is refused, and making people on the spot needs a role", (await call("PUT", "/admin/tenants/acme/identity", ADMIN, { issuer: "http://idp.example" })).status === 400 && (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME, { allowJit: true }))).status === 400 && (await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME, { allowJit: true, jitRole: "admin" }))).status === 400);
  await putUser("ann@example.org", ANN());
  await putUser("bob@example.org", { name: "Bob", memberships: [{ tenantKey: "initech", role: "admin" }] });
  await putUser("root@example.org", { name: "Root", superAdmin: true, memberships: [{ tenantKey: "acme", role: "admin" }] });

  // ---- refusals, each with its reason
  const refusals = [
    ["another workspace's provider", { issuer: INITECH }, "issuer_mismatch"],
    ["a workspace with no settings", { tenantKey: "wonka" }, "workspace_not_configured"],
    ["a workspace that is still legacy", { tenantKey: "globex" }, "workspace_legacy"],
    ["an e-mail the provider did not verify", { emailVerified: false }, "email_not_verified"],
    ["a user who does not exist, with no one made on the spot", { email: "new@example.org", subject: "sub-new" }, "unknown_user"],
    ["a member of another workspace only", { email: "bob@example.org", subject: "sub-bob" }, "not_a_member"],
    ["a super admin vouched for by a workspace's provider", { email: "root@example.org", subject: "sub-root" }, "super_admin_needs_operator_link"],
  ];
  for (const [what, body, why] of refusals) {
    const r = await signIn(body);
    check(`refused (403 ${why}): ${what}`, r.status === 403 && reason(r) === why, JSON.stringify(r.json));
  }
  check("a malformed sign-in is a 400", (await signIn({ email: "nope" })).status === 400 && (await signIn({ issuer: "ftp://x" })).status === 400 && (await signIn({ tenantKey: "BAD" })).status === 400);
  check("each refusal is in the audit table with its reason", (await audit("action:eq:sign_in_refused")).filter((r) => /issuer_mismatch|workspace_not_configured|workspace_legacy|email_not_verified|unknown_user|not_a_member|super_admin_needs_operator_link/.test(r.targetRef)).length === refusals.length);

  // ---- step 3: the provider's client secret, kept sealed, read only by the broker and only once the workspace switches
  check("a client secret is set, and the operator's view says only that it is there", (await call("PUT", "/admin/tenants/globex/identity", ADMIN, { issuer: ACME, clientId: "globex-studio", clientSecret: "globex-s3cret" })).status === 200 && (await call("GET", "/admin/tenants/globex/identity", ADMIN)).json.data.hasClientSecret === true && !JSON.stringify((await call("GET", "/admin/tenants/globex/identity", ADMIN)).json).includes("globex-s3cret"));
  check("while the workspace is legacy the broker learns its mode and nothing else", JSON.stringify((await call("GET", "/internal/tenants/globex/identity", AUTH)).json.data) === JSON.stringify({ tenantKey: "globex", mode: "legacy" }));
  await call("PUT", "/admin/tenants/globex/identity", ADMIN, { mode: "both", issuer: ACME, clientId: "globex-studio" });
  const settings = await call("GET", "/internal/tenants/globex/identity", AUTH);
  check("once it switches the broker reads the provider, the client and the secret (a save without the secret kept it)", settings.status === 200 && settings.json.data.clientSecret === "globex-s3cret" && settings.json.data.clientId === "globex-studio" && settings.json.data.issuer === ACME && settings.json.data.mode === "both");
  check("only the broker reads it: not the service token, the admin token, the engine credential or no token", (await Promise.all([SERVICE, ADMIN, ENGINE, null].map((t) => call("GET", "/internal/tenants/globex/identity", t)))).every((r) => r.status === 401));
  check("a workspace with no settings is a 404", (await call("GET", "/internal/tenants/wonka/identity", AUTH)).status === 404);
  check("no audit row carries the secret, and each change is there", (await audit("action:eq:workspace_identity_saved")).every((r) => !r.targetRef.includes("globex-s3cret")) && (await audit("action:eq:workspace_identity_saved")).some((r) => r.tenantKey === "globex" && /secret=set/.test(r.targetRef)));

  // ---- a sign-in, and what its token says
  const s1 = await signIn();
  check("a member signs in: 201 with a session, an access token and a refresh token", s1.status === 201 && s1.json.data.sessionId && s1.json.data.accessToken && s1.json.data.refreshToken.startsWith(s1.json.data.sessionId + "."));
  const sid1 = s1.json.data.sessionId;
  const claims1 = await engineVerifies(s1.json.data.accessToken, "webx-studio");
  check("an engine verifies it by kid, and reads the session, workspace and role",
    claims1 && claims1.sid === sid1 && claims1.tid === "acme" && claims1.role === "editor" && claims1.sub === "ann@example.org" && claims1.sa === false && claims1.mfa === false && claims1.amr[0] === "pwd" && typeof claims1.uid === "string" && claims1.crole === null);
  check("it is not an engine token", (await engineVerifies(s1.json.data.accessToken, "engine")) === null);
  const who = await me(s1.json.data.accessToken);
  check("/api/auth/me names the session and workspace", who.status === 200 && who.json.data.sid === sid1 && who.json.data.tid === "acme" && who.json.data.superAdmin === false && who.json.data.role === "editor");
  const again = await signIn({ email: "another.address@example.org" });
  check("the next sign-in is by (provider, subject): the e-mail the provider sends now is not consulted", again.status === 201 && (await engineVerifies(again.json.data.accessToken, "webx-studio")).sub === "ann@example.org");
  const stranger = await signIn({ subject: "sub-someone-else" });
  check("a second subject for a linked e-mail is refused", stranger.status === 403 && reason(stranger) === "subject_changed");
  const st = await status(sid1);
  check("the session reads back as active", st.status === 200 && st.json.data.active === true && st.json.data.tenantKey === "acme");
  check("and who the session is now: the user id, and in its workspace the role, custom role and super-admin flag (Studio compares them with the token)",
    st.json.data.uid === claims1.uid && st.json.data.role === "editor" && st.json.data.crole === null && st.json.data.sa === false, JSON.stringify(st.json.data));
  check("with the workspaces the person may move it to (Studio's switcher): their memberships, with roles",
    Array.isArray(st.json.data.workspaces) && st.json.data.workspaces.some((w) => w.key === "acme" && w.role === "editor") && st.json.data.workspaces.every((w) => typeof w.key === "string"), JSON.stringify(st.json.data.workspaces));

  // ---- refresh: rotation, the grace, and the theft rule (--refresh-grace 2)
  const r1 = await refresh(s1.json.data.refreshToken);
  check("refresh rotates the token", r1.status === 200 && r1.json.data.refreshToken && r1.json.data.refreshToken !== s1.json.data.refreshToken && (await engineVerifies(r1.json.data.accessToken, "webx-studio")).sid === sid1);
  const tab = await refresh(s1.json.data.refreshToken);
  check("the token it replaced still works a moment, for an access token only", tab.status === 200 && tab.json.data.accessToken && tab.json.data.refreshToken === undefined);
  await sleep(3200); // the grace is counted in whole seconds, so it ends between 2 and 3 seconds after the refresh
  const theft = await refresh(s1.json.data.refreshToken);
  check("after the grace the old token shown again is theft: 401 refresh_reuse", theft.status === 401 && reason(theft) === "refresh_reuse");
  check("and the whole session is over, for the thief and the person", (await refresh(r1.json.data.refreshToken)).status === 401 && (await me(r1.json.data.accessToken)).status === 401);
  const dead = await status(sid1);
  check("its status says why, and lists no workspaces", dead.json.data.active === false && /refresh_reuse/.test(dead.json.data.reason) && dead.json.data.workspaces.length === 0);
  check("refresh_reuse is in the audit table with the session id", (await audit("action:eq:refresh_reuse")).some((r) => r.entryId === sid1));

  // ---- a guess does not end a session
  const s2 = (await signIn()).json.data;
  const guess = await refresh(s2.sessionId + ".definitely-not-the-secret");
  check("a wrong secret is 401 and leaves the session alone", guess.status === 401 && reason(guess) === "invalid_refresh_token" && (await status(s2.sessionId)).json.data.active === true && (await refresh(s2.refreshToken)).status === 200);

  // ---- engine tokens
  const s3 = (await signIn()).json.data;
  const et = await engineToken({ sessionId: s3.sessionId, tenantKey: "acme" });
  const ec = et.status === 200 ? await engineVerifies(et.json.data.token, "engine") : null;
  check("an engine token for the session's workspace: audience engine, sixty seconds, role and session in it", ec && ec.tid === "acme" && ec.role === "editor" && ec.sid === s3.sessionId && ec.exp - ec.iat === 60);
  check("it is not a Studio token and Studio's /api/auth/me does not take it", (await engineVerifies(et.json.data.token, "webx-studio")) === null && (await me(et.json.data.token)).status === 401);
  const mismatch = await engineToken({ sessionId: s3.sessionId, tenantKey: "initech" });
  check("another workspace than the session's is refused: switch first", mismatch.status === 403 && reason(mismatch) === "workspace_mismatch");
  const sw = await call("POST", `/internal/sessions/${s3.sessionId}/switch`, AUTH, { tenantKey: "initech" });
  check("a session cannot move to a workspace whose provider is another one", sw.status === 403 && reason(sw) === "issuer_mismatch");
  check("an engine token needs the broker credential", (await call("POST", "/internal/engine-token", SERVICE, { sessionId: s3.sessionId })).status === 401);
  const jobId = await runningJob("acme", "ann@example.org");
  const job = await engineToken({ purpose: "job", jobId });
  const jc = job.status === 200 ? await engineVerifies(job.json.data.token, "engine") : null;
  check("a job's token is made from the job as stored: its owner and workspace, and no session", jc && jc.job === jobId && jc.purpose === "job" && jc.sid === null && jc.tid === "acme" && jc.sub === "ann@example.org", JSON.stringify(job.json));
  const asBob = await engineToken({ purpose: "job", jobId, ownerEmail: "bob@example.org" });
  check("the request cannot name another owner or workspace", asBob.status === 403 && reason(asBob) === "job_mismatch" && reason(await engineToken({ purpose: "job", jobId, tenantKey: "initech" })) === "job_mismatch");
  const waiting = (await call("POST", "/internal/jobs", SERVICE, { data: { tenantKey: "acme", ownerEmail: "ann@example.org", goal: "later" } })).json.data.documentId;
  check("a job that does not exist, or that no worker is running, gets none", reason(await engineToken({ purpose: "job", jobId: "no-such-job" })) === "job_unknown" && reason(await engineToken({ purpose: "job", jobId: waiting })) === "job_not_running");
  const bobs = await runningJob("hooli", "bob@example.org");
  check("a job whose owner is not in its workspace gets none", reason(await engineToken({ purpose: "job", jobId: bobs })) === "owner_revoked");
  check("the job is in the audit table", (await audit("action:eq:engine_token_job")).some((r) => r.entryId === jobId) && (await audit("action:eq:engine_token_refused")).some((r) => r.entryId === bobs));

  // ---- logout
  check("logout: 200", (await call("DELETE", `/internal/sessions/${s3.sessionId}`, AUTH)).status === 200);
  check("the access token is refused at once, and so is an engine token", (await me(s3.accessToken)).status === 401 && (await engineToken({ sessionId: s3.sessionId })).status === 401);
  check("logging out twice is fine, an unknown session is a 404", (await call("DELETE", `/internal/sessions/${s3.sessionId}`, AUTH)).status === 200 && (await call("DELETE", "/internal/sessions/nope", AUTH)).status === 404 && (await status("nope")).status === 404);
  check("logout is in the audit table once", (await audit("action:eq:logout")).filter((r) => r.entryId === s3.sessionId).length === 1);

  // ---- disabling a user
  const s4 = (await signIn()).json.data;
  await putUser("ann@example.org", ANN(true));
  const s4s = await status(s4.sessionId);
  check("disabling a user ends their sessions", s4s.json.data.active === false && /user_disabled/.test(s4s.json.data.reason));
  check("their access token, refresh token and engine tokens stop", (await me(s4.accessToken)).status === 401 && (await refresh(s4.refreshToken)).status === 401 && (await engineToken({ sessionId: s4.sessionId })).status === 401);
  check("a job of theirs gets no token and they cannot sign in", reason(await engineToken({ purpose: "job", jobId })) === "owner_revoked" && reason(await signIn()) === "user_disabled");
  await putUser("ann@example.org", ANN());
  const s5 = await signIn();
  check("enabled again, they sign in again", s5.status === 201);

  // ---- taking something away ends sessions, adding does not
  await putUser("ann@example.org", { name: "Annie", memberships: [{ tenantKey: "acme", role: "editor" }, { tenantKey: "initech", role: "viewer" }, { tenantKey: "hooli", role: "viewer" }] });
  check("a new name and a new workspace end nothing", (await status(s5.json.data.sessionId)).json.data.active === true);
  await putUser("ann@example.org", ANN(false, false));
  check("losing a workspace does", (await status(s5.json.data.sessionId)).json.data.active === false);
  await putUser("ann@example.org", ANN());
  const s6 = (await signIn()).json.data;
  await putUser("ann@example.org", { name: "Ann", memberships: [{ tenantKey: "acme", role: "admin" }, { tenantKey: "initech", role: "viewer" }] });
  check("a changed role does too", (await status(s6.sessionId)).json.data.active === false);
  await putUser("ann@example.org", ANN());

  // ---- step 3: roles are the catalogue's, and a custom role is named in the token
  check("a free-text role is refused", (await putUser("cy@example.org", { memberships: [{ tenantKey: "acme", role: "Lead Editor" }] })).status === 400);
  await putUser("cy@example.org", { memberships: [{ tenantKey: "acme", role: "editor", customRole: "reviewer" }] });
  const cy = await signIn({ email: "cy@example.org", subject: "sub-cy" });
  check("a custom role is named in the token (crole)", cy.status === 201 && (await engineVerifies(cy.json.data.accessToken, "webx-studio")).crole === "reviewer" && (await me(cy.json.data.accessToken)).json.data.crole === "reviewer");
  await putUser("cy@example.org", { memberships: [{ tenantKey: "acme", role: "editor" }] });
  check("taking the custom role away ends the session: the token named it", (await status(cy.json.data.sessionId)).json.data.active === false);

  // ---- a super admin signs in only through an identity an operator linked
  check("an operator links the platform's provider to a super admin", (await call("PUT", "/admin/users/root@example.org/identities", ADMIN, { identities: [{ issuer: PLATFORM, subject: "sub-root" }] })).status === 200);
  check("the link is read back as the operator's", (await call("GET", "/admin/users/root@example.org/identities", ADMIN)).json.data[0].linkedBy === "admin");
  check("a subject belongs to one person", (await call("PUT", "/admin/users/ann@example.org/identities", ADMIN, { identities: [{ issuer: PLATFORM, subject: "sub-root" }] })).status === 400);
  const rs = await signIn({ issuer: PLATFORM, subject: "sub-root", email: "root@example.org", tenantKey: "hooli" });
  const rc = rs.status === 201 ? await engineVerifies(rs.json.data.accessToken, "webx-studio") : null;
  check("then they sign in, to a workspace that signs in through control whatever its provider, as a super admin with no role there", rc && rc.sa === true && rc.superAdmin === true && rc.tid === "hooli" && rc.role === null, JSON.stringify(rs.json));
  const rsw = await call("POST", `/internal/sessions/${rs.json.data.sessionId}/switch`, AUTH, { tenantKey: "acme" });
  check("and move to another such workspace", rsw.status === 200 && (await engineVerifies(rsw.json.data.accessToken, "webx-studio")).tid === "acme");
  check("the token from before the move is no longer the session's", (await me(rs.json.data.accessToken)).status === 401 && (await me(rsw.json.data.accessToken)).status === 200);

  // ---- step 3: a workspace set back to legacy (a rollback) ends every session in it, a super admin's too
  const annIn = (await signIn()).json.data;
  await call("PUT", "/admin/tenants/acme/identity", ADMIN, { mode: "legacy", issuer: ACME, clientId: "webx-studio" });
  check("back to legacy: every session in the workspace ends, a super admin's too", (await status(annIn.sessionId)).json.data.reason === "revoked: workspace_legacy" && (await status(rs.json.data.sessionId)).json.data.reason === "revoked: workspace_legacy" && (await me(annIn.accessToken)).status === 401);
  check("and nobody signs in there", reason(await signIn()) === "workspace_legacy");
  await call("PUT", "/admin/tenants/acme/identity", ADMIN, ws(ACME));

  // ---- people made on the spot, only where the workspace says so
  check("a workspace opts in to people made on the spot, with a role", (await call("PUT", "/admin/tenants/initech/identity", ADMIN, ws(INITECH, { allowJit: true, jitRole: "viewer" }))).status === 200);
  const jit = await signIn({ issuer: INITECH, tenantKey: "initech", email: "new@example.org", subject: "sub-new" });
  check("a new person is made, with that role", jit.status === 201 && (await engineVerifies(jit.json.data.accessToken, "webx-studio")).role === "viewer" && (await call("GET", "/admin/users/new@example.org", ADMIN)).json.data.memberships[0].role === "viewer");
  check("it is in the audit table", (await audit("action:eq:user_provisioned")).some((r) => r.adminEmail === "new@example.org"));
  const adopt = await signIn({ issuer: INITECH, tenantKey: "initech", email: "cy@example.org", subject: "sub-cy-at-initech" });
  check("but a person who exists elsewhere is never adopted on the spot: a membership comes first", adopt.status === 403 && reason(adopt) === "not_a_member" && (await call("GET", "/admin/users/cy@example.org", ADMIN)).json.data.memberships.every((m) => m.tenantKey !== "initech"));

  // ---- changing a workspace's provider ends the sessions made with the old one
  const initech = (await signIn({ issuer: INITECH, tenantKey: "initech", subject: "sub-ann-initech" })).json.data;
  await call("PUT", "/admin/tenants/initech/identity", ADMIN, ws("https://new-idp.example/realms/initech"));
  check("a new provider for the workspace ends its sessions, and the old one is refused", (await status(initech.sessionId)).json.data.active === false && reason(await signIn({ issuer: INITECH, tenantKey: "initech", subject: "sub-ann-initech" })) === "issuer_mismatch");
  await call("PUT", "/admin/tenants/initech/identity", ADMIN, ws(INITECH));

  // ---- idle expiry (--session-idle 6) and a restart
  const idle = (await signIn()).json.data;
  const keep = (await signIn()).json.data;
  await down();
  await up();
  check("a restart loses no session: the refresh token still works", (await refresh(keep.refreshToken)).status === 200);
  check("and the client secret opens after it, under the same key", (await call("GET", "/internal/tenants/globex/identity", AUTH)).json.data.clientSecret === "globex-s3cret");
  await sleep(6500);
  const expired = await refresh(idle.refreshToken);
  check("a session nobody refreshed for 6 seconds is over", expired.status === 401 && reason(expired) === "session_ended" && (await status(idle.sessionId)).json.data.reason === "expired");

  // ---- deleting a user
  const gone = (await signIn()).json.data;
  check("deleting a user: 200", (await call("DELETE", "/admin/users/ann@example.org", ADMIN)).status === 200);
  check("their sessions are gone and their tokens refused", (await status(gone.sessionId)).status === 404 && (await me(gone.accessToken)).status === 401 && (await refresh(gone.refreshToken)).status === 401);
  check("the audit table still says what happened", (await audit("action:eq:revoke")).some((r) => r.entryId === gone.sessionId && /user_deleted/.test(r.targetRef)) && (await audit("action:eq:sign_in")).some((r) => r.entryId === gone.sessionId));
  await putUser("ann@example.org", ANN());
  check("a user made again with the same e-mail does not inherit the old tokens", (await me(gone.accessToken)).status === 401);

  // ---- sign out everywhere
  const e1 = (await signIn({ subject: "sub-ann-2" })).json.data;
  check("a re-made user has no identity: the e-mail links again", e1 !== undefined);
  const e2 = (await signIn({ subject: "sub-ann-2" })).json.data;
  const rev = await call("POST", "/internal/users/ann@example.org/revoke", AUTH);
  check("sign out everywhere ends them all", rev.status === 200 && rev.json.data.revoked === 2 && (await status(e1.sessionId)).json.data.active === false && (await status(e2.sessionId)).json.data.active === false);
  check("an unknown user is a 404", (await call("POST", "/internal/users/nobody@example.org/revoke", AUTH)).status === 404);

  // ---- step 7: a workspace's administrator manages its people and how it signs in, through Studio (the broker credential plus the
  // administrator's own access token; webx-control decides who is one, D22)
  const asPerson = async (method, path, accessToken, body) => {
    const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${AUTH}`, ...(accessToken ? { "x-webx-access-token": accessToken } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  };
  await putUser("lea@example.org", { name: "Lea", memberships: [{ tenantKey: "acme", role: "admin" }] });
  await putUser("ann@example.org", ANN());
  const lea = (await signIn({ subject: "sub-lea", email: "lea@example.org" })).json.data.accessToken;
  const annTok = (await signIn({ subject: "sub-ann-2" })).json.data.accessToken;
  const acmeSettings = await call("GET", "/internal/tenants/acme/settings", AUTH);
  check("the broker reads a workspace's settings, never its secret", acmeSettings.status === 200 && acmeSettings.json.data.mode === "both" && !("clientSecret" in acmeSettings.json.data) && (await call("GET", "/internal/tenants/acme/settings", SERVICE)).status === 401);
  const people = await call("GET", "/internal/tenants/acme/members", AUTH);
  check("and its members", people.status === 200 && people.json.data.some((m) => m.email === "lea@example.org" && m.role === "admin") && people.json.data.some((m) => m.email === "ann@example.org" && m.role === "editor"));
  check("a change without the person's own token is refused", reason(await asPerson("PUT", "/internal/tenants/acme/members/kim@example.org", null, { role: "author" })) === "unauthenticated");
  check("an editor's token does not make a change", reason(await asPerson("PUT", "/internal/tenants/acme/members/kim@example.org", annTok, { role: "author" })) === "not_an_administrator");
  check("nor does the service credential, whatever token it carries", (await fetch(BASE + "/internal/tenants/acme/members/kim@example.org", { method: "PUT", headers: { authorization: `Bearer ${SERVICE}`, "x-webx-access-token": lea, "content-type": "application/json" }, body: JSON.stringify({ role: "author" }) })).status === 401);
  const added = await asPerson("PUT", "/internal/tenants/acme/members/kim@example.org", lea, { role: "author", name: "Kim" });
  check("the administrator adds someone: 201", added.status === 201 && added.json.data.role === "author" && added.json.data.name === "Kim");
  check("changes their role: 200", (await asPerson("PUT", "/internal/tenants/acme/members/kim@example.org", lea, { role: "editor" })).json.data.role === "editor");
  // root is an admin of acme too, but a super admin: his memberships are an operator's, and he does not count as acme's administrator
  check("a super admin's membership is an operator's", reason(await asPerson("PUT", "/internal/tenants/acme/members/root@example.org", lea, { role: "editor" })) === "operator_required");
  check("and lea cannot step down as the last administrator", reason(await asPerson("PUT", "/internal/tenants/acme/members/lea@example.org", lea, { role: "editor" })) === "last_admin");
  check("nor add someone who belongs to another workspace (an operator does)", reason(await asPerson("PUT", "/internal/tenants/acme/members/new@example.org", lea, { role: "viewer" })) === "operator_required");
  check("takes someone out: 200, then 404", (await asPerson("DELETE", "/internal/tenants/acme/members/kim@example.org", lea)).status === 200 && (await asPerson("DELETE", "/internal/tenants/acme/members/kim@example.org", lea)).status === 404);
  check("the account stays, with no workspace", (await call("GET", "/admin/users/kim@example.org", ADMIN)).json.data.memberships.length === 0);
  check("each change is in the audit table under the administrator's address", (await audit("action:eq:member_added")).some((r) => r.adminEmail === "kim@example.org" && r.actor === "lea@example.org") && (await audit("action:eq:member_removed")).some((r) => r.actor === "lea@example.org"));
  const req = await asPerson("PUT", "/internal/tenants/acme/settings", lea, { mfaRequired: true });
  check("the administrator requires a second factor", req.status === 200 && req.json.data.mfaRequired === true && typeof req.json.data.mfaRequiredAt === "string");
  check("but not the mode or the provider, which are an operator's", req.status === 200 && reason(await asPerson("PUT", "/internal/tenants/acme/settings", lea, { mode: "control" })) === "bad_request" && reason(await asPerson("PUT", "/internal/tenants/acme/settings", lea, { issuer: "https://evil.example/realms/x" })) === "bad_request" && (await call("GET", "/internal/tenants/acme/settings", AUTH)).json.data.issuer === ACME);
  await asPerson("PUT", "/internal/tenants/acme/settings", lea, { mfaRequired: false });
  await call("PUT", "/admin/tenants/legacy-ws/identity", ADMIN, { mode: "legacy" });
  check("a workspace still on legacy keeps its people in its engine: 409", reason(await call("GET", "/internal/tenants/legacy-ws/members", AUTH)) === "workspace_legacy" && (await call("GET", "/internal/tenants/legacy-ws/settings", AUTH)).json.data.mode === "legacy");

  // ---- the engines' read-only credential
  const roster = await call("GET", "/engine/users/root@example.org", ENGINE);
  check("an engine reads who is on a roster", roster.status === 200 && roster.json.data.superAdmin === true && roster.json.data.memberships[0].tenantKey === "acme" && (await call("GET", "/engine/users/nobody@example.org", ENGINE)).status === 404);
  const writes = await Promise.all(["POST", "PUT", "DELETE", "PATCH"].map((m) => call(m, "/engine/users/root@example.org", ENGINE, {})));
  check("but writes nothing, whatever it sends", writes.every((r) => r.status === 405) && (await call("GET", "/admin/users/root@example.org", ENGINE)).status === 401 && (await call("GET", "/internal/audit", ENGINE)).status === 401);
  check("and only it opens /engine", (await Promise.all([ADMIN, SERVICE, AUTH, null].map((t) => call("GET", "/engine/users/root@example.org", t)))).every((r) => r.status === 401));
  const cat = await call("GET", "/engine/roles", ENGINE);
  check("an engine reads the role catalogue: four base roles, only admin manages", cat.status === 200 && Object.keys(cat.json.data.roles).join() === "admin,editor,author,viewer" && cat.json.data.roles.admin.includes("manage_people") && !cat.json.data.roles.editor.includes("manage_people") && cat.json.data.roles.viewer.join() === "read" && cat.json.data.management.length === 3);
  await call("POST", "/internal/records/custom-role", SERVICE, { data: { tenantKey: "acme", roleKey: "reviewer", name: "Reviewer", permissions: { "api::faq.faq": { view: true } } } });
  await call("POST", "/internal/records/custom-role", SERVICE, { data: { tenantKey: "initech", roleKey: "other", name: "Other", permissions: {} } });
  const crs = await call("GET", "/engine/tenants/acme/custom-roles", ENGINE);
  check("an engine reads a workspace's custom roles, and only that workspace's", crs.status === 200 && crs.json.data.length === 1 && crs.json.data[0].roleKey === "reviewer" && crs.json.data[0].permissions["api::faq.faq"].view === true);
  check("a bad workspace key is a 404, and the custom roles need the engine credential", (await call("GET", "/engine/tenants/BAD/custom-roles", ENGINE)).status === 404 && (await call("GET", "/engine/tenants/acme/custom-roles", SERVICE)).status === 401);
  // the field policies an engine applies to a workspace's writes (15 Dec 2026): that workspace's rows and the platform's, those naming none
  const policy = (body) => call("POST", "/internal/records/field-policy", SERVICE, { data: { contentType: "api::faq.faq", hidden: [], readonly: [], ...body } });
  await policy({ tenantKey: "acme", role: "Editor", hidden: ["a"] });
  await policy({ tenantKey: "initech", role: "Editor", hidden: ["b"] });
  await policy({ role: "Author", readonly: ["c"] });
  await policy({ tenantKey: "", role: "Viewer", hidden: ["d"] });
  const policies = async (query, token = ENGINE) => { const r = await call("GET", `/engine/field-policies${query}`, token); return r.status === 200 ? r.json.data.map((p) => `${p.role}:${p.tenantKey ?? ""}`).join() : r.status; };
  check("an engine reads a workspace's field policies and the platform's, in the order they were made", (await policies("?tenant=acme")) === "Editor:acme,Author:,Viewer:" && (await policies("?tenant=initech")) === "Editor:initech,Author:,Viewer:" && (await policies("?tenant=hooli")) === "Author:,Viewer:");
  check("with no workspace named, every row, as before", (await policies("")) === "Editor:acme,Editor:initech,Author:,Viewer:" && (await policies("?tenant=")) === "Editor:acme,Editor:initech,Author:,Viewer:");
  check("a value that cannot be a key is refused, and the credential is the engine's", (await policies("?tenant=a%00b")) === 400 && (await policies("?tenant=%7F")) === 400 && (await policies(`?tenant=${"x".repeat(257)}`)) === 400 && (await policies("?tenant=acme", SERVICE)) === 401 && (await call("POST", "/engine/field-policies?tenant=acme", ENGINE, {})).status === 405);
  for (let i = 0; i < 640; i += 40) await Promise.all(Array.from({ length: 40 }, (_, j) => policy({ tenantKey: "acme", role: "Author", contentType: `api::t${i + j}.t${i + j}`, hidden: ["x"] })));
  const many = (await call("GET", "/engine/field-policies?tenant=acme", ENGINE)).json.data;
  check("every row is read, not the first page: 643 for acme (641 its own and two of the platform's)", many.length === 643 && new Set(many.map((p) => p.documentId)).size === 643 && many.every((p) => !p.tenantKey || p.tenantKey === "acme") && (await call("GET", "/engine/field-policies", ENGINE)).json.data.length === 644, String(many.length));
  // a workspace the public sign-up made has up to 40 characters, Thai letters among them: asked about like any other (it was refused with a 400,
  // and an engine that cannot read a workspace's policies applies none to it)
  const LONG = "acme-digital-services-department-office", THAI = "สำนักงานดิจิทัล";
  await policy({ tenantKey: LONG, role: "Editor", hidden: ["e"] });
  await policy({ tenantKey: THAI, role: "Editor", hidden: ["f"] });
  check("a key of more than 32 characters, or with Thai letters, is answered: its rows and the platform's, by id", (await policies(`?tenant=${LONG}`)) === `Author:,Viewer:,Editor:${LONG}` && (await policies(`?tenant=${encodeURIComponent(THAI)}`)) === `Author:,Viewer:,Editor:${THAI}`);
  check("a key no row names is answered too, with the platform's rows alone", (await policies("?tenant=BAD")) === "Author:,Viewer:" && (await policies("?tenant=a")) === "Author:,Viewer:");
  // C4 step 8: whether an engine must have a signed acting token for a workspace
  const modeOf = async (key) => (await call("GET", `/engine/tenants/${key}/sign-in`, ENGINE)).json?.data?.mode;
  check("an engine reads how a workspace signs in, and nothing else of its settings", (await modeOf("acme")) === "both" && (await modeOf("no-such")) === "legacy" && !("issuer" in (await call("GET", "/engine/tenants/acme/sign-in", ENGINE)).json.data) && (await call("GET", "/engine/tenants/acme/sign-in", AUTH)).status === 401);

  // ---- rotating the signing key (A -> B, then A retired); refresh tokens are not signed, so they outlive both
  const rot = (await signIn({ issuer: PLATFORM, subject: "sub-root", email: "root@example.org", tenantKey: "hooli" })).json.data;
  const kidA = kidOf(rot.accessToken);
  await down();
  await up([], { WEBX_CONTROL_SIGNING_KEY: KEY_B, WEBX_CONTROL_SIGNING_KEY_PREVIOUS: KEY_A });
  const both = (await (await fetch(`${BASE}/.well-known/jwks.json`)).json()).keys;
  check("during the rotation the key set has the new key first and the old one", both.length === 2 && both[1].kid === kidA && both[0].kid !== kidA);
  check("a token made before it still verifies", (await engineVerifies(rot.accessToken, "webx-studio")) !== null && (await me(rot.accessToken)).status === 200);
  const rr = await refresh(rot.refreshToken);
  check("a refresh now signs with the new key", rr.status === 200 && kidOf(rr.json.data.accessToken) === both[0].kid && (await engineVerifies(rr.json.data.accessToken, "webx-studio")) !== null);
  await down();
  await up([], { WEBX_CONTROL_SIGNING_KEY: KEY_B, WEBX_CONTROL_SIGNING_KEY_PREVIOUS: "" });
  check("once the old key is dropped its tokens are refused, by the service and by an engine", (await engineVerifies(rot.accessToken, "webx-studio")) === null && (await me(rot.accessToken)).status === 401);
  const survive = await refresh(rr.json.data.refreshToken);
  check("and the session carries on: the refresh token is not a signed token", survive.status === 200 && (await engineVerifies(survive.json.data.accessToken, "webx-studio")) !== null);

  // ---- step 3: without WEBX_CONTROL_SECRET_KEY no client secret is stored or read, and nothing else changes
  await down();
  await up([], { WEBX_CONTROL_SIGNING_KEY: KEY_B, WEBX_CONTROL_SECRET_KEY: "" });
  check("without the key the secret cannot be read (503) or set (400)", (await call("GET", "/internal/tenants/globex/identity", AUTH)).status === 503 && (await call("PUT", "/admin/tenants/globex/identity", ADMIN, { mode: "both", issuer: ACME, clientId: "globex-studio", clientSecret: "x" })).status === 400);
  check("and sessions go on", (await refresh(survive.json.data.refreshToken)).status === 200);
  await down();
  await up([], { WEBX_CONTROL_SIGNING_KEY: KEY_B, WEBX_CONTROL_SECRET_KEY: seed() });
  check("under another key it does not open: 503, not a wrong secret", (await call("GET", "/internal/tenants/globex/identity", AUTH)).status === 503);

  // ---- C4 step 10: a workspace's own engine credential, kept sealed; read by Studio with the broker credential, audited and limited
  const cred = { kind: "strapi", principal: "svc-acme@svc.webx.internal", secret: "svc-acme-secret-1" };
  const kept = await call("PUT", "/admin/engines/acme/credential", ADMIN, cred);
  const shown = await call("GET", "/admin/engines/acme/credential", ADMIN);
  check("an operator keeps a workspace's own engine credential (201), and its secret is never shown back",
    kept.status === 201 && shown.status === 200 && shown.json.data.length === 1 && !JSON.stringify(shown.json).includes("svc-acme-secret"), JSON.stringify(kept.json));
  check("only the workspace's own service account is kept",
    (await call("PUT", "/admin/engines/acme/credential", ADMIN, { ...cred, principal: "scheduler@webx.local" })).status === 400 &&
    (await call("PUT", "/admin/engines/acme/credential", ADMIN, { ...cred, principal: "svc-initech@svc.webx.internal" })).status === 400 &&
    (await call("PUT", "/admin/engines/acme/credential", SERVICE, cred)).status === 401);
  const credGot = await call("GET", "/internal/engines/acme/credential/strapi", AUTH);
  check("Studio reads it with the broker credential", credGot.status === 200 && credGot.json.data.secret === "svc-acme-secret-1" && credGot.json.data.principal === cred.principal, JSON.stringify(credGot.json));
  check("not with the service token, the engine token or nothing",
    (await call("GET", "/internal/engines/acme/credential/strapi", SERVICE)).status === 401 &&
    (await call("GET", "/internal/engines/acme/credential/strapi", ENGINE)).status === 401 &&
    (await call("GET", "/internal/engines/acme/credential/strapi")).status === 401);
  check("a workspace with none: 404, and Studio keeps the shared account there", (await call("GET", "/internal/engines/initech/credential/strapi", AUTH)).status === 404);
  const rotated = await call("PUT", "/admin/engines/acme/credential", ADMIN, { ...cred, secret: "svc-acme-secret-2" });
  check("rotating replaces the secret (200)", rotated.status === 200 && (await call("GET", "/internal/engines/acme/credential/strapi", AUTH)).json.data.secret === "svc-acme-secret-2");
  const credRows = await audit("contentType:eq:webx::engine-credential");
  check("every set, read and rotation is a row in the audit table, never with the secret",
    credRows.filter((r) => r.action === "engine_credential_read").length >= 2 && credRows.some((r) => r.action === "engine_credential_set") &&
    credRows.some((r) => r.action === "engine_credential_rotated") && !JSON.stringify(credRows).includes("svc-acme-secret"), JSON.stringify(credRows).slice(0, 300));
  let limited = 0;
  for (let i = 0; i < 70; i++) if ((await call("GET", "/internal/engines/acme/credential/strapi", AUTH)).status === 429) limited++;
  check("reads are limited per workspace and engine (60 a minute)", limited > 0 && (await call("GET", "/internal/engines/acme/credential/wordpress", AUTH)).status === 404);
  check("taking it away: Studio goes back to the shared account there",
    (await call("DELETE", "/admin/engines/acme/credential/strapi", ADMIN)).status === 200 && (await call("GET", "/admin/engines/acme/credential", ADMIN)).json.data.length === 0);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (server) { try { await down(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control sessions: all checks passed");
process.exit(failures ? 1 : 0);
