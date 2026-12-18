// A release's items are a plain JSON field that anyone who writes releases can fill with the id of any entry of any workspace. A scheduled
// release publishes them when it falls due, on the scheduler's own credential, which is in no workspace and is checked by none: so the
// tick publishes them as the workspace that MADE the release, which refuses an item that is another's. A release the control plane holds
// names its workspace (`tenantKey`); one Strapi holds has a `tenant` relation that the engine's content-manager gives back as a bare
// count, so the tick asks the engine whose it is. Until 15 Dec 2026 only the first kind had an owner: a release of Strapi's published its
// items as nobody, whatever they were (found by the independent read of 2dbbf79..9426cf7). And what a release may name is checked when an
// item is added: an entry its writer can read.
//
// Real Studio code and routes (tests/helpers/fake-engine.ts), the engine faked. Made-up workspaces only.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, governance, installFakeEngine, onFetch, ownerOf, removeFakeEngine, resetWorld, seen, show, STRAPI, world } from "./helpers/fake-engine";

const ARTICLE = "api::article.article";
const RELEASE = "api::release.release";
const AUDIT = "api::audit-log.audit-log";
const PAST = () => new Date(Date.now() - 60_000).toISOString();
const FUTURE = () => new Date(Date.now() + 86_400_000).toISOString();

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[ARTICLE] = [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" },
    { documentId: "art-acme-2", locale: "en", tenant: "acme", title: "ACME second article" },
    { documentId: "art-abe-1", locale: "en", tenant: "acme", createdBy: 42, title: "Written by abe, an Author" },
    { documentId: "art-globex-1", locale: "en", tenant: "globex", title: "GLOBEX plan, still a draft" },
  ];
  world.tables[RELEASE] = [];
  world.tables[AUDIT] = [];
});

const item = (documentRef: string) => ({ contentType: ARTICLE, documentRef });
const release = (over: Record<string, unknown>) => ({ documentId: "rel-1", name: "A release", state: "scheduled", scheduledAt: PAST(), items: [], ...over });
/** The entries the engine was asked to publish, as `<type>/<id>`. */
const published = () => seen.filter((c) => c.path.endsWith("/actions/publish")).map((c) => c.path.replace("/content-manager/collection-types/", "").replace("/actions/publish", ""));
const row = (id: string) => world.tables[RELEASE].find((r) => r.documentId === id);

