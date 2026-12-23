// A page's saved versions (api::page-version.page-version: the whole page, as an editor saw it, saved by the Visual Builder before each
// save and by the WebX Agent before each edit) are bookkeeping rows. They carry their workspace's key as a plain string, the engine's tenant
// hook does not look at it, and Studio reads and writes them on the scheduler's credential, so what keeps one workspace's versions from
// another's is Studio's own rules (lib/cms/governance.ts, versionIsMine): a member lists, reads, changes and deletes the versions of their
// own workspace only. Called here as members of two made-up workspaces, in this process, against an engine faked by tables of rows
// (tests/helpers/fake-engine.ts) and, for the second half, against a control plane that holds the rows instead (the two stores are asked
// the same questions); nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SECRET, STRAPI, api, callsFor, idsOf, installFakeEngine, onFetch, removeFakeEngine, resetWorld, show, world } from "./helpers/fake-engine";

const VERSION = "api::page-version.page-version";
const LANDING = "api::landing.landing";
const CONTROL = "http://control.fake.test";
const page = (title: string, text: string) => ({ title, blocks: [{ type: "text", text }] });
let controlCalls = 0; // what the fake control plane was asked about page versions

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  controlCalls = 0;
  // the landing pages the versions are of: what a version from before the key is read through
  world.tables[LANDING] = [
    { documentId: "land-acme-1", tenant: "acme", title: "ACME home" },
    { documentId: "land-globex-1", tenant: "globex", title: "GLOBEX home" },
  ];
  world.tables[VERSION] = [
    { documentId: "pv-acme-1", documentRef: "land-acme-1", contentType: LANDING, tenantKey: "acme", label: "Published", data: page("ACME home", "ACME opens at nine"), createdAt: "2026-12-10T09:00:00.000Z" },
    { documentId: "pv-acme-2", documentRef: "land-acme-1", contentType: LANDING, tenantKey: "acme", label: "agent:run-7", data: page("ACME home", "ACME opens at ten"), createdAt: "2026-12-11T09:00:00.000Z" },
    { documentId: "pv-globex-1", documentRef: "land-globex-1", contentType: LANDING, tenantKey: "globex", label: "Published", data: page("GLOBEX re-organisation", "GLOBEX will close two offices"), createdAt: "2026-12-12T09:00:00.000Z" },
    // from before Studio stamped the key: the page's workspace's, and a page that is gone leaves it nobody's
    { documentId: "pv-old-1", documentRef: "land-acme-1", contentType: LANDING, label: "from before the key was stamped", data: page("ACME home", "ACME old text"), createdAt: "2026-06-01T09:00:00.000Z" },
    { documentId: "pv-old-2", documentRef: "land-gone", contentType: LANDING, label: "of a page that was deleted", data: page("Gone", "GONE old text"), createdAt: "2026-05-01T09:00:00.000Z" },
    // made after the cutoff (VERSIONS_KEYED_FROM in lib/cms/governance.ts) with no key: Studio stamps one on every version it makes, so
    // this was not made by Studio and is nobody's, whatever page it names
    { documentId: "pv-keyless-new", documentRef: "land-acme-1", contentType: LANDING, label: "made through the route with no key", data: page("ACME home", "PLANTED text"), createdAt: "2026-12-01T09:00:00.000Z" },
  ];
});
const ALL_VERSIONS = ["pv-acme-1", "pv-acme-2", "pv-globex-1", "pv-keyless-new", "pv-old-1", "pv-old-2"];

