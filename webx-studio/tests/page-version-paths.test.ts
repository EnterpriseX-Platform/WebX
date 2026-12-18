// A page's saved versions (api::page-version.page-version) reached by the ways in that tests/page-version-scope.test.ts does not take: by
// a person signed in through the control plane (webx-control: a cookie of its own, a workspace in the token, the roles it names), by a
// background job (the scheduler's credential with the owner named as acting), by governed.* itself (which the generic routes, the WebX
// Agent's tools and the jobs all call, so that a rule written only in a route would not hold for them), and by an Author, who uses the
// Visual Builder's History and restore as an Editor does. Made-up workspaces; an engine faked by tables of rows and a control plane faked
// to sign people in (tests/helpers/fake-engine.ts); nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, api, asJob, asMember, controlMember, governance, idsOf, installFakeControl, installFakeEngine, removeFakeControl, removeFakeEngine, resetWorld, seen, show, world } from "./helpers/fake-engine";

const VERSION = "api::page-version.page-version";
const LANDING = "api::landing.landing";
const FIELD_POLICY = "api::field-policy.field-policy";
const page = (title: string, text: string) => ({ title, blocks: [{ type: "text", text }] });
const historyOf = (documentRef: string) => ({
  sort: "createdAt:DESC", pageSize: 50,
  filter: [{ field: "documentRef", op: "eq" as const, value: documentRef }, { field: "contentType", op: "eq" as const, value: LANDING }],
});

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  installFakeControl();
  world.tables[LANDING] = [
    { documentId: "land-acme-1", tenant: "acme", title: "ACME home" },
    { documentId: "land-globex-1", tenant: "globex", title: "GLOBEX home" },
  ];
  world.tables[VERSION] = [
    { documentId: "pv-acme-1", documentRef: "land-acme-1", contentType: LANDING, tenantKey: "acme", label: "Published", data: page("ACME home", "ACME opens at nine"), createdAt: "2026-12-10T09:00:00.000Z" },
    { documentId: "pv-acme-2", documentRef: "land-acme-1", contentType: LANDING, tenantKey: "acme", label: "agent:run-7", data: page("ACME home", "ACME opens at ten"), createdAt: "2026-12-11T09:00:00.000Z" },
    { documentId: "pv-globex-1", documentRef: "land-globex-1", contentType: LANDING, tenantKey: "globex", label: "Published", data: page("GLOBEX re-organisation", "GLOBEX will close two offices"), createdAt: "2026-12-12T09:00:00.000Z" },
    { documentId: "pv-old-1", documentRef: "land-acme-1", contentType: LANDING, label: "from before the key was stamped", data: page("ACME home", "ACME old text"), createdAt: "2026-06-01T09:00:00.000Z" },
    { documentId: "pv-old-2", documentRef: "land-gone", contentType: LANDING, label: "of a page that was deleted", data: page("Gone", "GONE old text"), createdAt: "2026-05-01T09:00:00.000Z" },
    { documentId: "pv-keyless-new", documentRef: "land-acme-1", contentType: LANDING, label: "made through the route with no key", data: page("ACME home", "PLANTED text"), createdAt: "2026-12-01T09:00:00.000Z" },
    // old, and naming a row every workspace reads (the field policies are one set for all) that is no workspace's page: a page is a page of a workspace
    { documentId: "pv-old-3", documentRef: "fp-1", contentType: FIELD_POLICY, label: "of a row that is no page", data: page("Policy", "POLICY old text"), createdAt: "2026-05-02T09:00:00.000Z" },
  ];
  world.tables[FIELD_POLICY] = [{ documentId: "fp-1", name: "a policy" }];
});
afterEach(removeFakeControl);

const rejected = (status: number) => (e: unknown) => (e as { status?: number }).status === status;

