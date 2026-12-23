// The rows Studio keeps in the engine for itself (the search index, and the ledger of the payment provider's events) are no content, and no
// screen shows them through the generic content routes (/api/cms/entries/...). The engine does not scope them to a workspace: its tenant
// hook looks at the types that carry a `tenant` relation, and these carry a `tenantKey` of their own or no workspace at all. So the routes
// refuse them, for reads and for every kind of write, to everyone who is in a workspace (or on none); an operator, the platform's own
// administrator who is on no workspace's roster, reads and writes them there, and publishes none (they have no draft). The code that owns
// the rows does not go through the routes and is asked here to work as well. Called as members of two made-up workspaces, in this
// process, against an engine faked by tables of rows (tests/helpers/fake-engine.ts), and by governed.* itself, which the routes, the WebX
// Agent's tools and the background jobs all call; nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, SECRET, STRAPI, api, asJob, asMember, controlMember, governance, idsOf, installFakeControl, installFakeEngine, removeFakeControl, removeFakeEngine, resetWorld, seen, show, world } from "./helpers/fake-engine";

const EMBEDDING = "api::doc-embedding.doc-embedding";
const LEDGER = "api::stripe-webhook-event.stripe-webhook-event";
const ARTICLE = "api::article.article";
const RELEASE = "api::release.release";
const AB = "api::ab-event.ab-event";
const LANDING = "api::landing.landing";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  installFakeControl();
  world.tables[EMBEDDING] = [
    { documentId: "emb-acme-1", tenantKey: "acme", documentRef: "art-acme-1", contentType: ARTICLE, title: "ACME opening hours", text: "ACME is open from nine to five.", vector: [1, 0] },
    { documentId: "emb-globex-1", tenantKey: "globex", documentRef: "art-globex-1", contentType: ARTICLE, title: "GLOBEX layoff plan", text: "GLOBEX will let a third of its staff go.", vector: [0, 1] },
  ];
  world.tables[LEDGER] = [
    { documentId: "evt-1", eventId: "evt_100", type: "invoice.paid", resolved: true },
    { documentId: "evt-2", eventId: "evt_101", type: "customer.subscription.deleted", resolved: false },
  ];
  world.tables[ARTICLE] = [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" },
    { documentId: "art-globex-1", locale: "en", tenant: "globex", title: "GLOBEX layoff plan" },
  ];
  world.tables[RELEASE] = [];
  world.tables[LANDING] = [{ documentId: "land-acme-1", locale: "en", tenant: "acme", title: "ACME splash" }];
  world.tables[AB] = [{ documentId: "ab-1", documentRef: "land-acme-1", variant: "A", kind: "view" }];
});
afterEach(removeFakeControl);

/** the two types, with a row of the first workspace and one of the second (the ledger has no workspace: any two rows) */
const TYPES: [string, string, string][] = [[EMBEDDING, "emb-acme-1", "emb-globex-1"], [LEDGER, "evt-1", "evt-2"]];
/** an Editor, an Author, another workspace's Editor and an Editor on no roster: none of them is an operator */
const PEOPLE = ["ann", "abe", "nan", "dan"];
/** the platform's own Super Admin, on no workspace's roster: an operator */
const OPERATOR = "root";
const askedAbout = (uid: string) => seen.filter((c) => c.path.includes("/" + uid));

describe("the fake engine answers as the measured engine does", () => {
  const raw = async (who: string, uid: string, id = "") => {
    const r = await fetch(`${STRAPI}/content-manager/collection-types/${uid}${id ? "/" + id : ""}`, { headers: { authorization: "Bearer legacy-" + who, "x-internal-secret": SECRET } });
    return { status: r.status, json: await r.json() };
  };

  it("hands an Editor of one workspace nothing of the search index or the ledger, neither rows nor a list, and no one else's either", async () => {
    for (const [uid, own, other] of TYPES) {
      for (const who of ["ann", "abe", "nan", "dan"]) {
        assert.equal((await raw(who, uid)).status, 403, `${who} ${uid} list`);
        assert.equal((await raw(who, uid, own)).status, 403, `${who} ${uid} own`);
        assert.equal((await raw(who, uid, other)).status, 403, `${who} ${uid} other`);
      }
      // the shared account (the platform's own, which Studio's server keeps these rows with) and a Super Admin read them
      assert.equal((await raw("scheduler", uid)).json.results.length, 2, uid + " list as the shared account");
      assert.equal((await raw("root", uid, other)).status, 200, uid + " other as a Super Admin");
    }
    // while a type the engine does scope keeps the other workspace's row from her
    assert.equal((await raw("ann", ARTICLE, "art-acme-1")).status, 200);
    assert.equal((await raw("ann", ARTICLE, "art-globex-1")).status, 403);
  });
});

