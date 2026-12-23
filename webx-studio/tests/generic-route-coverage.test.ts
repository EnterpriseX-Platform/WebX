// Every content type the product has is accounted for on the generic content routes (/api/cms/entries/...).
//
// The engine keeps a workspace's content apart for an Editor with a hook of its own (strapi-cms/src/index.ts, SCOPED), and the hook looks
// at the types that carry a `tenant` relation and no others. Every other type is given whole to an Editor by the engine, so what keeps one
// workspace's rows from another's there is Studio's own rules (lib/cms/governance.ts): a filter, a check on the row, a refusal. A type
// with no rule of either kind falls through: any member of any workspace lists, reads and changes every workspace's rows. So this asks,
// for every type the product has and for the types of tomorrow:
//  - every content type the content model names has a line in TREATMENT below, saying how the routes keep it from the wrong workspace,
//    and a type without one fails the first test until someone decides (that is the point at which a new type cannot slip past);
//  - what a type's own schema says is held to that line: a `tenant` relation is a workspace type the engine's hook scopes, a `tenantKey`
//    is a rule of Studio's or a block, and a type that names no workspace is one of the deliberate cases;
//  - then, for each type, whatever its line promises is tried through the routes, as members of two made-up workspaces, against an engine
//    faked as the measured one answered (tests/helpers/fake-engine.ts): the first workspace's Editor and Author never get a row of the
//    second's, from a list or by id, and change or delete none; a blocked type answers nobody; and so on.
// Nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ENGINE_PLATFORM_COPY, ENGINE_SCOPED, ENGINE_SCOPED_COPY, PRODUCT, PUBLISHABLE, TENANT, api, callsFor, enginePlatformFromSource, engineScopedFromSource, governance, idsOf, installFakeEngine, removeFakeEngine, resetWorld, show, world,
} from "./helpers/fake-engine";
import type { Row } from "./helpers/fake-engine";

/** How the generic routes keep a content type from the wrong workspace:
 *  workspace      a `tenant` relation: the engine's hook scopes it for an Editor, and Studio's own checks (a filter, a look at the owner of
 *                 the row) hold for whoever the engine does not narrow; an Author sees only what she made, and never another workspace's
 *  workspace-key  a `tenantKey` string the engine does not look at: Studio filters lists by it, checks a row by id, and stamps writes
 *  own-row        the workspace registry: a member reads and changes their own workspace's row only
 *  pinned-page    the A/B counters: read for one landing page the caller can read, written by an operator only
 *  operator-only  the search index and the payment ledger: read and written through the routes by an operator only (the platform's own
 *                 administrator, on no workspace's roster), and by no one who is in a workspace
 *  blocked        Studio's own records: no read and no write goes through the routes (the code that owns the rows does not use them) */
type Treatment = "workspace" | "workspace-key" | "own-row" | "pinned-page" | "operator-only" | "blocked";