describe("page versions, as a person signed in through the control plane", () => {
  beforeEach(() => {
    // webx-control's roles in acme (an editor, an author, a viewer: the last two on the roster of an engine account each) and in globex
    controlMember("cora", { email: ACCOUNTS.ann.email, tenantKey: "acme", role: "editor" });
    controlMember("cal", { email: ACCOUNTS.abe.email, tenantKey: "acme", role: "author" });
    controlMember("vic", { email: ACCOUNTS.ann.email, tenantKey: "acme", role: "viewer" });
    controlMember("gina", { email: ACCOUNTS.nan.email, tenantKey: "globex", role: "editor" });
  });

  it("lists, and reads by id, their own workspace's versions only, whatever their role", async () => {
    for (const who of ["cora", "cal", "vic"]) {
      const list = await api.list(who, VERSION);
      assert.equal(list.status, 200, who + ": " + show(list.json));
      assert.deepEqual(idsOf(list).sort(), ["pv-acme-1", "pv-acme-2"], who);
      assert.equal(JSON.stringify(list.json).includes("GLOBEX"), false, who);
      assert.equal((await api.get(who, VERSION, "pv-acme-1")).status, 200, who);
      for (const id of ["pv-globex-1", "pv-old-2", "pv-keyless-new"]) {
        const other = await api.get(who, VERSION, id);
        assert.equal(other.status, 403, `${who} ${id}: ${show(other.json)}`);
        assert.equal(JSON.stringify(other.json).includes("GLOBEX") || JSON.stringify(other.json).includes("PLANTED"), false, who + " " + id);
      }
      // a filter that names the other workspace is added to, not obeyed
      const named = await api.list(who, VERSION, { filter: [{ field: "tenantKey", op: "eq", value: "globex" }] });
      assert.deepEqual(idsOf(named).sort(), ["pv-acme-1", "pv-acme-2"], who);
    }
    assert.deepEqual(idsOf(await api.list("gina", VERSION)), ["pv-globex-1"]);
    assert.equal((await api.get("gina", VERSION, "pv-acme-1")).status, 403);
  });

  it("is shown a page's History with the version from before the key, when they can read that page, and not otherwise", async () => {
    // the Editor's (and the viewer's, who reads as the engine account behind the session does): the page's workspace's, so in the list
    for (const who of ["cora", "vic"]) {
      const history = await api.list(who, VERSION, historyOf("land-acme-1"));
      assert.deepEqual(idsOf(history), ["pv-acme-2", "pv-acme-1", "pv-old-1"], who + ": " + show(history.json));
      assert.equal(JSON.stringify(history.json).includes("PLANTED"), false, who);
      // the page was read for them on the scheduler's credential with the person named as acting: it is their control-plane session that signed them in
      const page = seen.filter((c) => c.path.endsWith("/" + LANDING + "/land-acme-1") && c.headers["x-webx-acting-email"] === ACCOUNTS.ann.email && c.headers["x-webx-acting-tenant"] === "acme");
      assert.ok(page.length > 0, who + ": the page was not read on behalf of the person");
      assert.equal((await api.get(who, VERSION, "pv-old-1")).status, 200, who);
    }
    // an Author who did not make the page does not read it, so has the versions that carry the key only
    assert.deepEqual(idsOf(await api.list("cal", VERSION, historyOf("land-acme-1"))), ["pv-acme-2", "pv-acme-1"]);
    assert.equal((await api.get("cal", VERSION, "pv-old-1")).status, 403);
    // another workspace's person: no version of that page at all
    assert.deepEqual(idsOf(await api.list("gina", VERSION, historyOf("land-acme-1"))), []);
    assert.equal((await api.get("gina", VERSION, "pv-old-1")).status, 403);
  });

  it("files a save under their workspace whatever it names, and changes and deletes their own workspace's versions only", async () => {
    for (const who of ["cora", "cal"]) {
      const saved = await api.post(who, VERSION, { documentRef: "land-acme-1", contentType: LANDING, tenantKey: "globex", label: "by " + who, data: page("ACME home", "text by " + who) });
      assert.equal(saved.status, 200, who + ": " + show(saved.json));
      assert.equal(world.tables[VERSION].find((r) => r.label === "by " + who)?.tenantKey, "acme", who);
    }
    // another workspace's, one of a page that is gone, one made since the key without one, one that does not exist
    for (const who of ["cora", "cal", "vic"]) {
      for (const id of ["pv-globex-1", "pv-old-2", "pv-keyless-new", "pv-nothing"]) {
        assert.equal((await api.put(who, VERSION, id, { label: "changed" })).status, 403, `${who} ${id} update`);
        assert.equal((await api.del(who, VERSION, id)).status, 403, `${who} ${id} delete`);
      }
    }
    assert.equal((await api.put("cora", VERSION, "pv-acme-1", { label: "renamed", tenantKey: "globex" })).status, 200);
    const renamed = world.tables[VERSION].find((r) => r.documentId === "pv-acme-1");
    assert.equal(renamed?.label, "renamed");
    assert.equal(renamed?.tenantKey, "acme");
    // it stays a snapshot of its own page
    assert.equal((await api.put("cora", VERSION, "pv-acme-1", { documentRef: "land-globex-1" })).status, 403);
    assert.equal(renamed?.documentRef, "land-acme-1");
    assert.equal((await api.del("cora", VERSION, "pv-acme-2")).status, 200);
    assert.equal(world.tables[VERSION].some((r) => r.documentId === "pv-globex-1"), true);
    assert.equal(world.tables[VERSION].find((r) => r.documentId === "pv-globex-1")?.label, "Published");
  });

  it("has no more of the other record types than before: the A/B counters, the search index and the payment ledger are not theirs at all", async () => {
    for (const uid of ["api::doc-embedding.doc-embedding", "api::stripe-webhook-event.stripe-webhook-event", "api::ab-event.ab-event"]) {
      for (const who of ["cora", "cal", "vic", "gina"]) {
        assert.equal((await api.list(who, uid)).status, 403, who + " " + uid);
        assert.equal((await api.post(who, uid, { documentRef: "land-acme-1" })).status, 403, who + " " + uid);
      }
    }
  });
});

