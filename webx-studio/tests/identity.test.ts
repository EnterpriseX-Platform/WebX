// Signing in through webx-control (docs/c4-identity-plan.md, C4 step 6), Studio's side: the token checks match webx-control's
// own (webx-control/src/identity.rs, verify_token), the key set and the 30-second session check behave as decided (D16) and fail
// closed, the broker calls carry the broker credential only, and a request with such a session is scoped to its workspace and
// reaches Strapi with the service credential plus who is acting, never more. Tokens here are signed with a key made for the
// test, exactly as webx-control signs them (EdDSA over base64url header.claims, kid = the key's first 8 bytes).
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.test";
const WP = "http://wp.test/wp-json";
const CONTROL = "http://control.test";
const BROKER = "broker-credential-for-tests";

// ---- the signing key, as webx-control has one ------------------------------------------------------------------------
const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const { privateKey: OTHER_KEY, publicKey: OTHER_PUB } = crypto.generateKeyPairSync("ed25519");
const OTHER_JWK = OTHER_PUB.export({ format: "jwk" }) as { x: string };
const OTHER_KID = Buffer.from(OTHER_JWK.x, "base64url").subarray(0, 8).toString("base64url");

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
function mint(claims: Record<string, unknown>, opts: { key?: crypto.KeyObject; kid?: string; alg?: string } = {}): string {
  const h = b64({ alg: opts.alg ?? "EdDSA", typ: "JWT", kid: opts.kid ?? KID });
  const c = b64(claims);
  const sig = crypto.sign(null, Buffer.from(`${h}.${c}`), opts.key ?? KEY);
  return `${h}.${c}.${sig.toString("base64url")}`;
}
const now = () => Math.floor(Date.now() / 1000);
function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  const t = now();
  return {
    iss: "webx-control", aud: "webx-studio", sub: "ann@acme.local", uid: "12", name: "Ann", sid: "S1", tid: "acme", role: "editor", crole: null,
    sa: false, superAdmin: false, mfa: false, amr: ["pwd"], scope: "full", tenants: [{ key: "acme", role: "editor" }],
    iat: t, nbf: t, exp: t + 900, jti: "j-" + Math.random().toString(36).slice(2), ...over,
  };
}

// ---- every call the code makes goes here -------------------------------------------------------------------------------
type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
let calls: Call[] = [];
let controlDown = false;
const statuses = new Map<string, Record<string, unknown>>();
const live = (sid: string, over: Record<string, unknown> = {}) =>
  statuses.set(sid, { sessionId: sid, active: true, reason: null, tenantKey: "acme", scope: "full", mfa: false, uid: "12", role: "editor", crole: null, sa: false, workspaces: [{ key: "acme", role: "editor" }, { key: "initech", role: "viewer" }], ...over });
const TENANTS = [
  { key: "acme", name: "ACME", engine: "strapi", adminEmails: ["ann@acme.local"] },
  { key: "initech", name: "INITECH", engine: "strapi", adminEmails: ["bob@initech.local"] },
  { key: "hooli", name: "HOOLI", engine: "wordpress", adminEmails: ["cat@hooli.local"] },
  { key: "globex", name: "GLOBEX", engine: "rust", adminEmails: [] },
];
const RUST = "http://rust.test";
const realFetch = globalThis.fetch;
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let extra: ((c: Call) => Response | null) | null = null;
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = init?.headers;
  const headers: Record<string, string> = raw instanceof Headers ? Object.fromEntries(raw.entries()) : { ...(raw as Record<string, string> | undefined) };
  const call: Call = { url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : undefined };
  calls.push(call);
  const special = extra?.(call);
  if (special) return special;
  if (call.url.startsWith(CONTROL)) {
    if (controlDown) throw new TypeError("fetch failed");
    if (call.url === `${CONTROL}/.well-known/jwks.json`) return jsonRes({ keys: [{ ...JWK, kid: KID, alg: "EdDSA", use: "sig" }] });
    const m = /\/internal\/sessions\/([^/?]+)$/.exec(call.url);
    if (m && call.method === "GET") {
      const s = statuses.get(decodeURIComponent(m[1]));
      return s ? jsonRes({ data: s }) : jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
    }
    return jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
  }
  if (call.url.startsWith(RUST)) {
    if (call.url.startsWith(`${RUST}/write/_types`)) return jsonRes({ data: [{ uid: "api::faq.faq", pluralName: "faqs", singularName: "faq", name: "FAQ", kind: "collectionType" }] });
    return jsonRes({ data: [], meta: { pagination: { page: 1, pageSize: 25, pageCount: 0, total: 0 } } });
  }
  if (call.url.startsWith(WP)) {
    if (call.url.startsWith(`${WP}/wp/v2/users/me`)) return jsonRes({ id: 1, email: "admin@webx.local", roles: ["administrator"] });
    if (call.url.startsWith(`${WP}/wp/v2/wtenant`)) return jsonRes([{ id: 7, slug: "hooli" }, { id: 8, slug: "umbrella" }]);
    return new Response("[]", { status: 200, headers: { "content-type": "application/json", "X-WP-Total": "0", "X-WP-TotalPages": "0" } });
  }
  if (call.url === `${STRAPI}/admin/login`) return jsonRes({ data: { token: "scheduler-token", user: { email: "scheduler@webx.local" } } });
  if (call.url.includes("api::tenant.tenant")) return jsonRes({ results: TENANTS, pagination: { total: TENANTS.length, pageCount: 1 } });
  if (call.url.startsWith(`${STRAPI}/admin/users?`)) {
    return jsonRes({ data: { results: [{ id: 41, email: "ann@acme.local", isActive: true, roles: [{ name: "Editor" }] }, { id: 42, email: "dan@acme.local", isActive: false, roles: [{ name: "Editor" }] }, { id: 43, email: "auth@acme.local", isActive: true, roles: [{ name: "Author" }] }] } });
  }
  return jsonRes({ results: [] });
}

