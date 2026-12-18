// The engine's own password sign-in for an account with a second factor (app/api/auth/login, then app/api/auth/mfa/verify-login).
//
// Until 15 Dec 2026 the right password for such an account was answered with a cookie that held the engine's real session token and its
// refresh token in the clear (JSON: token, refresh, e-mail), to be "promoted" when a code came. "httpOnly" keeps that from the page's
// scripts, not from whoever typed the password: they read it from the response and set it as the session themselves, and the code is
// never asked for. The e-mail the code is checked against was in the same cookie, so a cookie that carried one person's token and
// another person's e-mail passed with the second person's own code.
//
// These tests drive the real route handlers against a stand-in engine (the same kind of stand-in the sign-on rules tests use) and do what
// whoever has only the password can do. Every name is a made-up company; every password and secret is made up here.
import { describe, it, before, after, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.pending.test";
const STUDIO = "http://studio.pending.test";
const realFetch = globalThis.fetch;

type Role = { id: number; name: string };
const SUPER: Role = { id: 1, name: "Super Admin" };
const EDITOR: Role = { id: 2, name: "Editor" };
type Account = { id: number; email: string; password: string; roles: Role[] };
type MfaRow = { id: number; documentId: string; adminEmail: string; secret: string; enabled: boolean; recoveryCodesHash: string[]; recoveryCodesUsed: string[] };

const MFA_UID = "api::mfa-enrollment.mfa-enrollment";
const TENANT_UID = "api::tenant.tenant";

let lib: any;
let accounts: Account[] = [];
let tenants: any[] = [];
let mfaRows: MfaRow[] = [];
/** every e-mail the engine's own sign-in was asked about, and every refresh token it was shown */
let logins: string[] = [];
let refreshes: string[] = [];
/** the authenticator secrets of the people who have a second factor, and the unused recovery codes of one of them */
const SECRET: Record<string, string> = {};
let recovery: string[] = [];
/** the e-mail of every second-factor lookup the engine was asked; how long it takes to answer one (ms); and whether it fails them */
let lookups: string[] = [];
let engineDelayMs = 0;
let engineDown = false;

/** The engine: accounts that sign in with a password and are given a session token and a refresh token, and the lists Studio reads. */
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(STRAPI)) return realFetch(input, init);
  const method = init?.method ?? "GET";
  const u = new URL(url);
  const headers = new Headers(init?.headers as any);
  const auth = headers.get("authorization") || "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const json = (b: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...extra } });
  const view = (a: Account) => ({ id: a.id, email: a.email, isActive: true, roles: a.roles });
  const list = (rows: any[]) => json({ results: rows, pagination: { total: rows.length, pageCount: 1 } });
  const refreshCookie = (n: number, email: string) => ({ "set-cookie": "strapi_admin_refresh=" + encodeURIComponent(`r${n}:${email}`) + "; Path=/" });

  if (u.pathname === "/admin/login" && method === "POST") {
    logins.push(body.email);
    const a = accounts.find((x) => x.email === body.email && x.password === body.password);
    return a ? json({ data: { token: "tok-" + a.email, user: view(a) } }, 200, refreshCookie(1, a.email)) : json({ error: { message: "Invalid credentials" } }, 400);
  }
  if (u.pathname === "/admin/users/me") {
    const a = accounts.find((x) => "Bearer tok-" + x.email === auth);
    return a ? json({ data: view(a) }) : json({ error: "no" }, 401);
  }
  if (u.pathname === "/admin/access-token" && method === "POST") {
    // a refresh token is "r<n>:<e-mail>"; it is shown to the engine, and the next number comes back
    const m = /strapi_admin_refresh=([^;]+)/.exec(headers.get("cookie") || "");
    const t = m ? /^r(\d+):(.+)$/.exec(decodeURIComponent(m[1])) : null;
    const a = t ? accounts.find((x) => x.email === t[2]) : undefined;
    if (!a || !t) return json({ error: "no" }, 401);
    refreshes.push(decodeURIComponent(m![1]));
    return json({ data: { token: "tok-" + a.email } }, 200, refreshCookie(Number(t[1]) + 1, a.email));
  }
  const cm = /^\/content-manager\/collection-types\/([^/]+)(?:\/([^/]+))?$/.exec(u.pathname);
  if (cm) {
    const uid = decodeURIComponent(cm[1]);
    const id = cm[2] ? decodeURIComponent(cm[2]) : undefined;
    if (uid === TENANT_UID) return list(tenants);
    if (uid === MFA_UID) {
      if (method === "PUT" && id) {
        const row = mfaRows.find((r) => r.documentId === id || String(r.id) === id);
        if (!row) return json({ error: "not found" }, 404);
        Object.assign(row, body);
        return json({ data: row });
      }
      const email = u.searchParams.get("filters[adminEmail][$eq]");
      if (email) lookups.push(email);
      if (engineDelayMs) await new Promise((resolve) => setTimeout(resolve, engineDelayMs));
      if (engineDown) return json({ error: "down" }, 500);
      return list(mfaRows.filter((r) => !email || r.adminEmail === email));
    }
    if (method === "POST") return json({ data: body });
  }
  return list([]);
}