describe("page versions, as a background job", () => {
  it("are listed, read, saved, changed and deleted for the workspace the job's owner is in, and no other's", async () => {
    const { governed } = governance();
    const seen = await asJob("ann", "acme", async () => {
      const list = await governed.list(VERSION);
      const history = await governed.list(VERSION, historyOf("land-acme-1"));
      const own = await governed.get(VERSION, "pv-acme-1");
      const legacy = await governed.get(VERSION, "pv-old-1");
      const saved: any = await governed.create(VERSION, { documentRef: "land-acme-1", contentType: LANDING, tenantKey: "globex", label: "by the job", data: page("ACME home", "by the job") });
      await assert.rejects(governed.get(VERSION, "pv-globex-1"), rejected(403));
      await assert.rejects(governed.get(VERSION, "pv-keyless-new"), rejected(403));
      await assert.rejects(governed.update(VERSION, "pv-globex-1", { label: "changed" }), rejected(403));
      await assert.rejects(governed.remove(VERSION, "pv-globex-1"), rejected(403));
      return { list: list.data.map((r: any) => r.documentId).sort(), history: history.data.map((r: any) => r.documentId), own: own?.documentId, legacy: legacy?.documentId, saved: saved?.documentId };
    });
    assert.deepEqual(seen.list, ["pv-acme-1", "pv-acme-2"]);
    assert.deepEqual(seen.history, ["pv-acme-2", "pv-acme-1", "pv-old-1"]);
    assert.equal(seen.own, "pv-acme-1");
    assert.equal(seen.legacy, "pv-old-1");
    assert.equal(world.tables[VERSION].find((r) => r.documentId === seen.saved)?.tenantKey, "acme");
    assert.equal(world.tables[VERSION].find((r) => r.documentId === "pv-globex-1")?.label, "Published");
  });
});

