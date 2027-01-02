// Which of the listed block types and icons a person may not change or delete (EntryList.cannot), as the entries route answers a screen
// that asks with access=1 (lib/cms/governance.ts, entryAccess), against the stand-in engine of tests/helpers/fake-engine.ts. The block
// type editor and the icon manager show those entries to use and not to change, and offer no Save or Delete of them
// (components/BlockTypeEditor.tsx, components/IconManager.tsx). An Author reads every block type and icon of the workspace and changes
// only those they made; an administrator changes them all; a custom role's update and delete are answered apart; and what the answer
// names is what the routes refuse.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNTS, AUTHOR_READS_WHOLE_COPY, CONTROL, STRAPI, api, asJob, asMember, authorReadsWholeFromSource, controlMember, governance, idsOf,
  installFakeControl, installFakeEngine, onFetch, removeFakeControl, removeFakeEngine, resetWorld, show, world,
} from "./helpers/fake-engine";

const BT = "api::block-type.block-type";
const ICON = "api::icon.icon";
const CUSTOM_ROLE = "api::custom-role.custom-role";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  // acme's: one made by its administrator (ann, 41), one by its Author (abe, 42), one the engine names no maker for; and globex's own
  world.tables[BT] = [
    { documentId: "bt-ann", tenant: "acme", createdBy: ACCOUNTS.ann.id, key: "team-card", name: "Team card" },
    { documentId: "bt-abe", tenant: "acme", createdBy: ACCOUNTS.abe.id, key: "quote-card", name: "Quote card" },
    { documentId: "bt-none", tenant: "acme", createdBy: null, key: "price-table", name: "Price table" },
    { documentId: "bt-nan", tenant: "globex", createdBy: ACCOUNTS.nan.id, key: "globex-card", name: "Globex card" },
  ];
  world.tables[ICON] = [
    { documentId: "ic-ann", tenant: "acme", createdBy: ACCOUNTS.ann.id, key: "acme-star", name: "Acme star" },
    { documentId: "ic-abe", tenant: "acme", createdBy: ACCOUNTS.abe.id, key: "sample-star", name: "Sample star" },
  ];
  // the one custom role here, given to no one until a test gives it: it lets a person read and delete block types, and change none
  world.tables[CUSTOM_ROLE] = [
    { documentId: "cr-looker", tenantKey: "acme", roleKey: "looker", name: "Looker", permissions: { [BT]: { view: true, create: false, update: false, delete: true } } },
  ];
});

const sorted = (ids: string[] | undefined) => [...(ids ?? [])].sort();
/** What `who` is told of the listed entries of `uid`: the ids listed, and those they may not change and may not delete. */
async function told(who: string, uid: string) {
  const listed = await api.list(who, uid, { access: true, pageSize: 100 });
  assert.equal(listed.status, 200, show(listed.json));
  assert.ok(listed.json.cannot, `${who}: an answer was asked for: ${show(listed.json)}`);
  return { ids: sorted(idsOf(listed)), update: sorted(listed.json.cannot.update), remove: sorted(listed.json.cannot.delete) };
}
/** Each listed entry's change is refused exactly when the answer named it, and then each delete likewise (the deletes that go through
 * take the entry away, so they come last). */
async function routesAgree(who: string, uid: string, t: { ids: string[]; update: string[]; remove: string[] }) {
  for (const id of t.ids) {
    const put = await api.put(who, uid, id, { name: "Renamed" });
    assert.equal(put.status === 403, t.update.includes(id), `${who} changes ${id}: ${put.status} ${show(put.json)}`);
  }
  for (const id of t.ids) {
    const del = await api.del(who, uid, id);
    assert.equal(del.status === 403, t.remove.includes(id), `${who} deletes ${id}: ${del.status} ${show(del.json)}`);
  }
}

