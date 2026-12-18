// Where is a person placed, when webx-control holds the workspaces' records (WEBX_CONTROL_HOLDS=tenant)?
//
// Studio places a person in the last workspace that lists them. Read from Strapi that list is in Strapi's own order, which is the engine's
// (strapi-cms/src/utils/tenants.ts), and the roster in each record is the one the engine places people by. Read from webx-control the list
// is in the order of the number webx-control gave each record, whatever order is asked of it, and each roster is a copy of Strapi's made
// after a change Studio made, not after one made in the engine's own admin panel. So the two could place the same person in two workspaces
// (independent read of the fourth round, 18 Dec 2026, N2): Studio now puts the list in the engine's order whoever answered, and where
// webx-control holds the records it asks the engine about everyone, and refuses a person the engine places elsewhere.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

const STRAPI = "http://strapi.placement.test";
const CONTROL = "http://control.placement.test";
const SERVICE = "placement-service-token";
const SECRET = "placement-secret";

type Row = { id: number; documentId: string; key: string; name: string; engine: string; plan: string; adminEmails: string[] };
const workspace = (id: number, key: string, adminEmails: string[]): Row => ({ id, documentId: "t-" + key, key, name: key.toUpperCase(), engine: "strapi", plan: "free", adminEmails });
/** webx-control's copy of a workspace: its own number for the record, and Strapi's as strapiId */
const copyOf = (controlNumber: number, w: Row, adminEmails = w.adminEmails) => ({ ...w, id: controlNumber, strapiId: w.id, adminEmails });

/** what Strapi holds, which the engine places people by (the newest, by Strapi's number, wins a person two rosters list) */
let strapiRows: Row[] = [];
/** what webx-control holds: the same workspaces, in the order of the number it gave each record */
let controlRows: any[] = [];
let engine: "whole" | "down" | "no_secret" = "whole";
let engineAsked: string[] = [];
/** what the engine's own map still says for an address, whatever the rosters hold now: it is kept for thirty seconds, and a replica other than the one that wrote a roster reads the change within them */
let engineSays: Record<string, string | null> | null = null;
let controlReads = 0;
let strapiReads = 0;

const realFetch = globalThis.fetch;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const u = new URL(url);
  const method = init?.method ?? "GET";
  if (u.origin === new URL(CONTROL).origin) {
    assert.equal((init?.headers as any)?.Authorization, `Bearer ${SERVICE}`);
    if (u.pathname === "/internal/records/tenant" && method === "GET") {
      controlReads++;
      // in the order of its own numbers, whatever sort is asked, a page at a time
      const all = [...controlRows].sort((a, b) => a.id - b.id);
      const size = Number(u.searchParams.get("pageSize")) || all.length || 1;
      const page = Number(u.searchParams.get("page")) || 1;
      return json({ data: all.slice((page - 1) * size, page * size), meta: { pagination: { total: all.length, pageCount: Math.max(1, Math.ceil(all.length / size)) } } });
    }
    return json({ data: null, error: { status: 404, message: "unexpected " + url } }, 404);
  }
  if (u.origin !== new URL(STRAPI).origin) return realFetch(input, init);
  // the scheduler's own sign-in, which Studio reads the workspaces with when Strapi holds them
  if (u.pathname === "/admin/login" && method === "POST") return json({ data: { token: "scheduler-token", user: { id: 1, email: "scheduler@placement.test", isActive: true, roles: [] } } });
  if (decodeURIComponent(u.pathname) === "/content-manager/collection-types/api::tenant.tenant" && method === "GET") {
    strapiReads++;
    const all = u.searchParams.get("sort") === "id:asc" ? [...strapiRows].sort((a, b) => a.id - b.id) : strapiRows;
    const size = Number(u.searchParams.get("pageSize")) || all.length || 1;
    const page = Number(u.searchParams.get("page")) || 1;
    return json({ results: all.slice((page - 1) * size, page * size), pagination: { total: all.length, pageCount: Math.max(1, Math.ceil(all.length / size)) } });
  }
  if (u.pathname === "/api/internal/custom-role-permissions") {
    const asked = (u.searchParams.get("email") || "").toLowerCase();
    engineAsked.push(asked);
    if (engine === "down") return json({ error: "down" }, 500);
    if (engine === "no_secret" || new Headers(init?.headers as any).get("x-internal-secret") !== SECRET) return json({ error: "unauthorized" }, 401);
    if (engineSays && asked in engineSays) return json({ tenantKey: engineSays[asked], hasCustomRole: false });
    // as the engine does: the newest roster, by its own number, that lists the address
    const mine = [...strapiRows].sort((a, b) => a.id - b.id).filter((t) => t.adminEmails.some((e) => e.toLowerCase() === asked)).pop();
    return json({ tenantKey: mine?.key ?? null, hasCustomRole: false });
  }
  return json({ error: "unexpected " + url }, 404);
}

