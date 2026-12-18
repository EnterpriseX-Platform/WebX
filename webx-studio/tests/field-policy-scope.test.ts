// Field policies (api::field-policy.field-policy: which fields of a content type are hidden or locked for a role) were one list for every
// workspace. The type had no workspace on it, Studio wrote it on the scheduler's credential, and it checked only that the caller was an
// administrator, which on a workspace's roster is everyone without a custom role: so any member of any workspace, an Author included,
// could create, change and delete the policies that every other workspace's people were held to (found in the AI translate check,
// 15 Dec 2026). A policy now names its workspace (`tenantKey`): a workspace's people read its rows, which hold its people only, and its
// administrators (an Editor or above with no custom role: the one definition, assertAdministrator) change them; a row that names none is
// the platform's, which holds every workspace, which every member reads, and which only an operator changes. An engine from before the
// key is held to the same: nothing is widened. Called here as members of two made-up workspaces, in this process, against an engine faked by tables of rows
// (tests/helpers/fake-engine.ts) and, for the second half, against a control plane that holds the rows instead; nothing here reaches a
// network or a key.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AgentRunContext } from "../lib/agent/types";
import { DICT } from "../lib/i18n";
import { STRAPI, api, asJob, asMember, callsFor, controlMember, governance, idsOf, installFakeControl, installFakeEngine, onFetch, removeFakeControl, removeFakeEngine, resetWorld, show, world } from "./helpers/fake-engine";

const FP = "api::field-policy.field-policy";
const ARTICLE = "api::article.article";
const CONTROL = "http://control.fake.test";
/** What a member who is not an administrator is told (the answer adding a person gives, with this verb); what a session webx-control made
 * and does not take for its workspace's manager is told; and what someone who got in with the engine's own sign-in is told in a workspace
 * whose people webx-control keeps. */
const NOT_ADMIN = "Only a workspace administrator can change field access policy.";
const NOT_MANAGER = /^Only an administrator of this workspace can /;
const OWN_SIGN_IN = /sign in with your organisation's account to change field access policy/;

let executeTool: typeof import("../lib/agent/tools").executeTool;
before(async () => {
  await installFakeEngine();
  ({ executeTool } = await import("../lib/agent/tools")); // after the fake engine: Studio reads its settings when its modules load
});
after(removeFakeEngine);

/** What the engine says of the one content type the agent is asked about: its fields. */
const CONTENT_TYPES = {
  data: [{
    uid: ARTICLE, kind: "collectionType", apiID: "article", info: { displayName: "Article", pluralName: "articles" },
    attributes: { title: { type: "string" }, seo: { type: "string" }, slug: { type: "string" }, internal: { type: "string" } },
  }],
};

/** Three policies: acme's, globex's, and one of the platform's (made before policies had a workspace, so with no key), each for one role. */
const seed = () => [
  { documentId: "fp-acme-editor", role: "Editor", contentType: ARTICLE, hidden: ["seo"], readonly: [], tenantKey: "acme" },
  { documentId: "fp-globex-editor", role: "Editor", contentType: ARTICLE, hidden: [], readonly: ["title"], tenantKey: "globex" },
  { documentId: "fp-platform-author", role: "Author", contentType: ARTICLE, hidden: [], readonly: ["slug"] },
  // a key written as an empty string is no key either
  { documentId: "fp-platform-viewer", role: "Viewer", contentType: ARTICLE, hidden: ["internal"], readonly: [], tenantKey: "" },
];
const row = (id: string) => world.tables[FP].find((r) => r.documentId === id);
const snapshot = () => structuredClone(world.tables[FP]);

/** `who` is turned away, with this sentence whatever the row, from making a row and from changing and from removing each of `ids`, and
 * nothing in the table moves. */
async function turnedAway(who: string, ids: string[], message: string | RegExp): Promise<void> {
  const before = snapshot();
  const said = (r: { status: number; json: any }, what: string) => {
    assert.equal(r.status, 403, `${who} ${what}: ${show(r.json).slice(0, 200)}`);
    if (typeof message === "string") assert.equal(r.json?.error, message, `${who} ${what}`);
    else assert.match(String(r.json?.error), message, `${who} ${what}`);
  };
  said(await api.post(who, FP, { role: "Author", contentType: ARTICLE, hidden: [], readonly: [] }), "create");
  for (const id of ids) {
    said(await api.put(who, FP, id, { hidden: [], readonly: [] }), "update " + id);
    said(await api.del(who, FP, id), "delete " + id);
  }
  assert.deepEqual(world.tables[FP], before, `${who}: a row was made, changed or removed`);
}
/** Whether a save of a new row by `who` is taken (the table is put back as it was, whatever the save made). */
async function saves(who: string): Promise<boolean> {
  const before = snapshot();
  const r = await api.post(who, FP, { role: "Author", contentType: ARTICLE, hidden: ["offered"] });
  world.tables[FP] = before;
  governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
  return r.status === 200;
}

