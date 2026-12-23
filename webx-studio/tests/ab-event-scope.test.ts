// The A/B test's counters (api::ab-event.ab-event): one row for each view or conversion of a landing page's variant, written by the public
// site and read by the Visual Builder's A/B panel for the landing page it has open (a list filtered to that page's id). A row names the page
// and no workspace, and the engine's tenant hook does not look at the type, so the generic content routes read the counters through the
// page they count: only for one page, named by its id, that the caller can read, and they write none for anyone in a workspace (nothing in
// Studio does; the public site has a create of its own on the engine). An operator, the platform's own administrator who is on no
// workspace's roster, reads them all and may write them. Called here as members of two made-up workspaces, in this process, against an
// engine faked by tables of rows (tests/helpers/fake-engine.ts); nothing here reaches a network.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SECRET, STRAPI, api, callsFor, idsOf, installFakeEngine, removeFakeEngine, resetWorld, show, world } from "./helpers/fake-engine";

const AB = "api::ab-event.ab-event";
const LANDING = "api::landing.landing";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[LANDING] = [
    { documentId: "land-acme-1", locale: "en", tenant: "acme", title: "ACME splash" },
    { documentId: "land-globex-1", locale: "en", tenant: "globex", title: "GLOBEX splash" },
  ];
  world.tables[AB] = [
    { documentId: "ab-1", documentRef: "land-acme-1", variant: "A", kind: "view" },
    { documentId: "ab-2", documentRef: "land-acme-1", variant: "B", kind: "view" },
    { documentId: "ab-3", documentRef: "land-acme-1", variant: "B", kind: "conversion" },
    { documentId: "ab-4", documentRef: "land-globex-1", variant: "A", kind: "view" },
    { documentId: "ab-5", documentRef: "land-globex-1", variant: "A", kind: "conversion" },
    { documentId: "ab-6", documentRef: "land-gone-1", variant: "A", kind: "view" }, // a page that has been deleted since
  ];
});

const pinned = (ref: string, ...more: { field: string; op: "eq" | "ne" | "contains"; value: string }[]) => [{ field: "documentRef", op: "eq" as const, value: ref }, ...more];
const askedAboutCounters = () => callsFor(AB);

describe("the fake engine answers as the measured engine does", () => {
  it("hands an Editor or an Author none of the counters, and the landing pages only of her own workspace; the shared account all of them", async () => {
    const raw = async (who: string, uid: string, id = "") => {
      const r = await fetch(`${STRAPI}/content-manager/collection-types/${uid}${id ? "/" + id : ""}`, { headers: { authorization: "Bearer legacy-" + who, "x-internal-secret": SECRET } });
      return { status: r.status, json: await r.json() };
    };
    assert.equal((await raw("ann", AB)).status, 403);
    assert.equal((await raw("ann", AB, "ab-4")).status, 403);
    assert.equal((await raw("abe", AB)).status, 403);
    assert.equal((await raw("scheduler", AB)).json.results.length, 6);
    assert.equal((await raw("scheduler", AB, "ab-4")).status, 200);
    assert.equal((await raw("ann", LANDING, "land-acme-1")).status, 200);
    assert.equal((await raw("ann", LANDING, "land-globex-1")).status, 403);
    assert.equal((await raw("abe", LANDING, "land-acme-1")).status, 403);
  });
});