let gov: typeof import("../lib/cms/governance");
before(async () => {
  Object.assign(process.env, {
    STRAPI_URL: STRAPI, WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, STRAPI_INTERNAL_SECRET: SECRET,
    STRAPI_SCHEDULER_EMAIL: "scheduler@placement.test", STRAPI_SCHEDULER_PASSWORD: "scheduler-password",
  });
  delete process.env.WEBX_CONTROL_IDENTITY;
  globalThis.fetch = fakeFetch as typeof fetch;
  gov = await import("../lib/cms/governance");
});
after(() => { globalThis.fetch = realFetch; delete process.env.WEBX_CONTROL_HOLDS; });
beforeEach(() => {
  process.env.WEBX_CONTROL_HOLDS = "tenant";
  engine = "whole";
  engineAsked = [];
  engineSays = null;
  controlReads = 0;
  strapiReads = 0;
  // acme (Strapi's number 3) is older than globex (40); webx-control made globex's record first and acme's after it
  strapiRows = [workspace(3, "acme", ["p@x.test", "ann@acme.test"]), workspace(40, "globex", ["p@x.test", "gil@globex.test"])];
  controlRows = [copyOf(1, strapiRows[1]), copyOf(2, strapiRows[0])];
  gov.invalidateTenantCache();
});

