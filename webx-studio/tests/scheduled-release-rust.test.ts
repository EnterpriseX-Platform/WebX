// Scheduled publishing on the Rust engine (lib/cms/governance.ts: vouchForRelease, releasePublisher, processDueReleases; webx-control/
// src/release_grants.rs). A release that falls due runs with nobody signed in, and the Rust engine takes a write only for a person: so
// on a Rust workspace a release publishes as the person who scheduled it. Scheduling needs their own session (webx-control keeps a grant
// for the release in their name, or refuses), and when it falls due webx-control makes the engine's token out to whoever the grant names,
// as they stand then. Checked here: what Studio asks webx-control and in what order, that a refusal leaves the release as it was, what
// the engine is sent (the workspace's write token and the release's acting token), why a release fails, and that nothing goes to the
// scheduler's Strapi in its place.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.rel.test";
const CONTROL = "http://control.rel.test";
const RUST = "http://rust.rel.test";
const BROKER = "broker-credential-for-tests";
const SERVICE = "service-token-for-tests";
const WRITE_TOKEN = "globex-write-token";
const RELEASE = "api::release.release";

// ---- the signing key and a session's access token, as webx-control makes them ---------------------------------------------
const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function accessToken(over: Record<string, unknown> = {}): string {
  const t = now();
  const claims = {
    iss: "webx-control", aud: "webx-studio", sub: "ann@globex.local", uid: "12", name: "Ann", sid: "S1", tid: "globex", role: "editor", crole: null,
    sa: false, superAdmin: false, mfa: false, amr: ["pwd"], scope: "full", tenants: [{ key: "globex", role: "editor" }],
    iat: t, nbf: t, exp: t + 900, jti: "j-" + Math.random().toString(36).slice(2), ...over,
  };
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: KID });
  const c = b64(claims);
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), KEY).toString("base64url")}`;
}
const cookieOf = (token: string) => `webx_cs=${token}`;
const live = (sid: string, over: Record<string, unknown> = {}) =>
  statuses.set(sid, { sessionId: sid, active: true, reason: null, tenantKey: "globex", scope: "full", mfa: false, uid: "12", role: "editor", crole: null, sa: false, workspaces: [{ key: "globex", role: "editor" }], ...over });

// ---- every call the code makes goes here --------------------------------------------------------------------------------------
type Call = { url: string; method: string; headers: Record<string, string>; body?: any };
let calls: Call[] = [];
const statuses = new Map<string, Record<string, unknown>>();
let rows = new Map<string, any>(); // the release rows webx-control holds
let grants = new Map<string, { ownerEmail: string; scheduledAt: string }>(); // `${tenant}/${release}`
let audit: any[] = [];
let published: { id: string; authorization: string; acting: string }[] = [];
let member: any | null = null;
let writeToken: string | null = WRITE_TOKEN;
let grantRefusal: Response | null = null; // what webx-control answers when a person vouches
let tokenAnswer: (body: any) => Response = () => jsonRes({ data: null, error: { status: 500, message: "no answer set" } }, 500);
const TENANTS = [
  { key: "acme", name: "ACME", engine: "strapi", adminEmails: [] },
  { key: "globex", name: "GLOBEX", engine: "rust", adminEmails: [] },
];
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (status: number, reason: string, message: string) => jsonRes({ data: null, error: { status, message, details: { reason } } }, status);
const missing = (what = "not found") => refusal(404, "not_found", what);
const realFetch = globalThis.fetch;

function control(call: Call): Response {
  const url = new URL(call.url);
  const p = url.pathname;
  const m = call.method;
  let r: RegExpExecArray | null;
  if (p === "/.well-known/jwks.json") return jsonRes({ keys: [{ ...JWK, kid: KID, alg: "EdDSA", use: "sig" }] });
  if ((r = /^\/internal\/sessions\/([^/]+)$/.exec(p)) && m === "GET") {
    const s = statuses.get(decodeURIComponent(r[1]));
    return s ? jsonRes({ data: s }) : missing();
  }
  if (p === "/internal/records/release" && m === "GET") {
    const data = [...rows.values()].filter((x) => x.state === "scheduled");
    return jsonRes({ data, meta: { pagination: { total: data.length, pageCount: 1 } } });
  }
  if ((r = /^\/internal\/records\/release\/([^/]+)$/.exec(p))) {
    const id = decodeURIComponent(r[1]);
    if (m === "GET") return rows.has(id) ? jsonRes({ data: rows.get(id) }) : missing();
    if (m === "PUT" && rows.has(id)) { rows.set(id, { ...rows.get(id), ...call.body.data }); return jsonRes({ data: rows.get(id) }); }
    if (m === "DELETE") { rows.delete(id); return jsonRes({ data: null }); }
  }
  if (p.startsWith("/internal/records/review")) return jsonRes({ data: [], meta: { pagination: { total: 0, pageCount: 1 } } });
  if (p === "/internal/audit" && m === "POST") { audit.push(call.body?.data ?? call.body); return jsonRes({ data: call.body }); }
  if ((r = /^\/internal\/tenants\/([^/]+)\/release-grants\/([^/]+)$/.exec(p))) {
    const k = `${r[1]}/${decodeURIComponent(r[2])}`;
    if (m === "PUT") {
      assert.ok(call.headers["X-WebX-Access-Token"], "a person's own token goes with it");
      if (grantRefusal) return grantRefusal.clone();
      grants.set(k, { ownerEmail: "ann@globex.local", scheduledAt: call.body.scheduledAt });
      return jsonRes({ data: { tenantKey: r[1], releaseId: r[2], ownerEmail: "ann@globex.local", scheduledAt: call.body.scheduledAt } });
    }
    if (m === "GET") return grants.has(k) ? jsonRes({ data: { tenantKey: r[1], releaseId: r[2], ...grants.get(k) } }) : missing();
    if (m === "DELETE") return grants.delete(k) ? jsonRes({ data: null }) : missing();
  }
  if (/^\/internal\/tenants\/[^/]+\/settings$/.test(p)) return jsonRes({ data: { tenantKey: "globex", mode: "both" } });
  if ((r = /^\/internal\/tenants\/globex\/members\/(.+)$/.exec(p)) && m === "GET") return member ? jsonRes({ data: member }) : missing();
  if (p === "/internal/engines/globex/credential/rust" && m === "GET") {
    return writeToken ? jsonRes({ data: { tenantKey: "globex", kind: "rust", principal: "studio", secret: writeToken } }) : missing();
  }
  if (p === "/internal/engine-token" && m === "POST") return tokenAnswer(call.body);
  return refusal(404, "not_found", `unexpected ${m} ${p}`);
}

function rust(call: Call): Response {
  const p = new URL(call.url).pathname;
  if (p === "/write/_types") return jsonRes({ data: [{ uid: "api::faq.faq", pluralName: "faqs", singularName: "faq", name: "FAQ", kind: "collectionType" }] });
  // an entry can be read by the person who names it in a release (a release names only entries its writer can read)
  const one = /^\/write\/faqs\/([^/]+)$/.exec(p);
  if (one && call.method === "GET") return jsonRes({ data: { documentId: decodeURIComponent(one[1]), title: "FAQ" } });
  const r = /^\/write\/faqs\/([^/]+)\/publish$/.exec(p);
  if (r && call.method === "POST") {
    const id = decodeURIComponent(r[1]);
    // the engine refuses what it will not publish for this person (its own rules: acting.rs, and a type that is not theirs)
    if (id.startsWith("bad")) return jsonRes({ data: null, error: { status: 403, message: "this person may not publish that entry" } }, 403);
    published.push({ id, authorization: call.headers.Authorization, acting: call.headers["X-WebX-Acting"] });
    return jsonRes({ data: {} });
  }
  return jsonRes({ data: null, error: { status: 404, message: `unexpected ${call.method} ${p}` } }, 404);
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = init?.headers;
  const headers: Record<string, string> = raw instanceof Headers ? Object.fromEntries(raw.entries()) : { ...(raw as Record<string, string> | undefined) };
  const call: Call = { url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
  calls.push(call);
  if (call.url.startsWith(CONTROL)) return control(call);
  if (call.url.startsWith(RUST)) return rust(call);
  if (call.url === `${STRAPI}/admin/login`) return jsonRes({ data: { token: "scheduler-token", user: { email: "scheduler@webx.local" } } });
  if (call.url.includes("api::tenant.tenant")) return jsonRes({ results: TENANTS, pagination: { total: TENANTS.length, pageCount: 1 } });
  return jsonRes({ results: [] });
}

type Lib = {
  strapi: typeof import("../lib/strapi");
  auth: typeof import("../lib/engineAuth");
  gov: typeof import("../lib/cms/governance");
  wc: typeof import("../lib/workspaceCredentials");
  identity: typeof import("../lib/identity");
  types: typeof import("../lib/cms/types");
  NextRequest: typeof import("next/server").NextRequest;
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
  workUnitAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

function inRequest<T>(cookie: string, fn: () => Promise<T>): Promise<T> {
  const req = new lib.NextRequest("http://studio.test/", { headers: cookie ? { cookie } : {} });
  return lib.workAsyncStorage.run({ route: "/test", page: "/test" }, () =>
    lib.workUnitAsyncStorage.run({ type: "request", phase: "render", cookies: req.cookies, headers: req.headers }, fn));
}

before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.STRAPI_INTERNAL_SECRET = "internal-secret";
  process.env.STRAPI_SCHEDULER_EMAIL = "scheduler@webx.local";
  process.env.STRAPI_SCHEDULER_PASSWORD = "scheduler-password";
  process.env.WEBX_CONTROL_IDENTITY = "both";
  process.env.WEBX_CONTROL_URL = CONTROL;
  process.env.WEBX_CONTROL_AUTH_TOKEN = BROKER;
  // as the end-to-end job sets Studio up: releases and the audit log are webx-control's, the Rust engine checks its token
  process.env.WEBX_CONTROL_SERVICE_TOKEN = SERVICE;
  process.env.WEBX_ENGINE_CHECKS_ACTING = "1";
  process.env.WEBX_RUST_CHECKS_ACTING = "1";
  process.env.WEBX_RUST_URL = RUST;
  // a publish asks for a rebuild of the public site, which here would be a real `next build` of ../public-site (it deletes its .next
  // first): read when the module loads, so before the imports below
  process.env.PUBLIC_SITE_AUTO_REBUILD = "off";
  for (const name of ["WEBX_CONTROL_HOLDS", "WEBX_CONTROL_QUEUE", "WEBX_CONTROL_REBUILDS", "LITELLM_URL", "WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const workUnit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    strapi: await import("../lib/strapi"),
    auth: await import("../lib/engineAuth"),
    gov: await import("../lib/cms/governance"),
    wc: await import("../lib/workspaceCredentials"),
    identity: await import("../lib/identity"),
    types: await import("../lib/cms/types"),
    NextRequest: (await import("next/server")).NextRequest,
    workAsyncStorage: work.workAsyncStorage as unknown as Lib["workAsyncStorage"],
    workUnitAsyncStorage: workUnit.workUnitAsyncStorage as unknown as Lib["workUnitAsyncStorage"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  calls = []; rows = new Map(); grants = new Map(); audit = []; published = [];
  member = { uid: "12", email: "ann@globex.local", name: "Ann", role: "editor", customRole: null, disabled: false, superAdmin: false, mfaEnrolled: false, mfaOverdue: false };
  writeToken = WRITE_TOKEN;
  grantRefusal = null;
  tokenAnswer = () => jsonRes({ data: { token: "release-token-for-ann", expiresAt: now() + 60 } });
  lib?.wc.forgetWorkspaceCredential("globex", "rust");
  // the acting tokens Studio keeps for the 60 seconds they last (engineAuth.ts): one test's must not answer the next one's
  (globalThis as any).__webxActingTokens?.clear();
});

const AT = "2027-03-01T09:30:00.000Z";
const PAST = new Date(Date.now() - 3_600_000).toISOString();
const ITEM = { contentType: "api::faq.faq", documentRef: "faq1", title: "FAQ 1" };
const release = (over: Record<string, unknown> = {}) => ({ id: 5, documentId: "rel1", tenantKey: "globex", name: "March", state: "draft", items: [ITEM], ...over });
const sent = (part: string, method?: string) => calls.filter((c) => c.url.includes(part) && (!method || c.method === method));
const index = (part: string, method: string) => calls.findIndex((c) => c.url.includes(part) && c.method === method);

describe("scheduling a release on a Rust workspace", () => {
  it("is vouched for by the person scheduling it, with their own token, before the release changes", async () => {
    rows.set("rel1", release());
    live("S1");
    const token = accessToken();
    await inRequest(cookieOf(token), () => lib.gov.governed.update(RELEASE, "rel1", { state: "scheduled", scheduledAt: AT }));
    const put = sent("/internal/tenants/globex/release-grants/rel1", "PUT");
    assert.equal(put.length, 1);
    assert.equal(put[0].headers.Authorization, `Bearer ${BROKER}`, "Studio's credential");
    assert.equal(put[0].headers["X-WebX-Access-Token"], token, "and the person's own");
    assert.deepEqual(put[0].body, { scheduledAt: AT });
    assert.ok(index("/release-grants/rel1", "PUT") < index("/internal/records/release/rel1", "PUT"), "first");
    assert.equal(rows.get("rel1").state, "scheduled");
    assert.equal(grants.get("globex/rel1")?.ownerEmail, "ann@globex.local");
  });

  it("is refused, and the release left as it was, when webx-control will not take the person's word", async () => {
    rows.set("rel1", release());
    live("S1", { role: "author" });
    grantRefusal = refusal(403, "cannot_publish", "only someone who may publish in this workspace can schedule a release or change one that is scheduled");
    await inRequest(cookieOf(accessToken({ role: "author" })), async () => {
      await assert.rejects(
        lib.gov.governed.update(RELEASE, "rel1", { state: "scheduled", scheduledAt: AT }),
        // a CmsError, which the API answers with its status: any other error is a 500 "Unexpected error"
        (e: any) => e instanceof lib.types.CmsError && e.status === 403 && /may publish/.test(e.message),
      );
    });
    assert.equal(rows.get("rel1").state, "draft");
    assert.equal(sent("/internal/records/release/rel1", "PUT").length, 0, "the release was not written");
    assert.equal(grants.size, 0);
  });

  it("answers webx-control's refusal in its own words when the broker that raised it came from another copy of the module", async () => {
    // Next compiles routes apart, so the one broker a process keeps (identity.ts, on globalThis) may have been made by another route's
    // copy of identity-core.ts: its BrokerError is a different class, which `instanceof` does not know. It is taken for webx-control's by
    // its name, a status and a reason, so an author's refused request is answered with the refusal, not with a 500 "Unexpected error"
    class BrokerErrorOfAnotherCopy extends Error {
      constructor(public status: number, public reason: string, message: string) { super(message); this.name = "BrokerError"; }
    }
    const e = lib.identity.asCmsError(new BrokerErrorOfAnotherCopy(403, "cannot_publish", "only someone who may publish can schedule a release"));
    assert.ok(e instanceof lib.types.CmsError, "a CmsError");
    assert.equal((e as { status: number }).status, 403);
    assert.match((e as Error).message, /may publish/);
    // and what is not webx-control's is left alone
    const other = new Error("boom");
    assert.equal(lib.identity.asCmsError(other), other);
    const lookAlike = Object.assign(new Error("x"), { name: "BrokerError" });
    assert.equal(lib.identity.asCmsError(lookAlike), lookAlike, "a name alone is not enough: it needs a status and a reason");
    assert.equal((lib.identity.asCmsError(new BrokerErrorOfAnotherCopy(500, "http_500", "oops")) as { status: number }).status, 502, "as for its own copy");
  });

  it("needs a time", async () => {
    rows.set("rel1", release());
    live("S1");
    await inRequest(cookieOf(accessToken()), async () => {
      await assert.rejects(lib.gov.governed.update(RELEASE, "rel1", { state: "scheduled" }), (e: any) => e.status === 400 && /when/.test(e.message));
      await assert.rejects(lib.gov.governed.update(RELEASE, "rel1", { state: "scheduled", scheduledAt: "tomorrow" }), (e: any) => e.status === 400);
    });
    assert.equal(sent("/release-grants/").length, 0);
    assert.equal(rows.get("rel1").state, "draft");
  });

  it("is withdrawn when the release is unscheduled, deleted or marked done", async () => {
    live("S1");
    await inRequest(cookieOf(accessToken()), async () => {
      for (const change of [{ state: "draft", scheduledAt: null }, { state: "done", publishedAt: AT }]) {
        rows.set("rel1", release({ state: "scheduled", scheduledAt: AT }));
        grants.set("globex/rel1", { ownerEmail: "ann@globex.local", scheduledAt: AT });
        await lib.gov.governed.update(RELEASE, "rel1", change);
        assert.equal(grants.size, 0, JSON.stringify(change));
        assert.equal(rows.get("rel1").state, change.state);
      }
      rows.set("rel1", release({ state: "scheduled", scheduledAt: AT }));
      grants.set("globex/rel1", { ownerEmail: "ann@globex.local", scheduledAt: AT });
      await lib.gov.governed.remove(RELEASE, "rel1");
      assert.equal(grants.size, 0);
      assert.equal(rows.has("rel1"), false);
    });
  });

  it("is vouched for again by whoever changes what a scheduled release holds or when it is due, and by no one for a draft", async () => {
    live("S1");
    await inRequest(cookieOf(accessToken()), async () => {
      rows.set("rel1", release({ state: "scheduled", scheduledAt: AT }));
      await lib.gov.governed.update(RELEASE, "rel1", { items: [ITEM, { ...ITEM, documentRef: "faq2" }] });
      const put = sent("/release-grants/rel1", "PUT");
      assert.equal(put.length, 1, "someone adding an item to a scheduled release is who it publishes as now");
      assert.deepEqual(put[0].body, { scheduledAt: AT }, "for the time it already had");
      await lib.gov.governed.update(RELEASE, "rel1", { scheduledAt: "2027-04-01T00:00:00.000Z" });
      assert.deepEqual(sent("/release-grants/rel1", "PUT")[1].body, { scheduledAt: "2027-04-01T00:00:00.000Z" });
      // a draft is nobody's to publish: its items change with no word to webx-control
      calls = [];
      rows.set("rel2", release({ documentId: "rel2", state: "draft" }));
      await lib.gov.governed.update(RELEASE, "rel2", { items: [ITEM] });
      await lib.gov.governed.update(RELEASE, "rel2", { name: "Renamed" });
      assert.equal(sent("/release-grants/").length, 0);
    });
  });

  it("is refused for a release that is created already scheduled: it has no id to vouch for yet", async () => {
    live("S1");
    await inRequest(cookieOf(accessToken()), async () => {
      await assert.rejects(
        lib.gov.governed.create(RELEASE, { name: "Now", state: "scheduled", scheduledAt: AT, items: [] }),
        (e: any) => e.status === 400 && /Save the release first/.test(e.message),
      );
    });
    assert.equal(sent("/internal/records/release", "POST").length, 0);
  });

  it("asks webx-control nothing on a workspace whose engine is Strapi", async () => {
    rows.set("rel2", release({ documentId: "rel2", tenantKey: "acme" }));
    live("S2", { tenantKey: "acme", workspaces: [{ key: "acme", role: "editor" }] });
    await inRequest(cookieOf(accessToken({ sid: "S2", tid: "acme", tenants: [{ key: "acme", role: "editor" }] })), async () => {
      await lib.gov.governed.update(RELEASE, "rel2", { state: "scheduled", scheduledAt: AT });
    });
    assert.equal(rows.get("rel2").state, "scheduled");
    assert.equal(sent("/release-grants/").length, 0);
  });
});

describe("a release that falls due on a Rust workspace", () => {
  const due = (over: Record<string, unknown> = {}) => {
    rows.set("rel1", release({ state: "scheduled", scheduledAt: PAST, ...over }));
    grants.set("globex/rel1", { ownerEmail: "ann@globex.local", scheduledAt: PAST });
  };
  const run = () => inRequest("", () => lib.gov.processDueReleases());

  it("publishes as the person who scheduled it, on the workspace's write token and the release's acting token", async () => {
    due();
    assert.deepEqual(await run(), { processed: 1, failed: 0 });
    // webx-control is asked for the release's token by its id and workspace, never by naming the person, with Studio's credential
    const asked = sent("/internal/engine-token", "POST");
    assert.ok(asked.length >= 1);
    assert.deepEqual(asked[0].body, { purpose: "release", releaseId: "rel1", tenantKey: "globex" });
    assert.equal(asked[0].headers.Authorization, `Bearer ${BROKER}`);
    assert.deepEqual(published, [{ id: "faq1", authorization: `Bearer ${WRITE_TOKEN}`, acting: "release-token-for-ann" }]);
    // the release is done, and nothing is left that could publish it again
    assert.equal(rows.get("rel1").state, "done");
    assert.ok(rows.get("rel1").publishedAt);
    assert.equal(grants.size, 0);
    // the audit row is the person's own, and says a release did it
    const row = audit.find((a) => a.action === "publish");
    assert.ok(row, JSON.stringify(audit));
    assert.deepEqual(
      { adminEmail: row.adminEmail, tenantKey: row.tenantKey, contentType: row.contentType, entryId: row.entryId, actor: row.actor, targetRef: row.targetRef },
      { adminEmail: "ann@globex.local", tenantKey: "globex", contentType: "api::faq.faq", entryId: "faq1", actor: "scheduler", targetRef: "release:rel1" },
    );
    // and nothing went to the scheduler's Strapi in its place
    assert.equal(calls.filter((c) => c.url.startsWith(STRAPI) && /publish/.test(c.url)).length, 0);
  });

  it("asks webx-control for the releases that are due, the oldest first, and no others", async () => {
    due();
    const from = Date.now();
    assert.deepEqual(await run(), { processed: 1, failed: 0 });
    const reads = sent("/internal/records/release", "GET").filter((c) => new URL(c.url).pathname === "/internal/records/release");
    assert.ok(reads.length >= 1, "the release records were not read");
    const q = new URL(reads[0].url).searchParams;
    const filters = q.getAll("filter");
    assert.ok(filters.includes("state:eq:scheduled"), filters.join(" | "));
    const bound = filters.find((x) => x.startsWith("scheduledAt:lte:"));
    assert.ok(bound, "a time to be due by: " + filters.join(" | "));
    const at = Date.parse(bound.slice("scheduledAt:lte:".length));
    assert.ok(at >= from && at <= Date.now(), "from now: " + bound);
    assert.equal(q.get("sort"), "scheduledAt:asc");
  });

  it("looks for a review that holds an item back among its own workspace's reviews only", async () => {
    due();
    assert.deepEqual(await run(), { processed: 1, failed: 0 });
    const reads = sent("/internal/records/review", "GET").filter((c) => new URL(c.url).pathname === "/internal/records/review");
    assert.ok(reads.length >= 1, "the reviews were not looked up");
    const filters = new URL(reads[0].url).searchParams.getAll("filter");
    assert.ok(filters.includes("documentRef:eq:faq1") && filters.includes("contentType:eq:api::faq.faq"), filters.join(" | "));
    assert.ok(filters.includes("tenantKey:eq:globex"), "the workspace's own: " + filters.join(" | "));
  });

  it("publishes every item it holds, each on the same two tokens", async () => {
    due({ items: [ITEM, { ...ITEM, documentRef: "faq2" }] });
    assert.deepEqual(await run(), { processed: 1, failed: 0 });
    assert.deepEqual(published.map((p) => [p.id, p.authorization, p.acting]), [
      ["faq1", `Bearer ${WRITE_TOKEN}`, "release-token-for-ann"],
      ["faq2", `Bearer ${WRITE_TOKEN}`, "release-token-for-ann"],
    ]);
    assert.equal(sent("/internal/engine-token", "POST").length, 1, "webx-control is asked once, not for each item");
  });

  it("is failed, with the engine's word for the item, when the engine will not publish one of them (and the rest are published)", async () => {
    due({ items: [ITEM, { contentType: "api::faq.faq", documentRef: "bad1", title: "Bad one" }] });
    assert.deepEqual(await run(), { processed: 0, failed: 1 });
    const row = rows.get("rel1");
    assert.equal(row.state, "failed");
    assert.match(row.note, /1\/2 item\(s\) failed to publish/);
    assert.match(row.note, /api::faq\.faq\/bad1: .*this person may not publish that entry/);
    assert.deepEqual(published.map((p) => p.id), ["faq1"]);
    assert.equal(grants.size, 0, "a failed release is scheduled again, and vouched for again");
  });

  it("fails an item that names something no content type, by itself: the rest of the release and the releases after it are still published", async () => {
    // items are a plain JSON field a member can fill with anything; a number here must not throw out of the whole tick
    due({ items: [{ contentType: 5, documentRef: "x" }, ITEM] });
    rows.set("rel2", release({ id: 6, documentId: "rel2", state: "scheduled", scheduledAt: PAST }));
    grants.set("globex/rel2", { ownerEmail: "ann@globex.local", scheduledAt: PAST });
    assert.deepEqual(await run(), { processed: 1, failed: 1 });
    assert.equal(rows.get("rel1").state, "failed");
    assert.match(rows.get("rel1").note, /1\/2 item\(s\) failed to publish/);
    assert.match(rows.get("rel1").note, /5\/x: That is not a content type/);
    assert.equal(rows.get("rel2").state, "done");
    assert.deepEqual(published.map((p) => p.id), ["faq1", "faq1"], "the good item of the first release and the second release's item");
  });

  // a release that cannot publish says why in its note and publishes nothing, to the engine or to anyone else's
  const fails = async (why: RegExp) => {
    assert.deepEqual(await run(), { processed: 0, failed: 1 });
    const row = rows.get("rel1");
    assert.equal(row.state, "failed");
    assert.match(row.note, why);
    assert.deepEqual(published, [], "nothing reached the engine");
    assert.equal(calls.filter((c) => c.url.startsWith(STRAPI) && /publish/.test(c.url)).length, 0, "nor Strapi");
  };

  it("fails, saying so, when nobody scheduled it in Studio", async () => {
    due();
    grants.clear();
    await fails(/Nobody has scheduled this release in Studio/);
  });

  it("fails when its time was changed without being scheduled again", async () => {
    due();
    grants.set("globex/rel1", { ownerEmail: "ann@globex.local", scheduledAt: new Date(Date.parse(PAST) - 86_400_000).toISOString() });
    await fails(/time was changed/);
  });

  it("fails with webx-control's own reason when it will not give the person's token", async () => {
    due();
    tokenAnswer = () => refusal(403, "owner_cannot_publish", "the person who scheduled this release may no longer publish in that workspace");
    await fails(/may no longer publish in that workspace/);
    assert.equal(grants.size, 0, "a failed release is scheduled again, and vouched for again");
  });

  it("fails when the person is no longer one of the workspace's people", async () => {
    due();
    member = null;
    await fails(/ann@globex\.local, who scheduled this release, is no longer one of this workspace's people/);
  });

  it("fails when the workspace has no write token for its engine", async () => {
    due();
    writeToken = null;
    await fails(/engine credential cannot be had/);
  });

  it("publishes nothing from a release that is not due yet", async () => {
    due({ scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    assert.deepEqual(await run(), { processed: 0, failed: 0 });
    assert.deepEqual(published, []);
    assert.equal(rows.get("rel1").state, "scheduled");
    assert.equal(grants.size, 1, "and its grant stays");
  });
});

describe("the acting token a release's engine calls carry", () => {
  it("is asked of webx-control as the release's, never as a job's, and kept for the calls that follow", async () => {
    const user = { id: "control:12", email: "ann@globex.local", roles: [], isSuperAdmin: false };
    const acting = { engine: "rust" as const, tenantKey: "globex", email: "ann@globex.local", user, jobId: "release:relX", releaseId: "relX" };
    const tokens: any[] = [];
    tokenAnswer = (body) => { tokens.push(body); return jsonRes({ data: { token: "token-for-relX", expiresAt: now() + 60 } }); };
    const auth = await lib.strapi.withServiceToken("write-token", () => lib.strapi.withActingSession(acting, async () => {
      const first = await lib.auth.engineAuth("rust");
      await lib.auth.engineAuth("rust");
      return first;
    }));
    assert.deepEqual(auth, { credential: "write-token", acting: { email: "ann@globex.local", tenantKey: "globex", jobId: "release:relX", token: "token-for-relX" } });
    assert.deepEqual(tokens, [{ purpose: "release", releaseId: "relX", tenantKey: "globex" }], "once, and as a release");
    // a job's call is asked for as a job's (its purpose, its id and its owner)
    const job = { ...acting, jobId: "job-9", releaseId: undefined };
    tokenAnswer = (body) => { tokens.push(body); return jsonRes({ data: { token: "token-for-job", expiresAt: now() + 60 } }); };
    await lib.strapi.withServiceToken("write-token", () => lib.strapi.withActingSession(job, () => lib.auth.engineAuth("rust")));
    assert.deepEqual(tokens[1], { purpose: "job", jobId: "job-9", ownerEmail: "ann@globex.local", tenantKey: "globex" });
  });
});