/** A control plane that holds the rows: webx-control's /internal/records/page-version, as lib/cms/records-store.ts talks to it. */
function controlPlane(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (new Headers(init?.headers as any).get("authorization") !== "Bearer control-token") return json({ error: { message: "unauthorized" } }, 401);
  if (u.pathname === "/internal/audit") return json({ data: {} }, method === "POST" ? 201 : 200);
  const m = /^\/internal\/records\/page-version(?:\/([^/]+))?$/.exec(u.pathname);
  if (!m) return json({ error: { message: "this fake holds page versions only" } }, 404);
  controlCalls++;
  const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
  if (!m[1] && method === "GET") {
    const mine = world.tables[VERSION].filter((r) => u.searchParams.getAll("filter").every((f) => {
      const [field, op, ...rest] = f.split(":");
      const have = String(r[field] ?? ""), want = rest.join(":");
      return op === "eq" ? have === want : op === "ne" ? have !== want : op === "contains" ? have.includes(want) : true;
    }));
    return json({ data: mine, meta: { pagination: { total: mine.length, pageCount: 1 } } });
  }
  if (!m[1] && method === "POST") {
    const row = { documentId: "ctl-" + (world.tables[VERSION].length + 1), createdAt: "2026-12-15T09:00:00.000Z", ...body.data };
    world.tables[VERSION].push(row);
    return json({ data: row }, 201);
  }
  const row = world.tables[VERSION].find((r) => r.documentId === m[1]);
  if (!row) return json({ error: { message: "not found" } }, 404);
  if (method === "PUT") { Object.assign(row, body.data); return json({ data: row }); }
  if (method === "DELETE") { world.tables[VERSION] = world.tables[VERSION].filter((r) => r !== row); return json({ data: {} }); }
  return json({ data: row });
}

describe("the fake engine answers as the measured engine does", () => {
  it("answers an Editor and an Author none of the page versions, as rows or as a list (Studio reads them on its own credential)", async () => {
    const raw = async (who: string, id = "") => {
      const r = await fetch(`${STRAPI}/content-manager/collection-types/${VERSION}${id ? "/" + id : ""}`, { headers: { authorization: "Bearer legacy-" + who, "x-internal-secret": SECRET } });
      return { status: r.status, json: await r.json() };
    };
    for (const who of ["ann", "abe", "nan"]) {
      assert.equal((await raw(who)).status, 403, who + " list");
      assert.equal((await raw(who, "pv-globex-1")).status, 403, who + " row");
    }
    assert.equal((await raw("scheduler")).json.results.length, ALL_VERSIONS.length, "the shared account reads them all");
  });
});