type Lib = {
  core: typeof import("../lib/identity-core");
  id: typeof import("../lib/identity");
  strapi: typeof import("../lib/strapi");
  auth: typeof import("../lib/engineAuth");
  wc: typeof import("../lib/workspaceCredentials");
  cms: typeof import("../lib/cms/strapi");
  gov: typeof import("../lib/cms/governance");
  checks: typeof import("../lib/startupChecks");
  proxy: typeof import("../app/api/strapi/[...path]/route");
  NextRequest: typeof import("next/server").NextRequest;
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
  workUnitAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

function inRequest<T>(cookie: string, fn: () => Promise<T>, extraHeaders: Record<string, string> = {}): Promise<T> {
  const req = new lib.NextRequest("http://studio.test/", { headers: { ...(cookie ? { cookie } : {}), ...extraHeaders } });
  return lib.workAsyncStorage.run({ route: "/test", page: "/test" }, () =>
    lib.workUnitAsyncStorage.run({ type: "request", phase: "render", cookies: req.cookies, headers: req.headers }, fn));
}

before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.STRAPI_INTERNAL_SECRET = "internal-secret";
  process.env.STRAPI_SCHEDULER_EMAIL = "scheduler@webx.local";
  process.env.STRAPI_SCHEDULER_PASSWORD = "scheduler-password";
  process.env.WORDPRESS_URL = WP;
  process.env.WORDPRESS_SCHEDULER_USERNAME = "wpadmin";
  process.env.WORDPRESS_SCHEDULER_APP_PASSWORD = "wp-app-password";
  process.env.WEBX_CONTROL_IDENTITY = "both";
  process.env.WEBX_CONTROL_URL = CONTROL;
  process.env.WEBX_CONTROL_AUTH_TOKEN = BROKER;
  for (const name of ["WEBX_CONTROL_SERVICE_TOKEN", "LITELLM_URL", "WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const workUnit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    core: await import("../lib/identity-core"),
    id: await import("../lib/identity"),
    strapi: await import("../lib/strapi"),
    auth: await import("../lib/engineAuth"),
    wc: await import("../lib/workspaceCredentials"),
    cms: await import("../lib/cms/strapi"),
    gov: await import("../lib/cms/governance"),
    checks: await import("../lib/startupChecks"),
    proxy: await import("../app/api/strapi/[...path]/route"),
    NextRequest: (await import("next/server")).NextRequest,
    workAsyncStorage: work.workAsyncStorage as unknown as Lib["workAsyncStorage"],
    workUnitAsyncStorage: workUnit.workUnitAsyncStorage as unknown as Lib["workUnitAsyncStorage"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { calls = []; controlDown = false; extra = null; });

const keyFor = async (kid: string) => (kid === KID ? PUB : null);

// ---- the token -------------------------------------------------------------------------------------------------------

describe("an access token is checked as webx-control checks it", () => {
  it("a session token verifies and reads as webx-control wrote it", async () => {
    const v = await lib.core.verifyAccessToken(mint(claims({ crole: "reviewer", sub: "Ann@ACME.local" })), keyFor, now());
    assert.ok(v.ok);
    if (v.ok) {
      assert.equal(v.claims.sub, "ann@acme.local");
      assert.equal(v.claims.sid, "S1");
      assert.equal(v.claims.tid, "acme");
      assert.equal(v.claims.role, "editor");
      assert.equal(v.claims.crole, "reviewer");
      assert.equal(v.claims.scope, "full");
      assert.deepEqual(v.claims.amr, ["pwd"]);
    }
  });

  const refused: [string, () => string, string][] = [
    ["alg none", () => { const t = mint(claims(), { alg: "none" }); return t; }, "unsupported algorithm"],
    ["another algorithm", () => mint(claims(), { alg: "HS256" }), "unsupported algorithm"],
    ["a key the set does not have", () => mint(claims(), { kid: "unknown-kid" }), "unknown signing key"],
    ["another key under the set's kid", () => mint(claims(), { key: OTHER_KEY }), "bad signature"],
    ["changed claims", () => { const [h, , s] = mint(claims()).split("."); return `${h}.${b64(claims({ role: "admin" }))}.${s}`; }, "bad signature"],
    ["no signature", () => mint(claims()).split(".").slice(0, 2).join(".") + ".", "bad signature"],
    ["another issuer", () => mint(claims({ iss: "someone-else" })), "wrong issuer"],
    ["an engine's token", () => mint(claims({ aud: "engine" })), "wrong audience"],
    ["the audience as a list", () => mint(claims({ aud: ["webx-studio"] })), "wrong audience"],
    ["no audience (a first-version token)", () => mint(claims({ aud: undefined })), "wrong audience"],
    ["expired more than 30 seconds ago", () => mint(claims({ exp: now() - 31 })), "token expired"],
    ["not valid for another minute", () => mint(claims({ nbf: now() + 60 })), "token not yet valid"],
    ["a token with no session (/internal/token)", () => mint(claims({ sid: null })), "not a session token"],
    ["a token with no workspace", () => mint(claims({ tid: null })), "not a session token"],
    ["a background job's token", () => mint(claims({ purpose: "job", job: "job-1" })), "not a session token"],
    ["a scope Studio does not know", () => mint(claims({ scope: "admin" })), "not a token"],
    ["no subject", () => mint(claims({ sub: "" })), "not a token"],
    ["no times", () => mint(claims({ exp: undefined })), "not a token"],
    ["too long", () => "a".repeat(33 * 1024), "not a token"],
    ["not a token at all", () => "not.a.token", "not a token"],
  ];
  for (const [what, token, why] of refused) {
    it(`refuses ${what}`, async () => {
      const v = await lib.core.verifyAccessToken(token(), keyFor, now());
      assert.deepEqual(v, { ok: false, why });
    });
  }

  it("allows 30 seconds of clock difference, either way", async () => {
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 20 })), keyFor, now())).ok);
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ nbf: now() + 20 })), keyFor, now())).ok);
  });

  it("an expired token can still prove whose session it is (to log out), a forged one cannot", async () => {
    assert.ok((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 3600 })), keyFor, now(), { ignoreTimes: true })).ok);
    assert.equal((await lib.core.verifyAccessToken(mint(claims({ exp: now() - 3600 }), { key: OTHER_KEY }), keyFor, now(), { ignoreTimes: true })).ok, false);
  });
});

// ---- the key set -----------------------------------------------------------------------------------------------------

describe("the key set", () => {
  const set = (keys: unknown[]) => ({ keys });
  const jwk = { ...JWK, kid: KID, alg: "EdDSA" };
  const other = { kty: "OKP", crv: "Ed25519", x: OTHER_JWK.x, kid: OTHER_KID, alg: "EdDSA" };

  it("is fetched once and kept five minutes", async () => {
    let t = 1_000_000, n = 0;
    const keyFor = lib.core.createKeySet(async () => { n++; return set([jwk]); }, () => t);
    assert.ok(await keyFor(KID));
    t += 4 * 60_000;
    assert.ok(await keyFor(KID));
    assert.equal(n, 1);
    t += 2 * 60_000;
    assert.ok(await keyFor(KID));
    assert.equal(n, 2);
  });

  it("a key it does not have is fetched again (a rotation), at most once a minute", async () => {
    let t = 1_000_000, keys = [jwk], n = 0;
    const keyFor = lib.core.createKeySet(async () => { n++; return set(keys); }, () => t);
    assert.ok(await keyFor(KID));
    assert.equal(await keyFor(OTHER_KID), null);
    assert.equal(n, 2);
    keys = [other, jwk];
    t += 10_000;
    assert.equal(await keyFor(OTHER_KID), null, "not within the minute");
    assert.equal(n, 2);
    t += 60_000;
    assert.ok(await keyFor(OTHER_KID), "the new key, after the minute");
  });

  it("when webx-control cannot be reached the keys it gave serve a day, then nothing verifies", async () => {
    let t = 1_000_000, down = false;
    const keyFor = lib.core.createKeySet(async () => { if (down) throw new Error("down"); return set([jwk]); }, () => t);
    assert.ok(await keyFor(KID));
    down = true;
    t += 23 * 3600_000;
    assert.ok(await keyFor(KID));
    t += 2 * 3600_000;
    assert.equal(await keyFor(KID), null);
  });

  it("takes Ed25519 keys only", () => {
    const parsed = lib.core.parseJwks(set([jwk, { ...jwk, kid: "rsa", kty: "RSA" }, { ...jwk, kid: "short", x: "AAAA" }, { ...jwk, kid: "hs", alg: "HS256" }, null, "x"]));
    assert.deepEqual([...parsed.keys()], [KID]);
  });
});

// ---- is the session still good -------------------------------------------------------------------------------------

describe("the session check", () => {
  const good = { active: true, reason: null, tenantKey: "acme", scope: "full", mfa: false, uid: "12", role: "editor", crole: null, sa: false, workspaces: [] };

  it("asks webx-control at most every 30 seconds per session", async () => {
    let t = 0, n = 0;
    const cache = lib.core.createStatusCache(async () => { n++; return good; }, () => t);
    await cache.get("S1"); t += 29_000; await cache.get("S1");
    assert.equal(n, 1);
    t += 2_000; await cache.get("S1");
    assert.equal(n, 2);
    cache.forget("S1"); await cache.get("S1");
    assert.equal(n, 3, "a session ended or moved here is asked about again at once");
  });

  it("fails closed: when webx-control cannot be asked and nothing recent is known, the session is not good", async () => {
    let t = 0, down = false;
    const cache = lib.core.createStatusCache(async () => { if (down) throw new Error("down"); return good; }, () => t);
    assert.equal(await cache.get("S1"), good);
    down = true;
    t += 10_000;
    assert.equal(await cache.get("S1"), good, "within the 30 seconds");
    t += 25_000;
    assert.equal(await cache.get("S1"), "unavailable");
  });

  it("two requests at once share one question", async () => {
    let n = 0;
    const cache = lib.core.createStatusCache(async () => { n++; await new Promise((r) => setTimeout(r, 20)); return good; });
    await Promise.all([cache.get("S9"), cache.get("S9"), cache.get("S9")]);
    assert.equal(n, 1);
  });

  it("a token is good only while it still says what its session is (R12)", async () => {
    const v = await lib.core.verifyAccessToken(mint(claims()), keyFor, now());
    assert.ok(v.ok);
    if (!v.ok) return;
    assert.equal(lib.core.tokenMatchesSession(v.claims, good), true);
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, active: false }), false, "ended");
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, tenantKey: "initech" }), false, "moved in another tab");
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, scope: "enroll" }), false);
    assert.equal(lib.core.tokenMatchesSession(v.claims, { ...good, mfa: true }), false, "a second factor set up since");
  });
});

// ---- the broker calls --------------------------------------------------------------------------------------------------