describe("a list asked for who may change its entries", () => {
  it("tells an Author, signed in with the engine's own token, that the block types someone else made are theirs to use and not to change", async () => {
    const t = await told("abe", BT);
    assert.deepEqual(t.ids, ["bt-abe", "bt-ann", "bt-none"], "every block type of the workspace, and none of another");
    assert.deepEqual(t.update, ["bt-ann", "bt-none"], "the administrator's, and one the engine names no maker for");
    assert.deepEqual(t.remove, ["bt-ann", "bt-none"]);
    await routesAgree("abe", BT, t);
  });

  it("does the same for the workspace's icons", async () => {
    const t = await told("abe", ICON);
    assert.deepEqual(t.ids, ["ic-abe", "ic-ann"]);
    assert.deepEqual([t.update, t.remove], [["ic-ann"], ["ic-ann"]]);
    await routesAgree("abe", ICON, t);
  });

  it("tells an administrator that every entry is theirs to change and delete", async () => {
    for (const uid of [BT, ICON]) {
      const t = await told("ann", uid);
      assert.deepEqual([t.update, t.remove], [[], []], uid);
    }
    await routesAgree("ann", BT, await told("ann", BT));
  });

  it("answers a custom role's change and delete apart: a role that deletes and changes nothing is offered the delete alone", async () => {
    world.tenants[0].customRoleAssignments = { "ann@acme.test": "looker" };
    const t = await told("ann", BT);
    assert.deepEqual(t.ids, ["bt-abe", "bt-ann", "bt-none"]);
    assert.deepEqual([t.update, t.remove], [t.ids, []]);
  });

  it("answers a person signed in through webx-control by the role there, where Strapi checks it", async () => {
    installFakeControl();
    // Studio finds the person's engine account by their e-mail address, as Strapi's account list answers it
    onFetch(STRAPI + "/admin/users?", (url) => {
      const asked = new URL(url).searchParams.get("_q");
      return json({ data: { results: Object.values(ACCOUNTS).filter((a) => a.email === asked) } });
    });
    process.env.WEBX_ENGINE_CHECKS_ACTING = "1";
    try {
      controlMember("abe-c", { email: ACCOUNTS.abe.email, tenantKey: "acme", role: "author" });
      const author = await told("abe-c", BT);
      assert.deepEqual([author.ids, author.update, author.remove], [["bt-abe", "bt-ann", "bt-none"], ["bt-ann", "bt-none"], ["bt-ann", "bt-none"]]);
      // the same person as a viewer there changes nothing, whatever their account in the engine may do
      controlMember("abe-v", { email: ACCOUNTS.abe.email, tenantKey: "acme", role: "viewer" });
      const viewer = await told("abe-v", BT);
      assert.deepEqual([viewer.update, viewer.remove], [viewer.ids, viewer.ids]);
    } finally {
      delete process.env.WEBX_ENGINE_CHECKS_ACTING;
      removeFakeControl();
    }
  });

  it("is not answered to a list that does not ask, nor to a background job", async () => {
    const listed = await api.list("abe", BT, { pageSize: 100 });
    assert.equal(listed.status, 200, show(listed.json));
    assert.ok(!("cannot" in listed.json), show(listed.json));
    const asked = { data: world.tables[BT], total: world.tables[BT].length, pageCount: 1 };
    const answered = await asJob("abe", "acme", () => governance().governed.entryAccess(BT, asked));
    assert.equal(answered, asked, "a job's list is passed back as it came");
  });

  it("is left out where what the person may do cannot be told now, and the list stands", async () => {
    // webx-control is not reached: the session it made cannot be checked (this answer comes before the fake control plane's own)
    onFetch(CONTROL + "/internal/sessions/", () => json({ error: { message: "webx-control is not reached" } }, 503));
    installFakeControl();
    try {
      controlMember("abe-c", { email: ACCOUNTS.abe.email, tenantKey: "acme", role: "author" });
      const asked = { data: world.tables[BT].slice(0, 2), total: 2, pageCount: 1 };
      const answered = await asMember("abe-c", () => governance().governed.entryAccess(BT, asked));
      assert.equal(answered, asked, show(answered));
    } finally {
      removeFakeControl();
    }
  });

  it("is the engine's rule: the types an Author reads all of are the engine's own list", { skip: authorReadsWholeFromSource() === null ? "this export carries no strapi-cms" : false }, () => {
    assert.deepEqual(sorted(authorReadsWholeFromSource() ?? []), sorted(AUTHOR_READS_WHOLE_COPY));
  });
});