describe("the generic content routes", () => {
  it("refuse every read of them, to everyone who is in a workspace or on none, and ask the engine nothing", async () => {
    for (const [uid, own, other] of TYPES) {
      for (const who of PEOPLE) {
        const at = `${who} ${uid}`;
        const list = await api.list(who, uid);
        assert.equal(list.status, 403, at + " list: " + show(list.json));
        assert.equal((await api.list(who, uid, { filter: [{ field: "tenantKey", op: "eq", value: "globex" }] })).status, 403, at + " list of one workspace's");
        for (const id of [own, other]) {
          const got = await api.get(who, uid, id);
          assert.equal(got.status, 403, `${at} ${id}: ${show(got.json)}`);
          assert.equal(got.json?.text, undefined, `${at} ${id} was given its text`);
        }
      }
      assert.deepEqual(askedAbout(uid), [], uid + ": the engine was asked about it");
    }
  });

  it("refuse every write to them, to everyone who is in a workspace or on none, and ask the engine nothing", async () => {
    const before = structuredClone(world.tables);
    for (const [uid, own, other] of TYPES) {
      for (const who of PEOPLE) {
        const at = `${who} ${uid}`;
        const made = await api.post(who, uid, { documentRef: "art-acme-1", tenantKey: "acme", title: "planted", text: "planted", eventId: "evt_planted" });
        assert.equal(made.status, 403, at + " create: " + show(made.json));
        for (const id of [own, other]) {
          const put = await api.put(who, uid, id, { title: "changed", resolved: true });
          assert.equal(put.status, 403, `${at} ${id} update: ${show(put.json)}`);
          const del = await api.del(who, uid, id);
          assert.equal(del.status, 403, `${at} ${id} delete: ${show(del.json)}`);
          const pub = await api.publish(who, uid, id);
          assert.equal(pub.status, 403, `${at} ${id} publish: ${show(pub.json)}`);
          const unpub = await api.unpublish(who, uid, id);
          assert.equal(unpub.status, 403, `${at} ${id} unpublish: ${show(unpub.json)}`);
        }
      }
      assert.deepEqual(askedAbout(uid), [], uid + ": the engine was asked about it");
    }
    assert.deepEqual(world.tables, before, "a table changed");
  });

  it("are not the way a scheduled release publishes them either", async () => {
    world.tables[RELEASE] = [{
      documentId: "rel-1", state: "scheduled", scheduledAt: new Date(Date.now() - 60_000).toISOString(), tenant: "acme",
      items: [{ contentType: EMBEDDING, documentRef: "emb-acme-1" }, { contentType: LEDGER, documentRef: "evt-1" }],
    }];
    const r = await governance().processDueReleases();
    assert.deepEqual(r, { processed: 0, failed: 1 });
    assert.equal(world.tables[RELEASE][0].state, "failed");
    assert.match(world.tables[RELEASE][0].note, /doc-embedding\.doc-embedding\/emb-acme-1: This content type must be managed through its own screen/);
    assert.match(world.tables[RELEASE][0].note, /stripe-webhook-event\.stripe-webhook-event\/evt-1: This content type must be managed through its own screen/);
    assert.deepEqual(seen.filter((c) => c.path.endsWith("/actions/publish")), [], "the engine was asked to publish something");
  });

  it("leave the types next to them alone", async () => {
    assert.equal((await api.get("ann", ARTICLE, "art-acme-1")).status, 200);
    assert.equal((await api.get("ann", ARTICLE, "art-globex-1")).status, 403);
    assert.deepEqual(idsOf(await api.list("ann", ARTICLE)), ["art-acme-1"]);
    // and a release of a workspace that names its own article publishes it (a release is its workspace's: tests/release-owner.test.ts)
    world.tables[RELEASE] = [{ documentId: "rel-2", state: "scheduled", scheduledAt: new Date(Date.now() - 60_000).toISOString(), tenant: "acme", items: [{ contentType: ARTICLE, documentRef: "art-acme-1" }] }];
    assert.deepEqual(await governance().processDueReleases(), { processed: 1, failed: 0 });
    assert.equal(seen.filter((c) => c.method === "POST" && c.path === `/content-manager/collection-types/${ARTICLE}/art-acme-1/actions/publish`).length, 1);
  });
});

