// C3's rest (2026-12-01): field policies, menu items and the workspaces' own records move to webx-control one at a time, once the
// operator names each in WEBX_CONTROL_HOLDS. A menu item is published there by having a publishedAt; a workspace's record is read
// from there and written to Strapi first (the engines still scope their content by it), then copied whole, with Strapi's id.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

const STRAPI = "http://strapi.holds.test";
const CONTROL = "http://control.holds.test";
const SERVICE = "holds-service-token";

type Call = { url: string; method: string; body?: any };
let calls: Call[] = [];
const controlRows = new Map<string, any>();
const strapiRow: any = { id: 7, documentId: "tnt7", key: "acme", name: "ACME", plan: "free", engine: "strapi", adminEmails: ["ann@acme.local"], createdAt: "t", updatedAt: "t" };
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ url, method, body });
  if (url.startsWith(`${STRAPI}/content-manager/collection-types/api::tenant.tenant/tnt7`)) {
    if (method === "PUT") Object.assign(strapiRow, body);
    return jsonRes({ data: strapiRow });
  }
  const rec = /^http:\/\/control\.holds\.test\/internal\/records\/tenant(?:\/([^/?]+))?(?:\/(import))?/.exec(url);
  if (rec) {
    assert.equal((init?.headers as any)?.Authorization, `Bearer ${SERVICE}`);
    if (rec[1] === "import" || rec[2] === "import") {
      for (const r of body) controlRows.set(r.documentId, { ...r, id: 900 + controlRows.size });
      return jsonRes({ added: body.length, skipped: 0 });
    }
    if (rec[1] && method === "PUT") {
      const cur = controlRows.get(rec[1]);
      if (!cur) return jsonRes({ data: null, error: { status: 404, message: "Not Found" } }, 404);
      controlRows.set(rec[1], { ...cur, ...body.data });
      return jsonRes({ data: controlRows.get(rec[1]) });
    }
    if (!rec[1] && method === "GET") return jsonRes({ data: [...controlRows.values()], meta: { pagination: { total: controlRows.size, pageCount: 1 } } });
  }
  const menu = /^http:\/\/control\.holds\.test\/internal\/records\/menu-item\/([^/?]+)$/.exec(url);
  if (menu && method === "PUT") return jsonRes({ data: { documentId: menu[1], ...body.data } });
  return jsonRes({ data: null, error: { status: 404, message: "unexpected " + url } }, 404);
}

let lib: {
  rs: typeof import("../lib/cms/records-store");
  gov: typeof import("../lib/cms/governance");
  strapi: typeof import("../lib/strapi");
};
before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.WEBX_CONTROL_URL = CONTROL;
  process.env.WEBX_CONTROL_SERVICE_TOKEN = SERVICE;
  globalThis.fetch = fakeFetch as typeof fetch;
  lib = { rs: await import("../lib/cms/records-store"), gov: await import("../lib/cms/governance"), strapi: await import("../lib/strapi") };
});
after(() => { globalThis.fetch = realFetch; delete process.env.WEBX_CONTROL_HOLDS; });
beforeEach(() => { calls = []; });

describe("what webx-control holds of C3's rest is named by the operator", () => {
  it("one type at a time, by its collection's name", () => {
    assert.deepEqual([...lib.rs.controlHolds({})], []);
    assert.deepEqual([...lib.rs.controlHolds({ WEBX_CONTROL_HOLDS: "menu-item, tenant,unknown" })].sort(), ["menu-item", "tenant"]);
    const held = lib.rs.heldCollections({ WEBX_CONTROL_HOLDS: "field-policy" });
    assert.equal(held["api::field-policy.field-policy"], "field-policy");
    assert.equal(held["api::menu-item.menu-item"], undefined, "not named: still Strapi's");
    assert.equal(held["api::review.review"], "review", "what moved before stays moved");
  });

  it("a menu item held there is published by having a publishedAt; nothing else publishes there", async () => {
    const a = lib.rs.createControlRecordsAdapter({ baseUrl: CONTROL, token: SERVICE }, lib.rs.heldCollections({ WEBX_CONTROL_HOLDS: "menu-item" }));
    await a.publish.publish("api::menu-item.menu-item", "m1");
    assert.equal(typeof calls.at(-1)?.body?.data?.publishedAt, "string");
    await a.publish.unpublish("api::menu-item.menu-item", "m1");
    assert.equal(calls.at(-1)?.body?.data?.publishedAt, null);
    await assert.rejects(a.publish.publish("api::review.review", "r1"), (e: any) => e.status === 501);
  });
});

describe("a workspace's record held by webx-control (WEBX_CONTROL_HOLDS=tenant)", () => {
  it("without the switch it is Strapi's, as before", async () => {
    delete process.env.WEBX_CONTROL_HOLDS;
    const { strapiAdapter } = await import("../lib/cms/strapi");
    assert.equal(lib.gov.tenantStore(), strapiAdapter);
  });

  it("a change goes to Strapi first, then the whole record is copied across with Strapi's id; reads come from there", async () => {
    process.env.WEBX_CONTROL_HOLDS = "tenant";
    const store = lib.gov.tenantStore();
    await lib.strapi.withServiceToken("scheduler-token", () => store.entries.update("api::tenant.tenant", "tnt7", { plan: "pro" }));
    const order = calls.map((c) => `${c.method} ${c.url.replace(STRAPI, "strapi").replace(CONTROL, "control")}`);
    assert.match(order[0], /^PUT strapi\/content-manager\/collection-types\/api::tenant\.tenant\/tnt7/, "Strapi first");
    assert.ok(order.some((o) => /^POST control\/internal\/records\/tenant\/import/.test(o)), "copied in (it was not there yet)");
    const copied = controlRows.get("tnt7");
    assert.equal(copied.strapiId, 7, "with Strapi's id, which the engines' content names it by");
    assert.equal(copied.plan, "pro");
    assert.equal(copied.createdAt, undefined, "Strapi's own bookkeeping is not copied");
    // a second change updates the copy in place
    await lib.strapi.withServiceToken("scheduler-token", () => store.entries.update("api::tenant.tenant", "tnt7", { name: "ACME Thailand" }));
    assert.equal(controlRows.get("tnt7").name, "ACME Thailand");
    // and reads are webx-control's, with Strapi's id as the record's id
    const list = await store.entries.list<any>("api::tenant.tenant", { pageSize: 500 });
    assert.equal(list.data[0].key, "acme");
    assert.equal(list.data[0].id, 7);
    assert.ok(!calls.some((c) => c.method === "GET" && c.url.startsWith(`${STRAPI}/content-manager/collection-types/api::tenant.tenant?`)), "not Strapi's list");
  });
});
