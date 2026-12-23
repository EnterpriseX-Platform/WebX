// Signing in through webx-control from end to end (C4 step 6), on the real webx-control binary and a mock sign-in provider
// (e2e/support/mock-oidc.mjs), through Studio's own route handlers called in this process: the authorization request with PKCE
// and a nonce, the callback and webx-control's decision, the cookies a browser would keep (and where it sends them), the
// session as a page sees it, a refresh and two tabs refreshing at once, moving to another workspace, a second factor at sign-in,
// refusals, and logging out ending the session in webx-control itself. Only Strapi is faked (the workspace registry).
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
const PORT = 14_600 + Math.floor(Math.random() * 300);
const CONTROL = `http://localhost:${PORT}`;
const ADMIN = "flow-admin", SERVICE = "flow-service", BROKER = "flow-broker";
const STRAPI = "http://strapi.flow.test";
const STUDIO = "http://studio.flow.test";

// ---- Strapi, faked: the workspace registry, the scheduler's sign-in and the engine accounts ---------------------------------
const TENANTS = [
  { key: "acme", name: "ACME", engine: "strapi", adminEmails: ["ann@acme.local"] },
  { key: "initech", name: "INITECH", engine: "strapi", adminEmails: ["bob@initech.local"] },
  { key: "hooli", name: "HOOLI", engine: "wordpress", adminEmails: [] },
];
const realFetch = globalThis.fetch;
async function flowFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(STRAPI)) return realFetch(input, init);
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  if (url === `${STRAPI}/admin/login`) return json({ data: { token: "scheduler-token", user: { email: "scheduler@webx.local" } } });
  if (url.includes("api::tenant.tenant")) return json({ results: TENANTS, pagination: { total: TENANTS.length, pageCount: 1 } });
  if (url.startsWith(`${STRAPI}/admin/users?`)) return json({ data: { results: [{ id: 41, email: "ann@acme.local", isActive: true, roles: [{ name: "Editor" }] }] } });
  return json({ results: [] });
}

// ---- a browser's cookie jar: what it keeps, and which requests it sends each cookie with ---------------------------------
type Kept = { value: string; path: string; sameSite: string; httpOnly: boolean };
class Jar {
  kept = new Map<string, Kept>();
  apply(setCookies: string[]) {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq), value = decodeURIComponent(pair.slice(eq + 1));
      const a = Object.fromEntries(attrs.map((x) => { const i = x.indexOf("="); return i < 0 ? [x.toLowerCase(), "true"] : [x.slice(0, i).toLowerCase(), x.slice(i + 1)]; }));
      if (a["max-age"] === "0" || (a.expires && new Date(a.expires).getTime() < Date.now())) { this.kept.delete(name); continue; }
      this.kept.set(name, { value, path: a.path || "/", sameSite: (a.samesite || "lax").toLowerCase(), httpOnly: "httponly" in a });
    }
  }
  header(url: string): string {
    const path = new URL(url).pathname;
    return [...this.kept].filter(([, c]) => path === c.path || path.startsWith(c.path.endsWith("/") ? c.path : c.path + "/")).map(([n, c]) => `${n}=${c.value}`).join("; ");
  }
  get(name: string) { return this.kept.get(name); }
  clone() { const j = new Jar(); j.kept = new Map(this.kept); return j; }
}

type Lib = {
  id: typeof import("../lib/identity");
  core: typeof import("../lib/identity-core");
  login: typeof import("../app/api/auth/sso/login/route");
  callback: typeof import("../app/api/auth/sso/callback/route");
  callbackFor: typeof import("../app/api/auth/sso/callback/[tenant]/route");
  verify: typeof import("../app/api/auth/mfa/verify-login/route");
  refresh: typeof import("../app/api/auth/refresh/route");
  sw: typeof import("../app/api/auth/switch/route");
  logout: typeof import("../app/api/auth/logout/route");
  NextRequest: typeof import("next/server").NextRequest;
  Mutable: { wrap(c: unknown, on: (s: string[]) => void): unknown };
  work: { run<T>(s: unknown, f: () => T): T };
  unit: { run<T>(s: unknown, f: () => T): T };
};
let lib: Lib;
let control: ChildProcess | null = null;
let idp: { issuer: string; clientId: string; clientSecret: string; setNext(e: string): void; addUser(u: any): void; stop(): Promise<void> };