describe("for an operator, who is on no workspace's roster", () => {
  it("the generic routes list and read both types, whole", async () => {
    for (const [uid, own, other] of TYPES) {
      assert.deepEqual(idsOf(await api.list(OPERATOR, uid)).sort(), [own, other].sort(), uid + " list");
      for (const id of [own, other]) assert.equal((await api.get(OPERATOR, uid, id)).status, 200, `${uid} ${id}`);
    }
    assert.match(show((await api.get(OPERATOR, EMBEDDING, "emb-globex-1")).json), /GLOBEX will let a third/);
  });

  it("and write them: create, update and delete a row of each", async () => {
    const planted = await api.post(OPERATOR, EMBEDDING, { documentRef: "art-acme-3", tenantKey: "acme", title: "added", text: "added" });
    assert.equal(planted.status, 200, show(planted.json));
    assert.ok(world.tables[EMBEDDING].some((r) => r.documentId === planted.json.documentId && r.title === "added"), "the row is not in the index");
    assert.equal((await api.put(OPERATOR, LEDGER, "evt-2", { resolved: true })).status, 200);
    assert.equal(world.tables[LEDGER].find((r) => r.documentId === "evt-2")?.resolved, true);
    assert.equal((await api.del(OPERATOR, EMBEDDING, "emb-globex-1")).status, 200);
    assert.equal(world.tables[EMBEDDING].some((r) => r.documentId === "emb-globex-1"), false, "the row is still in the index");
    assert.equal((await api.del(OPERATOR, LEDGER, "evt-1")).status, 200);
    assert.equal(world.tables[LEDGER].some((r) => r.documentId === "evt-1"), false, "the row is still in the ledger");
  });

  it("but publishes none of them, nor takes one back: they have no draft, and a release may not name one", async () => {
    for (const [uid, own, other] of TYPES) {
      for (const id of [own, other]) {
        const pub = await api.publish(OPERATOR, uid, id);
        assert.equal(pub.status, 403, `${uid} ${id} publish: ${show(pub.json)}`);
        assert.equal((await api.unpublish(OPERATOR, uid, id)).status, 403, `${uid} ${id} unpublish`);
      }
    }
    assert.deepEqual(seen.filter((c) => c.path.endsWith("/actions/publish") || c.path.endsWith("/actions/unpublish")), [], "the engine was asked to publish something");
  });

  it("is no operator when the account is also on a workspace's roster: it acts in that workspace, and is turned away like its members", async () => {
    world.tenants[0].adminEmails.push(ACCOUNTS.root.email);
    governance().invalidateTenantCache();
    for (const [uid, own] of TYPES) {
      assert.equal((await api.list(OPERATOR, uid)).status, 403, uid + " list");
      assert.equal((await api.get(OPERATOR, uid, own)).status, 403, uid + " get");
      assert.equal((await api.post(OPERATOR, uid, { title: "planted" })).status, 403, uid + " create");
      assert.equal((await api.put(OPERATOR, uid, own, { title: "changed" })).status, 403, uid + " update");
      assert.equal((await api.del(OPERATOR, uid, own)).status, 403, uid + " delete");
      assert.deepEqual(askedAbout(uid), [], uid + ": the engine was asked about it");
    }
  });
});

describe("governed.* itself, which the routes, the WebX Agent's tools and the background jobs all call", () => {
  const governed = () => governance().governed;
  const rejected = (status: number) => (e: unknown) => (e as { status?: number }).status === status;
  const ROWS: [string, string][] = [[EMBEDDING, "emb-acme-1"], [LEDGER, "evt-1"], [AB, "ab-1"]];

  it("refuses anyone in a workspace, or on none, every read of the index and the ledger and every write of the three", async () => {
    const before = structuredClone(world.tables);
    for (const who of PEOPLE) {
      for (const [uid, id] of ROWS) {
        const at = `${who} ${uid}`;
        if (uid !== AB) {
          await assert.rejects(asMember(who, () => governed().list(uid)), rejected(403), at + " list");
          await assert.rejects(asMember(who, () => governed().get(uid, id)), rejected(403), at + " get");
        }
        await assert.rejects(asMember(who, () => governed().create(uid, { title: "planted", tenantKey: "acme" })), rejected(403), at + " create");
        await assert.rejects(asMember(who, () => governed().update(uid, id, { title: "changed" })), rejected(403), at + " update");
        await assert.rejects(asMember(who, () => governed().remove(uid, id)), rejected(403), at + " remove");
      }
    }
    assert.deepEqual(world.tables, before, "a table changed");
    for (const [uid] of ROWS) assert.deepEqual(askedAbout(uid), [], uid + ": the engine was asked about it");
  });

  it("gives an operator the same reads and writes the routes do", async () => {
    for (const uid of [EMBEDDING, LEDGER]) assert.equal((await asMember(OPERATOR, () => governed().list<any>(uid))).data.length, 2, uid + " list");
    assert.equal((await asMember(OPERATOR, () => governed().get<any>(LEDGER, "evt-2"))).eventId, "evt_101");
    const made = await asMember(OPERATOR, () => governed().create<any>(AB, { documentRef: "land-acme-1", variant: "B", kind: "view" }));
    assert.ok(world.tables[AB].some((r) => r.documentId === made.documentId), "the counter was not written");
    await asMember(OPERATOR, () => governed().update(AB, "ab-1", { kind: "conversion" }));
    assert.equal(world.tables[AB].find((r) => r.documentId === "ab-1")?.kind, "conversion");
    await asMember(OPERATOR, () => governed().remove(AB, "ab-1"));
    assert.equal(world.tables[AB].some((r) => r.documentId === "ab-1"), false);
  });

  it("is not reached by a background job, nor by anyone signed in through webx-control, a super admin of it included", async () => {
    controlMember("cora", { email: ACCOUNTS.ann.email, tenantKey: "acme", role: "editor" });
    controlMember("sam", { email: ACCOUNTS.ann.email, tenantKey: "acme", role: "admin", superAdmin: true });
    const before = structuredClone(world.tables);
    for (const [uid, id] of ROWS) {
      const doors: [string, <T>(fn: () => Promise<T>) => Promise<T>][] = [
        ["a job", (fn) => asJob("ann", "acme", fn)], ["cora", (fn) => asMember("cora", fn)], ["sam", (fn) => asMember("sam", fn)],
      ];
      for (const [who, door] of doors) {
        const at = `${who} ${uid}`;
        await assert.rejects(door(() => governed().list(uid)), rejected(403), at + " list");
        await assert.rejects(door(() => governed().create(uid, { title: "planted", tenantKey: "acme" })), rejected(403), at + " create");
        await assert.rejects(door(() => governed().update(uid, id, { title: "changed" })), rejected(403), at + " update");
        await assert.rejects(door(() => governed().remove(uid, id)), rejected(403), at + " remove");
      }
      assert.equal((await api.list("sam", uid)).status, 403, "sam, by the routes: " + uid);
      assert.equal((await api.post("sam", uid, { title: "planted" })).status, 403, "sam creates by the routes: " + uid);
    }
    assert.deepEqual(world.tables, before, "a table changed");
  });
});