beforeEach(() => {
  resetWorld();
  world.tables[FP] = seed();
  world.tables[ARTICLE] = [];
  onFetch(STRAPI + "/content-manager/content-types", () => new Response(JSON.stringify(CONTENT_TYPES), { status: 200, headers: { "content-type": "application/json" } }));
});

const ctx = (over: Partial<AgentRunContext> = {}): AgentRunContext => ({
  user: { id: 41, email: "ann@acme.test", roles: ["Editor"], isSuperAdmin: false },
  tenantKey: "acme", level: "draft_submit", allowedTools: null, allowedContentTypes: null, model: "", runId: "run-1", threadId: "thread-1",
  lang: "en", ref: { kind: "none" }, dialect: "gov-portal", engine: "strapi", ...over,
});

/** The article `who` makes with these fields, as stored (the policy of the workspace holds what it holds). */
async function made(who: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
  const before = world.tables[ARTICLE].length;
  const r = await api.post(who, ARTICLE, fields);
  assert.equal(r.status, 200, `${who} create of an article: ${show(r.json).slice(0, 200)}`);
  assert.equal(world.tables[ARTICLE].length, before + 1, "one article was made");
  return world.tables[ARTICLE][world.tables[ARTICLE].length - 1];
}
const FIELDS = { title: "T", seo: "S", slug: "x", internal: "I" };
const kept = (r: Record<string, unknown>) => Object.keys(FIELDS).filter((f) => f in r).sort();

describe("a workspace's people read the policies that hold them: their own and the platform's", () => {
  it("an Editor and an Author of a workspace list its rows and the platform's, never another workspace's", async () => {
    for (const who of ["ann", "abe"]) {
      assert.deepEqual(idsOf(await api.list(who, FP)).sort(), ["fp-acme-editor", "fp-platform-author", "fp-platform-viewer"], who);
    }
    assert.deepEqual(idsOf(await api.list("nan", FP)).sort(), ["fp-globex-editor", "fp-platform-author", "fp-platform-viewer"], "nan");
    assert.deepEqual(idsOf(await api.list("root", FP)).sort(), ["fp-acme-editor", "fp-globex-editor", "fp-platform-author", "fp-platform-viewer"], "an operator reads every row");
    assert.equal((await api.list("dan", FP)).status, 403, "an account on no roster reads none");
  });

  it("a filter that names another workspace finds nothing, and the filters the screens send are answered over what applies", async () => {
    assert.deepEqual(idsOf(await api.list("ann", FP, { filter: [{ field: "tenantKey", op: "eq", value: "globex" }] })), []);
    const mine = await api.list("ann", FP, { pageSize: 1, filter: [{ field: "role", op: "eq", value: "Editor" }, { field: "contentType", op: "eq", value: ARTICLE }] });
    assert.deepEqual(idsOf(mine), ["fp-acme-editor"], "the Field access screen asks for one role and one type");
    assert.equal(mine.json.pagination?.total ?? mine.json.meta?.pagination?.total ?? mine.json.total, 1, show(mine.json).slice(0, 300));
    // the editor asks for every row of a type, and takes the ones for its person's roles
    assert.deepEqual(idsOf(await api.list("nan", FP, { pageSize: 100, filter: [{ field: "contentType", op: "eq", value: ARTICLE }] })).sort(), ["fp-globex-editor", "fp-platform-author", "fp-platform-viewer"]);
  });

  it("one row is read by its own workspace and by every workspace when it is the platform's, and another workspace's is refused without saying what it holds", async () => {
    for (const who of ["ann", "abe"]) {
      assert.equal((await api.get(who, FP, "fp-acme-editor")).status, 200, who + " own");
      assert.equal((await api.get(who, FP, "fp-platform-author")).status, 200, who + " platform's");
      const other = await api.get(who, FP, "fp-globex-editor");
      assert.equal(other.status, 403, who + " the other workspace's");
      assert.doesNotMatch(JSON.stringify(other.json), /globex|title/i, who + ": the refusal says what the row holds");
    }
    assert.equal((await api.get("nan", FP, "fp-acme-editor")).status, 403);
    assert.equal((await api.get("dan", FP, "fp-acme-editor")).status, 403);
  });
});