/** Calls a route handler as Next would for a browser with this jar: its cookies in, the cookies it sets back into the jar. */
async function call(jar: Jar, method: string, path: string, handler: (req: any) => Promise<Response>, body?: unknown) {
  const url = STUDIO + path;
  const headers: Record<string, string> = { cookie: jar.header(url), host: "studio.flow.test", "user-agent": "identity-flow-test", "x-forwarded-for": "198.51.100.9" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new lib.NextRequest(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  // as Next does for a route handler: a writable store that starts with the request's cookies, and reports what was changed
  let changed: string[] = [];
  const mutable = lib.Mutable.wrap(req.cookies, (serialized: string[]) => { changed = serialized; });
  const res: Response = await lib.work.run({ route: path, page: path }, () =>
    lib.unit.run({ type: "request", phase: "action", cookies: req.cookies, userspaceMutableCookies: mutable, mutableCookies: mutable, headers: req.headers }, () => handler(req)));
  const set = [...changed, ...res.headers.getSetCookie()];
  jar.apply(set);
  return { res, set, location: res.headers.get("location") };
}

/** `fn`, with the broker this process keeps made as another copy of identity-core.ts would have made it. Next compiles the routes
 * apart and each can load its own copy of that file, while the one broker is kept per process (lib/identity.ts, on globalThis): a route
 * that did not make it gets errors of a class its own `instanceof` does not know. Here its errors are of a class of their own, named
 * like it and carrying the same status and reason; `fail` makes a call raise such an error with that status, as an unreachable
 * webx-control would. */
async function asAnotherCopy<T>(fn: () => Promise<T>, fail: Record<string, number> = {}): Promise<T> {
  class BrokerErrorOfAnotherCopy extends Error {
    constructor(public status: number, public reason: string, message: string) { super(message); this.name = "BrokerError"; }
  }
  const wiring = lib.id.identity()!;
  const real = wiring.broker;
  const methods = real as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  wiring.broker = Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, async (...args: unknown[]) => {
    if (fail[name]) throw new BrokerErrorOfAnotherCopy(fail[name], `http_${fail[name]}`, `${name} failed, as the test says`);
    try { return await method(...args); }
    catch (e) { throw e instanceof lib.core.BrokerError ? new BrokerErrorOfAnotherCopy(e.status, e.reason, e.message) : e; }
  }])) as unknown as typeof real;
  try { return await fn(); } finally { wiring.broker = real; }
}

/** What a browser does at the provider: follow /authorize to the redirect back to Studio. */
async function atProvider(authorizeUrl: string): Promise<string> {
  const r = await realFetch(authorizeUrl, { redirect: "manual" });
  assert.equal(r.status, 302, "the provider sends the browser back");
  return r.headers.get("location")!;
}