for (const held of [false, true]) {
  describe(held ? "page versions that the control plane holds" : "page versions that the engine holds", () => {
    beforeEach(() => {
      if (!held) return;
      Object.assign(process.env, { WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: "control-token" });
      onFetch(CONTROL, controlPlane);
    });
    afterEach(() => { delete process.env.WEBX_CONTROL_URL; delete process.env.WEBX_CONTROL_SERVICE_TOKEN; });

    const OWN_ROWS: Record<string, string[]> = { ann: ["pv-acme-1", "pv-acme-2"], abe: ["pv-acme-1", "pv-acme-2"], nan: ["pv-globex-1"] };
    const idsInTable = () => world.tables[VERSION].map((r) => r.documentId).sort();

    it("are asked of the store that holds them and of no other", async () => {
      assert.equal((await api.list("ann", VERSION)).status, 200);
      assert.equal((await api.get("ann", VERSION, "pv-acme-1")).status, 200);
      assert.equal(callsFor(VERSION).length > 0, !held, "the engine was " + (held ? "" : "not ") + "asked");
      assert.equal(controlCalls > 0, held, "the control plane was " + (held ? "not " : "") + "asked");
    });

    it("are listed to a member for their own workspace only, an Author as an Editor", async () => {
      for (const [who, own] of Object.entries(OWN_ROWS)) {
        const list = await api.list(who, VERSION);
        assert.equal(list.status, 200, who + ": " + show(list.json));
        assert.deepEqual(idsOf(list).sort(), own, who);
        assert.equal(JSON.stringify(list.json).includes(who === "nan" ? "ACME" : "GLOBEX"), false, who + " was given the other workspace's text");
      }
    });

    it("are not listed through a filter that names another workspace, or turns the workspace's own key round", async () => {
      const as = (filter: { field: string; op: "eq" | "ne" | "contains"; value: string }[]) => api.list("ann", VERSION, { filter });
      assert.deepEqual(idsOf(await as([{ field: "tenantKey", op: "eq", value: "globex" }])).sort(), ["pv-acme-1", "pv-acme-2"]);
      assert.deepEqual(idsOf(await as([{ field: "tenantKey", op: "ne", value: "acme" }])).sort(), ["pv-acme-1", "pv-acme-2"]);
      assert.deepEqual(idsOf(await as([{ field: "documentRef", op: "eq", value: "land-globex-1" }])), []);
      assert.deepEqual(idsOf(await as([{ field: "documentRef", op: "contains", value: "land" }])).sort(), ["pv-acme-1", "pv-acme-2"]);
    });

    it("are read by id for their own workspace only: by their key, and one from before the key by the workspace of the page it names", async () => {
      for (const who of ["ann", "abe"]) {
        const own = await api.get(who, VERSION, "pv-acme-1");
        assert.equal(own.status, 200, who + ": " + show(own.json));
        assert.deepEqual(own.json.data.blocks, [{ type: "text", text: "ACME opens at nine" }]);
        // another workspace's; one of a page that is gone; one made since the key was stamped without one (nobody's, though it names their page)
        for (const id of ["pv-globex-1", "pv-old-2", "pv-keyless-new"]) {
          const other = await api.get(who, VERSION, id);
          assert.equal(other.status, 403, `${who} ${id}: ${show(other.json)}`);
          assert.equal(JSON.stringify(other.json).includes("GLOBEX"), false);
          assert.equal(JSON.stringify(other.json).includes("PLANTED"), false);
        }
      }
      assert.equal((await api.get("nan", VERSION, "pv-acme-1")).status, 403);
      assert.equal((await api.get("nan", VERSION, "pv-globex-1")).status, 200);
      assert.equal((await api.get("ann", VERSION, "pv-nothing")).status, 404);
      // from before the key: whoever can read the page it names reads it. An Editor of the page's workspace does; another workspace's does not;
      // an Author reads a page only if she made it
      assert.equal((await api.get("ann", VERSION, "pv-old-1")).status, 200);
      assert.equal((await api.get("nan", VERSION, "pv-old-1")).status, 403);
      assert.equal((await api.get("abe", VERSION, "pv-old-1")).status, 403);
      world.tables[LANDING][0].createdBy = 42; // abe made it
      assert.equal((await api.get("abe", VERSION, "pv-old-1")).status, 200);
    });

    it("are filed under the workspace of whoever saves them, whatever the save names", async () => {
      const planted = await api.post("ann", VERSION, { documentRef: "land-globex-1", contentType: LANDING, tenantKey: "globex", label: "planted", data: page("planted", "planted") });
      assert.equal(planted.status, 200, show(planted.json));
      const plainly = await api.post("abe", VERSION, { documentRef: "land-acme-3", contentType: LANDING, label: "no key sent", data: page("x", "y") });
      assert.equal(plainly.status, 200, show(plainly.json));
      assert.equal(world.tables[VERSION].find((r) => r.label === "planted")?.tenantKey, "acme");
      assert.equal(world.tables[VERSION].find((r) => r.label === "no key sent")?.tenantKey, "acme");
      // so the other workspace's History panel for that page shows only its own versions
      const history = await api.list("nan", VERSION, { filter: [{ field: "documentRef", op: "eq", value: "land-globex-1" }, { field: "contentType", op: "eq", value: LANDING }] });
      assert.deepEqual(idsOf(history), ["pv-globex-1"]);
    });

    it("are changed and deleted by their own workspace only, and stay a snapshot of the page they were made of", async () => {
      for (const who of ["ann", "abe"]) {
        for (const id of ["pv-globex-1", "pv-old-2", "pv-keyless-new", "pv-nothing"]) {
          const put = await api.put(who, VERSION, id, { label: "changed" });
          assert.equal(put.status, 403, `${who} ${id} update: ${show(put.json)}`);
          const del = await api.del(who, VERSION, id);
          assert.equal(del.status, 403, `${who} ${id} delete: ${show(del.json)}`);
        }
      }
      // one from before the key, of a page she cannot read (an Author reads a page only if she made it): not hers; nor another workspace's
      for (const [who, id] of [["abe", "pv-old-1"], ["nan", "pv-old-1"], ["nan", "pv-acme-1"]]) {
        assert.equal((await api.put(who, VERSION, id, { label: "changed" })).status, 403, `${who} ${id} update`);
        assert.equal((await api.del(who, VERSION, id)).status, 403, `${who} ${id} delete`);
      }
      assert.deepEqual(idsInTable(), ALL_VERSIONS);
      assert.equal(world.tables[VERSION].find((r) => r.documentId === "pv-globex-1")?.label, "Published");
      // their own: a rename stays in their workspace even when it names another's key, and the page it is of stays the page it is of
      assert.equal((await api.put("ann", VERSION, "pv-acme-1", { label: "renamed", tenantKey: "globex" })).status, 200);
      const renamed = world.tables[VERSION].find((r) => r.documentId === "pv-acme-1");
      assert.equal(renamed?.label, "renamed");
      assert.equal(renamed?.tenantKey, "acme");
      for (const move of [{ documentRef: "land-globex-1" }, { contentType: "api::page.page" }, { documentRef: "land-globex-1", contentType: "api::page.page" }]) {
        const put = await api.put("ann", VERSION, "pv-acme-1", move);
        assert.equal(put.status, 403, show(move) + ": " + show(put.json));
      }
      assert.equal(renamed?.documentRef, "land-acme-1");
      assert.equal(renamed?.contentType, LANDING);
      assert.equal((await api.put("ann", VERSION, "pv-acme-1", { documentRef: "land-acme-1", contentType: LANDING, label: "same page, named again" })).status, 200);
      // one from before the key, of their own page: theirs to change (it takes their key then) and to delete; a delete takes the row
      assert.equal((await api.put("ann", VERSION, "pv-old-1", { label: "kept" })).status, 200);
      assert.equal(world.tables[VERSION].find((r) => r.documentId === "pv-old-1")?.tenantKey, "acme");
      assert.equal((await api.del("abe", VERSION, "pv-acme-2")).status, 200);
      assert.equal((await api.del("ann", VERSION, "pv-old-1")).status, 200);
      assert.deepEqual(idsInTable(), ["pv-acme-1", "pv-globex-1", "pv-keyless-new", "pv-old-2"]);
    });

    it("still serve the Visual Builder: a save, and the history panel's list for the page, sorted and paged as it asks", async () => {
      const saved = await api.post("ann", VERSION, { documentRef: "land-acme-9", contentType: LANDING, tenantKey: "acme", label: "Published", data: page("ACME news", "News of the day") });
      assert.equal(saved.status, 200, show(saved.json));
      const history = await api.list("ann", VERSION, {
        sort: "createdAt:DESC", pageSize: 50,
        filter: [{ field: "documentRef", op: "eq", value: "land-acme-9" }, { field: "contentType", op: "eq", value: LANDING }],
      });
      assert.equal(history.status, 200, show(history.json));
      assert.equal(history.json.data.length, 1);
      assert.deepEqual(history.json.data[0].data.blocks, [{ type: "text", text: "News of the day" }]);
      // a WordPress page's history also names the workspace, as the panel asks it to
      await api.post("ann", VERSION, { documentRef: "42", contentType: "wp:post", tenantKey: "acme", label: "Published", data: page("WP", "wp text") });
      const wp = await api.list("ann", VERSION, { filter: [{ field: "documentRef", op: "eq", value: "42" }, { field: "contentType", op: "eq", value: "wp:post" }, { field: "tenantKey", op: "eq", value: "acme" }] });
      assert.equal(wp.json.data.length, 1);
    });

    it("show a page's History its versions from before the key as well when the caller can read the page, in the order and pages it asks", async () => {
      const history = (who: string, page: string, more: { sort?: string; pageSize?: number } = {}) =>
        api.list(who, VERSION, { sort: "createdAt:DESC", pageSize: 50, ...more, filter: [{ field: "documentRef", op: "eq", value: page }, { field: "contentType", op: "eq", value: LANDING }] });
      // the Editor of the page's workspace: the versions that carry its key, and (where the engine holds them) the one from before it; never
      // the one that names the page and has no key though it was made after the cutoff (VERSIONS_KEYED_FROM), which is not Studio's
      const ann = await history("ann", "land-acme-1");
      assert.equal(ann.status, 200, show(ann.json));
      // (the control plane faked here does not sort: for rows it holds the ids are compared as a set)
      const same = (got: string[], want: string[]) => assert.deepEqual(held ? [...got].sort() : got, held ? [...want].sort() : want);
      same(idsOf(ann), held ? ["pv-acme-2", "pv-acme-1"] : ["pv-acme-2", "pv-acme-1", "pv-old-1"]);
      assert.equal(JSON.stringify(ann.json).includes("PLANTED"), false);
      // an Author who did not make the page cannot read it, so has the versions that carry the key only; another workspace, none
      same(idsOf(await history("abe", "land-acme-1")), ["pv-acme-2", "pv-acme-1"]);
      assert.deepEqual(idsOf(await history("nan", "land-acme-1")), []);
      assert.deepEqual(idsOf(await history("ann", "land-globex-1")), []);
      assert.deepEqual(idsOf(await history("nan", "land-globex-1")), ["pv-globex-1"]);
      if (held) return; // the control plane holds no version from before the key that it was not given with one: its list is the keyed rows
      assert.equal(ann.json.total, 3);
      assert.deepEqual(idsOf(await history("ann", "land-acme-1", { sort: "createdAt:ASC" })), ["pv-old-1", "pv-acme-1", "pv-acme-2"]);
      const first = await api.list("ann", VERSION, { sort: "createdAt:DESC", pageSize: 2, filter: [{ field: "documentRef", op: "eq", value: "land-acme-1" }, { field: "contentType", op: "eq", value: LANDING }] });
      assert.deepEqual(idsOf(first), ["pv-acme-2", "pv-acme-1"]);
      const second = await api.list("ann", VERSION, { page: 2, sort: "createdAt:DESC", pageSize: 2, filter: [{ field: "documentRef", op: "eq", value: "land-acme-1" }, { field: "contentType", op: "eq", value: LANDING }] });
      assert.deepEqual(idsOf(second), ["pv-old-1"]);
      assert.equal(second.json.total, 3);
      // the engine was asked for old versions (made before the key, not the whole table) of a page named in the request, and of a page
      // that the caller can read (two were asked for here: ann's and nan's), never for any other
      const asked = callsFor(VERSION).filter((c) => decodeURIComponent(c.search).includes("[createdAt][$lte]"));
      assert.ok(asked.length > 0, "the old versions were asked for");
      const pages = new Set<string>();
      for (const c of asked) {
        const q = decodeURIComponent(c.search);
        const ref = /filters\[documentRef\]\[\$eq\]=([^&]+)/.exec(q)?.[1];
        assert.ok(ref && q.includes("filters[contentType][$eq]=" + LANDING), q);
        assert.ok(q.includes("filters[createdAt][$lte]=2026-09-06T00:00:00.000Z"), q);
        pages.add(ref!);
      }
      assert.deepEqual([...pages].sort(), ["land-acme-1", "land-globex-1"]);
    });

    it("do not add a version from before the key to a list that does not name one page, or whose page the caller cannot read", async () => {
      const unnamed = await api.list("ann", VERSION, { filter: [{ field: "contentType", op: "eq", value: LANDING }] });
      assert.deepEqual(idsOf(unnamed).sort(), ["pv-acme-1", "pv-acme-2"]);
      const noType = await api.list("ann", VERSION, { filter: [{ field: "documentRef", op: "eq", value: "land-acme-1" }] });
      assert.deepEqual(idsOf(noType).sort(), ["pv-acme-1", "pv-acme-2"]);
      const gone = await api.list("ann", VERSION, { filter: [{ field: "documentRef", op: "eq", value: "land-gone" }, { field: "contentType", op: "eq", value: LANDING }] });
      assert.deepEqual(idsOf(gone), []);
      // a page of another type that names the same id is another page
      const other = await api.list("ann", VERSION, { filter: [{ field: "documentRef", op: "eq", value: "land-acme-1" }, { field: "contentType", op: "eq", value: "api::page.page" }] });
      assert.deepEqual(idsOf(other), []);
    });

    it("are all reached by the platform's own administrator, who is in no workspace", async () => {
      assert.deepEqual(idsOf(await api.list("root", VERSION)).sort(), ALL_VERSIONS);
      for (const id of ["pv-old-1", "pv-old-2", "pv-keyless-new", "pv-globex-1"]) assert.equal((await api.get("root", VERSION, id)).status, 200, id);
    });

    it("are refused to an account that is on no workspace's roster", async () => {
      assert.equal((await api.list("dan", VERSION)).status, 403);
      assert.equal((await api.get("dan", VERSION, "pv-globex-1")).status, 403);
      assert.equal((await api.post("dan", VERSION, { documentRef: "x", contentType: LANDING, data: {} })).status, 403);
    });
  });
}