describe("a workspace's administrators write their own policies and no one else's", () => {
  for (const who of ["ann"]) { // an Editor: the Author's turn away is in the next block
    it(`${who}: a policy made is the workspace's whatever key is sent, and one is changed or removed only if it is the workspace's own`, async () => {
      const claimed = await api.post(who, FP, { role: "Viewer", contentType: ARTICLE, hidden: ["a"], readonly: [], tenantKey: "globex" });
      assert.equal(claimed.status, 200, show(claimed.json).slice(0, 200));
      const made = world.tables[FP].find((r) => r.role === "Viewer" && r.documentId !== "fp-platform-viewer");
      assert.equal(made?.tenantKey, "acme", "a row that claimed another workspace is stamped with the caller's");
      const none = await api.post(who, FP, { role: "Author", contentType: ARTICLE, hidden: ["b"] });
      assert.equal(none.status, 200);
      assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "b")?.tenantKey, "acme", "a row sent with no key is the workspace's, not the platform's");

      // its own: changed, and it stays its own
      const own = await api.put(who, FP, "fp-acme-editor", { hidden: ["seo", "slug"], tenantKey: "globex" });
      assert.equal(own.status, 200, show(own.json).slice(0, 200));
      assert.deepEqual(row("fp-acme-editor")?.hidden, ["seo", "slug"]);
      assert.equal(row("fp-acme-editor")?.tenantKey, "acme", "an update cannot hand the row to another workspace");

      // the others': the other workspace's, the platform's, one that is not there
      for (const id of ["fp-globex-editor", "fp-platform-author", "fp-platform-viewer", "fp-nowhere"]) {
        const before = snapshot();
        const update = await api.put(who, FP, id, { hidden: ["everything"], readonly: ["everything"], tenantKey: "acme" });
        assert.equal(update.status, 403, `${who} update of ${id}: ${show(update.json).slice(0, 200)}`);
        const remove = await api.del(who, FP, id);
        assert.equal(remove.status, 403, `${who} delete of ${id}: ${show(remove.json).slice(0, 200)}`);
        assert.deepEqual(world.tables[FP], before, `${who}: ${id} was changed or removed`);
      }

      // and its own can be removed
      assert.equal((await api.del(who, FP, "fp-acme-editor")).status, 200);
      assert.equal(row("fp-acme-editor"), undefined);
    });
  }

  it("the other workspace's Editor is turned away from acme's rows the same way, and makes rows of its own", async () => {
    const before = snapshot();
    for (const id of ["fp-acme-editor", "fp-platform-author"]) {
      assert.equal((await api.put("nan", FP, id, { hidden: ["x"] })).status, 403, id + " update");
      assert.equal((await api.del("nan", FP, id)).status, 403, id + " delete");
    }
    assert.deepEqual(world.tables[FP], before);
    assert.equal((await api.post("nan", FP, { role: "Author", contentType: ARTICLE, hidden: ["q"], tenantKey: "acme" })).status, 200);
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "q")?.tenantKey, "globex");
  });

  it("an account on no roster writes none, and someone acting under a custom role may not, as before", async () => {
    const before = snapshot();
    assert.equal((await api.post("dan", FP, { role: "Editor", contentType: ARTICLE, hidden: ["z"] })).status, 403);
    assert.equal((await api.put("dan", FP, "fp-acme-editor", { hidden: ["z"] })).status, 403);
    assert.equal((await api.del("dan", FP, "fp-acme-editor")).status, 403);
    // an Editor, who would be an administrator, who holds a custom role is not one
    world.tenants[0].customRoleAssignments = { "ann@acme.test": "reviewer" };
    governance().invalidateTenantCache();
    await turnedAway("ann", ["fp-acme-editor", "fp-acme-nowhere"], NOT_ADMIN); // ann now holds a custom role
    assert.deepEqual(world.tables[FP], before);
    assert.equal((await api.get("ann", FP, "fp-acme-editor")).status, 200, "reading is every member's");
    delete world.tenants[0].customRoleAssignments;
    governance().invalidateTenantCache();
    assert.equal((await api.post("ann", FP, { role: "Author", contentType: ARTICLE, hidden: ["z"] })).status, 200, "ann holds none");
  });

  it("an Author writes none: not a new row, not a change or a removal of the workspace's own, not the lock on their own role", async () => {
    // acme holds its Author role with a row of its own, and abe is an Author of acme: until 15 Dec 2026 she was an administrator of the
    // workspace as far as this type went, and could have lifted it
    world.tables[FP].push({ documentId: "fp-acme-author", role: "Author", contentType: ARTICLE, hidden: [], readonly: ["title"], tenantKey: "acme" });
    governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
    assert.deepEqual(kept(await made("abe", FIELDS)), ["internal", "seo"], "the locks on her role hold her: `slug` by the platform's row, `title` by acme's");
    const before = snapshot();
    // the same sentence for every row, hers or not: who writes is asked before whose the row is
    await turnedAway("abe", ["fp-acme-author", "fp-acme-editor", "fp-platform-author", "fp-globex-editor", "fp-nowhere"], NOT_ADMIN);
    assert.deepEqual(world.tables[FP], before, "no row was made, changed or removed");
    assert.deepEqual(kept(await made("abe", FIELDS)), ["internal", "seo"], "and the locks still hold her");
    // she reads them all the same: the editor shows her what is locked
    assert.deepEqual(idsOf(await api.list("abe", FP)).sort(), ["fp-acme-author", "fp-acme-editor", "fp-platform-author", "fp-platform-viewer"]);
    assert.equal((await api.get("abe", FP, "fp-acme-author")).status, 200);
  });

  it("a Super Admin who is on a workspace's roster is that workspace's administrator and no operator: its rows, not the platform's, not another workspace's", async () => {
    world.tenants[0].adminEmails = [...(world.tenants[0].adminEmails ?? []), "root@webx.test"];
    governance().invalidateTenantCache();
    const made1 = await api.post("root", FP, { role: "Viewer", contentType: ARTICLE, hidden: ["r"], tenantKey: "globex" });
    assert.equal(made1.status, 200, show(made1.json).slice(0, 200));
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "r")?.tenantKey, "acme", "stamped with the workspace they are acting in");
    const before = snapshot();
    for (const id of ["fp-platform-author", "fp-globex-editor"]) {
      assert.equal((await api.put("root", FP, id, { hidden: ["x"] })).status, 403, "update " + id);
      assert.equal((await api.del("root", FP, id)).status, 403, "delete " + id);
    }
    assert.deepEqual(world.tables[FP], before);
    assert.equal((await api.put("root", FP, "fp-acme-editor", { hidden: ["seo", "slug"] })).status, 200);
  });

  it("an operator writes any row: the platform's (no key), a workspace's (its key), and changes or removes either", async () => {
    assert.equal((await api.post("root", FP, { role: "Editor", contentType: ARTICLE, hidden: ["p"] })).status, 200);
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "p")?.tenantKey, undefined, "left as the platform's");
    assert.equal((await api.post("root", FP, { role: "Editor", contentType: ARTICLE, hidden: ["g"], tenantKey: "globex" })).status, 200);
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "g")?.tenantKey, "globex", "a key an operator names is kept");
    assert.equal((await api.put("root", FP, "fp-platform-author", { readonly: ["slug", "title"] })).status, 200);
    assert.deepEqual(row("fp-platform-author")?.readonly, ["slug", "title"]);
    assert.equal((await api.put("root", FP, "fp-acme-editor", { hidden: ["seo", "slug"] })).status, 200);
    assert.equal((await api.del("root", FP, "fp-globex-editor")).status, 200);
    assert.equal(row("fp-globex-editor"), undefined);
  });
});