async function admin(method: string, path: string, body?: unknown) {
  const r = await realFetch(CONTROL + path, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}

/** A whole sign-in: the start, the provider, the callback. Returns the callback's answer. */
/** The route handler for a callback address: the old SSO's shared one, or a workspace's own (/api/auth/sso/callback/<key>). */
function callbackHandler(pathname: string): (req: any) => Promise<Response> {
  const prefix = "/api/auth/sso/callback/";
  const own = pathname.startsWith(prefix) && pathname.length > prefix.length ? [pathname, pathname.slice(prefix.length)] : null;
  if (own) return (req) => lib.callbackFor.GET(req, { params: Promise.resolve({ tenant: decodeURIComponent(own[1]) }) });
  return (req) => lib.callback.GET(req);
}

async function signIn(jar: Jar, tenant: string, who: string, next = "/content") {
  idp.setNext(who);
  const start = await call(jar, "GET", `/api/auth/sso/login?tenant=${tenant}&next=${encodeURIComponent(next)}`, lib.login.GET);
  assert.ok(start.location?.startsWith(idp.issuer + "/authorize"), `sent to the provider, not ${start.location}`);
  const back = await atProvider(start.location!);
  const u = new URL(back);
  return call(jar, "GET", u.pathname + u.search, callbackHandler(u.pathname));
}

describe("signing in through webx-control, end to end", { skip: HAVE_BIN ? false : `no webx-control build at ${BIN}` }, () => {
  before(async () => {
    const { startMockOidc } = await import("../../e2e/support/mock-oidc.mjs");
    idp = await startMockOidc({ users: [{ email: "ann@acme.local" }, { email: "carl@acme.local" }, { email: "stranger@else.local" }, { email: "unverified@acme.local", emailVerified: false }] });
    const dir = mkdtempSync(join(tmpdir(), "webx-identity-flow-"));
    control = spawn(BIN, ["--port", String(PORT), "--db", join(dir, "control.db"), "--refresh-grace", "3"], {
      env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, WEBX_CONTROL_AUTH_TOKEN: BROKER,
        WEBX_CONTROL_SIGNING_KEY: randomBytes(32).toString("base64"), WEBX_CONTROL_SECRET_KEY: randomBytes(32).toString("base64") },
      stdio: ["ignore", "ignore", "inherit"],
    });
    for (let n = 0; ; n++) {
      try { if ((await realFetch(`${CONTROL}/_health`)).ok) break; } catch {}
      if (n > 150) throw new Error("webx-control did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    // two workspaces on the same provider, signing in through webx-control; a person who belongs to both
    const ws = { mode: "both", issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret };
    assert.equal((await admin("PUT", "/admin/tenants/acme/identity", ws)).status, 201);
    assert.equal((await admin("PUT", "/admin/tenants/initech/identity", ws)).status, 201);
    assert.equal((await admin("PUT", "/admin/tenants/hooli/identity", ws)).status, 201);
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/ann@acme.local", { name: "Ann", memberships: [{ tenantKey: "acme", role: "editor" }, { tenantKey: "initech", role: "viewer" }, { tenantKey: "hooli", role: "editor" }] })).status));
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/unverified@acme.local", { memberships: [{ tenantKey: "acme", role: "editor" }] })).status));
    // a person of acme alone, for what is refused to someone who belongs to one workspace and no second factor
    assert.ok([200, 201].includes((await admin("PUT", "/admin/users/carl@acme.local", { name: "Carl", memberships: [{ tenantKey: "acme", role: "editor" }] })).status));

    Object.assign(process.env, {
      STRAPI_URL: STRAPI, STRAPI_SCHEDULER_EMAIL: "scheduler@webx.local", STRAPI_SCHEDULER_PASSWORD: "scheduler-password", STRAPI_INTERNAL_SECRET: "internal",
      WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_AUTH_TOKEN: BROKER, WEBX_TRUSTED_PROXIES: "1",
    });
    delete process.env.WEBX_CONTROL_SERVICE_TOKEN;
    globalThis.fetch = flowFetch as typeof fetch;
    const work = await import("next/dist/server/app-render/work-async-storage.external");
    const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
    lib = {
      id: await import("../lib/identity"),
      core: await import("../lib/identity-core"),
      login: await import("../app/api/auth/sso/login/route"),
      callback: await import("../app/api/auth/sso/callback/route"),
      callbackFor: await import("../app/api/auth/sso/callback/[tenant]/route"),
      verify: await import("../app/api/auth/mfa/verify-login/route"),
      refresh: await import("../app/api/auth/refresh/route"),
      sw: await import("../app/api/auth/switch/route"),
      logout: await import("../app/api/auth/logout/route"),
      NextRequest: (await import("next/server")).NextRequest,
      Mutable: (await import("next/dist/server/web/spec-extension/adapters/request-cookies" as any)).MutableRequestCookiesAdapter,
      work: work.workAsyncStorage as any,
      unit: work && (unit.workUnitAsyncStorage as any),
    };
  });

  after(async () => {
    globalThis.fetch = realFetch;
    control?.kill();
    await idp?.stop();
  });

  const jar = new Jar();
  let firstSid = "";

  it("a member signs in: back where they were going, with an access cookie for every page and a refresh cookie for /api/auth only", async () => {
    const r = await signIn(jar, "acme", "ann@acme.local");
    assert.equal(r.location, `${STUDIO}/content`);
    const cs = jar.get("webx_cs"), cr = jar.get("webx_cr");
    assert.ok(cs && cr, "both cookies");
    assert.deepEqual([cs!.path, cs!.sameSite, cs!.httpOnly], ["/", "lax", true]);
    assert.deepEqual([cr!.path, cr!.sameSite, cr!.httpOnly], ["/api/auth", "strict", true]);
    assert.equal(jar.get("webx_sso_pending"), undefined, "the sign-in in progress is gone");
    assert.ok(!jar.header(`${STUDIO}/dashboard`).includes("webx_cr="), "a page never carries the refresh token");
    assert.ok(jar.header(`${STUDIO}/api/auth/refresh`).includes("webx_cr="));
  });

  it("a page sees the session: the person, the workspace, and the workspaces they may move to", async () => {
    const s = await lib.id.sessionFromToken(jar.get("webx_cs")!.value);
    assert.ok(s);
    assert.equal(s!.email, "ann@acme.local");
    assert.equal(s!.tenantKey, "acme");
    assert.equal(s!.role, "editor");
    assert.deepEqual(s!.workspaces.map((w) => w.key).sort(), ["acme", "hooli", "initech"]);
    firstSid = s!.sid;
    const audit = await realFetch(`${CONTROL}/internal/audit?filter=${encodeURIComponent("action:eq:sign_in")}`, { headers: { authorization: `Bearer ${SERVICE}` } }).then((r) => r.json());
    assert.ok(audit.data.some((row: any) => row.entryId === firstSid && /ip=198\.51\.100\.9/.test(row.targetRef ?? row.detail ?? JSON.stringify(row))), "webx-control wrote the sign-in, with the address");
  });

  it("a refresh rotates the refresh token; two tabs refreshing at once both get a session, which stays good", async () => {
    const before = jar.get("webx_cr")!.value;
    const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
    assert.equal(r.res.status, 200);
    const j = await r.res.json();
    assert.ok(j.ok && typeof j.expiresAt === "number");
    assert.notEqual(jar.get("webx_cr")!.value, before);
    const tabA = jar.clone(), tabB = jar.clone();
    const [a, b] = await Promise.all([call(tabA, "POST", "/api/auth/refresh", lib.refresh.POST), call(tabB, "POST", "/api/auth/refresh", lib.refresh.POST)]);
    assert.equal(a.res.status, 200);
    assert.equal(b.res.status, 200);
    jar.apply(a.set);
    assert.ok(await lib.id.sessionFromToken(jar.get("webx_cs")!.value), "still signed in");
  });

  it("moving to another workspace of the same provider: a new token for it, and the old one stops", async () => {
    const old = jar.get("webx_cs")!.value;
    const r = await call(jar, "POST", "/api/auth/switch", lib.sw.POST, { tenantKey: "initech" });
    assert.equal(r.res.status, 200);
    const s = await lib.id.sessionFromToken(jar.get("webx_cs")!.value);
    assert.equal(s?.tenantKey, "initech");
    assert.equal(s?.role, "viewer");
    assert.equal(await lib.id.sessionFromToken(old), null, "a token from before the move (R12)");
  });

  it("a WordPress workspace is not opened this way, whatever webx-control allows, until WordPress checks the acting token (C4 step 9)", async () => {
    const r = await call(jar, "POST", "/api/auth/switch", lib.sw.POST, { tenantKey: "hooli" });
    assert.equal(r.res.status, 409);
    const fresh = new Jar();
    idp.setNext("ann@acme.local");
    const start = await call(fresh, "GET", "/api/auth/sso/login?tenant=hooli", lib.login.GET);
    assert.match(start.location ?? "", /error=control_engine_not_ready/);
  });

  it("where the operator says WordPress checks the acting token, a WordPress workspace is signed in to and moved to like any other", async () => {
    process.env.WEBX_WORDPRESS_CHECKS_ACTING = "1";
    try {
      const wp = new Jar();
      const r = await signIn(wp, "hooli", "ann@acme.local");
      assert.equal(r.location, `${STUDIO}/content`);
      const s = await lib.id.sessionFromToken(wp.get("webx_cs")!.value);
      assert.equal(s?.tenantKey, "hooli");
      assert.equal(s?.role, "editor");
      const moved = await call(wp, "POST", "/api/auth/switch", lib.sw.POST, { tenantKey: "acme" });
      assert.equal(moved.res.status, 200);
      const back = await call(wp, "POST", "/api/auth/switch", lib.sw.POST, { tenantKey: "hooli" });
      assert.equal(back.res.status, 200);
      assert.equal((await lib.id.sessionFromToken(wp.get("webx_cs")!.value))?.tenantKey, "hooli");
    } finally {
      delete process.env.WEBX_WORDPRESS_CHECKS_ACTING;
    }
  });

  it("refusals come back to the sign-in page with webx-control's reason", async () => {
    const stranger = await signIn(new Jar(), "acme", "stranger@else.local");
    assert.match(stranger.location ?? "", /tenant=acme&error=unknown_user/);
    const unverified = await signIn(new Jar(), "acme", "unverified@acme.local");
    assert.match(unverified.location ?? "", /error=email_not_verified/);
  });

  it("a callback with a state that is not the one sent is refused, and makes no session", async () => {
    const j = new Jar();
    idp.setNext("ann@acme.local");
    const start = await call(j, "GET", "/api/auth/sso/login?tenant=acme", lib.login.GET);
    const back = new URL(await atProvider(start.location!));
    back.searchParams.set("state", "not-the-state");
    const r = await call(j, "GET", back.pathname + back.search, callbackHandler(back.pathname));
    assert.match(r.location ?? "", /error=sso_failed/);
    assert.equal(j.get("webx_cs"), undefined);
  });

  it("the old SSO's callback is refused for a workspace that signs in through webx-control, whatever the browser's note says", async () => {
    // the pending note is the browser's own cookie: one written by hand, without "via", must not take acme the old way
    const j = new Jar();
    j.kept.set("webx_sso_pending", { value: JSON.stringify({ tenantKey: "acme", codeVerifier: "v".repeat(43), state: "s1" }), path: "/", sameSite: "lax", httpOnly: true });
    const r = await call(j, "GET", "/api/auth/sso/callback?code=anything&state=s1", lib.callback.GET);
    assert.match(r.location ?? "", /tenant=acme&error=sso_expired/, "refused before the old SSO is even looked up (that would say sso_disabled)");
    assert.equal(j.get("webx_session"), undefined);
    assert.equal(j.get("webx_cs"), undefined);
  });

  it("logging out ends the session in webx-control: its cookies are gone and its tokens stop everywhere", async () => {
    const token = jar.get("webx_cs")!.value;
    const sid = (await lib.id.sessionFromToken(token))!.sid;
    const r = await call(jar, "POST", "/api/auth/logout", lib.logout.POST);
    assert.equal(r.res.status, 200);
    assert.equal(jar.get("webx_cs"), undefined);
    assert.equal(jar.get("webx_cr"), undefined);
    const st = await realFetch(`${CONTROL}/internal/sessions/${sid}`, { headers: { authorization: `Bearer ${BROKER}` } }).then((x) => x.json());
    assert.equal(st.data.active, false);
    assert.match(st.data.reason, /logout/);
    assert.equal(await lib.id.sessionFromToken(token), null);
  });

  it("a tab still holding a replaced refresh token gets an access token only for a moment; after that it is theft and the session ends", async () => {
    const j = new Jar();
    await signIn(j, "acme", "ann@acme.local");
    const stale = j.clone();
    assert.equal((await call(j, "POST", "/api/auth/refresh", lib.refresh.POST)).res.status, 200);
    await new Promise((r) => setTimeout(r, 2_300)); // past Studio's own sharing of one answer, within webx-control's grace (3 s here)
    const late = await call(stale, "POST", "/api/auth/refresh", lib.refresh.POST);
    assert.equal(late.res.status, 200);
    assert.ok(!late.set.some((c) => c.startsWith("webx_cr=") && !/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)), "no new refresh token for the stale tab");
    await new Promise((r) => setTimeout(r, 2_000));
    const theft = await call(stale, "POST", "/api/auth/refresh", lib.refresh.POST);
    assert.equal(theft.res.status, 401);
    assert.equal(stale.get("webx_cs"), undefined, "its cookies are cleared");
    assert.equal(await lib.id.sessionFromToken(j.get("webx_cs")!.value), null, "and the person's session is over too: someone copied the token");
  });

  // ---- a sign-in's answer, refresh tokens, logging out and the second factor ----

  it("a sign-in's answer is taken only on its own workspace's address: the shared one or another workspace's exchanges nothing", async () => {
    const answerFor = async (tenant: string) => {
      const j = new Jar();
      idp.setNext("ann@acme.local");
      const start = await call(j, "GET", `/api/auth/sso/login?tenant=${tenant}`, lib.login.GET);
      assert.match(new URL(start.location!).searchParams.get("redirect_uri") ?? "", new RegExp(`/api/auth/sso/callback/${tenant}$`), "each workspace has its own callback address");
      return { j, back: new URL(await atProvider(start.location!)) };
    };
    const a = await answerFor("acme");
    const shared = await call(a.j, "GET", "/api/auth/sso/callback" + a.back.search, lib.callback.GET);
    assert.match(shared.location ?? "", /error=sso_expired/);
    assert.equal(a.j.get("webx_cs"), undefined);
    const b = await answerFor("acme");
    const other = await call(b.j, "GET", "/api/auth/sso/callback/initech" + b.back.search, callbackHandler("/api/auth/sso/callback/initech"));
    assert.match(other.location ?? "", /error=sso_expired/);
    assert.equal(b.j.get("webx_cs"), undefined);
  });

  it("a refresh token from someone else's session (planted from a sibling site) is refused, and leaves both sessions as they were", async () => {
    const mine = new Jar(), theirs = new Jar();
    await signIn(mine, "acme", "ann@acme.local");
    await signIn(theirs, "acme", "ann@acme.local");
    const myAccess = mine.get("webx_cs")!.value;
    const theirRefresh = theirs.get("webx_cr")!.value;
    mine.kept.set("webx_cr", { value: theirRefresh, path: "/api/auth", sameSite: "strict", httpOnly: true });
    const r = await call(mine, "POST", "/api/auth/refresh", lib.refresh.POST);
    assert.equal(r.res.status, 401);
    assert.equal(mine.get("webx_cs")!.value, myAccess, "my cookies are not replaced by their session");
    assert.ok(await lib.id.sessionFromToken(myAccess), "my session goes on");
    assert.equal((await call(theirs, "POST", "/api/auth/refresh", lib.refresh.POST)).res.status, 200, "and theirs was not used up");
  });

  it("logging out ends the session even when the access cookie cannot be checked: the refresh token proves which one", async () => {
    const j = new Jar();
    await signIn(j, "acme", "ann@acme.local");
    const sid = (await lib.id.sessionFromToken(j.get("webx_cs")!.value))!.sid;
    j.kept.set("webx_cs", { value: "not.a.token", path: "/", sameSite: "lax", httpOnly: true });
    const r = await call(j, "POST", "/api/auth/logout", lib.logout.POST);
    assert.equal(r.res.status, 200);
    const st = await realFetch(`${CONTROL}/internal/sessions/${sid}`, { headers: { authorization: `Bearer ${BROKER}` } }).then((x) => x.json());
    assert.equal(st.data.active, false);
  });

  it("signing in again in the same browser ends the session it had, not only its cookies", async () => {
    const j = new Jar();
    await signIn(j, "acme", "ann@acme.local");
    const before = (await lib.id.sessionFromToken(j.get("webx_cs")!.value))!.sid;
    await signIn(j, "acme", "ann@acme.local");
    const after = (await lib.id.sessionFromToken(j.get("webx_cs")!.value))!.sid;
    assert.notEqual(after, before);
    const st = await realFetch(`${CONTROL}/internal/sessions/${before}`, { headers: { authorization: `Bearer ${BROKER}` } }).then((x) => x.json());
    assert.equal(st.data.active, false, "a copy of the old cookies opens nothing");
  });

  it("a person with a second factor gives it before any session exists; a wrong code is refused and the right one signs in", async () => {
    // set up an authenticator for ann, through her own session (webx-control's /api/auth/mfa/*)
    const j = new Jar();
    await signIn(j, "acme", "ann@acme.local");
    const access = j.get("webx_cs")!.value;
    const mine = (what: string, body?: unknown) => realFetch(`${CONTROL}/api/auth/mfa/${what}`, { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }).then((r) => r.json());
    const started = await mine("start");
    const { totp } = await import("../lib/totp");
    const confirmed = await mine("confirm", { code: totp(started.data.secret) });
    const recovery: string[] = confirmed.data.recoveryCodes;
    assert.ok(recovery.length > 0, JSON.stringify(confirmed));

    const k = new Jar();
    const waiting = await signIn(k, "acme", "ann@acme.local", "/media");
    assert.equal(waiting.location, `${STUDIO}/login?mfa=control&next=${encodeURIComponent("/media")}`);
    assert.equal(k.get("webx_cs"), undefined, "no session before the code");
    const cp = k.get("webx_cp");
    // Path=/ so that in production it carries the __Host- prefix, which no other site of the same parent domain can set
    assert.ok(cp && cp.path === "/" && cp.sameSite === "strict" && cp.httpOnly, "only the pending sign-in's opaque id waits, Strict and httpOnly");
    const wrong = await call(k, "POST", "/api/auth/mfa/verify-login", lib.verify.POST, { code: "000000" });
    assert.equal(wrong.res.status, 401);
    assert.equal((await wrong.res.json()).error, "Incorrect code");
    // and the same when the broker was made by another copy of the module: still "Incorrect code", not "cannot reach the sign-in service"
    const wrongToo = await asAnotherCopy(() => call(k, "POST", "/api/auth/mfa/verify-login", lib.verify.POST, { code: "000001" }));
    assert.equal(wrongToo.res.status, 401);
    assert.equal((await wrongToo.res.json()).error, "Incorrect code");
    const right = await call(k, "POST", "/api/auth/mfa/verify-login", lib.verify.POST, { code: recovery[0] });
    assert.equal(right.res.status, 200);
    const s = await lib.id.sessionFromToken(k.get("webx_cs")!.value);
    assert.equal(s?.mfa, true, "a multi-factor session");
    assert.equal(k.get("webx_cp"), undefined);
  });

  // ---- a broker made by another copy of the module ----
  // The routes tell webx-control's refusals (a status and a reason) from webx-control not answering with isBrokerError
  // (lib/identity-core.ts), which also takes the errors of a broker that another route's copy of identity-core.ts made: a refusal comes
  // back with its reason and is never taken for "cannot reach the sign-in service" (the wrong second-factor code above is the fifth place).

  it("a sign-in webx-control refuses comes back with its reason, whichever copy of the module made the broker", async () => {
    const stranger = await asAnotherCopy(() => signIn(new Jar(), "acme", "stranger@else.local"));
    assert.match(stranger.location ?? "", /tenant=acme&error=unknown_user/);
    const unverified = await asAnotherCopy(() => signIn(new Jar(), "acme", "unverified@acme.local"));
    assert.match(unverified.location ?? "", /error=email_not_verified/);
  });

  it("a refresh webx-control refuses ends the browser's cookies (401), not 'try again later' (503), whichever copy made the broker", async () => {
    const j = new Jar();
    await signIn(j, "acme", "carl@acme.local");
    // the session ends in webx-control (from a copy of the cookies, as a person does from another device) while this browser still holds its own
    assert.equal((await call(j.clone(), "POST", "/api/auth/logout", lib.logout.POST)).res.status, 200);
    const r = await asAnotherCopy(() => call(j, "POST", "/api/auth/refresh", lib.refresh.POST));
    assert.equal(r.res.status, 401, "a refusal is final");
    assert.equal(j.get("webx_cs"), undefined, "and its cookies are cleared");
    // while webx-control not answering is still 'try again': the cookies stay
    const k = new Jar();
    await signIn(k, "acme", "carl@acme.local");
    const down = await asAnotherCopy(() => call(k, "POST", "/api/auth/refresh", lib.refresh.POST), { refresh: 503 });
    assert.equal(down.res.status, 503);
    assert.ok(k.get("webx_cs") && k.get("webx_cr"), "the cookies stay for the next try");
  });

  it("a move to a workspace the person does not belong to is refused with webx-control's reason (403), whichever copy made the broker", async () => {
    const j = new Jar();
    await signIn(j, "acme", "carl@acme.local");
    const r = await asAnotherCopy(() => call(j, "POST", "/api/auth/switch", lib.sw.POST, { tenantKey: "initech" }));
    assert.equal(r.res.status, 403);
    assert.equal((await r.res.json()).reason, "not_a_member");
    assert.equal((await lib.id.sessionFromToken(j.get("webx_cs")!.value))?.tenantKey, "acme", "the session stays where it was");
  });

  it("a logout that cannot tell webx-control says so, also when only the refresh cookie is left, whichever copy made the broker", async () => {
    const j = new Jar();
    await signIn(j, "acme", "carl@acme.local");
    j.kept.delete("webx_cs"); // the refresh token alone proves which session it is, and only webx-control can say
    const r = await asAnotherCopy(() => call(j, "POST", "/api/auth/logout", lib.logout.POST), { refresh: 503 });
    assert.equal(r.res.status, 502, "a session may still be alive");
    assert.equal(j.get("webx_cr"), undefined, "the cookies are cleared whatever happens");
  });
});