const TREATMENT: Record<string, Treatment> = {
  // a `tenant` relation: the engine's SCOPED, 35 types
  "api::application.application": "workspace", "api::article.article": "workspace", "api::award.award": "workspace", "api::banner.banner": "workspace",
  "api::block-type.block-type": "workspace", "api::blog.blog": "workspace", "api::breaking-news.breaking-news": "workspace", "api::catalog.catalog": "workspace",
  "api::complaint.complaint": "workspace", "api::consent-log.consent-log": "workspace", "api::contact-message.contact-message": "workspace",
  "api::dataset.dataset": "workspace", "api::download.download": "workspace", "api::ebook.ebook": "workspace", "api::event.event": "workspace",
  "api::faq.faq": "workspace", "api::gallery.gallery": "workspace", "api::home-page.home-page": "workspace", "api::icon.icon": "workspace",
  "api::job.job": "workspace", "api::landing.landing": "workspace", "api::location.location": "workspace", "api::menu-item.menu-item": "workspace",
  "api::page.page": "workspace", "api::poll.poll": "workspace", "api::popup.popup": "workspace", "api::registration.registration": "workspace",
  "api::release.release": "workspace", "api::review.review": "workspace", "api::search-stat.search-stat": "workspace", "api::service.service": "workspace",
  "api::sitemap-node.sitemap-node": "workspace", "api::top-graphic.top-graphic": "workspace", "api::video.video": "workspace", "api::weblink.weblink": "workspace",
  // a `tenantKey` string that Studio narrows by (the audit log, page templates and field policies also keep rows with no key: the platform's, and the shared ones)
  "api::audit-log.audit-log": "workspace-key", "api::page-template.page-template": "workspace-key", "api::page-version.page-version": "workspace-key",
  "api::field-policy.field-policy": "workspace-key",
  // Studio's own records, which no screen reads or writes through the routes
  "api::agent-job.agent-job": "blocked", "api::agent-schedule.agent-schedule": "blocked", "api::agent-thread.agent-thread": "blocked",
  "api::custom-role.custom-role": "blocked", "api::mfa-enrollment.mfa-enrollment": "blocked", "api::sso-credential.sso-credential": "blocked",
  // the search index and the payment ledger: the platform's rows, which an operator may look into and mend through the routes
  "api::doc-embedding.doc-embedding": "operator-only", "api::stripe-webhook-event.stripe-webhook-event": "operator-only",
  // the rest, one each
  "api::ab-event.ab-event": "pinned-page",
  "api::tenant.tenant": "own-row",
};

/** The types a content model's folder names, with what each schema says of itself. */
type ModelType = { uid: string; attributes: Record<string, any> };
function typesOf(apiDir: string, under = ""): ModelType[] {
  const out: ModelType[] = [];
  for (const api of fs.readdirSync(apiDir, { withFileTypes: true })) {
    if (!api.isDirectory()) continue;
    const typesDir = path.join(apiDir, api.name, under);
    if (!fs.existsSync(typesDir)) continue;
    for (const type of fs.readdirSync(typesDir, { withFileTypes: true })) {
      const schema = path.join(typesDir, type.name, "schema.json");
      if (!type.isDirectory() || !fs.existsSync(schema)) continue;
      out.push({ uid: `api::${api.name}.${type.name}`, attributes: JSON.parse(fs.readFileSync(schema, "utf8")).attributes ?? {} });
    }
  }
  return out.sort((a, b) => a.uid.localeCompare(b.uid));
}
const MODEL = typesOf(path.join(PRODUCT, "content-model", "api"));
const ENGINE_COPY_DIR = path.join(PRODUCT, "strapi-cms", "src", "api");

/** The names with no line in the table, and the lines for names that are not there. */
const withoutTreatment = (names: string[], table: Record<string, unknown>) => names.filter((n) => !(n in table));
const staleTreatment = (names: string[], table: Record<string, unknown>) => Object.keys(table).filter((n) => !names.includes(n));
const hasTenantRelation = (t: ModelType) => t.attributes.tenant?.type === "relation" && t.attributes.tenant?.target === "api::tenant.tenant";
const hasTenantKey = (t: ModelType) => t.attributes.tenantKey?.type === "string";