// ---- a browser's cookie jar, and a request as Next runs it ---------------------------------------------------------------------------------
/** What a browser keeps, and what whoever drives one can read: every cookie the answers set, with its value as text. It keeps a cookie past
 * its Max-Age on purpose: the server has to be the one that says a pending sign-in is over, not the browser's clock. */
class Jar {
  kept = new Map<string, { raw: string; path: string; httpOnly: boolean; sameSite?: string; maxAge?: number; secure: boolean }>();
  apply(setCookies: string[]) {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq), raw = pair.slice(eq + 1);
      const a = Object.fromEntries(attrs.map((x) => { const i = x.indexOf("="); return i < 0 ? [x.toLowerCase(), "true"] : [x.slice(0, i).toLowerCase(), x.slice(i + 1)]; }));
      if (a["max-age"] === "0" || a["expires"]?.startsWith("Thu, 01 Jan 1970")) { this.kept.delete(name); continue; }
      this.kept.set(name, { raw, path: a.path || "/", httpOnly: a.httponly === "true", sameSite: a.samesite, maxAge: a["max-age"] === undefined ? undefined : Number(a["max-age"]), secure: a.secure === "true" });
    }
  }
  header(): string { return [...this.kept].map(([n, c]) => `${n}=${c.raw}`).join("; "); }
  /** the cookie's value as the page that set it meant it */
  get(name: string): string | undefined { const c = this.kept.get(name); return c === undefined ? undefined : decodeURIComponent(c.raw); }
  /** put a cookie in the jar, as a person does who writes one by hand */
  set(name: string, value: string) { this.kept.set(name, { raw: encodeURIComponent(value), path: "/", httpOnly: true, secure: false }); }
  values(): string[] { return [...this.kept.keys()].map((n) => this.get(n)!); }
  copy(): Jar { const j = new Jar(); for (const [n, c] of this.kept) j.kept.set(n, { ...c }); return j; }
}

async function inRequest<T>(jar: Jar, fn: (req: any) => Promise<T>, o: { method?: string; path?: string; body?: unknown; changed?: { set: string[] } } = {}): Promise<T> {
  const path = o.path ?? "/api/test";
  const headers: Record<string, string> = { cookie: jar.header(), host: "studio.pending.test", "user-agent": "mfa-pending-cookie-test" };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const req = new lib.NextRequest(STUDIO + path, { method: o.method ?? "GET", headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const mutable = lib.Mutable.wrap(req.cookies, (serialized: string[]) => { if (o.changed) o.changed.set = serialized; });
  return lib.work.run({ route: path, page: path }, () =>
    lib.unit.run({ type: "request", phase: "action", cookies: req.cookies, userspaceMutableCookies: mutable, mutableCookies: mutable, headers: req.headers }, () => fn(req)));
}
async function call(jar: Jar, method: string, path: string, handler: (req: any) => Promise<Response>, body?: unknown) {
  const changed = { set: [] as string[] };
  const res: Response = await inRequest(jar, handler, { method, path, body, changed });
  jar.apply([...changed.set, ...res.headers.getSetCookie()]);
  const json = await res.clone().json().catch(() => null);
  return { status: res.status, json };
}

// ---- what a person, and whoever has only their password, can do ------------------------------------------------------------------------------
const SESSION = () => lib.config.SESSION_COOKIE as string;
const REFRESH = () => lib.config.REFRESH_COOKIE as string;
const ENGINE = () => lib.config.ENGINE_COOKIE as string;
const PENDING = () => lib.config.MFA_PENDING_COOKIE as string;

/** the password step: a fresh browser asks to sign in */
async function password(email: string, pw: string) {
  const jar = new Jar();
  const r = await call(jar, "POST", "/api/auth/login", lib.login.POST, { email, password: pw });
  return { jar, ...r };
}
/** the code step, from a browser that holds `jar`; `extra` is what else the request's body says */
const code = (jar: Jar, value: string, extra: Record<string, unknown> = {}) =>
  call(jar, "POST", "/api/auth/mfa/verify-login", lib.verify.POST, { code: value, ...extra });
/** a request that carries `value` as the session cookie, to a route that needs one (the Users screen's question, which a workspace's
 * member may ask of their own workspace): 401 when the engine does not know the value for a session */
async function asSession(value: string) {
  const jar = new Jar();
  jar.set(SESSION(), value);
  return call(jar, "GET", "/api/cms/auth/access?tenant=acme", lib.access.GET);
}
/** a request that carries `value` as the refresh cookie, to the route that renews a session from it */
async function renewWith(value: string) {
  const jar = new Jar();
  jar.set(REFRESH(), value);
  const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
  return { ...r, session: jar.get(SESSION()) };
}
/** a code from `email`'s authenticator, now */
const rightCode = (email: string) => lib.totp.totp(SECRET[email]);
/** a code that is not any current code of `email`'s authenticator */
const wrongCode = (email: string) => wrongCodes(email, 1)[0];
/** `n` different codes, none of them a current code of `email`'s authenticator */
function wrongCodes(email: string, n: number): string[] {
  const now = Date.now();
  const good = new Set([-1, 0, 1].map((w) => lib.totp.totp(SECRET[email], now + w * 30_000)));
  const out: string[] = [];
  for (let i = 0; i < 1_000_000 && out.length < n; i += 7919) { const c = String(i).padStart(6, "0"); if (!good.has(c)) out.push(c); }
  if (out.length < n) throw new Error("no wrong codes");
  return out;
}
const noSession = (jar: Jar, why = "no session of any kind was made") =>
  assert.deepEqual([jar.get(SESSION()), jar.get(ENGINE()), jar.get(REFRESH())], [undefined, undefined, undefined], why);
const EXPIRED = "Session expired — please sign in again";

/** Everything a person who is handed `value` could take for a credential: the value itself, what it decodes to in the usual ways, the
 * parts of it as JSON or as dotted pieces, and the strings those hold. Whoever has the password reads it from the response and tries. */
function candidatesFrom(value: string): string[] {
  const out = new Set<string>();
  const add = (s: unknown) => { if (typeof s === "string" && s) out.add(s); };
  const fromJson = (s: string) => {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === "object") for (const v of Object.values(j)) add(v);
    } catch { /* not JSON */ }
  };
  const texts = [value];
  try { texts.push(decodeURIComponent(value)); } catch { /* not URL-encoded */ }
  for (const t of [...texts]) for (const enc of ["base64", "base64url", "hex"] as const) {
    try { texts.push(Buffer.from(t, enc).toString("utf8")); } catch { /* not that encoding */ }
  }
  for (const t of texts) {
    add(t);
    fromJson(t);
    for (const part of t.split(/[.:]/)) add(part);
  }
  return [...out];
}