describe("where webx-control holds the workspaces' records", () => {
  it("reads them from there, and puts a person two workspaces list in the newest by the engine's number, not by webx-control's", async () => {
    assert.equal((await gov.resolveEffectiveTenant("p@x.test"))?.key, "globex");
    assert.ok(controlReads > 0 && strapiReads === 0, "the list is webx-control's");
    assert.equal((await gov.resolveEffectiveTenant("ann@acme.test"))?.key, "acme");
    assert.equal((await gov.resolveEffectiveTenant("gil@globex.test"))?.key, "globex");
  });

  it("asks the engine about everyone, whatever place their workspace stands in, and goes on where it names the same one", async () => {
    await gov.resolveEffectiveTenant("p@x.test");
    await gov.resolveEffectiveTenant("ann@acme.test");
    assert.deepEqual(engineAsked, ["p@x.test", "ann@acme.test"]);
  });

  it("keeps what the engine said for a short while, and asks again once the list is read afresh", async () => {
    await gov.resolveEffectiveTenant("p@x.test");
    await gov.resolveEffectiveTenant("p@x.test");
    assert.deepEqual(engineAsked, ["p@x.test"], "asked once for the two");
    gov.invalidateTenantCache();
    await gov.resolveEffectiveTenant("p@x.test");
    assert.equal(engineAsked.length, 2);
  });

  it("refuses a person the engine places in another workspace than the copy does, until the copy catches up", async () => {
    // acme's roster was changed in the engine's own admin panel: it lists ann no more and lists gil, and webx-control has not heard
    strapiRows[0].adminEmails = ["p@x.test"];
    strapiRows[1].adminEmails = ["p@x.test", "gil@globex.test", "ann@acme.test"];
    for (const who of ["ann@acme.test"]) {
      await assert.rejects(gov.resolveEffectiveTenant(who), (e: any) => e.status === 403 && /belongs to no workspace/.test(e.message), who);
    }
    // the copy catches up
    controlRows = [copyOf(1, strapiRows[1]), copyOf(2, strapiRows[0])];
    gov.invalidateTenantCache();
    assert.equal((await gov.resolveEffectiveTenant("ann@acme.test"))?.key, "globex");
  });

  it("refuses a person the engine places nowhere (taken off in Strapi, still on the copy)", async () => {
    strapiRows[0].adminEmails = ["p@x.test"];
    await assert.rejects(gov.resolveEffectiveTenant("ann@acme.test"), (e: any) => e.status === 403 && /belongs to no workspace/.test(e.message));
    assert.deepEqual(engineAsked, ["ann@acme.test"]);
  });

  it("keeps no answer that disagrees with its own: the engine's map catches up within half a minute, and the next request goes through", async () => {
    // the roster lists ann, and so does the copy; the engine's own map has not read the change yet and places her nowhere
    engineSays = { "ann@acme.test": null };
    await assert.rejects(gov.resolveEffectiveTenant("ann@acme.test"), (e: any) => e.status === 403 && /belongs to no workspace/.test(e.message));
    // the engine's map reads the change; nothing in Studio is cleared: the list is not read again, and no one calls invalidateTenantCache
    engineSays = null;
    assert.equal((await gov.resolveEffectiveTenant("ann@acme.test"))?.key, "acme");
    assert.deepEqual(engineAsked, ["ann@acme.test", "ann@acme.test"], "asked again, not refused on the answer it kept");
    // an answer that agrees is still kept for a short while
    await gov.resolveEffectiveTenant("ann@acme.test");
    assert.equal(engineAsked.length, 2);
    // and the same for a person the engine places in another workspace than Studio's list does
    engineSays = { "gil@globex.test": "acme" };
    await assert.rejects(gov.resolveEffectiveTenant("gil@globex.test"), (e: any) => e.status === 403);
    engineSays = null;
    assert.equal((await gov.resolveEffectiveTenant("gil@globex.test"))?.key, "globex");
  });

  it("does not let a person through on a guess: an engine that is down or turns the secret away is 503", async () => {
    for (const map of ["down", "no_secret"] as const) {
      engine = map;
      gov.invalidateTenantCache();
      await assert.rejects(gov.resolveEffectiveTenant("p@x.test"), (e: any) => e.status === 503, map);
    }
  });

  it("asks nothing for someone no roster lists, an operator among them", async () => {
    assert.equal(await gov.resolveEffectiveTenant("ops@webx.test"), null);
    assert.deepEqual(engineAsked, []);
  });
});

describe("where Strapi holds the workspaces' records", () => {
  beforeEach(() => { delete process.env.WEBX_CONTROL_HOLDS; gov.invalidateTenantCache(); });

  it("reads them from there, in the engine's order, and asks the engine about nobody whose workspace is among the first 500", async () => {
    assert.equal((await gov.resolveEffectiveTenant("p@x.test"))?.key, "globex");
    assert.equal((await gov.resolveEffectiveTenant("ann@acme.test"))?.key, "acme");
    assert.ok(strapiReads > 0 && controlReads === 0, `the list is Strapi's (${strapiReads} reads of Strapi's, ${controlReads} of webx-control's; ${process.env.WEBX_CONTROL_HOLDS})`);
    assert.deepEqual(engineAsked, [], "nothing is asked");
  });

  it("asks the engine for the person whose workspace is the 501st", async () => {
    for (let i = 0; i < 520; i++) strapiRows.push(workspace(1000 + i, "fill" + i, []));
    strapiRows.push(workspace(3000, "late", ["zoe@late.test"]));
    gov.invalidateTenantCache();
    assert.equal((await gov.resolveEffectiveTenant("zoe@late.test"))?.key, "late");
    assert.deepEqual(engineAsked, ["zoe@late.test"]);
    assert.equal((await gov.resolveEffectiveTenant("p@x.test"))?.key, "globex");
    assert.deepEqual(engineAsked, ["zoe@late.test"], "and nobody else");
  });
});