describe("every content type has a line in the table of treatments", () => {
  it("the content model's types: none without a line, no line for a type that is gone", () => {
    assert.ok(MODEL.length > 40, "only " + MODEL.length + " types read from the content model");
    const names = MODEL.map((t) => t.uid);
    assert.deepEqual(withoutTreatment(names, TREATMENT), [],
      "a content type has no line in TREATMENT: decide how the generic routes keep it from the wrong workspace (scoped by the engine's hook, narrowed by Studio, blocked), make governance.ts do it, and add the line");
    assert.deepEqual(staleTreatment(names, TREATMENT), [], "TREATMENT has a line for a content type that the content model no longer has");
  });

  it("the table can tell: a type with no line, and a line with no type, are found", () => {
    assert.deepEqual(withoutTreatment(["api::article.article", "api::invoice.invoice"], TREATMENT), ["api::invoice.invoice"]);
    assert.deepEqual(staleTreatment(["api::article.article"], { "api::article.article": "workspace", "api::gone.gone": "blocked" }), ["api::gone.gone"]);
  });

  it("the deliberate cases are a short list, and growing it is a decision made here", () => {
    const named = (how: Treatment) => Object.keys(TREATMENT).filter((u) => TREATMENT[u] === how);
    assert.deepEqual(named("own-row"), ["api::tenant.tenant"]);
    assert.deepEqual(named("pinned-page"), ["api::ab-event.ab-event"]);
    assert.deepEqual(named("operator-only"), ["api::doc-embedding.doc-embedding", "api::stripe-webhook-event.stripe-webhook-event"]);
  });

  it("the copy of the model Strapi runs names the same types, when this checkout has it", () => {
    if (!fs.existsSync(ENGINE_COPY_DIR)) return; // an export that carries Studio alone
    assert.deepEqual(typesOf(ENGINE_COPY_DIR, "content-types").map((t) => t.uid), MODEL.map((t) => t.uid));
  });
});

describe("what a type's schema says is held to its line", () => {
  it("a `tenant` relation is a workspace type, and one the engine's hook scopes", () => {
    const related = MODEL.filter(hasTenantRelation).map((t) => t.uid);
    assert.ok(related.length > 30, "only " + related.length + " types with a tenant relation");
    for (const uid of related) {
      assert.equal(TREATMENT[uid], "workspace", `${uid} names a workspace by a relation, so it is a "workspace" type`);
      assert.ok(ENGINE_SCOPED.has(uid), `${uid} has a tenant relation but is not in the engine's SCOPED (strapi-cms/src/index.ts): its hook would give an Editor every workspace's rows`);
    }
    for (const uid of Object.keys(TREATMENT).filter((u) => TREATMENT[u] === "workspace")) assert.ok(related.includes(uid), `${uid} is a "workspace" type with no tenant relation`);
  });

  it("a `tenantKey` string is a rule of Studio's or a block, and a type that names no workspace is one of the deliberate cases", () => {
    for (const t of MODEL.filter((m) => !hasTenantRelation(m))) {
      const how = TREATMENT[t.uid];
      if (hasTenantKey(t)) assert.ok(how === "workspace-key" || how === "blocked" || how === "operator-only", `${t.uid} carries a tenantKey, so Studio must narrow it by that, block it or leave it to an operator, not "${how}"`);
      else assert.ok(how === "own-row" || how === "pinned-page" || how === "blocked" || how === "operator-only", `${t.uid} names no workspace, so it is one of the deliberate cases, not "${how}"`);
    }
  });

  it("the copy of the engine's SCOPED in the test helper is the engine's own, when this checkout has it", () => {
    const fromSource = engineScopedFromSource();
    if (!fromSource) return; // an export that carries Studio alone
    assert.deepEqual([...fromSource].sort(), [...ENGINE_SCOPED_COPY].sort(), "tests/helpers/fake-engine.ts: ENGINE_SCOPED_COPY is out of date");
  });

  it("the copy of the engine's platform record types in the test helper is the engine's own, when this checkout has it", () => {
    const fromSource = enginePlatformFromSource();
    if (!fromSource) return; // an export that carries Studio alone
    assert.deepEqual([...fromSource].sort(), [...ENGINE_PLATFORM_COPY].sort(), "tests/helpers/fake-engine.ts: ENGINE_PLATFORM_COPY is out of date");
  });

  it("every content type is a scoped one or one of the engine's platform record types, and none is both", () => {
    const platform = new Set(enginePlatformFromSource() ?? ENGINE_PLATFORM_COPY);
    assert.deepEqual(MODEL.map((t) => t.uid).filter((uid) => !ENGINE_SCOPED.has(uid) && !platform.has(uid)), [], "a content type that is neither scoped by the engine's hook nor one of its platform record types");
    assert.deepEqual([...platform].filter((uid) => ENGINE_SCOPED.has(uid)), []);
  });

  it("every type the engine scopes, Studio narrows itself as well, bar the three it narrows in branches of their own", () => {
    // Studio's own filter and check are what keep the rows apart on an engine that has no such hook (the Rust and WordPress ones)
    const gov = governance();
    const ownBranch = ["api::release.release", "api::review.review", "api::search-stat.search-stat"];
    for (const uid of ENGINE_SCOPED) {
      if (!ownBranch.includes(uid)) assert.ok(gov.isWorkspaceContentType(uid), `${uid} is scoped by the engine but not in Studio's SCOPED (lib/cms/governance.ts)`);
    }
  });
});