describe("a scheduled release that Strapi holds publishes as the workspace it belongs to", () => {
  it("publishes that workspace's own entries, and the audit row is the workspace's own", async () => {
    world.tables[RELEASE] = [release({ tenant: "acme", items: [item("art-acme-1"), item("art-acme-2")] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 1, failed: 0 });
    assert.deepEqual(published(), [`${ARTICLE}/art-acme-1`, `${ARTICLE}/art-acme-2`]);
    assert.equal(row("rel-1")?.state, "done");
    const audits = world.tables[AUDIT].filter((a) => a.action === "publish");
    assert.deepEqual(audits.map((a) => [a.entryId, a.tenantKey]), [["art-acme-1", "acme"], ["art-acme-2", "acme"]], show(audits));
  });

  for (const [mine, theirs, own, foreign] of [["acme", "globex", "art-acme-1", "art-globex-1"], ["globex", "acme", "art-globex-1", "art-acme-1"]]) {
    it(`refuses an item that is ${theirs}'s on ${mine}'s release, fails the release saying which, and publishes the rest`, async () => {
      world.tables[RELEASE] = [release({ tenant: mine, items: [item(foreign), item(own)] })];
      assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 1 });
      assert.deepEqual(published(), [`${ARTICLE}/${own}`], "only the release's own workspace's entry reached the engine");
      const r = row("rel-1");
      assert.equal(r?.state, "failed");
      assert.match(r?.note, new RegExp(`1/2 item\\(s\\) failed to publish:\\n${ARTICLE}/${foreign}: Cross-tenant operation not permitted`), show(r?.note));
      assert.doesNotMatch(r?.note, new RegExp(own));
    });
  }

  it("publishes nothing when every item is another workspace's, however many releases name it", async () => {
    world.tables[RELEASE] = [release({ documentId: "rel-1", tenant: "acme", items: [item("art-globex-1")] }), release({ documentId: "rel-2", tenant: "acme", items: [item("art-globex-1")] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 2 });
    assert.deepEqual(published(), []);
    assert.deepEqual(world.tables[RELEASE].map((r) => r.state), ["failed", "failed"]);
  });

  it("publishes nothing, and says why, for a release that belongs to no workspace", async () => {
    world.tables[RELEASE] = [release({ items: [item("art-acme-1")] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 1 });
    assert.deepEqual(published(), [], "the engine was asked to publish something");
    const r = row("rel-1");
    assert.equal(r?.state, "failed");
    assert.match(r?.note, /This release belongs to no workspace, so nothing in it is published: make it again from the workspace it is for\./);
    assert.match(r?.note, new RegExp(`${ARTICLE}/art-acme-1`), "the note names what was not published");
  });

  it("publishes nothing for a release whose workspace is not in the registry", async () => {
    world.tables[RELEASE] = [release({ tenant: "ghost", items: [item("art-acme-1")] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 1 });
    assert.deepEqual(published(), []);
    assert.match(row("rel-1")?.note, /workspace \(ghost\) is not in the registry/);
  });

  it("is done, as it always was, when a release with no workspace has nothing to publish", async () => {
    world.tables[RELEASE] = [release({ items: [] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 1, failed: 0 });
    assert.equal(row("rel-1")?.state, "done");
  });

  it("is left alone until its time, whoever it belongs to", async () => {
    world.tables[RELEASE] = [release({ tenant: "acme", scheduledAt: FUTURE(), items: [item("art-acme-1")] })];
    assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 0 });
    assert.equal(row("rel-1")?.state, "scheduled");
    assert.deepEqual(published(), []);
  });
});

describe("a tick that cannot ask the engine whose a release is", () => {
  const ownerLookup = (id: string) => `${STRAPI}/api/internal/tenant-of?uid=${encodeURIComponent(RELEASE)}&id=${id}`;

  for (const [what, answer] of [
    ["answers 500", () => new Response("down", { status: 500 })],
    ["does not take the shared secret", () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })],
    ["answers what is no answer", () => new Response("<html>gateway</html>", { status: 200 })],
  ] as [string, () => Response][]) {
    it(`leaves the release scheduled when the engine ${what}, publishes the others, and says so (503)`, async () => {
      world.tables[RELEASE] = [
        release({ documentId: "rel-down", tenant: "acme", items: [item("art-acme-1")] }),
        release({ documentId: "rel-up", tenant: "globex", items: [item("art-globex-1")] }),
      ];
      onFetch(ownerLookup("rel-down"), answer);
      await assert.rejects(
        governance().processDueReleases(),
        (e: any) => e.status === 503 && /1 due release\(s\) could not be checked for whose they are/.test(e.message) && /rel-down/.test(e.message),
        "the tick answered as if all was well",
      );
      assert.equal(row("rel-down")?.state, "scheduled", "a release the engine could not be asked about is not failed");
      assert.equal(row("rel-down")?.note, undefined);
      assert.equal(row("rel-up")?.state, "done", "one that could be asked about is published");
      assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
    });
  }

  it("publishes the release at the next tick, once the engine answers", async () => {
    world.tables[RELEASE] = [release({ documentId: "rel-down", tenant: "acme", items: [item("art-acme-1")] })];
    let up = false;
    onFetch(ownerLookup("rel-down"), () => (up ? new Response(JSON.stringify({ tenant: { key: "acme", id: 1 } })) : new Response("down", { status: 500 })));
    await assert.rejects(governance().processDueReleases(), (e: any) => e.status === 503);
    assert.deepEqual(published(), []);
    up = true;
    assert.deepEqual(await governance().processDueReleases(), { processed: 1, failed: 0 });
    assert.deepEqual(published(), [`${ARTICLE}/art-acme-1`]);
    assert.equal(row("rel-down")?.state, "done");
  });
});

