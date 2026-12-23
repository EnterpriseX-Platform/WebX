// The search and the indexing of a workspace's content (ai/search, ai/index) work on the caller's own workspace. A caller whom no roster places
// is not "unscoped": only the engine's own Super Admin has no workspace of their own and names one in the request; anyone else on no roster
// (a person taken off a roster while their session lives, an account no workspace lists) is refused with 403, whatever the body names, before
// the index is read or written and before the model is asked. The refusal is made twice, by requireUser() (an account on no roster is nobody
// to Studio) and by the route's own line; either alone gives this answer, so what is pinned here is the answer, not which of the
// two gave it. Made-up names only; the engine, the model and the index are a fake fetch.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// next/headers' cookies() needs a request scope; see tests/engine-auth.test.ts
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.noworkspace.test";
const LLM = "http://llm.noworkspace.test";
const SECRET = "internal-secret-for-tests";
const INDEX = STRAPI + "/content-manager/collection-types/api::doc-embedding.doc-embedding";

type Lib = {
  gov: typeof import("../lib/cms/governance");
  search: typeof import("../app/api/ai/search/route");
  index: typeof import("../app/api/ai/index/route");
  NextRequest: typeof import("next/server").NextRequest;
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
  workUnitAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

function inRequest<T>(cookie: string, fn: () => Promise<T>): Promise<T> {
  const cookies = new lib.NextRequest("http://studio.test/", { headers: cookie ? { cookie } : {} }).cookies;
  return lib.workAsyncStorage.run({ route: "/test", page: "/test" }, () =>
    lib.workUnitAsyncStorage.run({ type: "request", phase: "render", cookies }, fn));
}

type Call = { url: string; method: string; headers: Record<string, string> };
let calls: Call[] = [];
const realFetch = globalThis.fetch;
const people: Record<string, { id: number; email: string; roles: { name: string; code: string }[] }> = {
  "alpha-token": { id: 1, email: "editor@alpha.test", roles: [{ name: "Editor", code: "strapi-editor" }] }, // on alpha's roster
  "root-token": { id: 2, email: "root@platform.test", roles: [{ name: "Super Admin", code: "strapi-super-admin" }] }, // the engine's own Super Admin, on none
  "stray-token": { id: 3, email: "stray@nowhere.test", roles: [{ name: "Editor", code: "strapi-editor" }] }, // an Editor no roster lists
};
const registry = { results: [
  { key: "alpha", adminEmails: ["editor@alpha.test"], brand: {} },
  { key: "beta", adminEmails: ["editor@beta.test"], brand: {} },
] };
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const raw = init?.headers;
  const headers: Record<string, string> = raw instanceof Headers ? Object.fromEntries(raw.entries()) : { ...(raw as Record<string, string> | undefined) };
  const url = String(input instanceof Request ? input.url : input);
  calls.push({ url, method: init?.method ?? "GET", headers });
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (url === STRAPI + "/admin/users/me") {
    const me = people[(headers.Authorization || "").replace(/^Bearer /, "")];
    return me ? json({ data: me }) : json({}, 401);
  }
  if (url === LLM + "/embeddings") return json({ data: [{ embedding: [1, 0, 0] }] });
  if (url.startsWith(STRAPI + "/content-manager/collection-types/api::tenant.tenant?")) return json(registry);
  if (url.startsWith(STRAPI + "/content-manager/collection-types/")) return json({ results: [] }); // the index and every content type: nothing in it
  return json({}, 404);
}
/** what was asked of the index and of the model, and of the content that is indexed */
const indexReads = () => calls.filter((c) => c.url.startsWith(INDEX) && c.method === "GET");
const modelCalls = () => calls.filter((c) => c.url.startsWith(LLM));
const contentReads = () => calls.filter((c) => c.url.includes("&status=published"));

