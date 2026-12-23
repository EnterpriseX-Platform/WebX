// A release, a review or a menu item that Strapi holds and that belongs to no workspace (one an operator made, or one made without the
// stamp) is an operator's: a member of a workspace who knows its id does not change, publish, unpublish or delete it. Their writes reach
// the engine on the shared account, which the engine does not narrow, so Studio's own check (assertOwnsStrapiRow) is the one they have.
// A row that is not there answers like a foreign one, so ids cannot be probed; one that is another workspace's is refused as before.
//
// Real Studio code and routes (tests/helpers/fake-engine.ts), the engine faked. Made-up workspaces only.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, installFakeEngine, onFetch, removeFakeEngine, resetWorld, show, STRAPI, world } from "./helpers/fake-engine";

const RELEASE = "api::release.release";
const REVIEW = "api::review.review";
const MENU = "api::menu-item.menu-item";
const ARTICLE = "api::article.article";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[ARTICLE] = [{ documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" }];
  world.tables[RELEASE] = [
    { documentId: "rel-none", name: "An operator's release", state: "draft", items: [] },
    { documentId: "rel-acme", name: "Acme's release", state: "draft", tenant: "acme", items: [] },
    { documentId: "rel-globex", name: "Globex's release", state: "draft", tenant: "globex", items: [] },
  ];
  world.tables[REVIEW] = [
    { documentId: "rev-none", contentType: ARTICLE, documentRef: "art-acme-1", state: "pending" },
    { documentId: "rev-acme", contentType: ARTICLE, documentRef: "art-acme-1", state: "pending", tenant: "acme" },
    { documentId: "rev-globex", contentType: ARTICLE, documentRef: "art-acme-1", state: "pending", tenant: "globex" },
  ];
  world.tables[MENU] = [
    { documentId: "menu-none", label: "An operator's item" },
    { documentId: "menu-acme", label: "Acme's item", tenant: "acme" },
    { documentId: "menu-globex", label: "Globex's item", tenant: "globex" },
  ];
});

const KINDS: [string, string, string, Record<string, unknown>][] = [
  ["release", RELEASE, "rel", { name: "Changed" }],
  ["review", REVIEW, "rev", { note: "Changed" }],
  ["menu item", MENU, "menu", { label: "Changed" }],
];
const stays = (uid: string, id: string) => world.tables[uid].find((r) => r.documentId === id);

for (const [what, uid, short, change] of KINDS) {
  describe(`a ${what} that belongs to no workspace`, () => {
    for (const who of ["ann", "abe"]) {
      it(`is not changed or deleted by ${who}, a member of acme, who knows its id`, async () => {
        const put = await api.put(who, uid, `${short}-none`, change);
        assert.equal(put.status, 403, show(put.json));
        assert.match(put.json.error, /Cross-tenant operation not permitted/);
        assert.equal(JSON.stringify(stays(uid, `${short}-none`)).includes("Changed"), false, "the row was changed");
        const del = await api.del(who, uid, `${short}-none`);
        assert.equal(del.status, 403, show(del.json));
        assert.ok(stays(uid, `${short}-none`), "the row was removed");
      });
    }

    it("answers an id that is not there as it answers another workspace's row", async () => {
      const gone = await api.put("ann", uid, `${short}-nowhere`, change);
      const foreign = await api.put("ann", uid, `${short}-globex`, change);
      assert.equal(gone.status, 403, show(gone.json));
      assert.equal(foreign.status, 403, show(foreign.json));
      assert.equal(gone.json.error, foreign.json.error);
      assert.equal(JSON.stringify(stays(uid, `${short}-globex`)).includes("Changed"), false);
    });

    it("leaves the workspace's own row to its members, and the operator's row to the operator", async () => {
      const own = await api.put("ann", uid, `${short}-acme`, change);
      assert.equal(own.status, 200, show(own.json));
      const operator = await api.put("root", uid, `${short}-none`, change);
      assert.equal(operator.status, 200, show(operator.json));
      assert.equal(stays(uid, `${short}-none`)?.[Object.keys(change)[0]], "Changed");
      const gone = await api.del("root", uid, `${short}-none`);
      assert.equal(gone.status, 200, show(gone.json));
      assert.equal(stays(uid, `${short}-none`), undefined);
    });
  });
}

describe("a menu item that belongs to no workspace, published and unpublished", () => {
  for (const [verb, call] of [["published", api.publish], ["unpublished", api.unpublish]] as const) {
    it(`is not ${verb} by a member of acme`, async () => {
      const calls = world.tables[MENU].length;
      const answer = await call("ann", MENU, "menu-none");
      assert.equal(answer.status, 403, show(answer.json));
      assert.match(answer.json.error, /Cross-tenant operation not permitted/);
      assert.equal(world.tables[MENU].length, calls);
    });
    it(`is ${verb} by the operator, and a member's own item by the member`, async () => {
      assert.notEqual((await call("root", MENU, "menu-none")).status, 403, "the operator is refused");
      assert.notEqual((await call("ann", MENU, "menu-acme")).status, 403, "a member is refused her own workspace's item");
    });
  }
});

describe("an engine that cannot say whose a release is", () => {
  const lookup = (id: string) => `${STRAPI}/api/internal/tenant-of?uid=${encodeURIComponent(RELEASE)}&id=${id}`;
  for (const [what, answer] of [
    ["answers 500", () => new Response("down", { status: 500 })],
    ["answers what is no answer", () => new Response("<html>gateway</html>", { status: 200 })],
    ["answers JSON that does not say a workspace at all (another service's reply)", () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })],
  ] as [string, () => Response][]) {
    it(`is not taken for one that says the row has no workspace (it ${what})`, async () => {
      onFetch(lookup("rel-acme"), answer);
      const put = await api.put("ann", RELEASE, "rel-acme", { name: "Changed" });
      assert.equal(put.status, 200, show(put.json));
    });
  }
});