describe("the generic content routes read the A/B counters", () => {
  it("for the page a member has open, as the Visual Builder's panel asks", async () => {
    const asked = await api.list("ann", AB, { pageSize: 2000, filter: pinned("land-acme-1") });
    assert.equal(asked.status, 200, show(asked.json));
    assert.deepEqual(idsOf(asked).sort(), ["ab-1", "ab-2", "ab-3"]);
    const narrowed = await api.list("ann", AB, { filter: pinned("land-acme-1", { field: "variant", op: "eq", value: "B" }) });
    assert.deepEqual(idsOf(narrowed).sort(), ["ab-2", "ab-3"]);
    assert.deepEqual(idsOf(await api.list("nan", AB, { filter: pinned("land-globex-1") })).sort(), ["ab-4", "ab-5"]);
  });

  it("not for a page of another workspace, a page that is not there, or no one page named", async () => {
    const tries: [string, { field: string; op: "eq" | "ne" | "contains"; value: string }[] | undefined, RegExp][] = [
      ["another workspace's page", pinned("land-globex-1"), /Cross-tenant/],
      ["a page that was deleted", pinned("land-gone-1"), /Cross-tenant/],
      ["a page that never was", pinned("land-nothing"), /Cross-tenant/],
      ["no filter at all", undefined, /one page at a time/],
      ["a filter on something else", [{ field: "variant", op: "eq", value: "A" }], /one page at a time/],
      ["an empty id", pinned(""), /one page at a time/],
      // not "is" the page they can read: "every page but my own" is every other workspace's, so only an equality names a page
      ["every page but their own", [{ field: "documentRef", op: "ne", value: "land-acme-1" }], /one page at a time/],
      ["pages that contain their own page's id", [{ field: "documentRef", op: "contains", value: "land-acme-1" }], /one page at a time/],
      ["two pages, one of them the other workspace's", [...pinned("land-acme-1"), ...pinned("land-globex-1")], /one page at a time/],
    ];
    for (const [what, filter, message] of tries) {
      const got = await api.list("ann", AB, filter ? { filter } : undefined);
      assert.equal(got.status, 403, `${what}: ${show(got.json)}`);
      assert.match(got.json?.error ?? "", message, what);
    }
    assert.equal((await api.list("nan", AB, { filter: pinned("land-acme-1") })).status, 403);
    assert.deepEqual(askedAboutCounters(), [], "the engine was asked for counters");
  });

  it("by id, through the page they count", async () => {
    assert.equal((await api.get("ann", AB, "ab-1")).status, 200);
    assert.equal((await api.get("ann", AB, "ab-4")).status, 403);
    assert.equal((await api.get("ann", AB, "ab-6")).status, 403, "a counter of a page that is gone");
    assert.equal((await api.get("ann", AB, "ab-nothing")).status, 404);
    assert.equal((await api.get("nan", AB, "ab-1")).status, 403);
    assert.equal((await api.get("nan", AB, "ab-4")).status, 200);
  });

  it("to an Author only for a page she can read herself (the engine allows her the pages she made), and then the counters of that page alone", async () => {
    assert.equal((await api.list("abe", AB, { filter: pinned("land-acme-1") })).status, 403);
    assert.equal((await api.get("abe", AB, "ab-1")).status, 403);
    world.tables[LANDING].push({ documentId: "land-abe-1", locale: "en", tenant: "acme", createdBy: 42, title: "Abe's landing" });
    world.tables[AB].push({ documentId: "ab-7", documentRef: "land-abe-1", variant: "A", kind: "view" });
    // Studio reads the counters with the shared account (the engine gives a person's own session none), through the page they count
    const hers = await api.list("abe", AB, { filter: pinned("land-abe-1") });
    assert.equal(hers.status, 200, show(hers.json));
    assert.deepEqual(idsOf(hers), ["ab-7"], "the counters of the page she made, and no others");
    assert.equal((await api.get("abe", AB, "ab-7")).status, 200);
    assert.equal((await api.get("abe", AB, "ab-1")).status, 403, "a counter of a page she cannot read is still refused");
  });

  it("all of them to the platform's own administrator, who is in no workspace; none to an account on no roster", async () => {
    assert.equal(idsOf(await api.list("root", AB)).length, 6);
    assert.equal((await api.get("root", AB, "ab-4")).status, 200);
    assert.equal((await api.list("dan", AB, { filter: pinned("land-acme-1") })).status, 403);
  });
});

describe("the generic content routes write the A/B counters", () => {
  it("for no one in a workspace, or on none, and ask the engine nothing", async () => {
    const before = structuredClone(world.tables);
    for (const who of ["ann", "abe", "nan", "dan"]) {
      const made = await api.post(who, AB, { documentRef: "land-acme-1", variant: "A", kind: "conversion" });
      assert.equal(made.status, 403, who + " create: " + show(made.json));
      for (const id of ["ab-1", "ab-4"]) {
        assert.equal((await api.put(who, AB, id, { kind: "view", variant: "B" })).status, 403, `${who} ${id} update`);
        assert.equal((await api.del(who, AB, id)).status, 403, `${who} ${id} delete`);
        assert.equal((await api.publish(who, AB, id)).status, 403, `${who} ${id} publish`);
        assert.equal((await api.unpublish(who, AB, id)).status, 403, `${who} ${id} unpublish`);
      }
    }
    assert.deepEqual(askedAboutCounters(), [], "the engine was asked about counters");
    assert.deepEqual(world.tables, before, "a table changed");
  });

  it("for an operator, who is on no workspace's roster: create, update and delete, but not publish", async () => {
    const made = await api.post("root", AB, { documentRef: "land-acme-1", variant: "A", kind: "conversion" });
    assert.equal(made.status, 200, show(made.json));
    assert.ok(world.tables[AB].some((r) => r.documentId === made.json.documentId), "the counter was not written");
    assert.equal((await api.put("root", AB, "ab-1", { kind: "conversion" })).status, 200);
    assert.equal(world.tables[AB].find((r) => r.documentId === "ab-1")?.kind, "conversion");
    assert.equal((await api.del("root", AB, "ab-4")).status, 200);
    assert.equal(world.tables[AB].some((r) => r.documentId === "ab-4"), false);
    assert.equal((await api.publish("root", AB, "ab-1")).status, 403, "publish");
    assert.equal((await api.unpublish("root", AB, "ab-1")).status, 403, "unpublish");
  });
});