describe("the code that owns the rows", () => {
  it("keeps the ledger of the payment provider's events: one claim for each event, and a note of what was handled", async () => {
    const gov = governance();
    assert.equal(await gov.claimStripeEvent("evt_200", "invoice.paid"), true);
    const row = world.tables[LEDGER].find((r) => r.eventId === "evt_200");
    assert.ok(row, "the event was not written down");
    assert.equal(row.type, "invoice.paid");
    assert.notEqual(row.resolved, true);
    await gov.markStripeEventResolved("evt_200");
    assert.equal(world.tables[LEDGER].find((r) => r.eventId === "evt_200")?.resolved, true);
  });

  it("keeps the search index: a workspace's entries go in with its key, and a search finds that workspace's rows only", async () => {
    const { vectorUpsert, vectorQuery } = await import("../lib/vectorstore");
    const auth = { credential: "legacy-" + "ann" };
    const n = await vectorUpsert([{ documentRef: "art-acme-2", contentType: ARTICLE, title: "ACME holidays", text: "Closed on public holidays.", vector: [0.9, 0.1] }], { auth, tenant: "acme" });
    assert.equal(n, 1);
    const written = world.tables[EMBEDDING].find((r) => r.documentRef === "art-acme-2");
    assert.equal(written?.tenantKey, "acme");
    const hits = await vectorQuery([1, 0], { auth, tenant: "acme" });
    assert.deepEqual(hits.map((h) => h.title), ["ACME opening hours", "ACME holidays"]);
    assert.ok(hits.every((h) => !/GLOBEX/.test(JSON.stringify(h))), "another workspace's text was found: " + show(hits));
    assert.equal(ACCOUNTS.ann.email, "ann@acme.test"); // the account the index is written as is the Editor's own
  });

  it("makes every call of the search index on the shared account, with the internal secret the engine lets Studio's own server through on", async () => {
    const { vectorUpsert, vectorQuery } = await import("../lib/vectorstore");
    const auth = { credential: "legacy-" + "ann" };
    await vectorUpsert([{ documentRef: "art-acme-3", contentType: ARTICLE, title: "ACME parking", text: "Parking is behind the hall.", vector: [0.8, 0.2] }], { auth, tenant: "acme" });
    await vectorQuery([1, 0], { auth, tenant: "acme" });
    const calls = askedAbout(EMBEDDING);
    assert.ok(calls.some((c) => c.method === "GET") && calls.some((c) => c.method === "POST"), "the index was not read and written: " + show(calls.map((c) => c.method + " " + c.path)));
    for (const c of calls) {
      assert.equal(c.headers.authorization, "Bearer legacy-scheduler", `${c.method} ${c.path} went on another account`);
      assert.equal(c.headers["x-internal-secret"], SECRET, `${c.method} ${c.path} carried no internal secret`);
    }
  });
});