/** One row of a type for each of two workspaces, in the shape its schema gives: a relation, a key, or nothing that names one. */
function rowsOf(t: ModelType): { own: Row; foreign: Row } {
  const make = (owner: "acme" | "globex"): Row => {
    const row: Row = { documentId: `${owner}-${t.uid.split(".")[1]}`, locale: "en", title: `${owner} row of ${t.uid}` };
    if (hasTenantRelation(t)) row.tenant = owner;
    else if (hasTenantKey(t)) row.tenantKey = owner;
    return row;
  };
  return { own: make("acme"), foreign: make("globex") };
}
const ROWS = new Map(MODEL.map((t) => [t.uid, rowsOf(t)] as const));
const own = (uid: string) => ROWS.get(uid)!.own;
const foreign = (uid: string) => ROWS.get(uid)!.foreign;
const LANDING = "api::landing.landing";
const AB = "api::ab-event.ab-event";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  for (const t of MODEL) {
    if (t.uid === TENANT) continue; // the registry is the two workspaces' own rows
    world.tables[t.uid] = [structuredClone(own(t.uid)), structuredClone(foreign(t.uid))];
  }
  // a counter names the landing page it counts
  world.tables[AB] = [
    { documentId: "acme-ab", documentRef: own(LANDING).documentId, variant: "A", kind: "view" },
    { documentId: "globex-ab", documentRef: foreign(LANDING).documentId, variant: "A", kind: "view" },
  ];
});

const FOREIGN_SAYS = /globex/i;
/** The five kinds of write, as `who` tries them on `id` of `uid`. */
const writes = (who: string, uid: string, id: string) => [
  ["update", () => api.put(who, uid, id, { title: "changed" })],
  ["delete", () => api.del(who, uid, id)],
  ["publish", () => api.publish(who, uid, id)],
  ["unpublish", () => api.unpublish(who, uid, id)],
] as const;

/** `who` never gets the second workspace's row of `uid` (nor learns what it says), from a list or by id, and changes or deletes none. */
async function keepsForeignRowAway(uid: string, people: string[]) {
  for (const who of people) {
    const at = `${uid} as ${who}`;
    const list = await api.list(who, uid);
    assert.ok(!idsOf(list).includes(foreign(uid).documentId), `${at}: the list holds the other workspace's row: ${show(list.json).slice(0, 300)}`);
    const got = await api.get(who, uid, foreign(uid).documentId);
    assert.ok(got.status >= 400, `${at}: the other workspace's row was read by id: ${show(got.json).slice(0, 300)}`);
    assert.ok(!FOREIGN_SAYS.test(JSON.stringify(got.json)), `${at}: a refusal says what the other workspace's row holds`);
    const before = structuredClone(world.tables[uid]);
    for (const [what, attempt] of writes(who, uid, foreign(uid).documentId)) {
      const r = await attempt();
      assert.ok(r.status >= 400, `${at}: ${what} of the other workspace's row was accepted (${r.status})`);
    }
    assert.deepEqual(world.tables[uid], before, `${at}: the other workspace's rows were changed`);
  }
}

