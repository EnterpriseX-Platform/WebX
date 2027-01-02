// A review in progress holds an entry back from publishing (doPublish asks assertReviewApprovedIfEngaged), and a review names its entry only
// by two plain strings, `contentType` and `documentRef`, that anyone who writes reviews can fill with any entry of any workspace. The
// look-up that gates a publish is narrowed by the publisher's workspace for the reviews Strapi holds as well as for those the control
// plane holds, so a review that a member of one workspace files on another workspace's entry does not stop that workspace publishing it
// (its editors could neither see the review, their list being their own, nor clear it), and a review can name only an entry its writer
// can read.
//
// Real Studio code and routes (tests/helpers/fake-engine.ts), the engine faked. Made-up workspaces only.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, governance, installFakeEngine, onFetch, ownerOf, removeFakeEngine, resetWorld, seen, show, STRAPI, world } from "./helpers/fake-engine";

const ARTICLE = "api::article.article";
const REVIEW = "api::review.review";
const RELEASE = "api::release.release";
const AUDIT = "api::audit-log.audit-log";
const PAST = () => new Date(Date.now() - 60_000).toISOString();

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[ARTICLE] = [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" },
    { documentId: "art-abe-1", locale: "en", tenant: "acme", createdBy: 42, title: "Written by abe, an Author" },
    { documentId: "art-globex-1", locale: "en", tenant: "globex", title: "GLOBEX launch post" },
  ];
  world.tables[REVIEW] = [];
  world.tables[RELEASE] = [];
  world.tables[AUDIT] = [];
});

