// The shared block library (lib/cms/governance.ts, blockLibrary; app/api/cms/block-library): a workspace's administrators share one of the
// workspace's block types, every workspace's Marketplace lists it with the name of the workspace that shared it, another workspace installs a
// copy of its own, and the type that was shared stays as it is. An entry is a block type that belongs to no workspace and names the workspace
// that shared it, written on the engine's service account; a workspace's people do not change or remove one by its id, and a type is never
// taken out of its own workspace to share it. Called here as members of two made-up workspaces, against an engine faked by tables of rows
// (tests/helpers/fake-engine.ts).
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, STRAPI, STUDIO, api, asMember, callsFor, installFakeEngine, onFetch, removeFakeEngine, resetWorld, seen, show, world } from "./helpers/fake-engine";

const BT = "api::block-type.block-type";
const NOT_ADMIN_SHARE = "Only a workspace administrator can share a block type.";
const NOT_ADMIN_WITHDRAW = "Only a workspace administrator can take a block type out of the library.";
const NOT_SHARER = "Only an administrator of the workspace that shared a block type can take it out of the library.";
const NO_WORKSPACE = "Block types are shared from a workspace: the library names the workspace that shared each one.";
/** what Studio tells an account that no workspace's roster lists, whatever it asks (resolveEffectiveTenant) */
const ON_NO_ROSTER = "This account belongs to no workspace.";
const NO_LIBRARY = "The shared block library needs Strapi, which this installation does not have.";
const NOT_OURS = "This block type is not one of this workspace's: install a copy of it to change it.";

type Routes = {
  list: typeof import("../app/api/cms/block-library/route");
  one: typeof import("../app/api/cms/block-library/[id]/route");
  NextRequest: typeof import("next/server").NextRequest;
};
let routes: Routes;
before(async () => {
  await installFakeEngine();
  // after the fake engine: Studio reads its settings when its modules load
  routes = {
    list: await import("../app/api/cms/block-library/route"),
    one: await import("../app/api/cms/block-library/[id]/route"),
    NextRequest: (await import("next/server")).NextRequest,
  };
});
after(removeFakeEngine);

type Answer = { status: number; json: any };
async function call(who: string, fn: () => Promise<Response>): Promise<Answer> {
  const res = await asMember(who, fn);
  return { status: res.status, json: await res.json().catch(() => null) };
}
const library = {
  state: (who: string) => call(who, () => routes.list.GET()),
  share: (who: string, id: string) => call(who, () => routes.list.POST(new routes.NextRequest(STUDIO + "/api/cms/block-library", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }),
  }))),
  withdraw: (who: string, id: string) => call(who, () => routes.one.DELETE(
    new routes.NextRequest(STUDIO + "/api/cms/block-library/" + id, { method: "DELETE" }), { params: Promise.resolve({ id }) })),
};

/** acme's type and globex's, and one of the operator's own (it belongs to no workspace, and was never shared). */
const TEAM = {
  documentId: "bt-acme-team", key: "team-card", name: "Team card", icon: "users",
  fieldsSchema: [{ key: "heading", label: "Heading", type: "text" }, { key: "photo", label: "Photo", type: "image" }],
  template: '<h3>{{heading}}</h3><img src="{{photo}}" alt="" />', visualElements: [{ id: "heading", kind: "heading", opts: { level: "h3" } }], tenant: "acme",
};
const PRICE = { documentId: "bt-globex-price", key: "price-card", name: "Price card", icon: "star", fieldsSchema: [{ key: "price", label: "Price", type: "text" }], template: "<p>{{price}}</p>", visualElements: null, tenant: "globex" };
const NOTE = { documentId: "bt-platform-note", key: "platform-note", name: "Platform note", icon: "doc", fieldsSchema: [], template: "<p>note</p>", visualElements: null, tenant: null };