describe("page versions, through governed.* itself", () => {
  it("are listed and read for the caller's workspace, a version from before the key through its page", async () => {
    const { governed } = governance();
    const asAnn = await asMember("ann", async () => ({
      list: await governed.list(VERSION),
      history: await governed.list(VERSION, historyOf("land-acme-1")),
      legacy: await governed.get(VERSION, "pv-old-1"),
      other: await governed.get(VERSION, "pv-globex-1").catch((e) => e.status),
      gone: await governed.get(VERSION, "pv-old-2").catch((e) => e.status),
      keyless: await governed.get(VERSION, "pv-keyless-new").catch((e) => e.status),
    }));
    assert.deepEqual(asAnn.list.data.map((r: any) => r.documentId).sort(), ["pv-acme-1", "pv-acme-2"]);
    assert.deepEqual(asAnn.history.data.map((r: any) => r.documentId), ["pv-acme-2", "pv-acme-1", "pv-old-1"]);
    assert.equal(asAnn.history.total, 3);
    assert.equal(asAnn.legacy?.documentId, "pv-old-1");
    assert.deepEqual([asAnn.other, asAnn.gone, asAnn.keyless], [403, 403, 403]);
    // the other workspace's Editor asking for the same page's History, or for the version by id, is given none of it
    const asNan = await asMember("nan", async () => ({
      history: await governed.list(VERSION, historyOf("land-acme-1")),
      legacy: await governed.get(VERSION, "pv-old-1").catch((e) => e.status),
    }));
    assert.deepEqual(asNan.history.data, []);
    assert.equal(asNan.legacy, 403);
    // an old version of a row that is no workspace's page is nobody's, even where every workspace reads the row it names
    const odd = await asMember("ann", async () => ({
      history: await governed.list(VERSION, { filter: [{ field: "documentRef", op: "eq", value: "fp-1" }, { field: "contentType", op: "eq", value: FIELD_POLICY }] }),
      byId: await governed.get(VERSION, "pv-old-3").catch((e) => e.status),
    }));
    assert.deepEqual(odd.history.data, []);
    assert.equal(odd.byId, 403);
  });

  it("are filed, changed and deleted for the caller's workspace, and stay snapshots of their page", async () => {
    const { governed } = governance();
    const before = world.tables[VERSION].length;
    await asMember("ann", async () => {
      const saved: any = await governed.create(VERSION, { documentRef: "land-acme-1", contentType: LANDING, tenantKey: "globex", label: "by ann", data: page("ACME home", "by ann") });
      assert.equal(saved.tenantKey, "acme");
      await governed.update(VERSION, saved.documentId, { label: "renamed", tenantKey: "globex" });
      assert.equal(world.tables[VERSION].find((r) => r.documentId === saved.documentId)?.tenantKey, "acme");
      // the page it is of, and the kind of page it is of, are not changed by an update (to another workspace's page or to any other)
      await assert.rejects(governed.update(VERSION, saved.documentId, { documentRef: "land-globex-1" }), rejected(403));
      await assert.rejects(governed.update(VERSION, saved.documentId, { contentType: "api::page.page" }), rejected(403));
      await assert.rejects(governed.update(VERSION, "pv-acme-1", { documentRef: "land-globex-1" }), rejected(403));
      assert.equal(world.tables[VERSION].find((r) => r.documentId === "pv-acme-1")?.documentRef, "land-acme-1");
      await governed.update(VERSION, saved.documentId, { documentRef: "land-acme-1", label: "the same page again" });
      await assert.rejects(governed.update(VERSION, "pv-globex-1", { label: "changed" }), rejected(403));
      await assert.rejects(governed.remove(VERSION, "pv-globex-1"), rejected(403));
      await assert.rejects(governed.remove(VERSION, "pv-keyless-new"), rejected(403));
      await governed.remove(VERSION, saved.documentId);
    });
    assert.equal(world.tables[VERSION].length, before, "what she saved, she deleted, and no other row went");
  });
});

describe("page versions, as an Author uses the Visual Builder's History and restore", () => {
  it("saves a version of her own page, finds it in its History with the earlier ones, and restores from what the list holds", async () => {
    // she made the page (an Author reads and changes what she made, and no other page), so she can read it
    world.tables[LANDING][0].createdBy = ACCOUNTS.abe.id;
    const saved = await api.post("abe", VERSION, { documentRef: "land-acme-1", contentType: LANDING, tenantKey: "acme", label: "Published", data: page("ACME home", "Fresh text from abe") });
    assert.equal(saved.status, 200, show(saved.json));
    const id = saved.json.documentId ?? saved.json.data?.documentId;
    assert.ok(id, "the save gave the version's id: " + show(saved.json));
    const history = await api.list("abe", VERSION, historyOf("land-acme-1"));
    assert.equal(history.status, 200, show(history.json));
    assert.deepEqual(idsOf(history).sort(), [id, "pv-acme-1", "pv-acme-2", "pv-old-1"].sort());
    // restoring takes the page's blocks from the row the list gave (the Builder keeps no other copy to ask for), and the row by id says the same
    const row = history.json.data.find((r: any) => r.documentId === id);
    assert.deepEqual(row.data.blocks, [{ type: "text", text: "Fresh text from abe" }]);
    const again = await api.get("abe", VERSION, id);
    assert.equal(again.status, 200);
    assert.deepEqual(again.json.data.blocks, [{ type: "text", text: "Fresh text from abe" }]);
    assert.deepEqual(history.json.data.find((r: any) => r.documentId === "pv-old-1").data.blocks, [{ type: "text", text: "ACME old text" }]);
    // a page of her workspace that she did not make is not one she reads: its versions that carry the workspace's key are hers to list, as before
    world.tables[LANDING][0].createdBy = 99;
    const others = await api.list("abe", VERSION, historyOf("land-acme-1"));
    assert.deepEqual(idsOf(others).sort(), [id, "pv-acme-1", "pv-acme-2"].sort());
    assert.equal((await api.get("abe", VERSION, "pv-old-1")).status, 403);
    // and nothing of another workspace's, for the one who saved it or any other
    assert.deepEqual(idsOf(await api.list("abe", VERSION, historyOf("land-globex-1"))), []);
    assert.deepEqual(idsOf(await api.list("nan", VERSION, historyOf("land-acme-1"))), []);
  });
});
