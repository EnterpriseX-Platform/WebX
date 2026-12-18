// C4 step 7 (docs/c4-identity-plan.md): a workspace that signs in through webx-control keeps its people, their roles, its provider
// and its MFA requirement there, and Studio's Users, SSO and Security screens read and write them through webx-control, which decides
// again for itself who may (D22, members.rs). Strapi is kept in step for "both": its roster, its custom-role assignments and the
// person's engine account. On the real webx-control binary and a mock sign-in provider (e2e/support/mock-oidc.mjs), through Studio's
// own route handlers called in this process, with Strapi faked by a store that remembers what was written to it.
//
// Needs the webx-control release build (cargo build --release in webx-control, or WEBX_CONTROL_BIN): skipped without it.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const BIN = process.env.WEBX_CONTROL_BIN || resolve(__dirname, "../../webx-control/target/release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
const HAVE_BIN = existsSync(BIN);
const PORT = 14_900 + Math.floor(Math.random() * 300);
const CONTROL = `http://localhost:${PORT}`;
const ADMIN = "people-admin", SERVICE = "people-service", BROKER = "people-broker";
const STRAPI = "http://strapi.people.test";
const STUDIO = "http://studio.people.test";

// ---- Strapi, faked with memory: the workspace registry, custom roles, the engine accounts --------------------------------------
type Account = { id: number; email: string; firstname?: string; lastname?: string; isActive: boolean; roles: { id: number; name: string }[] };
const ROLES = [{ id: 1, name: "Super Admin" }, { id: 2, name: "Editor" }, { id: 3, name: "Author" }];
const tenants: any[] = [
  { id: 1, documentId: "t-acme", key: "acme", name: "ACME", engine: "strapi", plan: "pro", adminEmails: ["lea@acme.local", "ann@acme.local", "cat@acme.local"], customRoleAssignments: { "cat@acme.local": "reviewer" }, features: { agent: { level: "read" } } },
  { id: 2, documentId: "t-initech", key: "initech", name: "INITECH", engine: "strapi", plan: "pro", adminEmails: ["bob@initech.local"] },
  { id: 3, documentId: "t-globex", key: "globex", name: "GLOBEX", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.local"] },
];
const customRoles = [{ id: 7, documentId: "cr-reviewer", tenantKey: "acme", roleKey: "reviewer", name: "Reviewer", permissions: {} }];
/** background jobs, for the test of whose they are (administrators only, 15 Dec 2026); a list of them is filtered by what the query names */
const agentJobs: any[] = [];
/** what Studio asked of Stripe's client, which has no network here: its calls are replaced by ones that write themselves down */
const stripeCalls: { fn: string; args: any[] }[] = [];
const accounts: Account[] = [
  { id: 1, email: "root@webx.local", isActive: true, roles: [ROLES[0]] },
  { id: 41, email: "lea@acme.local", isActive: true, roles: [ROLES[1]] },
  { id: 42, email: "ann@acme.local", isActive: true, roles: [ROLES[1]] },
  { id: 43, email: "cat@acme.local", isActive: true, roles: [ROLES[1]] },
  { id: 44, email: "bob@initech.local", isActive: true, roles: [ROLES[1]] },
  { id: 45, email: "nan@globex.local", isActive: true, roles: [ROLES[1]] },
  { id: 2, email: "scheduler@webx.local", isActive: true, roles: [ROLES[0]] },
  { id: 46, email: "ops@webx.local", isActive: true, roles: [ROLES[1]] }, // an Editor on no roster
];
/** the engines' own sign-in: a password session's token, and whose it is */
const LEGACY: Record<string, string> = { "Bearer legacy-ann": "ann@acme.local", "Bearer legacy-nan": "nan@globex.local", "Bearer legacy-ops": "ops@webx.local" };
/** the next writes of the tenant row that Strapi fails (a removal whose second half fails) */
let failTenantWrites = 0;
/** the next reads of the workspace list that Strapi fails (the roster cannot be read at the moment Strapi is brought in step) */
let failTenantReads = 0;
/** at the n-th look for an account by this address: something happens meanwhile (a roster listed by someone else), and from then on the
 * list cannot be read: the moment between webx-control's write of an Add and Strapi's */
let atLookup: { email: string; nth: number; seen: number; then: () => void } | null = null;
const strapiWrites: { method: string; path: string; body: any }[] = [];
const realFetch = globalThis.fetch;
async function peopleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(STRAPI)) return realFetch(input, init);
  const method = init?.method ?? "GET";
  const u = new URL(url);
  const auth = new Headers(init?.headers as any).get("authorization") || "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (method !== "GET") strapiWrites.push({ method, path: u.pathname, body });
  const view = (a: Account) => ({ ...a });
  if (u.pathname === "/admin/login") return json({ data: { token: "scheduler-token", user: { email: "scheduler@webx.local" } } });
  if (u.pathname === "/admin/users/me") {
    const who = LEGACY[auth];
    return who ? json({ data: view(accounts.find((a) => a.email === who)!) }) : json({ error: "no" }, 401);
  }
  if (u.pathname === "/admin/roles") return json({ data: ROLES });
  if (u.pathname === "/admin/users" && method === "GET") {
    const q = (u.searchParams.get("_q") || "").toLowerCase();
    if (atLookup && q === atLookup.email && ++atLookup.seen === atLookup.nth) { atLookup.then(); failTenantReads = 999; }
    return json({ data: { results: accounts.filter((a) => !q || a.email.includes(q)).map(view) } });
  }
  if (u.pathname === "/admin/users" && method === "POST") {
    const a: Account = { id: 100 + accounts.length, email: body.email, firstname: body.firstname, lastname: body.lastname, isActive: false, roles: ROLES.filter((r) => body.roles.includes(r.id)) };
    accounts.push(a);
    return json({ data: view(a) });
  }
  const one = /^\/admin\/users\/(\d+)$/.exec(u.pathname);
  if (one) {
    const i = accounts.findIndex((a) => a.id === Number(one[1]));
    if (i < 0) return json({ error: "not found" }, 404);
    if (method === "DELETE") { accounts.splice(i, 1); return json({ data: {} }); }
    if (method === "PUT") { Object.assign(accounts[i], { isActive: body.isActive ?? accounts[i].isActive }); return json({ data: view(accounts[i]) }); }
  }
  if (u.pathname.includes("api::tenant.tenant")) {
    const m = /api::tenant\.tenant\/([^/]+)$/.exec(u.pathname);
    if (m && method === "PUT") {
      if (failTenantWrites > 0) { failTenantWrites--; return json({ error: { message: "Strapi is busy" } }, 500); }
      const t = tenants.find((x) => x.documentId === decodeURIComponent(m[1]) || String(x.id) === decodeURIComponent(m[1]));
      Object.assign(t, body);
      return json({ data: t });
    }
    if (failTenantReads > 0) { failTenantReads--; return json({ error: { message: "Strapi is down" } }, 500); }
    return json({ results: tenants, pagination: { total: tenants.length, pageCount: 1 } });
  }
  if (u.pathname.includes("api::agent-job.agent-job")) {
    const rows = agentJobs.filter((j) => [...u.searchParams.entries()].every(([k, v]) => { const f = /^filters\[(\w+)\]\[\$eq\]$/.exec(k); return !f || String(j[f[1]]) === v; }));
    return json({ results: rows, pagination: { page: 1, pageSize: 100, pageCount: 1, total: rows.length } });
  }
  if (u.pathname.includes("api::custom-role.custom-role")) {
    const id = decodeURIComponent(u.pathname.split("/").pop() || "");
    const at = () => customRoles.findIndex((r) => r.documentId === id || String(r.id) === id);
    if (method === "POST") { const row = { id: 200 + customRoles.length, documentId: "cr-" + body.roleKey, ...body }; customRoles.push(row); return json({ data: row }); }
    if (method === "PUT") { const i = at(); if (i < 0) return json({ error: "not found" }, 404); Object.assign(customRoles[i], body); return json({ data: customRoles[i] }); }
    if (method === "DELETE") { const i = at(); if (i >= 0) customRoles.splice(i, 1); return json({ data: {} }); }
    return json({ results: customRoles, pagination: { total: customRoles.length, pageCount: 1 } });
  }
  return json({ results: [], data: {} });
}