describe("what no list a caller can ask for reaches: a row that is not theirs to read", () => {
  it("no filter on the key, no sort and no page widens the answer past the workspace's rows and the platform's", async () => {
    const allowed = new Set(["fp-acme-editor", "fp-platform-author", "fp-platform-viewer"]);
    const asked: Parameters<typeof api.list>[2][] = [
      { filter: [{ field: "tenantKey", op: "eq", value: "globex" }] },
      { filter: [{ field: "tenantKey", op: "ne", value: "acme" }] },
      { filter: [{ field: "tenantKey", op: "contains", value: "" }] },
      { filter: [{ field: "tenantKey", op: "contains", value: "x" }] }, // "globex" has an x
      { filter: [{ field: "tenantKey", op: "gte", value: "a" }] },
      { filter: [{ field: "tenantKey", op: "lte", value: "zzzz" }] },
      { filter: [{ field: "tenant.key", op: "eq", value: "globex" }] },
      { filter: [{ field: "hidden", op: "contains", value: "" }] },
      { sort: "tenantKey:desc", pageSize: 100 },
      { sort: "id:desc,tenantKey:asc", pageSize: 100, page: 1 },
      { pageSize: 100, page: 2 },
      { pageSize: 1, page: 3 },
      { filter: [{ field: "role", op: "eq", value: "Editor" }], pageSize: 100 },
    ];
    for (const who of ["ann", "abe"]) {
      for (const q of asked) {
        const answer = await api.list(who, FP, q);
        assert.equal(answer.status, 200, `${who} asked ${show(q)}: ${show(answer.json).slice(0, 150)}`);
        const got = idsOf(answer);
        assert.ok(got.every((id) => allowed.has(id)), `${who} asked ${show(q)} and was given ${got.join(", ")}`);
      }
    }
    // and by id it is the same: another workspace's row is not read, whatever else the call names
    for (const who of ["ann", "abe"]) assert.equal((await api.get(who, FP, "fp-globex-editor")).status, 403, who);
  });
});