/** The place a person should be able to read the engine's own tokens: nowhere in what a right password is answered with. */
function containsAny(texts: string[], needles: string[]): string | null {
  for (const t of texts) {
    const seen = [t, ...(() => { const more: string[] = []; for (const enc of ["base64", "base64url", "hex"] as const) { try { more.push(Buffer.from(t, enc).toString("latin1")); } catch { /* */ } } return more; })()];
    for (const s of seen) for (const n of needles) if (s.includes(n)) return n;
  }
  return null;
}

describe("the engine's own password sign-in, for an account with a second factor", () => {
  before(async () => {
    Object.assign(process.env, {
      STRAPI_URL: STRAPI, STRAPI_SCHEDULER_EMAIL: "scheduler@webx.test", STRAPI_SCHEDULER_PASSWORD: "scheduler-password", STRAPI_INTERNAL_SECRET: "internal-secret-for-pending-tests",
    });
    for (const k of ["WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_LEGACY_SIGN_IN", "WEBX_MFA_PENDING_COOKIE", "WEBX_MFA_PENDING_TTL"]) delete process.env[k];
    globalThis.fetch = fakeFetch as typeof fetch;
    const work = await import("next/dist/server/app-render/work-async-storage.external");
    const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
    lib = {
      gov: await import("../lib/cms/governance"),
      login: await import("../app/api/auth/login/route"),
      verify: await import("../app/api/auth/mfa/verify-login/route"),
      refresh: await import("../app/api/auth/refresh/route"),
      me: await import("../app/api/cms/auth/me/route"),
      access: await import("../app/api/cms/auth/access/route"),
      config: await import("../lib/config"),
      totp: await import("../lib/totp"),
      NextRequest: (await import("next/server")).NextRequest,
      Mutable: (await import("next/dist/server/web/spec-extension/adapters/request-cookies" as any)).MutableRequestCookiesAdapter,
      work: work.workAsyncStorage as any,
      unit: unit.workUnitAsyncStorage as any,
    };
  });
  after(() => { globalThis.fetch = realFetch; delete process.env.WEBX_LEGACY_SIGN_IN; });

  beforeEach(() => {
    const person = (id: number, email: string, pw: string, roles: Role[] = [EDITOR]): Account => ({ id, email, password: pw, roles });
    accounts = [
      person(1, "scheduler@webx.test", "scheduler-password", [SUPER]),
      person(41, "lea@acme.test", "lea-password"), // has a second factor: the one whose password somebody else knows
      person(42, "ann@acme.test", "ann-password"), // has none
      person(45, "nan@globex.test", "nan-password"), // has one, and is the one who knows lea's password
      person(51, "pat@wonka.test", "pat-password"), // has one: counted wrong codes
      person(52, "uma@umbrella.test", "uma-password"), // has one and recovery codes
      person(53, "hal@initech.test", "hal-password"), // has one: the counter after ten minutes
      person(54, "gus@hooli.test", "gus-password"), // has one: forty codes sent at the same moment
      person(55, "ivy@hooli.test", "ivy-password"), // has one: the engine fails to answer
    ];
    tenants = [
      { id: 1, documentId: "t-acme", key: "acme", name: "ACME", engine: "strapi", plan: "pro", adminEmails: ["lea@acme.test", "ann@acme.test"] },
      { id: 2, documentId: "t-globex", key: "globex", name: "GLOBEX", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.test"] },
      { id: 3, documentId: "t-wonka", key: "wonka", name: "WONKA", engine: "strapi", plan: "pro", adminEmails: ["pat@wonka.test"] },
      { id: 4, documentId: "t-umbrella", key: "umbrella", name: "UMBRELLA", engine: "strapi", plan: "pro", adminEmails: ["uma@umbrella.test"] },
      { id: 5, documentId: "t-initech", key: "initech", name: "INITECH", engine: "strapi", plan: "pro", adminEmails: ["hal@initech.test"] },
      { id: 6, documentId: "t-hooli", key: "hooli", name: "HOOLI", engine: "strapi", plan: "pro", adminEmails: ["gus@hooli.test", "ivy@hooli.test"] },
    ];
    recovery = lib.totp.generateRecoveryCodes(2);
    mfaRows = [];
    let n = 1;
    for (const email of ["lea@acme.test", "nan@globex.test", "pat@wonka.test", "uma@umbrella.test", "hal@initech.test", "gus@hooli.test", "ivy@hooli.test"]) {
      SECRET[email] = lib.totp.generateSecret();
      mfaRows.push({
        id: n, documentId: "mfa-" + n++, adminEmail: email, secret: SECRET[email], enabled: true,
        recoveryCodesHash: email === "uma@umbrella.test" ? recovery.map(lib.totp.hashRecoveryCode) : [], recoveryCodesUsed: [],
      });
    }
    logins = [];
    refreshes = [];
    lookups = [];
    engineDelayMs = 0;
    engineDown = false;
    lib.gov.invalidateTenantCache();
  });
  afterEach(() => { mock.timers.reset(); delete process.env.WEBX_LEGACY_SIGN_IN; });

  describe("what a right password is answered with", () => {
    it("asks for the code and makes no session", async () => {
      const r = await password("lea@acme.test", "lea-password");
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { mfaRequired: true });
      noSession(r.jar);
      assert.ok(r.jar.get(PENDING()), "what waits for the code is kept in a cookie of its own");
      const c = r.jar.kept.get(PENDING())!;
      assert.equal(c.httpOnly, true);
      assert.equal(c.path, "/");
      assert.equal(c.sameSite?.toLowerCase(), "lax");
      assert.equal(c.maxAge, lib.config.MFA_PENDING_TTL, "it is kept as long as the sign-in may wait, and no longer");
    });

    // only what could be sent as a bearer token or a cookie value at all: visible ASCII (the binary that base64 decodes to is no token)
    const candidates = async () => {
      const r = await password("lea@acme.test", "lea-password");
      const out = new Set<string>();
      for (const v of r.jar.values()) for (const c of candidatesFrom(v)) if (/^[\x21-\x7e]{1,4096}$/.test(c)) out.add(c);
      assert.ok(out.size > 0);
      return [...out];
    };

    it("gives nothing that works as a session, whatever is done with what comes back", async () => {
      for (const c of await candidates()) {
        const used = await asSession(c);
        assert.equal(used.status, 401, "as the session: " + c.slice(0, 40) + " -> " + JSON.stringify(used.json));
      }
    });

    it("gives nothing that renews into a session either, as the refresh token", async () => {
      for (const c of await candidates()) {
        const renewed = await renewWith(c);
        assert.equal(renewed.status, 401, "as the refresh token: " + c.slice(0, 40) + " -> the session cookie is now " + renewed.session);
        assert.equal(renewed.session, undefined, "no session came of it");
      }
      assert.deepEqual(refreshes, [], "the engine was never shown a refresh token that came out of the answer");
    });

    it("holds neither the engine's session token nor its refresh token, in any form it could be read back in", async () => {
      const r = await password("lea@acme.test", "lea-password");
      assert.equal(containsAny([...r.jar.values(), JSON.stringify(r.json)], ["tok-lea@acme.test", "r1:lea@acme.test", "tok-lea", "lea@acme.test", "r1:"]), null);
    });

    it("is different each time, so one cannot be told from another", async () => {
      const a = await password("lea@acme.test", "lea-password");
      const b = await password("lea@acme.test", "lea-password");
      assert.notEqual(a.jar.get(PENDING()), b.jar.get(PENDING()));
    });

    it("is refused for a wrong password as before, and leaves nothing behind", async () => {
      const r = await password("lea@acme.test", "not-it");
      assert.equal(r.status, 401);
      assert.equal(r.json.error, "Invalid email or password");
      assert.equal(r.jar.kept.size, 0);
    });

    it("is, for an account with no second factor, the session at once, as before", async () => {
      const r = await password("ann@acme.test", "ann-password");
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ok: true, user: { email: "ann@acme.test" } });
      assert.equal(r.jar.get(SESSION()), "tok-ann@acme.test");
      assert.equal(r.jar.get(ENGINE()), "strapi");
      assert.equal(r.jar.get(REFRESH()), "r1:ann@acme.test");
      assert.equal(r.jar.get(PENDING()), undefined, "no pending sign-in for one who has no second step");
    });
  });

  describe("a pending sign-in the server did not make", () => {
    const legacy = (token: string, email: string, refresh: string | null = null) => JSON.stringify({ token, refresh, email });

    it("is refused when it is the old cookie, the engine's token in the clear, even with the right code of the e-mail it names", async () => {
      const jar = new Jar();
      jar.set(PENDING(), legacy("tok-lea@acme.test", "lea@acme.test", "r1:lea@acme.test"));
      const r = await code(jar, rightCode("lea@acme.test"));
      assert.equal(r.status, 401, JSON.stringify(r.json) + ", and the session cookie is now " + jar.get(SESSION()));
      assert.equal(r.json.error, EXPIRED, "the same words as for a sign-in that waited too long: nobody has to learn why");
      noSession(jar);
      assert.equal(jar.get(PENDING()), undefined, "and it is taken away: it can never work");
    });

    it("is refused when it carries one person's token and another person's e-mail, with that other person's own right code", async () => {
      // nan has a second factor of their own and knows its codes; the token is lea's
      const jar = new Jar();
      jar.set(PENDING(), legacy("tok-lea@acme.test", "nan@globex.test", "r1:lea@acme.test"));
      const r = await code(jar, rightCode("nan@globex.test"));
      assert.equal(r.status, 401, JSON.stringify(r.json) + ", and the session cookie is now " + jar.get(SESSION()));
      noSession(jar, "lea's session was not handed to somebody who proved they are nan");
    });

    it("is refused in every other way a person could write one by hand", async () => {
      const state = { token: "tok-lea@acme.test", refresh: "r1:lea@acme.test", email: "nan@globex.test", id: "x", exp: Math.floor(Date.now() / 1000) + 3600, v: 1 };
      const text = JSON.stringify(state);
      const forms = [
        text, Buffer.from(text).toString("base64"), Buffer.from(text).toString("base64url"), "1." + Buffer.from(text).toString("base64url"),
        "v1." + Buffer.from(text).toString("base64url"), Buffer.from(text).toString("hex"), "", " ", "null", "{}", "[]", "0", "undefined",
        "tok-lea@acme.test", "a.b.c", "A".repeat(4000), "1." + "A".repeat(60), "1." + "A".repeat(400),
      ];
      for (const form of forms) {
        const jar = new Jar();
        jar.set(PENDING(), form);
        const r = await code(jar, rightCode("nan@globex.test"));
        assert.equal(r.status, 401, JSON.stringify(form.slice(0, 50)));
        assert.equal(r.json.error, EXPIRED, JSON.stringify(form.slice(0, 50)));
        noSession(jar);
      }
    });

    it("is refused when any one character of a real one was changed, and the real one still works after", async () => {
      const first = await password("lea@acme.test", "lea-password");
      const real = first.jar.get(PENDING())!;
      const swap = (c: string) => (c === "A" ? "B" : "A");
      const positions = new Set<number>([0, 1, 2, 3, 5, 8, 13, 21, 40, 55, Math.floor(real.length / 2), real.length - 3, real.length - 2, real.length - 1]);
      for (let i = 60; i < real.length; i += 37) positions.add(i);
      for (const i of [...positions].filter((p) => p >= 0 && p < real.length)) {
        const altered = real.slice(0, i) + swap(real[i]) + real.slice(i + 1);
        const jar = new Jar();
        jar.set(PENDING(), altered);
        const r = await code(jar, rightCode("lea@acme.test"));
        assert.equal(r.status, 401, "character " + i + " of " + real.length);
        noSession(jar, "character " + i + " changed, and a session was made");
      }
      // and shorter or longer
      for (const altered of [real.slice(0, -1), real.slice(1), real + "A", real + "=", real.replace(/^[^.]*\./, ""), real.toUpperCase()]) {
        const jar = new Jar();
        jar.set(PENDING(), altered);
        assert.equal((await code(jar, rightCode("lea@acme.test"))).status, 401);
        noSession(jar);
      }
      const done = await code(first.jar, rightCode("lea@acme.test"));
      assert.equal(done.status, 200, "none of the above used the real one up: " + JSON.stringify(done.json));
    });

    it("is refused in each of 600 mangled, spliced, forged and wrapped forms, with a right code and with a wrong one, and counts against nobody", async () => {
      // a fixed seed: a failure comes again; whatever is tried here is refused with certainty (a change to a sealed value is caught by its tag)
      let seed = 0x9e3779b9;
      const rnd = (n: number) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
      const pick = <T,>(xs: T[]) => xs[rnd(xs.length)];
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.=+/ %";
      const reals = [(await password("lea@acme.test", "lea-password")).jar.get(PENDING())!, (await password("lea@acme.test", "lea-password")).jar.get(PENDING())!, (await password("nan@globex.test", "nan-password")).jar.get(PENDING())!];
      const forge = () => JSON.stringify({ token: "tok-lea@acme.test", refresh: "r1:lea@acme.test", email: pick(["lea@acme.test", "nan@globex.test", "LEA@ACME.TEST"]), id: "x", exp: Date.now() + 3_600_000, expiresAt: Date.now() + 3_600_000, v: 1 });
      const make = (): string => {
        const kind = rnd(8);
        const a = pick(reals);
        if (kind === 0) { let v = a; for (let m = 1 + rnd(4); m > 0 && v.length > 0; m--) { const i = rnd(v.length); const c = alphabet[rnd(alphabet.length)]; v = pick([() => v.slice(0, i) + c + v.slice(i + 1), () => v.slice(0, i) + c + v.slice(i), () => v.slice(0, i) + v.slice(i + 1), () => v.slice(0, i)])(); } return v; }
        if (kind === 1) { const b = pick(reals.filter((x) => x !== a)); const k = rnd(Math.min(a.length, b.length)); return a.slice(0, k) + b.slice(k); } // the front of one real value, the end of another
        if (kind === 2) return a + pick([".", "..", ".", a, "=", " ", "1."]);
        if (kind === 3) return "1." + Buffer.from(forge()).toString("base64url");
        if (kind === 4) return pick([Buffer.from(a).toString("base64"), Buffer.from(a).toString("base64url"), Buffer.from(a).toString("hex"), encodeURIComponent(a) + "%00", a.replace(/^1\./, "")]);
        if (kind === 5) return pick([forge(), Buffer.from(forge()).toString("base64"), "1." + forge()]);
        if (kind === 6) { let s = ""; for (let n = rnd(600); n > 0; n--) s += alphabet[rnd(alphabet.length)]; return s; }
        return a.slice(0, 2) + a.slice(2).split("").reverse().join("");
      };
      for (let n = 0; n < 600; n++) {
        const v = make();
        if (reals.includes(v)) continue;
        const jar = new Jar();
        jar.set(PENDING(), v);
        const right = await code(jar, rightCode("lea@acme.test"));
        assert.equal(right.status, 401, `try ${n}: ${JSON.stringify(v.slice(0, 70))} -> ${JSON.stringify(right.json)}, and the session cookie is now ${jar.get(SESSION())}`);
        noSession(jar, `try ${n}: ${JSON.stringify(v.slice(0, 70))}`);
        const jar2 = new Jar();
        jar2.set(PENDING(), v);
        const wrong = await code(jar2, wrongCode("lea@acme.test"));
        assert.equal(wrong.json.error, EXPIRED, `try ${n}: ${JSON.stringify(v.slice(0, 70))} was taken for somebody's sign-in: ${JSON.stringify(wrong.json)}`);
      }
      // none of it was counted (a right code is not met by "Too many attempts"), and none of it used the real one up
      const jar = new Jar(); jar.set(PENDING(), reals[0]);
      const done = await code(jar, rightCode("lea@acme.test"));
      assert.equal(done.status, 200, "the real value still signs in, and lea is not locked out: " + JSON.stringify(done.json));
    });

    it("is of the person who signed in: another person's right code is not its code", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      const r = await code(lea.jar, rightCode("nan@globex.test"));
      assert.equal(r.status, 401);
      assert.equal(r.json.error, "Incorrect code");
      noSession(lea.jar);
    });

    it("is of the e-mail and the token it was made with, whatever else the request says", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      // an e-mail, a token and a refresh token in the body: not read
      const wrong = await code(lea.jar.copy(), rightCode("nan@globex.test"), { email: "nan@globex.test", token: "tok-nan@globex.test", refresh: "r1:nan@globex.test", user: { email: "nan@globex.test" } });
      assert.equal(wrong.status, 401, "nan's code is still not lea's");
      const right = await code(lea.jar, rightCode("lea@acme.test"), { email: "nan@globex.test", token: "tok-nan@globex.test", refresh: "r1:nan@globex.test" });
      assert.equal(right.status, 200, JSON.stringify(right.json));
      assert.deepEqual(right.json, { ok: true, user: { email: "lea@acme.test" } });
      assert.equal(lea.jar.get(SESSION()), "tok-lea@acme.test", "the session is the one the password made, not the one the request names");
      assert.equal(lea.jar.get(REFRESH()), "r1:lea@acme.test");
    });

    it("is over when its time is: a right code later than the time it may wait is too late, whatever the browser kept", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const lea = await password("lea@acme.test", "lea-password");
      const held = lea.jar.copy();
      mock.timers.tick(lib.config.MFA_PENDING_TTL * 1000 - 5_000);
      const justInTime = await code(lea.jar, rightCode("lea@acme.test"));
      assert.equal(justInTime.status, 200, "a few seconds before it is over, it still works: " + JSON.stringify(justInTime.json));
      mock.timers.tick(5_000 + 1_000);
      const late = await code(held, rightCode("lea@acme.test"));
      assert.equal(late.status, 401);
      assert.equal(late.json.error, EXPIRED);
      noSession(held);
    });

    it("is over once it is used: the same value, with a right code, makes no second session", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      const copy = lea.jar.copy(); // what whoever watched the answer, or the browser's own cookie store, kept
      const done = await code(lea.jar, rightCode("lea@acme.test"));
      assert.equal(done.status, 200);
      assert.equal(lea.jar.get(PENDING()), undefined, "the browser's cookie is cleared");
      const again = await code(copy, rightCode("lea@acme.test"));
      assert.equal(again.status, 401, "the code is the same one and is still good for its 30 seconds; the pending sign-in is not");
      assert.equal(again.json.error, EXPIRED);
      noSession(copy);
    });

    it("is used by one of two requests that come with it at the same moment, with a right code in both", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      const a = lea.jar.copy(), b = lea.jar.copy();
      const now = rightCode("lea@acme.test");
      const [ra, rb] = await Promise.all([code(a, now), code(b, now)]);
      assert.deepEqual([ra.status, rb.status].sort(), [200, 401], JSON.stringify([ra.json, rb.json]));
      const [won, lost, lostAnswer] = ra.status === 200 ? [a, b, rb] : [b, a, ra];
      assert.equal(lostAnswer.json.error, EXPIRED);
      assert.equal(won.get(SESSION()), "tok-lea@acme.test");
      noSession(lost, "the one that was told it expired was given nothing");
    });

    it("is not used up by a wrong code: the person types it again", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      assert.equal((await code(lea.jar, wrongCode("lea@acme.test"))).status, 401);
      assert.ok(lea.jar.get(PENDING()), "still waiting");
      assert.equal((await code(lea.jar, rightCode("lea@acme.test"))).status, 200);
    });

    it("is refused, with the same words, when the cookie is not there at all", async () => {
      const r = await code(new Jar(), rightCode("lea@acme.test"));
      assert.equal(r.status, 401);
      assert.equal(r.json.error, EXPIRED);
    });
  });

  describe("the right code", () => {
    it("signs the person in exactly as the password alone does for one who has none, and the pending cookie is gone", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      const r = await code(lea.jar, rightCode("lea@acme.test"));
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(r.json, { ok: true, user: { email: "lea@acme.test" } });
      assert.equal(lea.jar.get(SESSION()), "tok-lea@acme.test");
      assert.equal(lea.jar.get(ENGINE()), "strapi");
      assert.equal(lea.jar.get(REFRESH()), "r1:lea@acme.test");
      assert.equal(lea.jar.get(PENDING()), undefined);
      for (const [name, ttl] of [[SESSION(), lib.config.SESSION_TTL], [REFRESH(), lib.config.REFRESH_TTL]] as const) {
        const c = lea.jar.kept.get(name)!;
        assert.deepEqual([c.httpOnly, c.path, c.sameSite?.toLowerCase(), c.maxAge], [true, "/", "lax", ttl], name);
      }
      const me = await call(lea.jar, "GET", "/api/cms/auth/me", lib.me.GET);
      assert.equal(me.status, 200, JSON.stringify(me.json));
      assert.equal(me.json.email, "lea@acme.test");
    });

    it("and the session it makes renews, the refresh token being the one the password step was given", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      assert.equal((await code(lea.jar, rightCode("lea@acme.test"))).status, 200);
      const renewed = await call(lea.jar, "POST", "/api/auth/refresh", lib.refresh.POST);
      assert.equal(renewed.status, 200);
      assert.deepEqual(refreshes, ["r1:lea@acme.test"]);
      assert.equal(lea.jar.get(REFRESH()), "r2:lea@acme.test");
    });

    it("takes a recovery code once, as it always did", async () => {
      const first = await password("uma@umbrella.test", "uma-password");
      const used = await code(first.jar, recovery[0]);
      assert.equal(used.status, 200, JSON.stringify(used.json));
      assert.equal(first.jar.get(SESSION()), "tok-uma@umbrella.test");
      assert.deepEqual(mfaRows.find((r) => r.adminEmail === "uma@umbrella.test")!.recoveryCodesUsed, [lib.totp.hashRecoveryCode(recovery[0])]);
      const second = await password("uma@umbrella.test", "uma-password");
      const reused = await code(second.jar, recovery[0]);
      assert.equal(reused.status, 401);
      assert.equal(reused.json.error, "Incorrect code");
      noSession(second.jar);
      assert.equal((await code(second.jar, recovery[1])).status, 200, "the other one is good");
    });
  });

  describe("wrong codes", () => {
    it("are refused as 'Incorrect code' and counted: eight in ten minutes lock the account, and signing in again does not start the count over", async () => {
      mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const first = await password("pat@wonka.test", "pat-password");
      for (let i = 0; i < 8; i++) {
        const r = await code(first.jar, wrongCode("pat@wonka.test"));
        assert.equal(r.status, 401, "attempt " + (i + 1));
        assert.equal(r.json.error, "Incorrect code");
      }
      const locked = await code(first.jar, rightCode("pat@wonka.test"));
      assert.equal(locked.status, 429, "the ninth, a right code, is not looked at: " + JSON.stringify(locked.json));
      assert.equal(locked.json.error, "Too many attempts — try again later");
      noSession(first.jar);
      // the password is right again, a new pending sign-in is made: the account is still locked
      const again = await password("pat@wonka.test", "pat-password");
      assert.deepEqual(again.json, { mfaRequired: true });
      const stillLocked = await code(again.jar, rightCode("pat@wonka.test"));
      assert.equal(stillLocked.status, 429, "signing in again did not reset it");
      noSession(again.jar);
      // and after the ten minutes it is open again (the pending sign-in waits five, so it is a new password step that meets the code)
      mock.timers.tick(10 * 60_000 + 1_000);
      const next = await password("pat@wonka.test", "pat-password");
      const open = await code(next.jar, rightCode("pat@wonka.test"));
      assert.equal(open.status, 200, JSON.stringify(open.json));
    });

    it("are counted against the account the pending sign-in is for, and a right code clears the count", async () => {
      const first = await password("hal@initech.test", "hal-password");
      for (let i = 0; i < 7; i++) assert.equal((await code(first.jar, wrongCode("hal@initech.test"))).status, 401);
      assert.equal((await code(first.jar, rightCode("hal@initech.test"))).status, 200, "seven wrong ones are not yet a lock, and a right one signs in");
      const next = await password("hal@initech.test", "hal-password");
      for (let i = 0; i < 7; i++) assert.equal((await code(next.jar, wrongCode("hal@initech.test"))).status, 401, "the count began again from none");
      assert.equal((await code(next.jar, rightCode("hal@initech.test"))).status, 200);
    });

    it("are counted before the engine is asked, so that codes sent at the same moment are not all tried: of forty, eight are looked at, and a right one among the rest is not", async () => {
      // the engine takes a moment to answer, as an engine does: every one of the forty is at the check before the first answer is in
      const gus = await password("gus@hooli.test", "gus-password");
      assert.deepEqual(gus.json, { mfaRequired: true });
      engineDelayMs = 25;
      lookups = [];
      const tries = [...wrongCodes("gus@hooli.test", 39), rightCode("gus@hooli.test")]; // the right one is the last
      const jars = tries.map(() => gus.jar.copy());
      const answers = await Promise.all(tries.map((c, i) => code(jars[i], c)));
      const refused = answers.filter((a) => a.status === 429);
      const wrong = answers.filter((a) => a.status === 401);
      assert.deepEqual(answers.filter((a) => a.status === 200), [], "nobody got in, the right code or any other");
      assert.equal(wrong.length, 8, "eight codes were looked at, and found wrong");
      assert.ok(wrong.every((a) => a.json.error === "Incorrect code"));
      assert.equal(refused.length, 32, "the other thirty-two were turned away at the check: " + JSON.stringify(answers.map((a) => a.status)));
      assert.ok(refused.every((a) => a.json.error === "Too many attempts — try again later"));
      assert.equal(lookups.filter((e) => e === "gus@hooli.test").length, 8, "and the engine was asked about eight of them, not forty");
      for (const j of jars) noSession(j);
      // the lock holds for the next one too, with the right code
      engineDelayMs = 0;
      const next = await code(gus.jar, rightCode("gus@hooli.test"));
      assert.equal(next.status, 429);
      noSession(gus.jar);
    });

    it("are not charged for an attempt that never reached a code: when the engine cannot answer, the attempt is given back", async () => {
      const ivy = await password("ivy@hooli.test", "ivy-password");
      engineDown = true;
      for (let i = 0; i < 12; i++) {
        const r = await code(ivy.jar, rightCode("ivy@hooli.test"));
        assert.ok(r.status >= 500, "attempt " + (i + 1) + " could not be put to the test: " + r.status + " " + JSON.stringify(r.json));
        noSession(ivy.jar);
      }
      engineDown = false;
      const open = await code(ivy.jar, rightCode("ivy@hooli.test"));
      assert.equal(open.status, 200, "twelve failures of the engine are not a lock: " + JSON.stringify(open.json));
    });

    it("are not made by a pending sign-in nobody made: forged ones count against nobody, so nobody can lock another out", async () => {
      // the e-mail of the person to lock out, in a cookie written by hand, and a wrong code, again and again
      for (let i = 0; i < 25; i++) {
        const jar = new Jar();
        jar.set(PENDING(), JSON.stringify({ token: "x", refresh: null, email: "lea@acme.test" }));
        const r = await code(jar, wrongCode("lea@acme.test"));
        assert.equal(r.status, 401);
        assert.equal(r.json.error, EXPIRED, "attempt " + (i + 1) + ": not counted as a wrong code");
      }
      const lea = await password("lea@acme.test", "lea-password");
      const r = await code(lea.jar, rightCode("lea@acme.test"));
      assert.equal(r.status, 200, "lea is not locked out: " + JSON.stringify(r.json));
    });
  });

  describe("where the engines' own sign-in is retired (WEBX_LEGACY_SIGN_IN=off)", () => {
    it("answers 410 at both steps, asks no engine, and sets nothing, whatever cookie comes with it", async () => {
      process.env.WEBX_LEGACY_SIGN_IN = "off";
      const asked = logins.length;
      const jar = new Jar();
      const first = await call(jar, "POST", "/api/auth/login", lib.login.POST, { email: "lea@acme.test", password: "lea-password" });
      assert.equal(first.status, 410);
      assert.equal(first.json.reason, "legacy_retired");
      jar.set(PENDING(), JSON.stringify({ token: "tok-lea@acme.test", refresh: null, email: "lea@acme.test" }));
      const second = await code(jar, rightCode("lea@acme.test"));
      assert.equal(second.status, 410);
      assert.equal(second.json.reason, "legacy_retired");
      noSession(jar);
      assert.equal(logins.length, asked, "the engine was not asked to sign anybody in");
    });

    it("does not finish a sign-in that was waiting for its code when it was retired: the pending cookie is not even read", async () => {
      const lea = await password("lea@acme.test", "lea-password");
      assert.deepEqual(lea.json, { mfaRequired: true });
      const waiting = lea.jar.get(PENDING());
      process.env.WEBX_LEGACY_SIGN_IN = "off";
      const r = await code(lea.jar, rightCode("lea@acme.test"));
      assert.equal(r.status, 410);
      assert.equal(r.json.reason, "legacy_retired");
      noSession(lea.jar);
      assert.equal(lea.jar.get(PENDING()), waiting, "left as it was: nothing of the old sign-in is touched");
    });
  });
});