const reviews = () => world.tables[REVIEW];
const review = (over: Record<string, unknown>) => ({
  documentId: "rv-1", documentRef: "art-globex-1", contentType: ARTICLE, title: "A review", stage: "in_review", kind: "review", requestedBy: "someone", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const body = (ref: string, over: Record<string, unknown> = {}) => ({ documentRef: ref, contentType: ARTICLE, title: "A review", stage: "in_review", requestedBy: "someone", history: [], ...over });
/** The entries the engine was asked to publish, as `<type>/<id>`. */
const published = () => seen.filter((c) => c.path.endsWith("/actions/publish")).map((c) => c.path.replace("/content-manager/collection-types/", "").replace("/actions/publish", ""));
const HELD = /in-progress review \((\w+)\)/;

describe("the review that holds an entry back from publishing is the publisher's own workspace's", () => {
  it("holds an entry back from the workspace that filed the review, until it is approved", async () => {
    const filed = await api.post("nan", REVIEW, body("art-globex-1"));
    assert.ok(filed.status < 300, show(filed.json));
    const held = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.equal(held.status, 409, show(held.json));
    assert.match(held.json.error, HELD);
    assert.deepEqual(published(), [], "the engine was asked to publish what a review holds back");
    reviews()[0].requestedBy = "someone@globex.test"; // a review is approved by someone other than its filer (review-own-approval.test.ts)
    const approved = await api.put("nan", REVIEW, String(reviews()[0].documentId), { stage: "approved" });
    assert.ok(approved.status < 300, show(approved.json));
    const done = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.ok(done.status < 300, show(done.json));
    assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
  });

  it("is not held back by a review that another workspace filed on it", async () => {
    reviews().push(review({ tenant: "acme" }));
    const r = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.ok(r.status < 300, show(r.json));
    assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
  });

  it("is held back by its own workspace's review even when another workspace's is newer", async () => {
    reviews().push(review({ documentId: "rv-own", tenant: "globex", stage: "in_review", updatedAt: "2026-12-01T00:00:00.000Z" }));
    reviews().push(review({ documentId: "rv-foreign", tenant: "acme", stage: "changes", updatedAt: "2026-12-10T00:00:00.000Z" }));
    const r = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.equal(r.status, 409, show(r.json));
    assert.equal(HELD.exec(r.json.error)?.[1], "in_review", "it is its own workspace's review that says no, not the newer one: " + r.json.error);
    assert.deepEqual(published(), []);
  });

  it("is not held back by another workspace's review once its own is approved, even when the other is newer", async () => {
    reviews().push(review({ documentId: "rv-own", tenant: "globex", stage: "approved", updatedAt: "2026-12-01T00:00:00.000Z" }));
    reviews().push(review({ documentId: "rv-foreign", tenant: "acme", stage: "in_review", updatedAt: "2026-12-10T00:00:00.000Z" }));
    const r = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.ok(r.status < 300, show(r.json));
    assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
  });

  it("is not held back by a review that belongs to no workspace, which no workspace's list shows either", async () => {
    reviews().push(review({}));
    const list = await api.list("nan", REVIEW);
    assert.equal(list.json.data?.length ?? list.json.results?.length ?? 0, 0, show(list.json));
    const r = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.ok(r.status < 300, show(r.json));
  });

  it("holds back an operator, who is on no workspace, by any workspace's review of the entry", async () => {
    reviews().push(review({ tenant: "acme" }));
    const r = await api.publish("root", ARTICLE, "art-globex-1");
    assert.equal(r.status, 409, show(r.json));
    assert.deepEqual(published(), []);
  });

  it("asks the engine for the publisher's workspace's reviews of the entry, newest first", async () => {
    await api.publish("nan", ARTICLE, "art-globex-1");
    const asked = seen.filter((c) => c.method === "GET" && c.path === `/content-manager/collection-types/${REVIEW}`);
    assert.ok(asked.length >= 1, "the reviews were not looked up");
    const q = new URL("http://x" + asked[0].path + (asked[0].search ?? "")).searchParams;
    assert.equal(q.get("filters[documentRef][$eq]"), "art-globex-1");
    assert.equal(q.get("filters[contentType][$eq]"), ARTICLE);
    assert.equal(q.get("filters[tenant][id][$eq]"), String(world.tenants.find((t) => t.key === "globex")?.id), "the publisher's workspace, by its registry id");
    assert.equal(q.get("sort"), "updatedAt:DESC");
  });

  describe("a scheduled release", () => {
    const due = (over: Record<string, unknown>) => ({ documentId: "rel-1", name: "A release", state: "scheduled", scheduledAt: PAST(), items: [{ contentType: ARTICLE, documentRef: "art-globex-1" }], ...over });

    it("is not held back by a review that another workspace filed on its entry", async () => {
      world.tables[RELEASE] = [due({ tenant: "globex" })];
      reviews().push(review({ tenant: "acme" }));
      assert.deepEqual(await governance().processDueReleases(), { processed: 1, failed: 0 });
      assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
    });

    it("is held back by its own workspace's review, and says so in its note", async () => {
      world.tables[RELEASE] = [due({ tenant: "globex" })];
      reviews().push(review({ tenant: "globex" }));
      assert.deepEqual(await governance().processDueReleases(), { processed: 0, failed: 1 });
      assert.deepEqual(published(), []);
      assert.match(String(world.tables[RELEASE][0].note), /in-progress review \(in_review\)/);
    });
  });
});

describe("a review is filed only on an entry its writer can read", () => {
  for (const who of ["ann", "abe"]) {
    it(`refuses ${who}, of acme, a review that names globex's entry, so it holds nothing of globex's back`, async () => {
      const r = await api.post(who, REVIEW, body("art-globex-1"));
      assert.equal(r.status, 403, show(r.json));
      assert.equal(r.json.error, `A review names only an entry you can read: ${ARTICLE}/art-globex-1 is not one.`);
      assert.deepEqual(reviews(), [], "nothing was stored");
      const theirs = await api.publish("nan", ARTICLE, "art-globex-1");
      assert.ok(theirs.status < 300, "globex publishes its own entry: " + show(theirs.json));
    });
  }

  it("refuses a review of an entry that is not there, with the same answer", async () => {
    const r = await api.post("ann", REVIEW, body("art-nowhere"));
    assert.equal(r.status, 403, show(r.json));
    assert.equal(r.json.error, `A review names only an entry you can read: ${ARTICLE}/art-nowhere is not one.`);
    assert.deepEqual(reviews(), []);
  });

  it("refuses a review that names a content type that is no content", async () => {
    const r = await api.post("ann", REVIEW, body("art-acme-1", { contentType: "api::nothing.nothing" }));
    assert.equal(r.status, 403, show(r.json));
    assert.deepEqual(reviews(), []);
  });

  it("files a review on an entry of the writer's own workspace, which then holds it back from them", async () => {
    const r = await api.post("ann", REVIEW, body("art-acme-1"));
    assert.ok(r.status < 300, show(r.json));
    assert.equal(reviews().length, 1);
    assert.equal(ownerOf(reviews()[0]), "acme", "the review is acme's");
    const held = await api.publish("ann", ARTICLE, "art-acme-1");
    assert.equal(held.status, 409, show(held.json));
  });

  it("lets an Author file a review on an entry she wrote, and not on one she did not", async () => {
    const mine = await api.post("abe", REVIEW, body("art-abe-1"));
    assert.ok(mine.status < 300, show(mine.json));
    const notMine = await api.post("abe", REVIEW, body("art-acme-1"));
    assert.equal(notMine.status, 403, show(notMine.json));
    assert.equal(reviews().length, 1);
  });

  it("files a review whose entry has no version in the engine's default language, which the engine answers with an empty document", async () => {
    // Strapi's content-manager answers a read, without a language, of a document that has only other languages with 200 and `data: {}`
    // (its findOne controller), not with an error: the entry is there, and is the writer's
    onFetch(`${STRAPI}/content-manager/collection-types/${ARTICLE}/art-th-only`, () => new Response(JSON.stringify({ data: {}, meta: { availableLocales: [{ locale: "th" }] } }), { status: 200, headers: { "content-type": "application/json" } }));
    const r = await api.post("ann", REVIEW, body("art-th-only"));
    assert.ok(r.status < 300, show(r.json));
    assert.equal(reviews().length, 1);
  });

  it("answers the engine's own failure, and files nothing, when the entry cannot be asked about", async () => {
    onFetch(`${STRAPI}/content-manager/collection-types/${ARTICLE}/art-acme-1`, () => new Response(JSON.stringify({ error: { status: 500, name: "InternalServerError", message: "Internal Server Error" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const r = await api.post("ann", REVIEW, body("art-acme-1"));
    assert.equal(r.status, 500, show(r.json));
    assert.doesNotMatch(String(r.json.error), /A review names only/, "a failure of the engine is not a refusal to read");
    assert.deepEqual(reviews(), []);
  });

  it("does not ask about a review that names no content type or no entry, which holds nothing back", async () => {
    const noType = await api.post("ann", REVIEW, { documentRef: "art-globex-1", title: "no type", stage: "in_review" });
    assert.ok(noType.status < 300, show(noType.json));
    const held = await api.publish("nan", ARTICLE, "art-globex-1");
    assert.ok(held.status < 300, "a review with no content type holds nothing back: " + show(held.json));
  });

  describe("when a review is changed", () => {
    const own = () => reviews().push(review({ documentId: "rv-own", documentRef: "art-acme-1", tenant: "acme" }));

    it("refuses a review that is changed to name an entry the writer cannot read, and leaves it as it was", async () => {
      own();
      const r = await api.put("ann", REVIEW, "rv-own", { documentRef: "art-globex-1" });
      assert.equal(r.status, 403, show(r.json));
      assert.equal(r.json.error, `A review names only an entry you can read: ${ARTICLE}/art-globex-1 is not one.`);
      assert.equal(reviews()[0].documentRef, "art-acme-1");
      const other = await api.put("ann", REVIEW, "rv-own", { contentType: "api::nothing.nothing" });
      assert.equal(other.status, 403, show(other.json));
      assert.equal(reviews()[0].contentType, ARTICLE);
    });

    it("does not let a review be changed to name another entry, even one of the writer's own workspace (review-own-approval.test.ts)", async () => {
      // pointed elsewhere, an approved review would let that entry out unreviewed, and an open one would let its own entry out
      own();
      const r = await api.put("ann", REVIEW, "rv-own", { documentRef: "art-abe-1" });
      assert.equal(r.status, 403, show(r.json));
      assert.equal(reviews()[0].documentRef, "art-acme-1");
    });

    it("lets the stage, the assignee and the notes change without asking about the entry again", async () => {
      // the entry has since been deleted: a review of it can still be moved on the board
      reviews().push(review({ documentId: "rv-gone", documentRef: "art-deleted", tenant: "acme" }));
      const mark = seen.length;
      const r = await api.put("ann", REVIEW, "rv-gone", { stage: "changes", assignee: "abe", note: "please look again", history: [{ to: "changes", by: "ann" }] });
      assert.ok(r.status < 300, show(r.json));
      assert.equal(reviews()[0].stage, "changes");
      assert.deepEqual(seen.slice(mark).filter((c) => c.path.includes(`/${ARTICLE}/`)), [], "the entry was not read");
    });

    it("does not ask again when the same target is sent back with the change", async () => {
      reviews().push(review({ documentId: "rv-gone", documentRef: "art-deleted", tenant: "acme" }));
      const r = await api.put("ann", REVIEW, "rv-gone", { documentRef: "art-deleted", contentType: ARTICLE, stage: "approved" });
      assert.ok(r.status < 300, show(r.json));
      assert.equal(reviews()[0].stage, "approved");
    });
  });
});