before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.STRAPI_INTERNAL_SECRET = SECRET;
  process.env.LITELLM_URL = LLM; // read when the model's module loads
  for (const name of ["STRAPI_SCHEDULER_EMAIL", "STRAPI_SCHEDULER_PASSWORD", "WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE", "PGVECTOR_URL"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const workUnit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    gov: await import("../lib/cms/governance"),
    search: await import("../app/api/ai/search/route"),
    index: await import("../app/api/ai/index/route"),
    NextRequest: (await import("next/server")).NextRequest,
    workAsyncStorage: work.workAsyncStorage as unknown as Lib["workAsyncStorage"],
    workUnitAsyncStorage: workUnit.workUnitAsyncStorage as unknown as Lib["workUnitAsyncStorage"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { calls = []; lib.gov.invalidateTenantCache(); });

async function post(route: { POST: (req: any) => Promise<Response> }, name: string, cookie: string, body: unknown): Promise<{ status: number; json: any }> {
  const req = new lib.NextRequest("http://studio.test/api/ai/" + name, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const res = await inRequest(cookie, () => route.POST(req));
  return { status: res.status, json: await res.json() };
}
const search = (cookie: string, body: Record<string, unknown>) => post(lib.search, "search", cookie, { query: "opening hours", ...body });
const index = (cookie: string, body: Record<string, unknown>) => post(lib.index, "index", cookie, body);

describe("ai/search", () => {
  it("an account no roster places is refused with 403 whatever workspace the body names, before the index is read or the model asked", async () => {
    for (const body of [{ tenant: "alpha" }, { tenant: "beta" }, { tenant: "" }, {}]) {
      calls = [];
      const res = await search("webx_session=stray-token", body);
      assert.deepEqual([res.status, res.json], [403, { error: "This account belongs to no workspace." }], JSON.stringify(body));
      assert.deepEqual([indexReads().length, modelCalls().length], [0, 0], JSON.stringify(body));
    }
  });

  it("the engine's own Super Admin names a workspace, as before, and the index is read for that workspace only", async () => {
    const res = await search("webx_session=root-token", { tenant: "beta" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.deepEqual(indexReads().map((c) => c.url.slice(INDEX.length)), ["?pageSize=500&filters[tenantKey][$eq]=beta"]);
    const none = await search("webx_session=root-token", {});
    assert.deepEqual([none.status, none.json], [400, { error: "tenant required" }]);
  });

  it("a person on a roster searches their own workspace, whatever the body names", async () => {
    for (const body of [{ tenant: "alpha" }, { tenant: "beta" }, {}]) {
      calls = [];
      const res = await search("webx_session=alpha-token", body);
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.deepEqual(indexReads().map((c) => c.url.slice(INDEX.length)), ["?pageSize=500&filters[tenantKey][$eq]=alpha"], JSON.stringify(body));
    }
  });
});

describe("ai/index", () => {
  it("an account no roster places is refused with 403 whatever workspace the body names, before anything is read, embedded or written", async () => {
    for (const body of [{ tenant: "alpha" }, { tenant: "beta" }, { tenant: "" }, {}]) {
      calls = [];
      const res = await index("webx_session=stray-token", body);
      assert.deepEqual([res.status, res.json], [403, { error: "This account belongs to no workspace." }], JSON.stringify(body));
      assert.deepEqual([contentReads().length, indexReads().length, modelCalls().length], [0, 0, 0], JSON.stringify(body));
      assert.deepEqual(calls.filter((c) => c.method !== "GET"), [], JSON.stringify(body));
    }
  });

  it("the engine's own Super Admin names a workspace, as before, and that workspace's content is read", async () => {
    const res = await index("webx_session=root-token", { tenant: "beta" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(contentReads().length, 5);
    for (const c of contentReads()) assert.ok(c.url.endsWith("&status=published&filters[tenant][key][$eq]=beta"), c.url);
    const none = await index("webx_session=root-token", {});
    assert.deepEqual([none.status, none.json], [400, { error: "tenant required" }]);
  });

  it("a person on a roster indexes their own workspace, whatever the body names", async () => {
    for (const body of [{ tenant: "alpha" }, { tenant: "beta" }, {}]) {
      calls = [];
      const res = await index("webx_session=alpha-token", body);
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(contentReads().length, 5);
      for (const c of contentReads()) assert.ok(c.url.endsWith("&status=published&filters[tenant][key][$eq]=alpha"), c.url);
    }
  });
});