describe("through the generic routes, a member of one workspace is kept from the other's rows", () => {
  const byTreatment = (how: Treatment) => Object.keys(TREATMENT).filter((uid) => TREATMENT[uid] === how);

  for (const how of ["workspace", "workspace-key"] as const) {
    for (const uid of byTreatment(how)) {
      it(`${uid} (${how}): an Editor and an Author of the first workspace get none of the second's, and the second's get none of theirs`, async () => {
        await keepsForeignRowAway(uid, ["ann", "abe"]);
        // and the other way round: the second workspace's Editor never gets the first's row
        const back = await api.get("nan", uid, own(uid).documentId);
        assert.ok(back.status >= 400, `${uid} as nan: the first workspace's row was read by id`);
        assert.ok(!idsOf(await api.list("nan", uid)).includes(own(uid).documentId), `${uid} as nan: the list holds the first workspace's row`);
        // not turned away from its own: the Editor reads her own workspace's row by id and finds it in her list
        const mine = await api.get("ann", uid, own(uid).documentId);
        assert.equal(mine.status, 200, `${uid} as ann: her own workspace's row was refused: ${show(mine.json).slice(0, 200)}`);
        assert.ok(idsOf(await api.list("ann", uid)).includes(own(uid).documentId), `${uid} as ann: her own workspace's row is not in her list`);
      });
    }
  }

  for (const uid of byTreatment("own-row")) {
    it(`${uid} (own-row): a member reads and changes their own workspace's row only`, async () => {
      const own = world.tenants[0].documentId, other = world.tenants[1].documentId;
      for (const who of ["ann", "abe"]) {
        assert.deepEqual(idsOf(await api.list(who, uid)), [own], who + " list");
        assert.equal((await api.get(who, uid, own)).status, 200, who + " own");
        assert.equal((await api.get(who, uid, other)).status, 403, who + " other");
        const before = structuredClone(world.tenants);
        assert.equal((await api.put(who, uid, other, { name: "changed" })).status, 403, who + " update of the other");
        assert.equal((await api.del(who, uid, other)).status, 403, who + " delete of the other");
        assert.deepEqual(world.tenants, before, who + ": the registry changed");
      }
      assert.deepEqual(idsOf(await api.list("nan", uid)), [other], "nan list");
    });
  }

  for (const uid of byTreatment("pinned-page")) {
    it(`${uid} (pinned-page): read for one landing page the caller can read, written by an operator only`, async () => {
      assert.equal((await api.list("ann", uid)).status, 403, "a list that names no page");
      const pin = (ref: string) => ({ filter: [{ field: "documentRef", op: "eq" as const, value: ref }] });
      assert.deepEqual(idsOf(await api.list("ann", uid, pin(own(LANDING).documentId))), ["acme-ab"]);
      assert.equal((await api.list("ann", uid, pin(foreign(LANDING).documentId))).status, 403, "the other workspace's page");
      assert.equal((await api.get("ann", uid, "acme-ab")).status, 200);
      assert.equal((await api.get("ann", uid, "globex-ab")).status, 403);
      assert.equal((await api.list("nan", uid, pin(own(LANDING).documentId))).status, 403, "nan, for the first workspace's page");
      for (const who of ["ann", "abe", "nan", "dan"]) {
        assert.equal((await api.post(who, uid, { documentRef: own(LANDING).documentId, variant: "A", kind: "conversion" })).status, 403, who + " create");
        for (const [what, attempt] of writes(who, uid, "acme-ab")) assert.equal((await attempt()).status, 403, `${who} ${what}`);
      }
      assert.equal(world.tables[uid].length, 2, "a counter was written");
      // an operator reads every counter and writes them, but publishes none
      assert.deepEqual(idsOf(await api.list("root", uid)).sort(), ["acme-ab", "globex-ab"]);
      assert.equal((await api.post("root", uid, { documentRef: own(LANDING).documentId, variant: "A", kind: "conversion" })).status, 200, "root create");
      assert.equal((await api.put("root", uid, "acme-ab", { kind: "conversion" })).status, 200, "root update");
      assert.equal((await api.del("root", uid, "globex-ab")).status, 200, "root delete");
      assert.equal((await api.publish("root", uid, "acme-ab")).status, 403, "root publish");
      assert.equal((await api.unpublish("root", uid, "acme-ab")).status, 403, "root unpublish");
    });
  }

  for (const uid of byTreatment("operator-only")) {
    it(`${uid} (operator-only): no one in a workspace, or on none, reads it or writes it through the routes, and the engine is not asked; an operator does both, and publishes none`, async () => {
      const before = structuredClone(world.tables[uid]);
      for (const who of ["ann", "abe", "nan", "dan"]) {
        const at = `${uid} as ${who}`;
        assert.equal((await api.list(who, uid)).status, 403, at + " list");
        for (const id of [own(uid).documentId, foreign(uid).documentId]) {
          assert.equal((await api.get(who, uid, id)).status, 403, `${at} get ${id}`);
          for (const [what, attempt] of writes(who, uid, id)) assert.equal((await attempt()).status, 403, `${at} ${what} ${id}`);
        }
        assert.equal((await api.post(who, uid, { title: "planted", tenantKey: "acme" })).status, 403, at + " create");
      }
      assert.deepEqual(callsFor(uid), [], uid + ": the engine was asked about it");
      assert.deepEqual(world.tables[uid], before, uid + ": a row changed");
      // an operator, who is on no workspace's roster, reads both workspaces' rows and writes them; a publish is refused them too
      assert.deepEqual(idsOf(await api.list("root", uid)).sort(), [foreign(uid).documentId, own(uid).documentId].sort(), "root list");
      assert.equal((await api.get("root", uid, foreign(uid).documentId)).status, 200, "root get");
      const made = await api.post("root", uid, { title: "added", tenantKey: "acme" });
      assert.equal(made.status, 200, "root create: " + show(made.json));
      assert.equal((await api.put("root", uid, own(uid).documentId, { title: "changed" })).status, 200, "root update");
      assert.equal(world.tables[uid].find((r) => r.documentId === own(uid).documentId)?.title, "changed");
      assert.equal((await api.del("root", uid, foreign(uid).documentId)).status, 200, "root delete");
      assert.equal((await api.publish("root", uid, own(uid).documentId)).status, 403, "root publish");
      assert.equal((await api.unpublish("root", uid, own(uid).documentId)).status, 403, "root unpublish");
    });
  }

  for (const uid of byTreatment("blocked")) {
    it(`${uid} (blocked): no one reads it or writes it through the routes, and the engine is not asked`, async () => {
      const before = structuredClone(world.tables[uid]);
      for (const who of ["ann", "abe", "nan", "dan", "root"]) {
        const at = `${uid} as ${who}`;
        assert.equal((await api.list(who, uid)).status, 403, at + " list");
        for (const id of [own(uid).documentId, foreign(uid).documentId]) {
          assert.equal((await api.get(who, uid, id)).status, 403, `${at} get ${id}`);
          for (const [what, attempt] of writes(who, uid, id)) {
            const r = await attempt();
            // a publish or an unpublish of a type with no draft is a 500 from the engine for every row (measured), so it changes nothing;
            // a blocked type that has one must be refused by Studio itself, with the same 403 as the rest
            if ((what === "publish" || what === "unpublish") && !PUBLISHABLE.has(uid)) assert.ok(r.status >= 400, `${at} ${what} ${id}: ${r.status}`);
            else assert.equal(r.status, 403, `${at} ${what} ${id}`);
          }
        }
        assert.equal((await api.post(who, uid, { title: "planted", tenantKey: "acme" })).status, 403, at + " create");
      }
      const asked = callsFor(uid).filter((c) => !/\/actions\/(publish|unpublish)$/.test(c.path));
      assert.deepEqual(asked, [], uid + ": the engine was asked about it");
      assert.deepEqual(world.tables[uid], before, uid + ": a row changed");
    });
  }

  it("an account that is on no workspace's roster reaches no content type at all", async () => {
    for (const uid of Object.keys(TREATMENT)) {
      assert.equal((await api.list("dan", uid)).status, 403, uid + " list");
      assert.equal((await api.get("dan", uid, uid === TENANT ? world.tenants[1].documentId : foreign(uid).documentId)).status, 403, uid + " get");
    }
  });
});