const rows = () => world.tables[BT];
const entries = () => rows().filter((r) => r.sharedFrom);
const snapshot = () => structuredClone(rows());
/** The engine's calls that wrote a block type, and the account each came on. */
const writes = () => callsFor(BT).filter((c) => c.method !== "GET").map((c) => ({ method: c.method, path: c.path, as: c.headers.authorization }));

beforeEach(() => {
  resetWorld();
  world.tables[BT] = [structuredClone(TEAM), structuredClone(PRICE), structuredClone(NOTE)];
  world.tables["api::audit-log.audit-log"] = [];
});

describe("the shared block library", () => {
  it("is not offered where the engine's service account cannot sign in, and taking an entry out is then a 503", async () => {
    // first in the file: Studio keeps the service account's token once it has one, and this asks what it does with none (an installation
    // with no Strapi, such as the hub, where the address Studio is given for Strapi answers nothing). Asked as the operator: Studio reads
    // the workspace list on that account too, and the operator is the one person here who reads it with their own session
    onFetch(STRAPI + "/admin/login", () => new Response(JSON.stringify({ error: { message: "Invalid credentials" } }), { status: 400 }));
    const s = await library.state("root");
    assert.equal(s.status, 200, show(s.json));
    assert.deepEqual(s.json, { available: false, workspace: null, mayShare: false, mayInstall: false, entries: [] });
    const r = await library.withdraw("root", "bt-anything");
    assert.equal(r.status, 503, show(r.json));
    assert.equal(r.json.error, NO_LIBRARY);
    assert.deepEqual(writes(), []);
  });

  it("is not offered when the engine does not answer the library's read (an engine that is down, or one older than its two fields)", async () => {
    onFetch(STRAPI + "/content-manager/collection-types/" + BT, (url, init) => {
      if ((init?.method ?? "GET") === "GET" && new URL(url).searchParams.has("filters[sharedFrom][$ne]")) {
        return new Response(JSON.stringify({ error: { status: 400, name: "ValidationError", message: "Invalid key sharedFrom" } }), { status: 400 });
      }
      throw new Error("not asked here");
    });
    const s = await library.state("ann");
    assert.equal(s.status, 200);
    assert.equal(s.json.available, false);
  });

  it("takes an administrator's type: every workspace's Marketplace lists it with the name of the workspace that shared it, and the type stays as it is", async () => {
    const before = snapshot();
    const r = await library.share("ann", TEAM.documentId);
    assert.equal(r.status, 200, show(r.json));
    assert.deepEqual(r.json.from, { key: "acme", name: "ACME Agency" });
    assert.equal(r.json.sharedKey, "team-card");
    // the type that was shared is as it was, and the library's entry is a row of its own, of no workspace, made on the service account
    assert.deepEqual(rows().filter((x) => !x.sharedFrom), before);
    const [entry, ...more] = entries();
    assert.equal(more.length, 0);
    assert.equal(entry.tenant, undefined, "the entry belongs to no workspace");
    assert.equal(entry.documentId, r.json.id);
    assert.match(entry.key, /^library-acme-team-card-[a-z0-9]+$/);
    assert.deepEqual({ name: entry.name, icon: entry.icon, fieldsSchema: entry.fieldsSchema, template: entry.template, visualElements: entry.visualElements, sharedFrom: entry.sharedFrom, sharedKey: entry.sharedKey },
      { name: TEAM.name, icon: TEAM.icon, fieldsSchema: TEAM.fieldsSchema, template: TEAM.template, visualElements: TEAM.visualElements, sharedFrom: "acme", sharedKey: "team-card" });
    assert.deepEqual(writes(), [{ method: "POST", path: "/content-manager/collection-types/" + BT, as: "Bearer legacy-scheduler" }]);
    assert.deepEqual(world.tables["api::audit-log.audit-log"].map((a) => [a.action, a.contentType, a.entryId, a.adminEmail, a.tenantKey]), [["block_library_share", BT, entry.documentId, ACCOUNTS.ann.email, "acme"]]);

    // what each one's Marketplace is told
    const as = async (who: string) => { const s = await library.state(who); assert.equal(s.status, 200, show(s.json)); return s.json; };
    const globex = await as("nan");
    assert.deepEqual({ ...globex, entries: undefined }, { available: true, workspace: "globex", mayShare: true, mayInstall: true, entries: undefined });
    assert.deepEqual(globex.entries.map((e: any) => [e.id, e.name, e.from, e.sharedKey, e.mayWithdraw]), [[entry.documentId, "Team card", { key: "acme", name: "ACME Agency" }, "team-card", false]]);
    assert.deepEqual(globex.entries[0].fieldsSchema, TEAM.fieldsSchema);
    assert.equal(globex.entries[0].template, TEAM.template);
    const acme = await as("ann");
    assert.deepEqual([acme.workspace, acme.mayShare, acme.entries[0].mayWithdraw], ["acme", true, true]);
    // an Author of the workspace that shared it installs and does not share; an operator, in no workspace, takes entries out and installs nothing
    const author = await as("abe");
    assert.deepEqual([author.workspace, author.mayShare, author.mayInstall, author.entries[0].mayWithdraw], ["acme", false, true, false]);
    const operator = await as("root");
    assert.deepEqual([operator.workspace, operator.mayShare, operator.mayInstall, operator.entries[0].mayWithdraw], [null, false, false, true]);
    // the operator's own type, which belongs to no workspace but was never shared, is not in the library
    assert.ok(!operator.entries.some((e: any) => e.id === NOTE.documentId));
  });

  it("is installed from as any new block type is made: the copy is the installer's workspace's, and the entry stays", async () => {
    const shared = await library.share("ann", TEAM.documentId);
    const entry = (await library.state("nan")).json.entries[0];
    const made = await api.post("nan", BT, { name: entry.name, key: "team-card-x1y2", icon: entry.icon, fieldsSchema: entry.fieldsSchema, template: entry.template, visualElements: entry.visualElements });
    assert.equal(made.status, 200, show(made.json));
    const copy = rows().find((x) => x.key === "team-card-x1y2");
    assert.equal(copy?.tenant, "globex");
    assert.equal(copy?.sharedFrom, undefined, "a copy is the workspace's own type, not an entry of the library");
    assert.deepEqual((await library.state("nan")).json.entries.map((e: any) => e.id), [shared.json.id]);
  });

  it("is brought up to date by a second share of the same type, not given a second entry", async () => {
    const first = await library.share("ann", TEAM.documentId);
    const changed = await api.put("ann", BT, TEAM.documentId, { name: "Team card, wide", template: "<h2>{{heading}}</h2>" });
    assert.equal(changed.status, 200, show(changed.json));
    const second = await library.share("ann", TEAM.documentId);
    assert.equal(second.status, 200, show(second.json));
    assert.equal(second.json.id, first.json.id);
    const [entry, ...more] = entries();
    assert.equal(more.length, 0);
    assert.deepEqual([entry.name, entry.template], ["Team card, wide", "<h2>{{heading}}</h2>"]);
    assert.deepEqual(world.tables["api::audit-log.audit-log"].filter((a) => a.action.startsWith("block_library_")).map((a) => a.action), ["block_library_share", "block_library_update"]);
  });

  it("is shared into by a workspace's administrators only: an Author, an Editor on no workspace's roster and an operator are refused, and nothing is written", async () => {
    const before = snapshot();
    const refused = async (who: string, message: string) => {
      const r = await library.share(who, TEAM.documentId);
      assert.equal(r.status, 403, `${who}: ${show(r.json)}`);
      assert.equal(r.json.error, message, who);
    };
    await refused("abe", NOT_ADMIN_SHARE);
    await refused("dan", ON_NO_ROSTER);
    await refused("root", NO_WORKSPACE);
    assert.deepEqual(rows(), before);
    assert.deepEqual(writes(), []);
  });

  it("takes only the workspace's own type: another workspace's, an entry of the library and one that is not there are not found", async () => {
    const shared = await library.share("nan", PRICE.documentId);
    assert.equal(shared.status, 200, show(shared.json));
    const before = snapshot();
    seen.length = 0;
    for (const id of [PRICE.documentId, shared.json.id, NOTE.documentId, "bt-nowhere"]) {
      const r = await library.share("ann", id);
      assert.equal(r.status, 404, `${id}: ${show(r.json)}`);
    }
    assert.deepEqual(rows(), before);
    assert.deepEqual(writes(), []);
  });

  it("is taken out of only by an administrator of the workspace that shared the entry, or an operator; the copies installed stay", async () => {
    const shared = await library.share("ann", TEAM.documentId);
    const id = shared.json.id;
    assert.equal((await api.post("nan", BT, { name: "Team card", key: "team-card-k3m4", fieldsSchema: TEAM.fieldsSchema, template: TEAM.template })).status, 200);
    const refused = async (who: string, message: string) => {
      const r = await library.withdraw(who, id);
      assert.equal(r.status, 403, `${who}: ${show(r.json)}`);
      assert.equal(r.json.error, message, who);
      assert.equal(entries().length, 1, who);
    };
    await refused("nan", NOT_SHARER);
    await refused("abe", NOT_ADMIN_WITHDRAW);
    await refused("dan", ON_NO_ROSTER);
    // the workspace's own type is not an entry: it is not found, and stays
    const own = await library.withdraw("ann", TEAM.documentId);
    assert.equal(own.status, 404);
    assert.ok(rows().some((x) => x.documentId === TEAM.documentId));

    const out = await library.withdraw("ann", id);
    assert.equal(out.status, 200, show(out.json));
    assert.equal(entries().length, 0);
    assert.ok(rows().some((x) => x.documentId === TEAM.documentId), "the type that was shared stays");
    assert.ok(rows().some((x) => x.key === "team-card-k3m4" && x.tenant === "globex"), "globex's copy stays");
    assert.deepEqual((await library.state("nan")).json.entries, []);

    // an operator takes out any workspace's entry
    const again = await library.share("ann", TEAM.documentId);
    const byOperator = await library.withdraw("root", again.json.id);
    assert.equal(byOperator.status, 200, show(byOperator.json));
    assert.equal(entries().length, 0);
    assert.deepEqual(world.tables["api::audit-log.audit-log"].filter((a) => a.action === "block_library_withdraw").map((a) => [a.adminEmail, a.tenantKey]),
      [[ACCOUNTS.ann.email, "acme"], [ACCOUNTS.root.email, null]]);
  });

  it("is not changed or removed through the generic routes by a workspace's people, nor is any block type that belongs to no workspace", async () => {
    const shared = await library.share("ann", TEAM.documentId);
    const before = snapshot();
    seen.length = 0;
    for (const who of ["ann", "nan", "abe"]) {
      for (const id of [shared.json.id, NOTE.documentId]) {
        const put = await api.put(who, BT, id, { name: "Taken", tenant: 1 });
        assert.equal(put.status, 403, `${who} update ${id}: ${show(put.json)}`);
        assert.equal(put.json.error, NOT_OURS);
        const del = await api.del(who, BT, id);
        assert.equal(del.status, 403, `${who} delete ${id}: ${show(del.json)}`);
      }
    }
    assert.deepEqual(rows(), before);
    assert.deepEqual(writes(), [], "nothing reached the engine");
    // a workspace's people change their own workspace's types
    assert.equal((await api.put("ann", BT, TEAM.documentId, { name: "Team card" })).status, 200);
    // and an operator changes any
    assert.equal((await api.put("root", BT, shared.json.id, { name: "Team card (checked)" })).status, 200);
    assert.equal(entries()[0].name, "Team card (checked)");
  });
});