describe("a release can name only entries its writer can read", () => {
  const MESSAGE = (id: string) => new RegExp(`^A release names only entries you can read: ${ARTICLE}/${id} is not one\\.$`);

  for (const who of ["ann", "abe"]) {
    it(`${who} (acme) cannot file a release that names globex's entry: refused, and nothing is stored`, async () => {
      const made = await api.post(who, RELEASE, { name: "mine", state: "scheduled", scheduledAt: PAST(), items: [item("art-globex-1")] });
      assert.equal(made.status, 403, show(made.json));
      assert.match(made.json.error, MESSAGE("art-globex-1"));
      assert.deepEqual(world.tables[RELEASE], [], "a row was stored");
    });
  }

  it("is the same answer for an entry that is not there, and for a release with one own entry and one foreign", async () => {
    const gone = await api.post("ann", RELEASE, { name: "mine", state: "draft", items: [item("art-nowhere")] });
    assert.equal(gone.status, 403, show(gone.json));
    assert.match(gone.json.error, MESSAGE("art-nowhere"));
    const mixed = await api.post("ann", RELEASE, { name: "mine", state: "draft", items: [item("art-acme-1"), item("art-globex-1")] });
    assert.equal(mixed.status, 403, show(mixed.json));
    assert.deepEqual(world.tables[RELEASE], []);
  });

  it("answers the engine's own failure, and files nothing, when an entry cannot be asked about", async () => {
    onFetch(`${STRAPI}/content-manager/collection-types/${ARTICLE}/art-acme-1`, () => new Response(JSON.stringify({ error: { status: 500, name: "InternalServerError", message: "Internal Server Error" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const made = await api.post("ann", RELEASE, { name: "x", state: "draft", items: [item("art-acme-1")] });
    assert.equal(made.status, 500, show(made.json));
    assert.doesNotMatch(String(made.json.error), /A release names only/, "a failure of the engine is not a refusal to read");
    assert.deepEqual(world.tables[RELEASE], []);
  });

  it("takes an entry that the engine answers with nothing for as one that is not there", async () => {
    onFetch(`${STRAPI}/content-manager/collection-types/${ARTICLE}/art-empty`, () => new Response("", { status: 200 }));
    const made = await api.post("ann", RELEASE, { name: "x", state: "draft", items: [item("art-empty")] });
    assert.equal(made.status, 403, show(made.json));
    assert.match(made.json.error, MESSAGE("art-empty"));
    assert.deepEqual(world.tables[RELEASE], []);
  });

  it("closes the attack end to end: the release is never stored, so the tick has nothing to publish", async () => {
    const made = await api.post("abe", RELEASE, { name: "x", state: "scheduled", scheduledAt: PAST(), items: [item("art-globex-1")] });
    assert.equal(made.status, 403);
    assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 0 });
    assert.deepEqual(published(), [], "the engine was asked to publish globex's draft");
  });

  it("lets a member file a release that names the entries they can read in their own workspace, and the tick publishes them as the workspace", async () => {
    // an Editor reads every entry of the workspace; an Author, the engine's own role, only what she wrote herself
    for (const [who, items] of [["ann", [item("art-acme-1"), item("art-acme-2")]], ["abe", [item("art-abe-1")]]] as [string, ReturnType<typeof item>[]][]) {
      const made = await api.post(who, RELEASE, { name: who, state: "scheduled", scheduledAt: PAST(), items });
      assert.equal(made.status, 200, show(made.json));
      assert.equal(ownerOf(world.tables[RELEASE].find((r) => r.documentId === made.json.documentId)), "acme", "the row is stamped with the caller's workspace");
    }
    assert.deepEqual(await governance().processDueReleases(), { processed: 2, failed: 0 });
    assert.deepEqual(published().sort(), [`${ARTICLE}/art-abe-1`, `${ARTICLE}/art-acme-1`, `${ARTICLE}/art-acme-2`]);
  });

  it("does not let an Author name an entry of her own workspace that she cannot read herself", async () => {
    const made = await api.post("abe", RELEASE, { name: "x", state: "draft", items: [item("art-acme-1")] });
    assert.equal(made.status, 403, show(made.json));
    assert.match(made.json.error, MESSAGE("art-acme-1"));
    assert.deepEqual(world.tables[RELEASE], []);
  });

  it("asks about an item once, and about a release with no items not at all", async () => {
    const mark = seen.length;
    const made = await api.post("ann", RELEASE, { name: "empty", state: "draft", items: [] });
    assert.equal(made.status, 200, show(made.json));
    const asked = (id: string) => seen.slice(mark).filter((c) => c.method === "GET" && c.path === `/content-manager/collection-types/${ARTICLE}/${id}`).length;
    assert.equal(asked("art-acme-1"), 0);
    const twice = await api.post("ann", RELEASE, { name: "twice", state: "draft", items: [item("art-acme-1"), item("art-acme-1")] });
    assert.equal(twice.status, 200, show(twice.json));
    assert.equal(asked("art-acme-1"), 1, "the same entry named twice is read once");
  });

  it("reads a page of entries added at once, ten at a time, and says the first that is refused in the order they were named", async () => {
    world.tables[ARTICLE].push(...Array.from({ length: 25 }, (_, i) => ({ documentId: `art-bulk-${i + 1}`, locale: "en", tenant: "acme", title: `Bulk ${i + 1}` })));
    const own = Array.from({ length: 25 }, (_, i) => item(`art-bulk-${i + 1}`));
    const mark = seen.length;
    const all = await api.post("ann", RELEASE, { name: "bulk", state: "draft", items: own });
    assert.equal(all.status, 200, show(all.json));
    const reads = seen.slice(mark).filter((c) => c.method === "GET" && c.path.startsWith(`/content-manager/collection-types/${ARTICLE}/art-bulk-`));
    assert.equal(reads.length, 25, "each entry is read once");
    const mixed = [...own.slice(0, 11), item("art-nowhere"), ...own.slice(11), item("art-globex-1")];
    const refused = await api.post("ann", RELEASE, { name: "bulk 2", state: "draft", items: mixed });
    assert.equal(refused.status, 403, show(refused.json));
    assert.match(refused.json.error, MESSAGE("art-nowhere"), "the first that is refused, in the order named");
    assert.equal(world.tables[RELEASE].length, 1, "the refused release was not stored");
  });

  describe("when a release is changed", () => {
    beforeEach(() => {
      world.tables[RELEASE] = [release({ documentId: "rel-own", state: "draft", tenant: "acme", items: [item("art-acme-1"), item("art-removed")] })];
    });

    for (const who of ["ann", "abe"]) {
      it(`refuses ${who} an item added that is globex's, and the release stays as it was`, async () => {
        const was = structuredClone(world.tables[RELEASE]);
        const put = await api.put(who, RELEASE, "rel-own", { items: [item("art-acme-1"), item("art-removed"), item("art-globex-1")] });
        assert.equal(put.status, 403, show(put.json));
        assert.match(put.json.error, MESSAGE("art-globex-1"));
        assert.deepEqual(world.tables[RELEASE], was);
      });
    }

    it("takes an own entry added, and keeps the others", async () => {
      const put = await api.put("ann", RELEASE, "rel-own", { items: [item("art-acme-1"), item("art-removed"), item("art-acme-2")] });
      assert.equal(put.status, 200, show(put.json));
      assert.deepEqual(row("rel-own")?.items, [item("art-acme-1"), item("art-removed"), item("art-acme-2")]);
    });

    it("does not ask again about what the release already names: it can be scheduled, and have another item taken out, when one has since gone", async () => {
      assert.equal((await api.get("ann", ARTICLE, "art-removed")).status, 404, "the fixture: that entry is not there");
      const scheduled = await api.put("ann", RELEASE, "rel-own", { state: "scheduled", scheduledAt: FUTURE() });
      assert.equal(scheduled.status, 200, show(scheduled.json));
      const trimmed = await api.put("ann", RELEASE, "rel-own", { items: [item("art-removed")] });
      assert.equal(trimmed.status, 200, show(trimmed.json));
      assert.deepEqual(row("rel-own")?.items, [item("art-removed")]);
      const sentAgain = await api.put("ann", RELEASE, "rel-own", { items: [item("art-removed")], name: "Renamed" });
      assert.equal(sentAgain.status, 200, show(sentAgain.json));
    });

    it("asks about an item the stored release does not hold, even when another release of the workspace names it", async () => {
      world.tables[RELEASE].push(release({ documentId: "rel-other", state: "draft", tenant: "acme", items: [item("art-globex-1")] }));
      const put = await api.put("ann", RELEASE, "rel-own", { items: [item("art-globex-1")] });
      assert.equal(put.status, 403, show(put.json));
    });
  });
});