describe("the broker calls", () => {
  const cfg = { mode: "both" as const, baseUrl: CONTROL, token: BROKER };

  it("carry the broker credential, and only it", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: { sessionId: "S2", accessToken: "a", accessExpiresAt: 1, refreshToken: "S2.r" } }, 201) : null);
    const b = lib.core.createBroker(cfg);
    const begun = await b.signIn({ issuer: "https://idp.example", subject: "s", email: "ann@acme.local", emailVerified: true, amr: [], tenantKey: "acme" });
    assert.equal(begun.kind, "session");
    assert.equal(calls[0].headers.Authorization, `Bearer ${BROKER}`);
    assert.equal(calls[0].method, "POST");
  });

  it("a person with a second factor gets a pending id, not a session", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: { mfaRequired: true, pendingId: "P1", expiresAt: 99 } }, 202) : null);
    assert.deepEqual(await lib.core.createBroker(cfg).signIn({ issuer: "https://i", subject: "s", email: "a@b.c", emailVerified: true, amr: [], tenantKey: "acme" }), { kind: "mfa", pendingId: "P1", expiresAt: 99 });
  });

  it("a refusal carries webx-control's reason, and an unreachable webx-control is a 503", async () => {
    extra = (c) => (c.url.endsWith("/internal/sessions") ? jsonRes({ data: null, error: { status: 403, message: "not a member", details: { reason: "not_a_member" } } }, 403) : null);
    await assert.rejects(lib.core.createBroker(cfg).signIn({ issuer: "https://i", subject: "s", email: "a@b.c", emailVerified: true, amr: [], tenantKey: "acme" }),
      (e: any) => e instanceof lib.core.BrokerError && e.status === 403 && e.reason === "not_a_member");
    controlDown = true;
    extra = null;
    await assert.rejects(lib.core.createBroker(cfg).status("S1"), (e: any) => e.status === 503 && e.reason === "control_unreachable");
  });

  it("an error from the broker is webx-control's whichever copy of the module made it, and only then", () => {
    // Next compiles the routes apart: the one broker a process keeps may have been made by another route's copy of identity-core.ts,
    // whose BrokerError is a class `instanceof` does not know
    class OfAnotherCopy extends Error {
      constructor(public status: number, public reason: string, message: string) { super(message); this.name = "BrokerError"; }
    }
    const { BrokerError, isBrokerError } = lib.core;
    assert.ok(isBrokerError(new BrokerError(403, "not_a_member", "no")), "its own");
    const foreign = new OfAnotherCopy(403, "not_a_member", "no");
    assert.ok(!(foreign instanceof BrokerError), "another copy's is not an instance of this one's");
    assert.ok(isBrokerError(foreign), "and is known by its name, status and reason");
    for (const other of [
      new Error("x"), new TypeError("x"), Object.assign(new Error("x"), { name: "BrokerError" }),
      Object.assign(new Error("x"), { name: "BrokerError", status: "403", reason: "r" }), Object.assign(new Error("x"), { name: "BrokerError", status: 403 }),
      Object.assign(new Error("x"), { status: 403, reason: "r" }), { name: "BrokerError", status: 403, reason: "r" }, null, undefined, "BrokerError", 403,
    ]) {
      assert.ok(!isBrokerError(other), `not webx-control's: ${String(other)}`);
    }
  });

  it("one refresh at a time per refresh token: two tabs at once share the answer", async () => {
    let n = 0;
    extra = (c) => {
      if (!c.url.endsWith("/internal/sessions/refresh")) return null;
      n++;
      return jsonRes({ data: { sessionId: "S3", accessToken: "new", accessExpiresAt: 2, refreshToken: "S3.next" } });
    };
    const b = lib.core.createBroker(cfg);
    const [x, y] = await Promise.all([b.refresh("S3.old"), b.refresh("S3.old")]);
    assert.equal(n, 1);
    assert.deepEqual(x, y);
  });
});

// ---- a request signed in through webx-control ------------------------------------------------------------------------

describe("a request signed in through webx-control", () => {
  const cookie = (token: string) => `webx_cs=${token}`;

  it("is the session the cookie names, with the workspaces webx-control lists", async () => {
    live("S10");
    const s = await inRequest(cookie(mint(claims({ sid: "S10" }))), () => lib.id.controlSession());
    assert.ok(s);
    assert.equal(s?.email, "ann@acme.local");
    assert.equal(s?.tenantKey, "acme");
    assert.deepEqual(s?.workspaces.map((w) => w.key), ["acme", "initech"]);
    assert.ok(calls.some((c) => c.url === `${CONTROL}/internal/sessions/S10` && c.headers.Authorization === `Bearer ${BROKER}`));
  });

  it("is nothing once the session has ended, moved, or cannot be checked", async () => {
    live("S11", { active: false, reason: "revoked: logout" });
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S11" }))), () => lib.id.controlSession()), null);
    live("S12", { tenantKey: "initech" });
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S12" }))), () => lib.id.controlSession()), null, "a token from before a move");
    controlDown = true;
    assert.equal(await inRequest(cookie(mint(claims({ sid: "S13" }))), () => lib.id.controlSession()), null, "fail closed");
  });

  it("is nothing with the switch off, whatever the cookie says", async () => {
    live("S14");
    process.env.WEBX_CONTROL_IDENTITY = "off";
    try {
      assert.equal(await inRequest(cookie(mint(claims({ sid: "S14" }))), () => lib.id.controlSession()), null);
    } finally {
      process.env.WEBX_CONTROL_IDENTITY = "both";
    }
  });

  it("is the person the engine knows by that e-mail, scoped to the session's workspace: naming another is refused", async () => {
    live("S15");
    await inRequest(cookie(mint(claims({ sid: "S15" }))), async () => {
      const me = await lib.gov.requireUser();
      assert.deepEqual(me, { id: 41, email: "ann@acme.local", roles: ["Editor"], isSuperAdmin: false, customRole: null, manages: false }, "an editor: no custom role, manages nothing (D22, step 7)");
      assert.equal(await lib.gov.resolveRequestTenantKey(), "acme");
      assert.equal(await lib.gov.resolveRequestTenantKey("acme"), "acme");
      await assert.rejects(lib.gov.resolveRequestTenantKey("initech"), (e: any) => e.status === 403);
    });
  });

  it("a super admin's session is scoped too: they move the session to act elsewhere", async () => {
    live("S16", { tenantKey: "initech", role: null, sa: true });
    await inRequest(cookie(mint(claims({ sid: "S16", tid: "initech", sa: true, superAdmin: true, role: null }))), async () => {
      assert.equal(await lib.gov.resolveRequestTenantKey(), "initech");
      await assert.rejects(lib.gov.resolveRequestTenantKey("acme"), (e: any) => e.status === 403);
    });
  });

  it("a session that may only set up a second factor is nobody to the rest of Studio, and has no engine credential", async () => {
    live("S17", { scope: "enroll" });
    await inRequest(cookie(mint(claims({ sid: "S17", scope: "enroll" }))), async () => {
      // C4 step 7: refused outright (what webx-control holds does not go through the engine, so a missing credential is not enough)
      await assert.rejects(lib.gov.requireUser(), (e: any) => e.status === 403 && /second factor/.test(e.message));
      await assert.rejects(lib.gov.governed.list("api::faq.faq"), (e: any) => e.status === 403);
      assert.equal(await lib.auth.engineAuth(), null);
    });
  });

  it("calls Strapi with the scheduler's credential, naming the person and the workspace; WordPress gets nothing", async () => {
    live("S18");
    await inRequest(cookie(mint(claims({ sid: "S18" }))), async () => {
      assert.deepEqual(await lib.auth.engineAuth(), { credential: "scheduler-token", acting: { email: "ann@acme.local", tenantKey: "acme" } });
      assert.equal(await lib.auth.engineAuth("wordpress"), null);
      calls = [];
      await lib.cms.strapiAdapter.entries.list("api::article.article");
      const call = calls.find((c) => c.url.includes("api::article.article"));
      assert.equal(call?.headers.Authorization, "Bearer scheduler-token");
      assert.equal(call?.headers["X-WebX-Acting-Email"], "ann@acme.local");
      assert.equal(call?.headers["X-WebX-Acting-Tenant"], "acme");
    });
  });

  it("a credential put in place with withServiceToken still wins (bookkeeping, the scheduler, jobs)", async () => {
    live("S19");
    const got = await inRequest(cookie(mint(claims({ sid: "S19" }))), () => lib.strapi.withServiceToken("service-token", () => lib.auth.engineAuth()));
    assert.deepEqual(got, { credential: "service-token" });
  });

  it("writes content only as someone both sides let write anything: an admin or editor whose Strapi account is an Editor (until step 8)", async () => {
    const refused = (what: RegExp) => (e: any) => e.status === 403 && what.test(e.message);
    live("S40", { role: "viewer" });
    await inRequest(cookie(mint(claims({ sid: "S40", role: "viewer" }))), async () => {
      await assert.rejects(lib.gov.governed.create("api::article.article", { title: "x" }), refused(/cannot create content/));
      await assert.rejects(lib.gov.governed.update("api::article.article", "d1", { title: "x" }), refused(/cannot change content/));
      await assert.rejects(lib.gov.governed.remove("api::article.article", "d1"), refused(/cannot delete content/));
      await assert.rejects(lib.gov.governed.publish("api::article.article", "d1"), refused(/cannot publish/));
      await assert.rejects(lib.gov.governed.media.upload(new File(["x"], "a.txt")), refused(/cannot upload media/));
    });
    live("S41");
    // an editor in webx-control whose Strapi account is an Author: Strapi would not let them publish, and does not see them here
    await inRequest(cookie(mint(claims({ sid: "S41", sub: "auth@acme.local", role: "editor" }))), async () => {
      await assert.rejects(lib.gov.governed.publish("api::article.article", "d1"), refused(/cannot publish/));
    });
    live("S42");
    await inRequest(cookie(mint(claims({ sid: "S42", role: "editor" }))), async () => {
      await assert.doesNotReject(lib.gov.assertControlContentWrite("api::article.article", "create content"));
      await assert.doesNotReject(lib.gov.assertControlContentWrite(null, "upload media"));
    });
    // an engine session is not touched by the rule: Strapi applies the person's own role there
    await inRequest("webx_session=person-token", async () => {
      await assert.doesNotReject(lib.gov.assertControlContentWrite("api::article.article", "create content"));
    });
  });

  it("a session in a WordPress workspace reaches no engine until the operator says WordPress checks the acting token (C4 step 9)", async () => {
    live("S20", { tenantKey: "hooli" });
    await inRequest(cookie(mint(claims({ sid: "S20", tid: "hooli" }))), async () => {
      await assert.rejects(lib.gov.governed.list("api::article.article"), (e: any) => e.status === 409);
      await assert.rejects(lib.gov.governed.list("wp:post"), (e: any) => e.status === 409);
      assert.equal(await lib.auth.engineAuth("wordpress"), null);
    });
  });
});