describe("an engine that does not have the workspace on a policy yet (Studio went out before it): nothing is widened, nothing is lost", () => {
  /** An engine from before `tenantKey`: it kept no key on any row, so every row it holds is the platform's, and it takes the key off a
   * row it is sent (or, in the other model, refuses it). */
  const oldEngine = (how: "drop" | "reject") => {
    world.lacks = { uid: FP, key: "tenantKey", how };
    world.tables[FP] = world.tables[FP].map(({ tenantKey: _key, ...rest }) => rest);
    governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
  };

  it("what a workspace's administrator makes is taken away again, and they are told to update the engine first", async () => {
    oldEngine("drop");
    const before = snapshot();
    const r = await api.post("ann", FP, { role: "Author", contentType: ARTICLE, hidden: ["z"] });
    assert.equal(r.status, 502, show(r.json).slice(0, 200));
    assert.match(show(r.json), /update it/i);
    assert.match(show(r.json), /Nothing was saved/);
    assert.deepEqual(world.tables[FP], before, "the row it made without the key (the platform's, which would hold every workspace) is gone again");
    assert.ok(callsFor(FP).some((c) => c.method === "DELETE"), "taken away by a call, not by luck");
    // it held no one while it was there
    assert.ok("z" in (await made("ann", { ...FIELDS, z: "Z" })), "a row that was taken away holds no one");
    assert.deepEqual(world.tables[FP], before);
  });

  it("the same for an operator who names a workspace; the platform's own row, which names none, is made as ever", async () => {
    oldEngine("drop");
    const before = snapshot();
    const named = await api.post("root", FP, { role: "Author", contentType: ARTICLE, hidden: ["g"], tenantKey: "globex" });
    assert.equal(named.status, 502, show(named.json).slice(0, 200));
    assert.deepEqual(world.tables[FP], before);
    const platform = await api.post("root", FP, { role: "Author", contentType: ARTICLE, hidden: ["p"] });
    assert.equal(platform.status, 200, show(platform.json).slice(0, 200));
    assert.equal(world.tables[FP].length, before.length + 1);
  });

  it("an engine that refuses the key refuses the write with its own answer, and nothing is made", async () => {
    oldEngine("reject");
    const before = snapshot();
    const r = await api.post("ann", FP, { role: "Author", contentType: ARTICLE, hidden: ["z"] });
    assert.equal(r.status, 400, show(r.json).slice(0, 200));
    assert.match(show(r.json), /Invalid key tenantKey/);
    assert.deepEqual(world.tables[FP], before);
  });

  it("a row that could not be taken away again is named, so that an operator removes it", async () => {
    oldEngine("drop");
    onFetch(STRAPI + "/content-manager/collection-types/" + FP + "/new-", () => new Response(JSON.stringify({ error: { message: "down" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const r = await api.post("ann", FP, { role: "Author", contentType: ARTICLE, hidden: ["z"] });
    assert.equal(r.status, 502, show(r.json).slice(0, 200));
    assert.match(show(r.json), /could not be taken away again \(new-\d+\)/);
  });

  it("every row it holds is the platform's: it holds every workspace's people, and no workspace's administrator changes one", async () => {
    oldEngine("drop");
    // acme's Editor row hid `seo` and globex's locked `title`: both, as before the key, hold both workspaces' Editors
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug"]);
    assert.deepEqual(kept(await made("nan", FIELDS)), ["internal", "slug"]);
    const before = snapshot();
    assert.equal((await api.put("ann", FP, "fp-acme-editor", { hidden: [] })).status, 403);
    assert.equal((await api.del("nan", FP, "fp-globex-editor")).status, 403);
    assert.deepEqual(world.tables[FP], before);
    assert.equal((await api.put("root", FP, "fp-acme-editor", { hidden: ["seo", "slug"] })).status, 200, "an operator changes them");
  });
});

describe("a policy holds the people of the workspace it is for, and the platform's holds every workspace's", () => {
  it("what one workspace's administrators set does not reach the other workspace's people", async () => {
    // ann is an Editor of acme: acme's Editor policy hides `seo`, which she cannot send. Globex's Editor policy (`title` locked) is not hers
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug", "title"]);
    // nan is an Editor of globex: `title` is locked for her by globex's own row, and acme's hiding of `seo` does not hold her
    assert.deepEqual(kept(await made("nan", FIELDS)), ["internal", "seo", "slug"]);
  });

  it("the platform's rows hold every workspace, for the role they name", async () => {
    // abe is an Author of acme: the platform's Author policy locks `slug`, and acme's Editor policy is not hers
    assert.deepEqual(kept(await made("abe", FIELDS)), ["internal", "seo", "title"]);
    world.tables[FP].push({ documentId: "fp-platform-editor", role: "Editor", contentType: ARTICLE, hidden: ["internal"], readonly: [] });
    governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
    assert.deepEqual(kept(await made("ann", FIELDS)), ["slug", "title"], "acme's Editor: `seo` by its own row, `internal` by the platform's");
    assert.deepEqual(kept(await made("nan", FIELDS)), ["seo", "slug"], "globex's Editor: `title` by its own row, `internal` by the platform's");
  });

  it("an operator is held to none", async () => {
    assert.deepEqual(kept(await made("root", FIELDS)), ["internal", "seo", "slug", "title"]);
  });

  it("a policy made or removed holds at once, not when the table is next read", async () => {
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug", "title"]); // reads the table
    const mine = await api.post("ann", FP, { role: "Editor", contentType: ARTICLE, hidden: ["title"], readonly: [] });
    assert.equal(mine.status, 200);
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug"], "the row just made holds her");
    const id = mine.json.documentId ?? mine.json.data?.documentId;
    assert.equal((await api.put("ann", FP, id, { hidden: ["slug"] })).status, 200);
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "title"], "a row just changed holds as it now is");
    assert.equal((await api.del("ann", FP, id)).status, 200, show(mine.json).slice(0, 200));
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug", "title"], "and the row just removed does not");
  });

  it("a screen that cannot read the policies is told so, and not shown an empty list that would have its administrator make every one again", async () => {
    governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
    onFetch(STRAPI + "/content-manager/collection-types/" + FP, () => new Response(JSON.stringify({ error: { message: "down" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const shown = await api.list("ann", FP);
    assert.ok(shown.status >= 500, "answered " + shown.status + " " + show(shown.json).slice(0, 120));
  });

  it("every row is read, however many there are (the engine gives a page of 100 at most)", async () => {
    world.maxPageSize = 100;
    world.tables[FP] = Array.from({ length: 130 }, (_, i) => ({ documentId: "fp-many-" + i, role: "Editor", contentType: ARTICLE, hidden: ["field" + i], readonly: [], tenantKey: "acme" }));
    governance().invalidateFieldPolicyCache?.(); // an older Studio has no such cache to clear
    const r = await api.post("ann", ARTICLE, { title: "T", field5: "a", field105: "b", field129: "c" });
    assert.equal(r.status, 200);
    const stored = world.tables[ARTICLE][0];
    assert.deepEqual(["field5", "field105", "field129"].filter((f) => f in stored), [], "a row past the first hundred was not applied");
    assert.equal(stored.title, "T");
    assert.equal(idsOf(await api.list("ann", FP, { pageSize: 5 })).length, 5, "a screen asks for a page and gets one");
    assert.equal((await api.list("ann", FP, { pageSize: 5, page: 27 })).status, 200);
  });
});

describe("through governed.* itself, which the routes, the screens and the agent all call", () => {
  it("lists, reads, makes, changes and removes by the same rules", async () => {
    const g = governance().governed;
    await asMember("ann", async () => {
      assert.deepEqual((await g.list(FP)).data.map((r: any) => r.documentId).sort(), ["fp-acme-editor", "fp-platform-author", "fp-platform-viewer"]);
      assert.equal((await g.get<any>(FP, "fp-acme-editor"))?.tenantKey, "acme");
      await assert.rejects(g.get(FP, "fp-globex-editor"), { status: 403 });
      const saved: any = await g.create(FP, { role: "Viewer", contentType: ARTICLE, hidden: ["k"], tenantKey: "globex" });
      assert.equal(saved.tenantKey, "acme", "stamped with the caller's key");
      await assert.rejects(g.update(FP, "fp-globex-editor", { hidden: ["k"] }), { status: 403 });
      await assert.rejects(g.update(FP, "fp-platform-author", { hidden: ["k"] }), { status: 403 });
      await assert.rejects(g.remove(FP, "fp-globex-editor"), { status: 403 });
      await assert.rejects(g.remove(FP, "fp-platform-author"), { status: 403 });
      await g.update(FP, saved.documentId, { hidden: ["k", "m"] });
      await g.remove(FP, saved.documentId);
    });
    assert.deepEqual(world.tables[FP].map((r) => r.documentId).sort(), seed().map((r) => r.documentId).sort());
    assert.deepEqual(row("fp-globex-editor"), seed()[1]);
  });

  it("an Author's own call writes none, and reads them", async () => {
    const g = governance().governed;
    const before = snapshot();
    await asMember("abe", async () => {
      await assert.rejects(g.create(FP, { role: "Author", contentType: ARTICLE, hidden: [] }), { status: 403, message: NOT_ADMIN });
      await assert.rejects(g.update(FP, "fp-acme-editor", { hidden: [] }), { status: 403, message: NOT_ADMIN });
      await assert.rejects(g.update(FP, "fp-platform-author", { hidden: [] }), { status: 403, message: NOT_ADMIN });
      await assert.rejects(g.remove(FP, "fp-acme-editor"), { status: 403, message: NOT_ADMIN });
      assert.equal((await g.get<any>(FP, "fp-acme-editor"))?.tenantKey, "acme");
      assert.deepEqual((await g.list(FP)).data.map((r: any) => r.documentId).sort(), ["fp-acme-editor", "fp-platform-author", "fp-platform-viewer"]);
    });
    assert.deepEqual(world.tables[FP], before);
  });

  it("a background job of a workspace makes no policy, and is held by its workspace's policy and the platform's when it writes content", async () => {
    const before = snapshot();
    await asJob("ann", "acme", async () => {
      await assert.rejects(governance().governed.create(FP, { role: "Editor", contentType: ARTICLE, hidden: ["k"] }));
      const stored: any = await governance().governed.create(ARTICLE, FIELDS);
      assert.deepEqual(Object.keys(FIELDS).filter((f) => f in stored).sort(), ["internal", "slug", "title"]);
    });
    assert.deepEqual(world.tables[FP], before);
  });
});

describe("the WebX Agent, in a person's own session", () => {
  const schemaOf = async (who: string, tenantKey: string, id: number, email: string, roles: string[]) => {
    const r = await asMember(who, () => executeTool(ctx({ user: { id, email, roles, isSuperAdmin: false }, tenantKey }), "get_content_type_schema", JSON.stringify({ uid: ARTICLE })));
    assert.equal(r.ok, true, show(r).slice(0, 300));
    return Object.fromEntries((r.data.fields as { name: string; writable: boolean }[]).map((f) => [f.name, f.writable]));
  };

  it("is shown the fields as its workspace's policies and the platform's leave them, not as another workspace's would", async () => {
    // acme's Editor: `seo` is hidden by acme's own row, so it is not offered; `title` (locked by globex's row, not hers) is written freely
    assert.deepEqual(await schemaOf("ann", "acme", 41, "ann@acme.test", ["Editor"]), { title: true, slug: true, internal: true });
    // globex's Editor: `title` is locked by her own row, and acme's hiding of `seo` does not reach her
    assert.deepEqual(await schemaOf("nan", "globex", 45, "nan@globex.test", ["Editor"]), { title: false, seo: true, slug: true, internal: true });
  });

  it("writes a draft as the same policies hold its person", async () => {
    const r = await asMember("ann", () => executeTool(ctx(), "create_draft_entry", JSON.stringify({ uid: ARTICLE, fields: { title: "T", seo: "S", slug: "x" } })));
    assert.equal(r.ok, true, show(r).slice(0, 300));
    const stored = world.tables[ARTICLE][world.tables[ARTICLE].length - 1];
    assert.equal(stored.title, "T", "globex's lock on `title` does not hold acme's Editor");
    assert.equal("seo" in stored, false, "acme's hiding of `seo` does");
  });
});

/** A control plane that holds the rows: webx-control's /internal/records/field-policy, as lib/cms/records-store.ts talks to it. */
let controlCalls = 0;
function controlPlane(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (new Headers(init?.headers as any).get("authorization") !== "Bearer control-token") return json({ error: { message: "unauthorized" } }, 401);
  if (u.pathname === "/internal/audit") return json({ data: {} }, method === "POST" ? 201 : 200);
  const m = /^\/internal\/records\/field-policy(?:\/([^/]+))?$/.exec(u.pathname);
  if (!m) return json({ error: { message: "this fake holds field policies only" } }, 404);
  controlCalls++;
  const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
  if (!m[1] && method === "GET") {
    const mine = world.tables[FP].filter((r) => u.searchParams.getAll("filter").every((f) => {
      const [field, op, ...rest] = f.split(":");
      const have = String(r[field] ?? ""), want = rest.join(":");
      return op === "eq" ? have === want : op === "ne" ? have !== want : op === "contains" ? have.includes(want) : true;
    }));
    const size = Number(u.searchParams.get("pageSize") || 25), page = Number(u.searchParams.get("page") || 1);
    return json({ data: mine.slice((page - 1) * size, page * size), meta: { pagination: { total: mine.length, pageCount: Math.max(1, Math.ceil(mine.length / size)) } } });
  }
  if (!m[1] && method === "POST") {
    const created = { documentId: "ctl-" + (world.tables[FP].length + 1), createdAt: "2026-12-15T09:00:00.000Z", ...body.data };
    world.tables[FP].push(created);
    return json({ data: created }, 201);
  }
  const found = world.tables[FP].find((r) => r.documentId === m[1]);
  if (!found) return json({ error: { message: "not found" } }, 404);
  if (method === "PUT") { Object.assign(found, body.data); return json({ data: found }); }
  if (method === "DELETE") { world.tables[FP] = world.tables[FP].filter((r) => r !== found); return json({ data: {} }); }
  return json({ data: found });
}

describe("where webx-control holds the policies instead of the engine (WEBX_CONTROL_HOLDS=field-policy)", () => {
  beforeEach(() => {
    controlCalls = 0;
    Object.assign(process.env, { WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_SERVICE_TOKEN: "control-token", WEBX_CONTROL_HOLDS: "field-policy" });
    onFetch(CONTROL, controlPlane);
  });
  afterEach(() => { delete process.env.WEBX_CONTROL_URL; delete process.env.WEBX_CONTROL_SERVICE_TOKEN; delete process.env.WEBX_CONTROL_HOLDS; });

  it("the same rules hold: own and the platform's are read, the key is stamped, another's rows are refused", async () => {
    assert.deepEqual(idsOf(await api.list("ann", FP)).sort(), ["fp-acme-editor", "fp-platform-author", "fp-platform-viewer"]);
    assert.equal((await api.get("ann", FP, "fp-globex-editor")).status, 403);
    const made = await api.post("ann", FP, { role: "Viewer", contentType: ARTICLE, hidden: ["k"], tenantKey: "globex" });
    assert.equal(made.status, 200, show(made.json).slice(0, 200));
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "k")?.tenantKey, "acme");
    const before = snapshot();
    for (const id of ["fp-globex-editor", "fp-platform-author"]) {
      assert.equal((await api.put("ann", FP, id, { hidden: ["x"] })).status, 403, id);
      assert.equal((await api.del("ann", FP, id)).status, 403, id);
    }
    assert.deepEqual(world.tables[FP], before);
    assert.ok(controlCalls > 0, "the control plane was asked");
    assert.deepEqual(callsFor(FP), [], "and the engine was not");
  });

  it("applies to writes of content the same way", async () => {
    assert.deepEqual(kept(await made("ann", FIELDS)), ["internal", "slug", "title"]);
    assert.deepEqual(kept(await made("nan", FIELDS)), ["internal", "seo", "slug"]);
  });
});

describe("a workspace whose people webx-control keeps (it signs in through webx-control): its own rule says who writes, as before", () => {
  beforeEach(() => {
    // acme's sign-in settings are asked first: the fake control plane answers the first address that fits
    onFetch(CONTROL + "/internal/tenants/acme/settings", () => new Response(JSON.stringify({ data: { mode: "both" } }), { status: 200, headers: { "content-type": "application/json" } }));
    installFakeControl();
    controlMember("acme-admin", { email: "abe@acme.test", tenantKey: "acme", role: "admin" }); // an Author on the engine, an administrator at webx-control
    controlMember("acme-editor", { email: "ann@acme.test", tenantKey: "acme", role: "editor" }); // an Editor on the engine, an editor at webx-control
  });
  afterEach(removeFakeControl);

  it("webx-control's administrator writes the workspace's rows, whatever their engine role; its editor and the engine's own sign-in do not", async () => {
    const made1 = await api.post("acme-admin", FP, { role: "Author", contentType: ARTICLE, hidden: ["c"], tenantKey: "globex" });
    assert.equal(made1.status, 200, show(made1.json).slice(0, 200));
    assert.equal(world.tables[FP].find((r) => r.hidden?.[0] === "c")?.tenantKey, "acme", "stamped with their workspace's key");
    const before = snapshot();
    // a session webx-control made that does not manage the workspace (its editor, whatever the person's role on the engine) is turned away
    // with the manager's sentence; an Editor who signed in with the engine's own sign-in is not webx-control's manager, and is told how to be
    await turnedAway("acme-editor", ["fp-acme-editor"], NOT_MANAGER);
    await turnedAway("ann", ["fp-acme-editor"], OWN_SIGN_IN);
    assert.deepEqual(world.tables[FP], before);
    // and its administrator is held to the workspace's own rows and the platform's, as everyone is
    for (const id of ["fp-platform-author", "fp-globex-editor"]) assert.equal((await api.put("acme-admin", FP, id, { hidden: ["x"] })).status, 403, id);
    assert.deepEqual(world.tables[FP], before);
  });

  it("the Field access screen is told the same: Save for webx-control's administrator, none for its editor, and for the engine's own sign-in a line that says how to sign in", async () => {
    const access = (who: string) => asMember(who, () => governance().governed.auth.access("acme"));
    assert.deepEqual(await access("acme-admin"), { people: true, roles: true });
    assert.deepEqual(await access("acme-editor"), { people: false, roles: false });
    assert.deepEqual(await access("ann"), { people: false, roles: false, why: "sign-in" });
    assert.equal(await saves("acme-admin"), true);
    assert.equal(await saves("acme-editor"), false);
    assert.equal(await saves("ann"), false);
  });
});

describe("the Field access screen offers Save to those whose save the server takes, and says why to the rest", () => {
  const access = (who: string) => asMember(who, () => governance().governed.auth.access("acme"));

  it("asks the answer the Users and Roles screens ask, which agrees with the save: an Editor and an operator yes, an Author no, an Editor under a custom role no", async () => {
    for (const [who, may] of [["ann", true], ["root", true], ["abe", false]] as const) {
      assert.equal((await access(who)).people, may, `${who} is offered Save`);
      assert.equal(await saves(who), may, `${who}'s save`);
    }
    world.tenants[0].customRoleAssignments = { "ann@acme.test": "reviewer" };
    governance().invalidateTenantCache();
    assert.equal((await access("ann")).people, false, "an Editor under a custom role is not offered Save");
    assert.equal(await saves("ann"), false, "and their save is turned away");
  });

  it("is drawn by a screen that asks that answer, leaves Save out and locks the boxes when it says no, and has the line in both languages", () => {
    const screen = fs.readFileSync(path.join(__dirname, "..", "components", "FieldAccess.tsx"), "utf8").replace(/\r\n/g, "\n");
    assert.ok(screen.includes('"/api/cms/auth/access?tenant="'), "the screen asks the server who may");
    assert.match(screen, /answer\(j && typeof j\.people === "boolean" \? j\.people : true, j && j\.why === "sign-in" \? "sign-in" : undefined\)/, "what it is told is what it goes by");
    assert.match(screen, /\.catch\(\(\) => answer\(true\)\)/, "and where it cannot be told, Save is offered and the server decides at the click");
    assert.match(screen, /const here = access && access\.tenant === currentKey \? access : null;/, "a workspace picked later never goes by the answer for another");
    assert.match(screen, /\{mayChange && <button className="btn btn--p" onClick=\{save\}>/, "Save is drawn only for those who may");
    assert.equal((screen.match(/disabled=\{[^}]*!mayChange\}/g) || []).length, 2, "both columns of boxes are locked for the rest");
    assert.match(screen, /\{!mayChange && <div className="notice" data-testid="fp-admin-only"[^>]*>.*t\(here\?\.why === "sign-in" \? "fp\.signInControl" : "fp\.noadmin"\)/, "and a line says why, to them only");
    for (const key of ["fp.noadmin", "fp.signInControl"]) {
      assert.ok(DICT[key]?.en && DICT[key]?.th, `${key} has its English and its Thai`);
      assert.match(DICT[key].th, /[฀-๿]/, `${key}'s Thai is Thai`);
    }
  });
});