// ---- a browser's cookie jar (as in identity-flow.test.ts) ---------------------------------------------------------------------
type Kept = { value: string; path: string };
class Jar {
  kept = new Map<string, Kept>();
  apply(setCookies: string[]) {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq), value = decodeURIComponent(pair.slice(eq + 1));
      const a = Object.fromEntries(attrs.map((x) => { const i = x.indexOf("="); return i < 0 ? [x.toLowerCase(), "true"] : [x.slice(0, i).toLowerCase(), x.slice(i + 1)]; }));
      if (a["max-age"] === "0") { this.kept.delete(name); continue; }
      this.kept.set(name, { value, path: a.path || "/" });
    }
  }
  header(url: string): string {
    const path = new URL(url).pathname;
    return [...this.kept].filter(([, c]) => path === c.path || path.startsWith(c.path.endsWith("/") ? c.path : c.path + "/")).map(([n, c]) => `${n}=${c.value}`).join("; ");
  }
  get(name: string) { return this.kept.get(name); }
}

let lib: any;
let control: ChildProcess | null = null;
let idp: { issuer: string; clientId: string; clientSecret: string; setNext(e: string): void; addUser(u: { email: string }): unknown; stop(): Promise<void> };

/** Calls a route handler as Next would for a browser with this jar. */
async function call(jar: Jar, method: string, path: string, handler: (req: any) => Promise<Response>, body?: unknown) {
  const url = STUDIO + path;
  const headers: Record<string, string> = { cookie: jar.header(url), host: "studio.people.test", "user-agent": "identity-people-test" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new lib.NextRequest(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let changed: string[] = [];
  const mutable = lib.Mutable.wrap(req.cookies, (serialized: string[]) => { changed = serialized; });
  const res: Response = await lib.work.run({ route: path, page: path }, () =>
    lib.unit.run({ type: "request", phase: "action", cookies: req.cookies, userspaceMutableCookies: mutable, mutableCookies: mutable, headers: req.headers }, () => handler(req)));
  jar.apply([...changed, ...res.headers.getSetCookie()]);
  const json = await res.clone().json().catch(() => null);
  return { status: res.status, json, location: res.headers.get("location") };
}

async function admin(method: string, path: string, body?: unknown) {
  const r = await realFetch(CONTROL + path, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function signIn(jar: Jar, tenant: string, who: string) {
  idp.setNext(who);
  const start = await call(jar, "GET", `/api/auth/sso/login?tenant=${tenant}&next=%2Fusers`, lib.login.GET);
  const r = await realFetch(start.location!, { redirect: "manual" });
  const back = new URL(r.headers.get("location")!);
  const t = decodeURIComponent(back.pathname.slice("/api/auth/sso/callback/".length));
  const done = await call(jar, "GET", back.pathname + back.search, (req) => lib.callbackFor.GET(req, { params: Promise.resolve({ tenant: t }) }));
  assert.ok(jar.get("webx_cs"), `${who} is signed in (${done.location})`);
  return jar;
}

const users = (jar: Jar) => call(jar, "GET", "/api/cms/auth/users?tenant=acme", lib.users.GET);
const addUser = (jar: Jar, body: unknown) => call(jar, "POST", "/api/cms/auth/users?tenant=acme", lib.users.POST, body);
const setRole = (jar: Jar, email: string, body: unknown) =>
  call(jar, "PUT", `/api/cms/auth/users/${encodeURIComponent(email)}?tenant=acme&email=${encodeURIComponent(email)}`, (req) => lib.user.PUT(req, { params: Promise.resolve({ id: email }) }), body);
const removeUser = (jar: Jar, email: string, id = email) =>
  call(jar, "DELETE", `/api/cms/auth/users/${encodeURIComponent(id)}?tenant=acme&email=${encodeURIComponent(email)}`, (req) => lib.user.DELETE(req, { params: Promise.resolve({ id }) }));
const member = async (email: string) => {
  const r = await realFetch(`${CONTROL}/internal/tenants/acme/members/${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${BROKER}` } });
  return r.status === 200 ? (await r.json()).data : null;
};
const acme = () => tenants.find((t) => t.key === "acme");

describe("C4 step 7: a workspace whose people webx-control keeps", { skip: HAVE_BIN ? false : `no webx-control build at ${BIN}` }, () => {
  before(async () => {
    const { startMockOidc } = await import("../../e2e/support/mock-oidc.mjs");
    idp = await startMockOidc({ users: ["lea", "ann", "cat"].map((n) => ({ email: `${n}@acme.local` })) });
    const dir = mkdtempSync(join(tmpdir(), "webx-identity-people-"));
    control = spawn(BIN, ["--port", String(PORT), "--db", join(dir, "control.db")], {
      env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, WEBX_CONTROL_AUTH_TOKEN: BROKER,
        WEBX_CONTROL_SIGNING_KEY: randomBytes(32).toString("base64"), WEBX_CONTROL_SECRET_KEY: randomBytes(32).toString("base64") },
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let n = 0; ; n++) {
      try { if ((await realFetch(`${CONTROL}/_health`)).ok) break; } catch {}
      if (n > 150) throw new Error("webx-control did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    const ws = { mode: "both", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret };
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", ws)).status, 201);
    assert.equal((await admin("PUT", "/admin/tenants/globex/identity", { mode: "legacy" })).status, 201);
    for (const [email, role, customRole] of [["lea@acme.local", "admin", null], ["ann@acme.local", "editor", null], ["cat@acme.local", "admin", "reviewer"]] as const) {
      assert.ok([200, 201].includes((await admin("PUT", `/admin/users/${email}`, { memberships: [{ tenantKey: "acme", role, customRole }] })).status));
    }

    Object.assign(process.env, {
      STRAPI_URL: STRAPI, STRAPI_SCHEDULER_EMAIL: "scheduler@webx.local", STRAPI_SCHEDULER_PASSWORD: "scheduler-password", STRAPI_INTERNAL_SECRET: "internal",
      WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_AUTH_TOKEN: BROKER, WEBX_TRUSTED_PROXIES: "1",
      STRIPE_SECRET_KEY: "sk_test_people", STRIPE_PRICE_ID_PRO: "price_people",
    });
    delete process.env.WEBX_CONTROL_SERVICE_TOKEN;
    globalThis.fetch = peopleFetch as typeof fetch;
    const work = await import("next/dist/server/app-render/work-async-storage.external");
    const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
    lib = {
      id: await import("../lib/identity"),
      gov: await import("../lib/cms/governance"),
      helpers: await import("../lib/cms/route-helpers"),
      login: await import("../app/api/auth/sso/login/route"),
      login2: await import("../app/api/auth/login/route"),
      callbackFor: await import("../app/api/auth/sso/callback/[tenant]/route"),
      users: await import("../app/api/cms/auth/users/route"),
      access: await import("../app/api/cms/auth/access/route"),
      user: await import("../app/api/cms/auth/users/[id]/route"),
      roles: await import("../app/api/cms/auth/roles/route"),
      sso: await import("../app/api/cms/sso/route"),
      agentPolicy: await import("../app/api/agent/policy/route"),
      agentStatus: await import("../app/api/agent/status/route"),
      agentJobs: await import("../app/api/agent/jobs/route"),
      billingCancel: await import("../app/api/billing/cancel/route"),
      billingInvoices: await import("../app/api/billing/invoices/route"),
      billingSubscription: await import("../app/api/billing/subscription/route"),
      security: await import("../app/api/cms/security/route"),
      securityStatus: await import("../app/api/cms/security/status/route"),
      mfaStatus: await import("../app/api/cms/mfa/status/route"),
      mfaStart: await import("../app/api/cms/mfa/start/route"),
      mfaConfirm: await import("../app/api/cms/mfa/confirm/route"),
      mfaDisable: await import("../app/api/cms/mfa/disable/route"),
      totp: (await import("../lib/totp")).totp,
      NextRequest: (await import("next/server")).NextRequest,
      Mutable: (await import("next/dist/server/web/spec-extension/adapters/request-cookies" as any)).MutableRequestCookiesAdapter,
      work: work.workAsyncStorage as any,
      unit: unit.workUnitAsyncStorage as any,
    };
    const stripeClient = (await import("../lib/stripe")).stripe() as any;
    const noted = (fn: string, answer: unknown) => async (...args: any[]) => { stripeCalls.push({ fn, args }); return answer; };
    stripeClient.subscriptions.update = noted("subscriptions.update", { cancel_at_period_end: true });
    stripeClient.subscriptions.retrieve = noted("subscriptions.retrieve", { cancel_at_period_end: false, current_period_end: 1893456000 });
    stripeClient.invoices.list = noted("invoices.list", { data: [] });
  });

  after(async () => {
    globalThis.fetch = realFetch;
    control?.kill();
    await idp?.stop();
  });

  const lea = new Jar(), ann = new Jar(), cat = new Jar();

  it("the Users screen lists webx-control's members with their roles there, and offers webx-control's roles", async () => {
    await signIn(lea, "acme", "lea@acme.local");
    const list = await users(lea);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const byEmail = Object.fromEntries(list.json.map((u: any) => [u.email, u]));
    assert.deepEqual(Object.keys(byEmail).sort(), ["ann@acme.local", "cat@acme.local", "lea@acme.local"]);
    assert.equal(byEmail["lea@acme.local"].controlRole, "admin");
    assert.equal(byEmail["cat@acme.local"].customRole, "reviewer");
    const roles = await call(lea, "GET", "/api/cms/auth/roles?tenant=acme", lib.roles.GET);
    assert.deepEqual(roles.json.map((r: any) => r.id), ["admin", "editor", "author"], "no viewer until Strapi takes roles from webx-control (step 8)");
  });

  it("an administrator adds someone: webx-control first, then Strapi's roster and an engine account with the role's equivalent", async () => {
    const added = await addUser(lea, { firstname: "Kim", lastname: "Lee", email: "Kim@acme.local", roleId: "author" });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal(typeof added.json.tempPassword, "string", "\"both\" keeps the password sign-in: shown once, as before");
    assert.equal((await member("kim@acme.local"))?.role, "author");
    assert.equal((await member("kim@acme.local"))?.name, "Kim Lee");
    assert.ok(acme().adminEmails.includes("kim@acme.local"), "on Strapi's roster");
    const acct = accounts.find((a) => a.email === "kim@acme.local");
    assert.deepEqual(acct?.roles.map((r) => r.name), ["Author"], "an author is Strapi's Author");
  });

  it("an administrator changes a role and a custom role; the custom role must be the workspace's own", async () => {
    assert.equal((await setRole(lea, "kim@acme.local", { role: "editor" })).status, 200);
    assert.equal((await member("kim@acme.local"))?.role, "editor");
    const unknown = await setRole(lea, "kim@acme.local", { role: "editor", customRole: "nope" });
    assert.equal(unknown.status, 400);
    const withRole = await setRole(lea, "kim@acme.local", { role: "editor", customRole: "reviewer" });
    assert.equal(withRole.status, 200, JSON.stringify(withRole.json));
    assert.equal((await member("kim@acme.local"))?.customRole, "reviewer");
    assert.equal(acme().customRoleAssignments["kim@acme.local"], "reviewer", "Strapi's assignment in step");
    assert.equal((await setRole(lea, "kim@acme.local", { role: "viewer" })).status, 400, "no viewer from Studio yet");
  });

  it("an editor, and an admin with a custom role, change nobody (D22); nor does a password session from the engines' own sign-in", async () => {
    await signIn(ann, "acme", "ann@acme.local");
    await signIn(cat, "acme", "cat@acme.local");
    for (const [who, jar] of [["an editor", ann], ["an admin with a custom role", cat]] as const) {
      assert.equal((await addUser(jar, { firstname: "X", lastname: "", email: "x@acme.local", roleId: "author" })).status, 403, who);
      assert.equal((await setRole(jar, "kim@acme.local", { role: "admin" })).status, 403, who);
      assert.equal((await removeUser(jar, "kim@acme.local")).status, 403, who);
    }
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-ann", path: "/" });
    const refused = await addUser(legacy, { firstname: "X", lastname: "", email: "x@acme.local", roleId: "author" });
    assert.equal(refused.status, 403);
    assert.match(refused.json.error, /organisation's account/);
    assert.equal(await member("x@acme.local"), null, "nobody was added");
    assert.ok(!accounts.some((a) => a.email === "x@acme.local"));
  });

  it("the Users and provider screens are offered Add, Remove and a role's change only to who webx-control lets, and the provider to nobody", async () => {
    for (const [jar, who] of [[lea, "lea"], [ann, "ann"], [cat, "cat"]] as const) if (!jar.get("webx_cs")) await signIn(jar, "acme", `${who}@acme.local`);
    const access = (jar: Jar) => call(jar, "GET", "/api/cms/auth/access?tenant=acme", lib.access.GET);
    assert.deepEqual((await access(lea)).json, { people: true, roles: true }, "an administrator");
    assert.deepEqual((await access(ann)).json, { people: false, roles: false }, "an editor");
    assert.deepEqual((await access(cat)).json, { people: false, roles: false }, "an admin with a custom role");
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-ann", path: "/" });
    // ann is an Editor in the engine too, an administrator by its own sign-in's rule: refused here for how she signed in, which the answer says
    assert.deepEqual((await access(legacy)).json, { people: false, roles: false, why: "sign-in" }, "a password session from the engines' own sign-in");
    // and what the Roles screen is told is what making a role does: webx-control's manager only
    const makeRole = (jar: Jar) => call(jar, "POST", "/x", () => lib.helpers.handle(() => lib.gov.saveCustomRole("acme", { name: "Writers", permissions: {} })));
    assert.equal((await makeRole(ann)).status, 403, "an editor");
    assert.equal((await makeRole(cat)).status, 403, "an admin with a custom role");
    assert.equal((await makeRole(legacy)).status, 403, "a password session from the engines' own sign-in");
    // it says what the actions then do: the three the screen would have drawn a button for
    assert.equal((await addUser(ann, { firstname: "X", lastname: "", email: "x@acme.local", roleId: "author" })).status, 403);
    assert.equal((await setRole(ann, "kim@acme.local", { role: "admin" })).status, 403);
    assert.equal((await removeUser(ann, "kim@acme.local")).status, 403);
    // the provider is an operator's, in webx-control: no Save for anybody here
    for (const jar of [lea, ann]) assert.equal((await call(jar, "GET", "/api/cms/sso?tenant=acme", lib.sso.GET)).json.mayChange, false);
    assert.equal((await access(new Jar())).status, 401);
  });

  it("where webx-control keeps the people, its manager changes roles whatever the engine says of them: the engine's roles are not asked", async () => {
    // zoe is an administrator in webx-control and has no engine account, so the engine's roles say nothing of her (a guard on them would refuse her)
    idp.addUser({ email: "zoe@acme.local" });
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/zoe@acme.local", { memberships: [{ tenantKey: "acme", role: "admin", customRole: null }] })).status));
    try {
      const zoe = new Jar();
      await signIn(zoe, "acme", "zoe@acme.local");
      const save = (input: object) => call(zoe, "POST", "/x", () => lib.helpers.handle(() => lib.gov.saveCustomRole("acme", input as any)));
      const made = await save({ name: "Writers", permissions: {} });
      assert.equal(made.status, 200, JSON.stringify(made.json));
      const changed = await save({ roleKey: "writers", name: "Writers two", permissions: {} });
      assert.equal(changed.status, 200, JSON.stringify(changed.json));
      const gone = await call(zoe, "DELETE", "/x", () => lib.helpers.handle(() => lib.gov.deleteCustomRole("acme", "writers")));
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
    } finally {
      await admin("PUT", "/admin/users/zoe@acme.local", { memberships: [] });
    }
  });

  it("the seat limit counts webx-control's members", async () => {
    acme().plan = "free";
    lib.gov.invalidateTenantCache();
    const full = await addUser(lea, { firstname: "Y", lastname: "", email: "y@acme.local", roleId: "author" });
    assert.equal(full.status, 403);
    assert.match(full.json.error, /seat/);
    assert.equal(await member("y@acme.local"), null);
    acme().plan = "pro";
    lib.gov.invalidateTenantCache();
  });

  it("the last administrator stays, in webx-control's words", async () => {
    const r = await setRole(lea, "lea@acme.local", { role: "editor" });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /without an administrator/);
  });

  it("removing someone: out of webx-control, off Strapi's roster and assignments, and their engine account goes once no workspace lists them", async () => {
    const r = await removeUser(lea, "kim@acme.local");
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accountDeleted, true);
    assert.equal(await member("kim@acme.local"), null);
    assert.ok(!acme().adminEmails.includes("kim@acme.local"));
    assert.equal(acme().customRoleAssignments["kim@acme.local"], undefined);
    assert.ok(!accounts.some((a) => a.email === "kim@acme.local"));
    assert.equal((await removeUser(lea, "kim@acme.local")).status, 404, "not a member any more");
  });

  it("in a legacy workspace an e-mail on no roster cannot carry another account's id to its deletion (found in step 7)", async () => {
    // nan's password session in globex (legacy: Strapi keeps its people); root is on no roster
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-nan", path: "/" });
    const before = strapiWrites.length;
    const r = await call(legacy, "DELETE", "/api/cms/auth/users/1?tenant=globex&email=nobody%40else.local", (req) => lib.user.DELETE(req, { params: Promise.resolve({ id: "1" }) }));
    assert.equal(r.status, 404);
    assert.ok(accounts.some((a) => a.id === 1), "the Super Admin's account is there");
    assert.ok(!strapiWrites.slice(before).some((w) => w.method === "DELETE"), "nothing was deleted");
  });

  it("the generic content route cannot rewrite a workspace's roster, assignments, SSO or agent policy (found in step 7); a form saved back unchanged passes", async () => {
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-nan", path: "/" });
    const update = (data: unknown) => call(legacy, "PUT", "/x", () => lib.helpers.handle(() => lib.gov.governed.update("api::tenant.tenant", "t-globex", data)));
    for (const data of [
      { adminEmails: ["nan@globex.local", "friend@else.local"] },
      { customRoleAssignments: {} },
      { sso: { enabled: true, issuerUrl: "https://evil.example" } },
      { features: { agent: { level: "draft_submit" } } },
    ]) {
      const r = await update(data);
      assert.equal(r.status, 403, JSON.stringify(data));
    }
    const globex = tenants.find((t) => t.key === "globex");
    assert.deepEqual(globex.adminEmails, ["nan@globex.local"]);
    const same = await update({ name: "GLOBEX Office", adminEmails: ["NAN@globex.local"] });
    assert.equal(same.status, 200, JSON.stringify(same.json));
    assert.equal(globex.name, "GLOBEX Office");
  });

  it("the SSO screen shows webx-control's provider and the workspace's own callback address, never the secret; the provider is an operator's", async () => {
    const r = await call(lea, "GET", "/api/cms/sso?tenant=acme", lib.sso.GET);
    assert.equal(r.json.managedBy, "control");
    assert.equal(r.json.callbackPath, "/api/auth/sso/callback/acme");
    assert.equal(r.json.issuerUrl, idp.issuer);
    assert.equal(r.json.hasSecret, true);
    assert.ok(!("clientSecret" in r.json));
    // C4 step 7 review: an administrator who picks the provider and adds an existing account can act as that person
    for (const body of [{ enabled: true, issuerUrl: "https://evil.example/realms/x" }, { enabled: true, acceptIdpMfa: true }, { enabled: true, allowJit: true, jitRole: "editor" }, { enabled: false }]) {
      assert.equal((await call(lea, "PUT", "/api/cms/sso?tenant=acme", lib.sso.PUT, body)).status, 409, JSON.stringify(body));
    }
    const s = (await admin("GET", "/admin/tenants/acme/identity")).json.data;
    assert.deepEqual([s.issuer, s.acceptIdpMfa, s.allowJit], [idp.issuer, false, false]);
  });

  it("an engine account on no roster is nobody's, and a session the engine turns down reads nothing (found in the step 7 review)", async () => {
    const ops = new Jar();
    ops.kept.set("webx_session", { value: "legacy-ops", path: "/" });
    // before: taken for an operator, it was offered the engine's Super Admin role for any workspace
    const roles = await call(ops, "GET", "/api/cms/auth/roles?tenant=initech", lib.roles.GET);
    assert.equal(roles.status, 403, JSON.stringify(roles.json));
    const bad = new Jar();
    bad.kept.set("webx_session", { value: "not-a-token", path: "/" });
    const read = (jar: Jar) => call(jar, "GET", "/x", () => lib.helpers.handle(() => lib.gov.governed.list("api::tenant.tenant")));
    assert.equal((await read(bad)).status, 401, "every workspace's tenant row was read as nobody");
    assert.equal((await read(ops)).status, 403);
  });

  it("a workspace's row is created and removed by an operator: deleting your own put you on no roster (found in the step 7 review)", async () => {
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-nan", path: "/" });
    const del = await call(legacy, "DELETE", "/x", () => lib.helpers.handle(() => lib.gov.governed.remove("api::tenant.tenant", "t-globex")));
    assert.equal(del.status, 403, JSON.stringify(del.json));
    const made = await call(legacy, "POST", "/x", () => lib.helpers.handle(() => lib.gov.governed.create("api::tenant.tenant", { key: "mine", name: "Mine", adminEmails: ["nan@globex.local"] })));
    assert.equal(made.status, 403, JSON.stringify(made.json));
    assert.ok(tenants.some((t) => t.key === "globex"));
  });

  it("someone who already belongs elsewhere is an operator's to add, in Strapi as in webx-control (found in the step 7 review)", async () => {
    await admin("PUT", "/admin/users/zed@else.local", { memberships: [{ tenantKey: "initech", role: "editor" }] });
    for (const email of ["bob@initech.local", "scheduler@webx.local", "root@webx.local", "ops@webx.local", "zed@else.local"]) {
      const r = await addUser(lea, { firstname: "X", lastname: "", email, roleId: "author" });
      assert.equal(r.status, 409, `${email}: ${JSON.stringify(r.json)}`);
      assert.equal((await member(email))?.role ?? null, null, `${email} is not a member`);
      assert.ok(!acme().adminEmails.includes(email), `${email} is not on acme's roster`);
    }
  });

  it("an operator's or the scheduler's address is an operator's to add in a workspace on any engine: a Rust one has no accounts of its own and still asks (fourth independent read, 18 Dec 2026)", async () => {
    // the roster is Strapi's whichever engine the workspace is on, and so are these accounts: listing the address would narrow them to acme
    const was = acme().engine;
    acme().engine = "rust";
    lib.gov.invalidateTenantCache();
    try {
      const before = JSON.stringify({ accounts, roster: acme().adminEmails, assignments: acme().customRoleAssignments });
      for (const email of ["root@webx.local", "scheduler@webx.local", "ops@webx.local"]) { // the third is an Editor on no roster
        const r = await addUser(lea, { firstname: "X", lastname: "", email, roleId: "author" });
        assert.equal(r.status, 409, `${email}: ${JSON.stringify(r.json)}`);
        assert.equal((await member(email))?.role ?? null, null, `${email} is not a member`);
      }
      assert.equal(JSON.stringify({ accounts, roster: acme().adminEmails, assignments: acme().customRoleAssignments }), before, "nobody was listed and nothing was made");
    } finally {
      acme().engine = was;
      lib.gov.invalidateTenantCache();
    }
  });

  it("a member webx-control made on the spot whose address is an operator's is not listed on the roster by a role change either", async () => {
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/root@webx.local", { memberships: [{ tenantKey: "acme", role: "author", customRole: null }] })).status));
    try {
      const state = () => JSON.stringify({ accounts, roster: acme().adminEmails, assignments: acme().customRoleAssignments });
      const before = state();
      const r = await setRole(lea, "root@webx.local", { role: "editor" });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/);
      assert.equal((await member("root@webx.local"))?.role, "author", "webx-control was not written either");
      assert.equal(state(), before, "the operator is on no roster still");
    } finally {
      await admin("PUT", "/admin/users/root@webx.local", { memberships: [] });
    }
  });

  it("nor by an Add of that member again: the address of an operator's account is asked about for a person webx-control has already too (fifth round, 18 Dec 2026, N3)", async () => {
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/root@webx.local", { memberships: [{ tenantKey: "acme", role: "author", customRole: null }] })).status));
    try {
      const state = () => JSON.stringify({ accounts, roster: acme().adminEmails, assignments: acme().customRoleAssignments });
      const before = state();
      const r = await addUser(lea, { firstname: "Ro", lastname: "Ot", email: "root@webx.local", roleId: "editor" });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.match(String(r.json?.error), /already has an account that is not only this workspace's: an operator adds them/);
      assert.equal((await member("root@webx.local"))?.role, "author", "webx-control was not written either");
      assert.equal(state(), before, "the operator is on no roster still, and no account was touched");
    } finally {
      await admin("PUT", "/admin/users/root@webx.local", { memberships: [] });
    }
  });

  it("an Add whose roster cannot be read when Strapi is brought in step writes nothing from the copy it had; trying again keeps who was listed meanwhile (fifth round, N4)", async () => {
    const address = "nina@acme.local";
    // between webx-control's write and the roster's read, someone else lists a person on acme's roster, and the list cannot be read any more
    atLookup = { email: address, nth: 2, seen: 0, then: () => { acme().adminEmails.push("late@acme.local"); } };
    const failed = await addUser(lea, { firstname: "Nina", lastname: "N", email: address, roleId: "author" });
    atLookup = null; failTenantReads = 0;
    try {
      assert.equal(failed.status, 502, JSON.stringify(failed.json));
      assert.match(String(failed.json?.error), /Added in webx-control, but Strapi could not be brought in step/);
      assert.ok(acme().adminEmails.includes("late@acme.local"), "who was listed meanwhile is still listed: nothing was written from the old copy");
      assert.ok(!acme().adminEmails.includes(address), "and the person is not listed yet");
      assert.equal((await member(address))?.role, "author", "webx-control has them, which is what the retry finishes");
      const again = await addUser(lea, { firstname: "Nina", lastname: "N", email: address, roleId: "author" });
      assert.equal(again.status, 200, JSON.stringify(again.json));
      assert.ok(acme().adminEmails.includes(address) && acme().adminEmails.includes("late@acme.local"), "the retry lists them and keeps the other");
    } finally {
      await removeUser(lea, address);
      acme().adminEmails.splice(acme().adminEmails.indexOf("late@acme.local"), 1);
      lib.gov.invalidateTenantCache();
    }
  });

  it("a removal whose roster cannot be read when Strapi is brought in step writes nothing from the copy it had either, and trying again finishes it (fifth round, N4)", async () => {
    const address = "otto@acme.local";
    assert.equal((await addUser(lea, { firstname: "Otto", lastname: "O", email: address, roleId: "author" })).status, 200);
    try {
      acme().adminEmails.push("late@acme.local"); // listed by someone else since this process last read the list
      failTenantReads = 999;
      const failed = await removeUser(lea, address);
      failTenantReads = 0;
      assert.equal(failed.status, 503, JSON.stringify(failed.json));
      assert.ok(acme().adminEmails.includes("late@acme.local"), "who was listed meanwhile is still listed");
      assert.ok(acme().adminEmails.includes(address), "Strapi still lists the person: nothing was written");
      assert.equal(await member(address), null, "webx-control has let them go");
      const again = await removeUser(lea, address);
      assert.equal(again.status, 200, JSON.stringify(again.json));
      assert.ok(!acme().adminEmails.includes(address) && acme().adminEmails.includes("late@acme.local"));
    } finally {
      failTenantReads = 0;
      const at = acme().adminEmails.indexOf("late@acme.local");
      if (at >= 0) acme().adminEmails.splice(at, 1);
      lib.gov.invalidateTenantCache();
    }
  });

  it("an address another workspace lists is theirs, with an engine account or without one (a viewer has none): webx-control's Add asks that too", async () => {
    const initech = tenants.find((t) => t.key === "initech");
    initech.adminEmails.push("viewer@initech.local");
    lib.gov.invalidateTenantCache();
    assert.ok(!accounts.some((a) => a.email === "viewer@initech.local"), "no engine account");
    const r = await addUser(lea, { firstname: "Vi", lastname: "Ewer", email: "viewer@initech.local", roleId: "author" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/);
    assert.equal((await member("viewer@initech.local"))?.role ?? null, null, "not a member here");
    assert.ok(!acme().adminEmails.includes("viewer@initech.local"), "not on acme's roster");
    assert.ok(!accounts.some((a) => a.email === "viewer@initech.local"), "and no account was made");
    initech.adminEmails.splice(initech.adminEmails.indexOf("viewer@initech.local"), 1);
    lib.gov.invalidateTenantCache();
  });

  it("an address this workspace's roster lists already is its own to add to webx-control, though another workspace lists it too", async () => {
    const initech = tenants.find((t) => t.key === "initech");
    acme().adminEmails.push("dual@acme.local");
    initech.adminEmails.push("dual@acme.local");
    lib.gov.invalidateTenantCache();
    try {
      const added = await addUser(lea, { firstname: "Du", lastname: "Al", email: "dual@acme.local", roleId: "author" });
      assert.equal(added.status, 200, JSON.stringify(added.json));
      assert.equal((await member("dual@acme.local"))?.role, "author");
    } finally {
      await removeUser(lea, "dual@acme.local");
      initech.adminEmails.splice(initech.adminEmails.indexOf("dual@acme.local"), 1);
      const at = accounts.findIndex((a) => a.email === "dual@acme.local");
      if (at >= 0) accounts.splice(at, 1);
      lib.gov.invalidateTenantCache();
    }
  });

  it("a person webx-control made on the spot is on no roster: bringing them into Strapi asks what Add asks, in a role change, a custom role and an Add again", async () => {
    // webx-control makes members on the spot at a sign-in (allow_jit) and tells Strapi nothing; here its operator API does it
    const initech = tenants.find((t) => t.key === "initech");
    initech.adminEmails.push("viewer@initech.local"); // another workspace lists them, and the engine has no account for them (a viewer)
    lib.gov.invalidateTenantCache();
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/viewer@initech.local", { memberships: [{ tenantKey: "acme", role: "author", customRole: null }] })).status));
    try {
      const state = () => JSON.stringify({ accounts, roster: acme().adminEmails, assignments: acme().customRoleAssignments });
      const before = state();
      const refused = (r: { status: number; json: any }, what: string) => {
        assert.equal(r.status, 409, `${what}: ${JSON.stringify(r.json)}`);
        assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/, what);
      };
      refused(await setRole(lea, "viewer@initech.local", { role: "editor" }), "a role change");
      refused(await setRole(lea, "viewer@initech.local", { role: "author", customRole: "reviewer" }), "a custom role through the role change");
      refused(await addUser(lea, { firstname: "Vi", lastname: "", email: "viewer@initech.local", roleId: "editor" }), "an Add of a member webx-control has already");
      refused(await call(lea, "POST", "/x", () => lib.helpers.handle(() => lib.gov.assignCustomRole("acme", "viewer@initech.local", "reviewer"))), "assigning a custom role");
      assert.equal((await member("viewer@initech.local"))?.role, "author", "webx-control was not written either");
      assert.equal(state(), before, "no account was made and nobody was listed");
    } finally {
      await admin("PUT", "/admin/users/viewer@initech.local", { memberships: [] });
      initech.adminEmails.splice(initech.adminEmails.indexOf("viewer@initech.local"), 1);
      lib.gov.invalidateTenantCache();
    }
  });

  it("a role change is for a member: it never adds anyone, past the seat limit or otherwise (found in the step 7 review)", async () => {
    const r = await setRole(lea, "nobody@acme.local", { role: "editor" });
    assert.equal(r.status, 404);
    assert.equal(await member("nobody@acme.local"), null);
  });

  it("a removal whose Strapi half failed is finished by trying again (found in the step 7 review)", async () => {
    assert.equal((await addUser(lea, { firstname: "Rex", lastname: "", email: "rex@acme.local", roleId: "author" })).status, 200);
    failTenantWrites = 1;
    const first = await removeUser(lea, "rex@acme.local");
    assert.ok(first.status >= 500, `the Strapi half fails: ${first.status}`);
    assert.equal(await member("rex@acme.local"), null, "webx-control has let them go");
    assert.ok(acme().adminEmails.includes("rex@acme.local"), "Strapi still lists them");
    const again = await removeUser(lea, "rex@acme.local");
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.ok(!acme().adminEmails.includes("rex@acme.local"));
    assert.ok(!accounts.some((a) => a.email === "rex@acme.local"));
    assert.equal((await removeUser(lea, "rex@acme.local")).status, 404, "and now there is nothing left to take out");
  });

  it("a password session never manages a workspace whose people webx-control keeps, the assistant's policy included (found in the step 7 review)", async () => {
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-ann", path: "/" });
    const me = await call(legacy, "GET", "/x", () => lib.helpers.handle(() => lib.gov.governed.auth.me()));
    assert.equal(me.json.manages, false);
    const policy = await call(legacy, "PUT", "/x", () => lib.helpers.handle(() => lib.gov.saveAgentPolicy("acme", { level: "draft_submit" })));
    assert.equal(policy.status, 403, JSON.stringify(policy.json));
    assert.equal(acme().features.agent.level, "read");
  });

  it("what the workspace pays for, how its agent is set and whose jobs a person sees are an administrator's by webx-control's word, as adding people is (15 Dec 2026): an editor and an admin with a custom role have their own jobs and change nothing", async () => {
    for (const [jar, who] of [[lea, "lea"], [ann, "ann"], [cat, "cat"]] as const) if (!jar.get("webx_cs")) await signIn(jar, "acme", `${who}@acme.local`);
    const legacy = new Jar();
    legacy.kept.set("webx_session", { value: "legacy-ann", path: "/" });
    acme().stripeCustomerId = "cus_acme";
    acme().stripeSubscriptionId = "sub_acme";
    lib.gov.invalidateTenantCache();
    stripeCalls.length = 0;
    const job = (documentId: string, ownerEmail: string, tenantKey = "acme") => ({ documentId, tenantKey, ownerEmail, runState: "running", title: documentId, createdAt: "2026-12-15T10:00:00.000Z", events: [] });
    agentJobs.push(job("job-lea", "lea@acme.local"), job("job-ann", "ann@acme.local"), job("job-cat", "cat@acme.local"), job("job-bob", "bob@initech.local", "initech"));
    try {
      const people = async (jar: Jar) => (await call(jar, "GET", "/api/cms/auth/access?tenant=acme", lib.access.GET)).json.people;
      const policy = (jar: Jar) => call(jar, "GET", "/api/agent/policy?tenant=acme", lib.agentPolicy.GET);
      const save = (jar: Jar, level: string) => call(jar, "PUT", "/api/agent/policy?tenant=acme", lib.agentPolicy.PUT, { level });
      const plan = (jar: Jar) => call(jar, "GET", "/api/billing/subscription", lib.billingSubscription.GET);
      const cancel = (jar: Jar) => call(jar, "POST", "/api/billing/cancel", lib.billingCancel.POST, {});
      const invoices = (jar: Jar) => call(jar, "GET", "/api/billing/invoices", lib.billingInvoices.GET);
      const listed = async (jar: Jar) => (await call(jar, "GET", "/api/agent/jobs", () => lib.agentJobs.GET())).json.map((j: any) => j.documentId).sort();

      // who may is webx-control's word, and one word for each: adding people, the plan, the agent's settings and everyone's jobs agree
      for (const [jar, who, may] of [[lea, "lea", true], [ann, "ann", false], [cat, "cat", false], [legacy, "a password session", false]] as const) {
        assert.equal(await people(jar), may, `${who}: adding people`);
        const settings = await policy(jar);
        assert.equal(settings.status, 200, `${who}: every member reads the settings`);
        assert.equal(settings.json.mayChange, may, `${who}: the agent's settings`);
        assert.equal((await plan(jar)).json.mayChange, may, `${who}: the plan`);
        assert.equal((await call(jar, "GET", "/api/agent/status", () => lib.agentStatus.GET())).json.admin, may, `${who}: the panel`);
      }
      assert.equal((await plan(legacy)).json.why, "sign-in", "a password session is told it is the way they signed in");
      assert.equal((await policy(legacy)).json.why, "sign-in");
      assert.equal((await plan(ann)).json.why, undefined, "and an editor that it is the role");

      // the agent's settings
      for (const [jar, who] of [[ann, "an editor"], [cat, "an admin with a custom role"], [legacy, "a password session"]] as const) {
        const refused = await save(jar, "draft_submit");
        assert.equal(refused.status, 403, who);
        assert.match(refused.json.error, /change the agent's settings/, who);
      }
      assert.equal(acme().features.agent.level, "read", "nothing was written");
      assert.equal((await save(lea, "draft_submit")).status, 200);
      assert.equal(acme().features.agent.level, "draft_submit");
      assert.equal((await save(lea, "read")).status, 200);
      lib.gov.invalidateTenantCache();

      // the plan: the renewal date is every member's, the changes and the invoices are not
      assert.equal((await plan(ann)).json.subscription.currentPeriodEnd, "2030-01-01T00:00:00.000Z");
      stripeCalls.length = 0;
      for (const [jar, who] of [[ann, "an editor"], [cat, "an admin with a custom role"], [legacy, "a password session"]] as const) {
        assert.equal((await cancel(jar)).status, 403, who);
        assert.equal((await invoices(jar)).status, 403, who);
      }
      assert.deepEqual(stripeCalls.filter((c) => c.fn !== "subscriptions.retrieve"), [], "nothing reached Stripe");
      assert.deepEqual((await cancel(lea)).json, { ok: true, cancelAtPeriodEnd: true });
      assert.equal(stripeCalls.find((c) => c.fn === "subscriptions.update")?.args[0], "sub_acme");
      assert.equal((await invoices(lea)).status, 200);

      // whose jobs: webx-control's administrator sees the workspace's, every other session its own, a password session too (it is nobody's administrator)
      assert.deepEqual(await listed(lea), ["job-ann", "job-cat", "job-lea"]);
      assert.deepEqual(await listed(ann), ["job-ann"]);
      assert.deepEqual(await listed(cat), ["job-cat"]);
      assert.deepEqual(await listed(legacy), ["job-ann"], "a password session of ann's is hers: it sees her jobs and nobody's");
    } finally {
      agentJobs.length = 0;
      delete acme().stripeCustomerId;
      delete acme().stripeSubscriptionId;
      acme().features = { agent: { level: "read" } };
      lib.gov.invalidateTenantCache();
    }
  });

  it("the password way in stays closed to whoever's second factor webx-control keeps, or who is past the deadline without one (found in the step 7 review)", async () => {
    const login = (email: string) => call(new Jar(), "POST", "/api/auth/login", lib.login2.POST, { email, password: "their-password" });
    assert.equal((await login("lea@acme.local")).status, 200, "no factor, no requirement: the password way stays, as \"both\" means");
    // lea sets up a factor through her webx-control session
    const started = await call(lea, "POST", "/api/cms/mfa/start", lib.mfaStart.POST, {});
    const confirmed = await call(lea, "POST", "/api/cms/mfa/confirm", lib.mfaConfirm.POST, { code: lib.totp(started.json.secret) });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const refused = await login("lea@acme.local");
    assert.equal(refused.status, 403);
    assert.equal(refused.json.reason, "second_factor_elsewhere");
    assert.equal((await call(lea, "POST", "/api/cms/mfa/disable", lib.mfaDisable.POST, { code: confirmed.json.recoveryCodes[0] })).status, 200);
    // past the workspace's deadline without a factor
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", { mode: "both", issuer: idp.issuer, clientId: idp.clientId, mfaRequired: true, mfaRequiredAt: "2026-01-01T00:00:00.000Z" })).status, 200);
    const overdue = await login("lea@acme.local");
    assert.equal(overdue.status, 403);
    assert.equal(overdue.json.reason, "mfa_required");
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", { mode: "both", issuer: idp.issuer, clientId: idp.clientId })).status, 200);
    assert.equal((await login("lea@acme.local")).status, 200);
  });

  it("the MFA requirement is webx-control's, with Strapi's in step from the same moment", async () => {
    const on = await call(lea, "PUT", "/api/cms/security", lib.security.PUT, { mfaRequired: true });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    const settings = (await admin("GET", "/admin/tenants/acme/identity")).json.data;
    assert.equal(settings.mfaRequired, true);
    assert.equal(acme().features.security.mfaRequiredAt, settings.mfaRequiredAt, "the same deadline both ways");
    assert.equal(acme().features.agent.level, "read", "the rest of features is kept");
    const seen = await call(lea, "GET", "/api/cms/security", lib.security.GET);
    assert.equal(seen.json.managedBy, "control");
    assert.equal(seen.json.isAdmin, true);
    assert.equal((await call(ann, "GET", "/api/cms/security", lib.security.GET)).json.isAdmin, false);
    assert.equal((await call(ann, "PUT", "/api/cms/security", lib.security.PUT, { mfaRequired: false })).status, 403);
    assert.equal((await call(lea, "PUT", "/api/cms/security", lib.security.PUT, { mfaRequired: false })).status, 200);
    assert.equal(acme().features.security.mfaRequired, false);
  });

  it("a person the workspace requires a second factor of sets one up in webx-control through Studio, and their session becomes whole", async () => {
    const backdated = { mode: "both", issuer: idp.issuer, clientId: idp.clientId, mfaRequired: true, mfaRequiredAt: "2026-01-01T00:00:00.000Z" };
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", backdated)).status, 200);
    const j = await signIn(new Jar(), "acme", "ann@acme.local");
    const before = await lib.id.sessionFromToken(j.get("webx_cs")!.value);
    assert.equal(before?.scope, "enroll");
    const st = await call(j, "GET", "/api/cms/security/status", lib.securityStatus.GET);
    assert.equal(st.json.overdue, true, JSON.stringify(st.json));
    // until then the rest of Studio refuses it, what webx-control holds included (the people list here)
    assert.equal((await call(j, "GET", "/api/cms/auth/users?tenant=acme", lib.users.GET)).status, 403);
    const started = await call(j, "POST", "/api/cms/mfa/start", lib.mfaStart.POST, {});
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const wrong = await call(j, "POST", "/api/cms/mfa/confirm", lib.mfaConfirm.POST, { code: "000000" });
    assert.equal(wrong.status, 400);
    const confirmed = await call(j, "POST", "/api/cms/mfa/confirm", lib.mfaConfirm.POST, { code: lib.totp(started.json.secret) });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.ok(confirmed.json.recoveryCodes.length > 0);
    const after = await lib.id.sessionFromToken(j.get("webx_cs")!.value);
    assert.equal(after?.scope, "full", "the cookie holds the new token: the session has seen the second factor");
    assert.equal(after?.mfa, true);
    assert.equal((await call(j, "GET", "/api/cms/auth/users?tenant=acme", lib.users.GET)).status, 200, "and the rest of Studio opens");
    const status = await call(j, "GET", "/api/cms/mfa/status", lib.mfaStatus.GET);
    assert.deepEqual([status.json.enabled, status.json.via], [true, "control"]);
    // switched off with a code, never a password
    assert.equal((await call(j, "POST", "/api/cms/mfa/disable", lib.mfaDisable.POST, { password: "anything" })).status, 400);
    const off = await call(j, "POST", "/api/cms/mfa/disable", lib.mfaDisable.POST, { code: confirmed.json.recoveryCodes[0] });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal((await admin("GET", "/admin/users/ann@acme.local/mfa")).json.data.enrolled, false);
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", { mode: "both", issuer: idp.issuer, clientId: idp.clientId })).status, 200);
  });

  it("a background job acts as its owner only while webx-control still has them, with a role there that writes for a job that writes", async () => {
    acme().features = { agent: { level: "draft", background: true } };
    lib.gov.invalidateTenantCache();
    const job: any = {
      documentId: "job-1", tenantKey: "acme", ownerEmail: "ann@acme.local", ownerUserId: "42", engine: "strapi", title: "t", goal: "g",
      requiredLevel: "draft", runState: "running", attempts: 0, checkpointSeq: 0, lang: "en",
      policySnapshot: { level: "draft", tools: null, contentTypes: null, model: "", dialect: "gov-portal", engine: "strapi", tenantKey: "acme" },
    };
    const run = () => lib.gov.runAsJobOwner(job, async (owner: any) => owner.user.customRole);
    const ok = await run();
    assert.deepEqual(ok, { ok: true, value: null }, "an editor's job runs, with webx-control's word on her custom role");
    await admin("PUT", "/admin/users/ann@acme.local", { memberships: [{ tenantKey: "acme", role: "author" }] });
    assert.deepEqual(await run(), { ok: false, reason: "owner_revoked" }, "an author does not write through a job (still on Strapi's roster)");
    assert.ok(acme().adminEmails.includes("ann@acme.local"));
    await admin("PUT", "/admin/users/ann@acme.local", { memberships: [] });
    assert.deepEqual(await run(), { ok: false, reason: "owner_revoked" }, "nor someone webx-control no longer has");
    await admin("PUT", "/admin/users/ann@acme.local", { memberships: [{ tenantKey: "acme", role: "editor" }] });
    assert.equal((await run()).ok, true);
    // R7 (found in the step 7 review): an owner past the workspace's deadline without a second factor waits
    await admin("PUT", "/admin/tenants/acme/identity", { mode: "both", issuer: idp.issuer, clientId: idp.clientId, mfaRequired: true, mfaRequiredAt: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(await run(), { ok: false, reason: "owner_revoked" });
    await admin("PUT", "/admin/tenants/acme/identity", { mode: "both", issuer: idp.issuer, clientId: idp.clientId });
    acme().features = { agent: { level: "read" } };
    lib.gov.invalidateTenantCache();
  });

});