// ---- the Strapi proxy ------------------------------------------------------------------------------------------------

describe("the Strapi proxy, for a session made by webx-control", () => {
  const call = (cookie: string, method: string, path: string[], search = "", body?: string, headers: Record<string, string> = {}) =>
    inRequest(cookie, async () => {
      const req = new lib.NextRequest(`http://studio.test/api/strapi/${path.join("/")}${search}`, { method, headers: { cookie, ...headers }, body });
      const handler = (lib.proxy as any)[method] as (r: any, ctx: any) => Promise<Response>;
      return handler(req, { params: Promise.resolve({ path }) });
    });

  /** the dashboard's summary as the engine answers the scheduler's credential: the switcher lists every workspace, and the counts are `scope`'s */
  const summaryOf = (scope: string) => (c: Call) => (c.url.startsWith(`${STRAPI}/api/analytics/summary`)
    ? jsonRes({ scope, generatedAt: "2026-12-19T00:00:00.000Z", tenants: TENANTS.map((t) => ({ key: t.key, name: t.name })), content: { articles: 3 } })
    : null);

  it("sends on none of the browser's own forwarding headers: with TRUST_PROXY set the engine counts and logs the entry its proxy added, and Studio is no proxy of the engine's", async () => {
    // a browser that writes these to Studio must not reach the engine with them: the engine would take the last X-Forwarded-For entry
    // for the address it counts at its gate and its other limits, and that entry would be the browser's own
    const FORWARDING: Record<string, string> = {
      "x-forwarded-for": "198.51.100.66", forwarded: "for=198.51.100.66;proto=https", "x-real-ip": "198.51.100.66", "x-forwarded-host": "evil.test",
      "x-forwarded-proto": "https", "x-forwarded-port": "443", "cf-connecting-ip": "198.51.100.66", "true-client-ip": "198.51.100.66", "x-client-ip": "198.51.100.66",
    };
    const sends = async (method: string, p: string[], body?: string, extraHeaders: Record<string, string> = {}) => {
      live("S31");
      calls = [];
      const cookie = `webx_cs=${mint(claims({ sid: "S31" }))}`;
      await inRequest(cookie, async () => {
        const req = new lib.NextRequest(`http://studio.test/api/strapi/${p.join("/")}`, { method, headers: { cookie, ...FORWARDING, ...extraHeaders }, body });
        return ((lib.proxy as any)[method] as (r: any, ctx: any) => Promise<Response>)(req, { params: Promise.resolve({ path: p }) });
      }, FORWARDING);
      const toEngine = calls.filter((c) => c.url.startsWith(STRAPI));
      assert.ok(toEngine.length > 0, `${method} ${p.join("/")} reached the engine`);
      for (const c of toEngine) {
        const names = Object.keys(c.headers).map((k) => k.toLowerCase());
        for (const name of Object.keys(FORWARDING)) assert.ok(!names.includes(name), `${method} ${c.url} carried ${name}`);
        assert.ok(!JSON.stringify(c.headers).includes("198.51.100.66") && !JSON.stringify(c.headers).includes("evil.test"), `${method} ${c.url}: ${JSON.stringify(c.headers)}`);
      }
    };
    // every kind of path the proxy passes on: a gated admin route (the internal secret goes with it), a write, a route pinned to the
    // workspace, and an uploaded file (the block type and icon lists go through the governed route, not this proxy)
    extra = summaryOf("acme");
    await sends("GET", ["api", "analytics", "summary"]);
    extra = null;
    await sends("PUT", ["api", "console", "branding"], JSON.stringify({ data: { primaryColor: "#123456" } }), { "content-type": "application/json" });
    await sends("GET", ["api", "search"]);
    await sends("GET", ["uploads", "a.png"]);
  });

  it("pins a route that takes ?tenant= to the session's workspace, and sends on nothing of the query that the route does not take", async () => {
    live("S30");
    extra = summaryOf("acme");
    const r = await call(`webx_cs=${mint(claims({ sid: "S30" }))}`, "GET", ["api", "analytics", "summary"], "?tenant=initech&range=30");
    assert.equal(r.status, 200);
    const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.ok(sent);
    assert.equal(sent!.url, `${STRAPI}/api/analytics/summary?tenant=acme`, "the workspace, and no other parameter: the summary takes none");
    assert.equal(sent!.headers["X-WebX-Acting-Tenant"], "acme");
  });

  it("passes on only the session's own workspace from the summary's switcher, and an answer that is for another workspace not at all", async () => {
    live("S37");
    const cookie = `webx_cs=${mint(claims({ sid: "S37" }))}`;
    extra = summaryOf("acme");
    const ok = await call(cookie, "GET", ["api", "analytics", "summary"]);
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.deepEqual(j.tenants, [{ key: "acme", name: "ACME" }], "acme's alone: not initech's, hooli's or globex's");
    assert.equal(j.scope, "acme");
    assert.equal(j.content.articles, 3, "and the counts as they came");
    // an engine that answers for another workspace, or for all of them, has the answer withheld, whole
    for (const scope of ["initech", "all", undefined]) {
      extra = (c) => (c.url.startsWith(`${STRAPI}/api/analytics/summary`) ? jsonRes({ ...(scope ? { scope } : {}), tenants: TENANTS.map((t) => ({ key: t.key, name: t.name })), content: { articles: 99 } }) : null);
      const wrong = await call(cookie, "GET", ["api", "analytics", "summary"]);
      assert.equal(wrong.status, 502, String(scope));
      assert.ok(!JSON.stringify(await wrong.json()).includes("initech"), `${scope}: nothing of it was passed on`);
    }
    // and the report, a file, has no list to cut
    extra = null;
    assert.equal((await call(cookie, "GET", ["api", "analytics", "report"], "?month=2026-11")).status, 200);
  });

  it("passes on only the session's own workspace from console/context, and the person, not the scheduler", async () => {
    live("S31");
    extra = (c) => (c.url.startsWith(`${STRAPI}/api/console/context`)
      ? jsonRes({ admin: { email: "scheduler@webx.local", isSuper: true }, tenants: TENANTS.map((t) => ({ key: t.key, name: t.name, brand: {} })) })
      : null);
    const r = await call(`webx_cs=${mint(claims({ sid: "S31" }))}`, "GET", ["api", "console", "context"]);
    const j = await r.json();
    assert.deepEqual(j.tenants.map((t: any) => t.key), ["acme"]);
    assert.equal(j.admin.email, "ann@acme.local");
    assert.equal(j.admin.isSuper, false);
  });

  it("refuses an upload (outside Strapi's document service) and a viewer's branding change", async () => {
    live("S32");
    const up = await call(`webx_cs=${mint(claims({ sid: "S32" }))}`, "POST", ["upload"], "", "x");
    assert.equal(up.status, 403);
    live("S33", { role: "viewer" });
    const put = await call(`webx_cs=${mint(claims({ sid: "S33", role: "viewer" }))}`, "PUT", ["api", "console", "branding"], "", "{}");
    assert.equal(put.status, 403);
    assert.ok(!calls.some((c) => c.method === "PUT" || c.url.endsWith("/upload")), "nothing reached Strapi");
  });

  it("an engine session's request goes on with the person's own token, the workspace theirs and what the route takes of the rest; an operator's goes as sent, naming the workspace they want", async () => {
    // who the engine says the two tokens are (the proxy asks, as every governed route does, before it sends anything on)
    const who = (token: string) => (c: Call) => {
      if (!c.url.startsWith(`${STRAPI}/admin/users/me`)) return null;
      const auth = c.headers.Authorization ?? c.headers.authorization;
      if (auth === `Bearer ${token}` && token === "person-token") return jsonRes({ data: { id: 41, email: "ann@acme.local", isActive: true, roles: [{ name: "Editor", code: "strapi-editor" }] } });
      if (auth === `Bearer ${token}` && token === "operator-token") return jsonRes({ data: { id: 1, email: "ops@webx.local", isActive: true, roles: [{ name: "Super Admin", code: "strapi-super-admin" }] } });
      return null;
    };
    extra = who("person-token");
    const r = await call("webx_session=person-token", "GET", ["api", "analytics", "summary"], "?tenant=initech&range=30");
    assert.equal(r.status, 200);
    const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.equal(sent?.url, `${STRAPI}/api/analytics/summary?tenant=acme`, "ann is acme's: the workspace she named is replaced by hers, and the summary takes nothing else");
    assert.equal(sent?.headers.Authorization, "Bearer person-token");
    calls = [];
    extra = who("operator-token");
    const op = await call("webx_session=operator-token", "GET", ["api", "analytics", "summary"], "?tenant=initech&range=30");
    assert.equal(op.status, 200);
    const sentOp = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.equal(sentOp?.url, `${STRAPI}/api/analytics/summary?tenant=initech&range=30`, "an operator is on no roster and names the workspace, and the query is as sent");
    assert.equal(sentOp?.headers.Authorization, "Bearer operator-token");
  });

  // The engine's own admin routes (strapi-cms/src/policies/admin-only.ts) ask a request, with the engine's MFA gate on (its default), for what
  // the gate asks of the admin panel: the internal secret, which only Studio's server holds.
  const GATED: [string, string[], string, string | undefined][] = [
    ["GET", ["api", "analytics", "summary"], "", undefined], ["GET", ["api", "analytics", "report"], "?month=2026-11", undefined],
    ["GET", ["api", "console", "context"], "", undefined], ["PUT", ["api", "console", "branding"], "", "{}"],
  ];
  const THE_BROWSERS = { "x-internal-secret": "what the browser sent" };

  it("sends the internal secret to the engine's admin routes it passes on, as the server's own and never as the browser's", async () => {
    live("S34");
    // console/context and the summary are cut down to the session's workspace on their way back, which needs the shape the engine gives them
    extra = (c) => (c.url.startsWith(`${STRAPI}/api/console/context`)
      ? jsonRes({ admin: { email: "scheduler@webx.local", isSuper: true }, tenants: TENANTS.map((t) => ({ key: t.key, name: t.name, brand: {} })) })
      : summaryOf("acme")(c));
    for (const [method, path, search, body] of GATED) {
      calls = [];
      const r = await call(`webx_cs=${mint(claims({ sid: "S34" }))}`, method, path, search, body, THE_BROWSERS);
      assert.equal(r.status, 200, path.join("/"));
      const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
      assert.ok(sent, path.join("/"));
      assert.equal(sent!.headers["X-Internal-Secret"], "internal-secret", `${path.join("/")}: the server's own secret`);
      assert.equal(sent!.headers["x-internal-secret"], undefined, `${path.join("/")}: and not a second one, the browser's`);
      assert.ok(!Object.values(sent!.headers).includes("what the browser sent"), path.join("/"));
    }
  });

  it("sends it on no other path of the proxy, and never the one the browser sent", async () => {
    live("S36");
    const others = [["api", "search"], ["api", "ai", "answer"], ["sitemap.xml"], ["robots.txt"], ["llms.txt"], ["uploads", "a.png"]];
    for (const path of others) {
      calls = [];
      await call(`webx_cs=${mint(claims({ sid: "S36" }))}`, "GET", path, "", undefined, THE_BROWSERS);
      const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
      assert.ok(sent, path.join("/"));
      assert.equal(sent!.headers["X-Internal-Secret"], undefined, path.join("/"));
      assert.ok(!Object.keys(sent!.headers).some((k) => k.toLowerCase() === "x-internal-secret"), `${path.join("/")}: no header of the secret at all`);
    }
  });

  // The block type editor, the page builder and the icon manager read their lists through the governed route
  // (BlockTypeEditor.tsx's listTypes): this proxy refuses the content-manager lists of block types and icons like the rest of it.
  it("passes on no path of the engine's content-manager, the block type and icon lists included", async () => {
    live("S44");
    for (const uid of ["api::block-type.block-type", "api::icon.icon", "api::page.page"]) {
      calls = [];
      const r = await call(`webx_cs=${mint(claims({ sid: "S44" }))}`, "GET", ["content-manager", "collection-types", uid], "?pageSize=100");
      assert.equal(r.status, 403, uid);
      assert.equal(calls.filter((c) => c.url.startsWith(STRAPI)).length, 0, `${uid}: nothing went to the engine`);
    }
  });

  it("does the same for a session of the engine's own, with the person's token beside it", async () => {
    extra = (c) => {
      if (!c.url.startsWith(`${STRAPI}/admin/users/me`)) return null;
      return (c.headers.Authorization === "Bearer person-token")
        ? jsonRes({ data: { id: 41, email: "ann@acme.local", isActive: true, roles: [{ name: "Editor", code: "strapi-editor" }] } }) : null;
    };
    for (const [method, path, search, body] of GATED) {
      calls = [];
      const r = await call("webx_session=person-token", method, path, search, body, THE_BROWSERS);
      assert.equal(r.status, 200, path.join("/"));
      const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
      assert.equal(sent?.headers.Authorization, "Bearer person-token", path.join("/"));
      assert.equal(sent?.headers["X-Internal-Secret"], "internal-secret", path.join("/"));
      assert.ok(!Object.values(sent!.headers).includes("what the browser sent"), path.join("/"));
    }
  });

  // A route that is for the session's own workspace is sent the workspace and what the route takes, and nothing else: the query is built,
  // not edited, so the workspace is named once and as one string (the engine's parser reads ?tenant[]=x as a list, and reads no more than
  // 1,000 parameters of a query), and a request of more parameters than a screen sends is refused whole.
  const strapiParses = (search: string) => require("qs").parse(search.replace(/^\?/, ""), { strictNullHandling: true, arrayLimit: 100, depth: 20 });
  const parameters = (n: number, prefix = "p") => Array.from({ length: n }, (_, i) => `${prefix}${i}=`).join("&");
  const SCREENS: [string[], string, string][] = [
    // the route, what a screen sends, and what is passed on
    [["api", "analytics", "summary"], "", "?tenant=acme"],
    [["api", "analytics", "report"], "?month=2026-11", "?tenant=acme&month=2026-11"],
    [["api", "console", "context"], "", "?tenant=acme"],
    [["api", "console", "branding"], "", "?tenant=acme"],
    [["api", "ai", "answer"], "?q=opening%20hours&locale=th", "?tenant=acme&q=opening+hours&locale=th"],
    [["api", "search"], "?q=opening%20hours&limit=10", "?tenant=acme&q=opening+hours&limit=10"],
    [["sitemap.xml"], "", "?tenant=acme"], [["robots.txt"], "", "?tenant=acme"], [["llms.txt"], "", "?tenant=acme"],
  ];
  const contextOrSummary = (c: Call) => (c.url.startsWith(`${STRAPI}/api/console/context`)
    ? jsonRes({ admin: { email: "scheduler@webx.local", isSuper: true }, tenants: TENANTS.map((t) => ({ key: t.key, name: t.name, brand: {} })) })
    : summaryOf("acme")(c));

  it("is for one workspace however the query writes another: the pin is not one parameter of many", async () => {
    // the engine's own parser reads a repeated or bracketed key as a list or an object, which is why the query is built here
    assert.deepEqual(strapiParses("tenant[]=initech&tenant=acme").tenant, ["initech", "acme"]);
    assert.deepEqual(strapiParses("tenant[x]=initech").tenant, { x: "initech" });
    live("S38");
    extra = contextOrSummary;
    const hostile = "tenant[]=initech&tenant[0]=initech&tenant[x]=initech&tenant=initech&tenant=hooli&Tenant=initech&other=1&" + parameters(30);
    for (const [path, sends, passes] of SCREENS) {
      calls = [];
      const r = await call(`webx_cs=${mint(claims({ sid: "S38" }))}`, "GET", path, "?" + hostile + (sends ? "&" + sends.slice(1) : ""));
      assert.equal(r.status, 200, path.join("/"));
      const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
      assert.ok(sent, path.join("/"));
      assert.equal(sent!.url, `${STRAPI}/${path.join("/")}${passes}`, `${path.join("/")}: the workspace and what the route takes`);
      assert.equal(strapiParses(new URL(sent!.url).search).tenant, "acme", `${path.join("/")}: one string, as the engine reads it`);
      assert.equal(sent!.headers["X-WebX-Acting-Tenant"], "acme", path.join("/"));
    }
  });

  it("passes a name a route takes once, as the first value sent: a second value would reach the engine as a list", async () => {
    live("S43");
    extra = contextOrSummary;
    const cookie = `webx_cs=${mint(claims({ sid: "S43" }))}`;
    for (const [path, sends, passes] of [
      [["api", "analytics", "report"], "?month=2026-11&month=2026-12&month[]=2026-10", "?tenant=acme&month=2026-11"],
      [["api", "search"], "?q=one&q=two&limit=5&limit=500&types[]=a", "?tenant=acme&q=one&limit=5"],
    ] as [string[], string, string][]) {
      calls = [];
      assert.equal((await call(cookie, "GET", path, sends)).status, 200, path.join("/"));
      const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
      assert.equal(sent?.url, `${STRAPI}/${path.join("/")}${passes}`, path.join("/"));
      for (const value of Object.values(strapiParses(new URL(sent!.url).search))) assert.equal(typeof value, "string", `${path.join("/")}: every value is one string`);
    }
  });

  it("refuses a query of more parameters than any screen sends, before anything is read of it or sent on: 50 are passed, 51 are not", async () => {
    live("S39");
    extra = contextOrSummary;
    const cookie = `webx_cs=${mint(claims({ sid: "S39" }))}`;
    for (const [path] of SCREENS) {
      for (const [what, n, status] of [["50 parameters", 50, 200], ["51", 51, 400], ["1,000", 1000, 400], ["10,000", 10_000, 400]] as const) {
        calls = [];
        const r = await call(cookie, "GET", path, "?tenant[]=initech&" + parameters(n - 1));
        assert.equal(r.status, status, `${path.join("/")}: ${what}`);
        if (status === 400) {
          assert.equal(calls.length, 0, `${path.join("/")}: ${what}: nothing was asked of anyone`);
        } else {
          const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/${path.join("/")}`));
          assert.equal(strapiParses(new URL(sent!.url).search).tenant, "acme", `${path.join("/")}: ${what}`);
        }
      }
    }
    // a repeated name counts each time, and a route that is not pinned is held to it too
    calls = [];
    assert.equal((await call(cookie, "GET", ["uploads", "a.png"], "?" + parameters(51))).status, 400);
    assert.equal((await call(cookie, "GET", ["api", "analytics", "summary"], "?" + Array.from({ length: 51 }, () => "tenant=initech").join("&"))).status, 400);
    assert.equal(calls.length, 0);
  });

  it("has no route to upload through: a file goes up by the media library, which says whose it is", async () => {
    live("S40");
    const cookie = `webx_cs=${mint(claims({ sid: "S40" }))}`;
    for (const method of ["POST", "PUT", "DELETE", "GET"]) {
      for (const search of ["", "?id=7"]) {
        const r = await call(cookie, method, ["upload"], search, method === "GET" ? undefined : "x");
        assert.equal(r.status, 403, `${method} upload${search}`);
      }
    }
    assert.ok(!calls.some((c) => c.url.startsWith(`${STRAPI}/upload`)), "nothing reached the engine's upload plugin");
  });

  it("counts a workspace's items for the plan with the scheduler's token and the internal secret, which the dashboard route asks for", async () => {
    live("S35");
    calls = [];
    await inRequest(`webx_cs=${mint(claims({ sid: "S35" }))}`, () => lib.gov.contentUsageFor("acme"));
    const sent = calls.find((c) => c.url.startsWith(`${STRAPI}/api/analytics/summary`));
    assert.ok(sent, "the count asked the dashboard");
    assert.equal(sent!.url, `${STRAPI}/api/analytics/summary?tenant=acme`);
    assert.equal(sent!.headers.Authorization, "Bearer scheduler-token");
    assert.equal(sent!.headers["X-Internal-Secret"], "internal-secret");
  });
});

// ---- the rest ------------------------------------------------------------------------------------------------------------

describe("startup checks for the switch", () => {
  it("off needs nothing; both and control need the address and the broker credential, which is not the service token", () => {
    assert.deepEqual(lib.checks.identityProblems({}), []);
    assert.deepEqual(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "off" }), []);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "on" }).join(), /must be off, both or control/);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: "http://c" }).join(), /WEBX_CONTROL_AUTH_TOKEN/);
    assert.match(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "control", WEBX_CONTROL_URL: "http://c", WEBX_CONTROL_AUTH_TOKEN: "x", WEBX_CONTROL_SERVICE_TOKEN: "x" }).join(), /must not be the same/);
    assert.deepEqual(lib.checks.identityProblems({ WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: "http://c", WEBX_CONTROL_AUTH_TOKEN: "x", WEBX_CONTROL_SERVICE_TOKEN: "y" }), []);
    assert.throws(() => lib.checks.assertSafeToStart({ WEBX_CONTROL_IDENTITY: "both" }), /will not start/);
  });
});

describe("where a sign-in goes back to", () => {
  it("a path of this site, never another site", () => {
    const base = "https://studio.example.org/api/auth/sso/callback";
    assert.equal(lib.id.safeNext("/content?x=1#a", base), "/content?x=1#a");
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example/", "javascript:alert(1)", "", null, undefined]) {
      assert.equal(lib.id.safeNext(bad as any, base), "/dashboard", String(bad));
    }
  });
});

// ---- queries, redirects, tokens, and what a session made by webx-control may reach -------------------------------------------------

describe("queries, redirects and tokens", () => {
  it("a list query names fields and operators from a fixed set, and refuses anything that would change the query", () => {
    const bq = lib.cms.buildQuery;
    assert.equal(bq({ filter: [{ field: "tenant.key", op: "eq", value: "a b&c" }], sort: "updatedAt:desc", status: "published", page: 2 }),
      "?page=2&sort=updatedAt%3Adesc&status=published&filters[tenant][key][$eq]=a%20b%26c");
    const bad: any[] = [
      { filter: [{ field: "name", op: "eq]=x&filters[key][$eq]=initech&filters[x][$eq", value: "y" }] },
      { filter: [{ field: "key][$eq]=initech&filters[x", op: "eq", value: "y" }] },
      { sort: "title&filters[tenant][key][$eq]=initech" },
      { status: "published&filters[tenant][key][$eq]=initech" },
      { page: "1&x=y" },
    ];
    for (const q of bad) assert.throws(() => bq(q), (e: any) => e.status === 400, JSON.stringify(q));
  });

  it("where a sign-in goes back to is checked as the browser resolves it", () => {
    const base = "https://studio.example.org/api/auth/sso/callback";
    for (const bad of ["/.//evil.example/x", "/%2e//evil.example/x", "/a/..//evil.example/x", "/./\\evil.example"]) {
      assert.equal(lib.id.safeNext(bad, base), "/dashboard", bad);
    }
    assert.equal(lib.id.safeNext("/content/./x?y=1", base), "/content/x?y=1");
  });

  it("a signature written differently from webx-control's encoding is refused (no malleable tokens)", async () => {
    const token = mint(claims());
    const [h, c, s] = token.split(".");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const i = alphabet.indexOf(s[s.length - 1]);
    // 64 bytes in base64url end in a character whose low 4 bits are unused: another one with the same high bits decodes the same
    const twin = alphabet[(i & ~15) | ((i + 1) & 15)];
    assert.notEqual(twin, s[s.length - 1]);
    assert.deepEqual(Buffer.from(s.slice(0, -1) + twin, "base64url"), Buffer.from(s, "base64url"));
    assert.deepEqual(await lib.core.verifyAccessToken(`${h}.${c}.${s.slice(0, -1)}${twin}`, keyFor, now()), { ok: false, why: "bad signature" });
  });

  it("a token is refused when the session's person, role, custom role or super-admin flag is no longer what it says", async () => {
    const v = await lib.core.verifyAccessToken(mint(claims()), keyFor, now());
    assert.ok(v.ok);
    if (!v.ok) return;
    const st = { active: true, reason: null, tenantKey: "acme", scope: "full", mfa: false, uid: "12", role: "editor", crole: null, sa: false, workspaces: [] };
    assert.equal(lib.core.tokenMatchesSession(v.claims, st), true);
    for (const [k, val] of [["uid", "13"], ["role", "admin"], ["crole", "reviewer"], ["sa", true]] as const) {
      assert.equal(lib.core.tokenMatchesSession(v.claims, { ...st, [k]: val }), false, k);
    }
  });

  it("a status check on its way when a session is forgotten (logout, switch) does not put the old answer back", async () => {
    let release: () => void = () => {};
    let n = 0;
    const cache = lib.core.createStatusCache(async () => {
      n++;
      if (n === 1) await new Promise<void>((r) => { release = r; });
      return { active: true, reason: null, tenantKey: "acme", scope: "full", mfa: false, uid: "12", role: "editor", crole: null, sa: false, workspaces: [] };
    });
    const first = cache.get("F1");
    await new Promise((r) => setTimeout(r, 5));
    cache.forget("F1");
    release();
    await first;
    await cache.get("F1");
    assert.equal(n, 2, "asked again: the answer to the question from before the logout was not kept");
  });

  it("refreshes share one answer only while it is on its way; the old token shown after that goes to webx-control", async () => {
    let n = 0;
    extra = (c) => (c.url.endsWith("/internal/sessions/refresh") ? (n++, jsonRes({ data: { sessionId: "S5", accessToken: "a", accessExpiresAt: 1, refreshToken: "S5.new" } })) : null);
    const b = lib.core.createBroker({ mode: "both", baseUrl: CONTROL, token: BROKER });
    await b.refresh("S5.old");
    await b.refresh("S5.old");
    assert.equal(n, 2);
  });

  it("an issuer given as a discovery document's address is refused (an OIDC mix-up could claim another provider)", async () => {
    const { issuerIsDiscoveryAddress } = await import("../lib/oidc");
    assert.equal(issuerIsDiscoveryAddress("https://evil.example/x/.well-known/openid-configuration"), true);
    assert.equal(issuerIsDiscoveryAddress("https://idp.example/realms/acme"), false);
  });
});

describe("what a session made by webx-control may reach", () => {
  const cookie = (token: string) => `webx_cs=${token}`;
  const sent = (part: string) => calls.filter((c) => c.url.includes(part));

  it("only the workspace-scoped types and bookkeeping: an MFA enrolment or an SSO credential is refused before Strapi is asked", async () => {
    live("S50");
    await inRequest(cookie(mint(claims({ sid: "S50" }))), async () => {
      for (const uid of ["api::mfa-enrollment.mfa-enrollment", "api::sso-credential.sso-credential"]) {
        await assert.rejects(lib.gov.governed.list(uid), (e: any) => e.status === 403, uid);
        await assert.rejects(lib.gov.governed.update(uid, "m1", { enabled: false }), (e: any) => e.status === 403, uid);
      }
      // a name that is none of a workspace's content types (an engine's own users, say) is refused by its shape, sooner still (lib/cms/engineRef.ts)
      for (const uid of ["plugin::users-permissions.user", "admin::user"]) {
        await assert.rejects(lib.gov.governed.list(uid), (e: any) => e.status === 400, uid);
        await assert.rejects(lib.gov.governed.update(uid, "m1", { enabled: false }), (e: any) => e.status === 400, uid);
      }
      assert.equal(sent("mfa-enrollment").length + sent("sso-credential").length + sent("users-permissions").length, 0);
      await assert.doesNotReject(lib.gov.governed.list("api::article.article"));
    });
  });

  it("every type Strapi keeps to a workspace (its SCOPED) is reachable; what visitors searched for, to read only", async () => {
    const source = readFileSync(join(__dirname, "../../strapi-cms/src/index.ts"), "utf8");
    const set = /export const SCOPED = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1].replace(/\/\/.*$/gm, "") ?? "";
    const scoped = [...set.matchAll(/'(api::[a-z-]+\.[a-z-]+)'/g)].map((m) => m[1]);
    assert.ok(scoped.length > 20 && scoped.includes("api::dataset.dataset") && scoped.includes("api::search-stat.search-stat"), `Strapi's SCOPED was read: ${scoped.length}`);
    live("S590");
    await inRequest(cookie(mint(claims({ sid: "S590" }))), async () => {
      for (const uid of scoped) await assert.doesNotReject(lib.gov.governed.list(uid), uid);
      const uid = "api::search-stat.search-stat";
      for (const write of [() => lib.gov.governed.create(uid, { query: "x" }), () => lib.gov.governed.update(uid, "s1", { count: 0 }), () => lib.gov.governed.remove(uid, "s1")]) {
        await assert.rejects(write(), (e: any) => e.status === 403 && /not available with this sign-in/.test(e.message));
      }
    });
  });

  it("a cookie whose session is no longer good is a 401 everywhere, never the old rules (and never unscoped)", async () => {
    live("S51", { active: false, reason: "revoked: logout" });
    await inRequest(cookie(mint(claims({ sid: "S51", sub: "zed@ops.local", sa: true, role: null }))), async () => {
      await assert.rejects(lib.gov.requireUser(), (e: any) => e.status === 401);
      await assert.rejects(lib.gov.resolveRequestTenantKey(), (e: any) => e.status === 401);
      assert.equal(await lib.auth.engineAuth(), null);
      // the workspace asked for directly, as a request does after it found the person while the session was still good (a session
      // that ends between the two looks): never the roster's answer, which for a person on no roster is "unscoped"
      await assert.rejects(lib.gov.resolveEffectiveTenant("zed@ops.local"), (e: any) => e.status === 401);
    });
  });

  it("the proxy looks at the session once, refuses a cookie with no good session, and refuses segments that climb out", async () => {
    const proxy = (cookieHeader: string, path: string[]) => inRequest(cookieHeader, async () => {
      const req = new lib.NextRequest(`http://studio.test/api/strapi/${path.map(encodeURIComponent).join("/")}`, { method: "GET", headers: { cookie: cookieHeader } });
      return (lib.proxy as any).GET(req, { params: Promise.resolve({ path }) }) as Promise<Response>;
    });
    live("S52", { active: false });
    assert.equal((await proxy(cookie(mint(claims({ sid: "S52" }))), ["api", "analytics", "summary"])).status, 401);
    live("S53");
    calls = [];
    for (const path of [["uploads", "../api/console/export"], ["uploads", ".."], ["uploads", "a/b"], ["uploads", "a\\b"]]) {
      assert.equal((await proxy(cookie(mint(claims({ sid: "S53" }))), path)).status, 400, path.join("|"));
    }
    assert.equal(calls.filter((c) => c.url.startsWith(STRAPI)).length, 0, "nothing reached Strapi");
    assert.equal((await proxy(cookie(mint(claims({ sid: "S53" }))), ["uploads", "image_1a2b.png"])).status, 200);
    // a name the table of allowed paths does not hold is refused (403), whatever an object's own names are
    calls = [];
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
      assert.equal((await proxy(cookie(mint(claims({ sid: "S53" }))), [name])).status, 403, name);
    }
    assert.equal(calls.filter((c) => c.url.startsWith(STRAPI)).length, 0, "nothing reached Strapi");
  });

  it("releases and menu items are written only by someone who may write content; the workspace's settings, field policies and custom roles only by its administrator", async () => {
    live("S54", { role: "viewer" });
    await inRequest(cookie(mint(claims({ sid: "S54", role: "viewer" }))), async () => {
      await assert.rejects(lib.gov.governed.create("api::release.release", { name: "x" }), (e: any) => e.status === 403 && /cannot create content/.test(e.message));
      await assert.rejects(lib.gov.governed.create("api::menu-item.menu-item", { label: "x" }), (e: any) => e.status === 403 && /cannot create content/.test(e.message));
    });
    live("S55");
    await inRequest(cookie(mint(claims({ sid: "S55" }))), async () => {
      for (const uid of ["api::tenant.tenant", "api::field-policy.field-policy", "api::custom-role.custom-role"]) {
        await assert.rejects(lib.gov.assertControlContentWrite(uid, "change it"), (e: any) => e.status === 403 && /Only an administrator/.test(e.message), uid);
      }
      await assert.rejects(lib.gov.assertControlManager("add people"), (e: any) => e.status === 403);
      await assert.rejects(lib.gov.governed.auth.listRoles("initech"), (e: any) => e.status === 403, "another workspace's roles");
    });
    live("S56", { role: "admin" });
    await inRequest(cookie(mint(claims({ sid: "S56", role: "admin" }))), async () => {
      await assert.doesNotReject(lib.gov.assertControlManager("add people"));
    });
    live("S57", { role: "admin", crole: "reviewer" });
    await inRequest(cookie(mint(claims({ sid: "S57", role: "admin", crole: "reviewer" }))), async () => {
      await assert.rejects(lib.gov.assertControlManager("add people"), (e: any) => e.status === 403, "an admin narrowed by a custom role does not manage (D22)");
    });
  });

  it("a background job that writes content is started only by someone who may write content", async () => {
    live("S58", { role: "viewer" });
    await inRequest(cookie(mint(claims({ sid: "S58", role: "viewer" }))), async () => {
      await assert.rejects(lib.gov.assertControlJobLevel("draft"), (e: any) => e.status === 403);
      await assert.rejects(lib.gov.assertControlJobLevel("draft_submit"), (e: any) => e.status === 403);
      await assert.doesNotReject(lib.gov.assertControlJobLevel("read"));
    });
    live("S59");
    await inRequest(cookie(mint(claims({ sid: "S59" }))), async () => {
      await assert.doesNotReject(lib.gov.assertControlJobLevel("draft_submit"));
    });
  });

  // ---- C4 step 8: Strapi believes who is acting from webx-control's signed token
  it("a call for a person signed in through webx-control carries webx-control's signed token, asked once a minute", async () => {
    live("S60");
    let minted = 0;
    extra = (c) => {
      if (c.url !== `${CONTROL}/internal/engine-token`) return null;
      minted++;
      assert.equal(c.headers.Authorization, `Bearer ${BROKER}`, "with the broker credential");
      assert.deepEqual(JSON.parse(c.body || "{}"), { sessionId: "S60", tenantKey: "acme" });
      return jsonRes({ data: { token: "signed-acting-token", expiresAt: now() + 60 } });
    };
    try {
      await inRequest(cookie(mint(claims({ sid: "S60" }))), async () => {
        const auth = await lib.auth.engineAuth();
        assert.deepEqual(auth, { credential: "scheduler-token", acting: { email: "ann@acme.local", tenantKey: "acme", token: "signed-acting-token" } });
        const h = lib.auth.engineAuthHeaders("strapi", auth!);
        assert.equal(h["X-WebX-Acting"], "signed-acting-token");
        assert.equal(h["X-WebX-Acting-Email"], "ann@acme.local", "the old headers beside it, for a Strapi from before step 8");
        await lib.auth.engineAuth();
        assert.equal(minted, 1, "kept until shortly before it ends");
      });
    } finally {
      extra = null;
    }
  });

  // ---- C4 step 9: WordPress believes who is acting from webx-control's signed token alone
  it("where WordPress checks the token, a session in a WordPress workspace reaches it on the service account, with the token only", async () => {
    process.env.WEBX_WORDPRESS_CHECKS_ACTING = "1";
    live("S64", { tenantKey: "hooli", workspaces: [{ key: "hooli", role: "editor" }] });
    extra = (c) => {
      if (c.url !== `${CONTROL}/internal/engine-token`) return null;
      assert.deepEqual(JSON.parse(c.body || "{}"), { sessionId: "S64", tenantKey: "hooli" });
      return jsonRes({ data: { token: "wp-acting-token", expiresAt: now() + 60 } });
    };
    try {
      await inRequest(cookie(mint(claims({ sid: "S64", tid: "hooli" }))), async () => {
        const auth = await lib.auth.engineAuth("wordpress");
        assert.equal(auth?.credential, Buffer.from("wpadmin:wp-app-password").toString("base64"), "the WordPress service account's");
        const h = lib.auth.engineAuthHeaders("wordpress", auth!);
        assert.equal(h.Authorization, `Basic ${auth!.credential}`);
        assert.equal(h["X-WebX-Acting"], "wp-acting-token");
        assert.equal(h["X-WebX-Acting-Email"], undefined, "WordPress believes the signed token alone");
        await lib.gov.governed.list("wp:post");
        const sent = calls.find((c) => c.url.startsWith(`${WP}/wp/v2/posts`));
        assert.ok(sent, "the list reached WordPress");
        assert.equal(sent!.headers["X-WebX-Acting"], "wp-acting-token");
        assert.equal(new URL(sent!.url).searchParams.get("wtenant"), "7", "and Studio still asks for the workspace's own");
        // a Strapi type is not this workspace's
        await assert.rejects(lib.gov.governed.list("api::article.article"), (e: any) => e.status === 403);
      });
      // without a token WordPress could not tell who is acting, and the call would be the scheduler's: no credential at all
      live("S65", { tenantKey: "hooli" });
      extra = (c) => (c.url === `${CONTROL}/internal/engine-token` ? jsonRes({ error: "down" }, 503) : null);
      await inRequest(cookie(mint(claims({ sid: "S65", tid: "hooli" }))), async () => {
        assert.equal(await lib.auth.engineAuth("wordpress"), null);
        await assert.rejects(lib.gov.governed.list("wp:post"), (e: any) => e.status === 401);
      });
      // and the role is WordPress's to apply then: an author may write, a viewer may not (as for Strapi with step 8)
      live("S66", { tenantKey: "hooli", role: "author" });
      await inRequest(cookie(mint(claims({ sid: "S66", tid: "hooli", role: "author" }))), async () => {
        await assert.doesNotReject(lib.gov.assertControlContentWrite("wp:post", "create content"));
      });
      live("S67", { tenantKey: "hooli", role: "viewer" });
      await inRequest(cookie(mint(claims({ sid: "S67", tid: "hooli", role: "viewer" }))), async () => {
        await assert.rejects(lib.gov.assertControlContentWrite("wp:post", "create content"), (e: any) => e.status === 403);
      });
    } finally {
      delete process.env.WEBX_WORDPRESS_CHECKS_ACTING;
      extra = null;
    }
  });

  // ---- R3: a Rust workspace, reached only through webx-control, on its own write token and the person's token
  it("a Rust workspace is opened only where the operator says the engine checks the token, on its own write token with the token", async () => {
    live("S72", { tenantKey: "globex", workspaces: [{ key: "globex", role: "editor" }] });
    await inRequest(cookie(mint(claims({ sid: "S72", tid: "globex" }))), async () => {
      await assert.rejects(lib.gov.governed.list("api::faq.faq"), (e: any) => e.status === 409, "not before the switch");
    });
    process.env.WEBX_RUST_CHECKS_ACTING = "1";
    process.env.WEBX_RUST_URL = RUST;
    let credential: Response = jsonRes({ data: { tenantKey: "globex", kind: "rust", principal: "studio", secret: "globex-write-token" } });
    extra = (c) => {
      if (c.url === `${CONTROL}/internal/engines/globex/credential/rust`) return credential.clone();
      if (c.url === `${CONTROL}/internal/engine-token`) return jsonRes({ data: { token: "acting-for-globex", expiresAt: now() + 60 } });
      return null;
    };
    try {
      lib.wc.forgetWorkspaceCredential("globex", "rust");
      await inRequest(cookie(mint(claims({ sid: "S72", tid: "globex" }))), async () => {
        await lib.gov.governed.list("api::faq.faq");
        const sent = calls.find((c) => c.url.startsWith(`${RUST}/write/faqs`));
        assert.ok(sent, "the list reached the Rust engine");
        assert.equal(sent!.headers.Authorization, "Bearer globex-write-token", "on the workspace's own write token");
        assert.equal(sent!.headers["X-WebX-Acting"], "acting-for-globex", "for the person");
        assert.ok(!/tenant/.test(decodeURIComponent(sent!.url)), "the engine scopes by its token: no tenant filter is sent");
      });
      // no write token of its own in webx-control: nothing at all (a Rust workspace has no shared account)
      credential = jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
      lib.wc.forgetWorkspaceCredential("globex", "rust");
      live("S73", { tenantKey: "globex", workspaces: [{ key: "globex", role: "editor" }] });
      await inRequest(cookie(mint(claims({ sid: "S73", tid: "globex" }))), async () => {
        await assert.rejects(lib.gov.governed.list("api::faq.faq"), (e: any) => e.status === 401);
      });
    } finally {
      delete process.env.WEBX_RUST_CHECKS_ACTING;
      delete process.env.WEBX_RUST_URL;
      extra = null;
      lib.wc.forgetWorkspaceCredential("globex", "rust");
    }
  });

  // ---- C4 step 10: a workspace's own service account, from webx-control
  it("a workspace with a service account of its own is called on that account, with the token; none at all without one", async () => {
    let credential: Response | null = jsonRes({ data: { tenantKey: "acme", kind: "strapi", principal: "svc-acme@svc.webx.internal", secret: "svc-secret" } });
    let token: Response | null = null;
    extra = (c) => {
      if (c.url === `${CONTROL}/internal/engines/acme/credential/strapi`) {
        assert.equal(c.headers.Authorization, `Bearer ${BROKER}`, "with the broker credential");
        return credential!.clone();
      }
      if (c.url === `${CONTROL}/internal/engine-token`) return (token ?? jsonRes({ data: { token: "acting-for-acme", expiresAt: now() + 60 } })).clone();
      if (c.url === `${STRAPI}/admin/login` && JSON.parse(c.body || "{}").email === "svc-acme@svc.webx.internal") {
        assert.equal(JSON.parse(c.body || "{}").password, "svc-secret");
        return jsonRes({ data: { token: "svc-acme-token", user: { email: "svc-acme@svc.webx.internal" } } });
      }
      return null;
    };
    const ask = async (sid: string) => {
      lib.wc.forgetWorkspaceCredential("acme", "strapi");
      live(sid);
      return inRequest(cookie(mint(claims({ sid }))), () => lib.auth.engineAuth());
    };
    try {
      const own = await ask("S68");
      assert.equal(own?.credential, "svc-acme-token", "the workspace's own account");
      assert.equal(own?.acting?.token, "acting-for-acme");
      // the engines refuse it without a token: no call at all then, never the shared account instead
      token = jsonRes({ error: "down" }, 503);
      assert.equal(await ask("S69"), null);
      token = null;
      // webx-control cannot be asked for it: refused too
      credential = jsonRes({ error: "broken" }, 500);
      assert.equal(await ask("S70"), null);
      // a workspace with none keeps the shared account (the rollback)
      credential = jsonRes({ data: null, error: { status: 404, details: { reason: "not_found" } } }, 404);
      assert.equal((await ask("S71"))?.credential, "scheduler-token");
    } finally {
      extra = null;
      lib.wc.forgetWorkspaceCredential("acme", "strapi");
    }
  });

  it("where Strapi checks the token, an author writes whatever their Strapi account is, and a viewer still does not", async () => {
    process.env.WEBX_ENGINE_CHECKS_ACTING = "1";
    try {
      live("S61", { role: "author" });
      await inRequest(cookie(mint(claims({ sid: "S61", role: "author" }))), async () => {
        await assert.doesNotReject(lib.gov.assertControlContentWrite("api::article.article", "create content"));
      });
      live("S62", { role: "viewer" });
      await inRequest(cookie(mint(claims({ sid: "S62", role: "viewer" }))), async () => {
        await assert.rejects(lib.gov.assertControlContentWrite("api::article.article", "create content"), (e: any) => e.status === 403);
      });
    } finally {
      delete process.env.WEBX_ENGINE_CHECKS_ACTING;
    }
    live("S63", { role: "author" });
    await inRequest(cookie(mint(claims({ sid: "S63", role: "author" }))), async () => {
      await assert.rejects(lib.gov.assertControlContentWrite("api::article.article", "create content"), (e: any) => e.status === 403, "without it, as in step 6");
    });
  });
});
