// Who approves a review (lib/reviewRules.ts). The person who submitted a review's current round does not approve
// it: the server sets that person from the session when the review is filed and whenever it is moved into "in_review", which is how an
// entry's editor resubmits its one review row for each round, and never takes it from a request. A review cannot be filed as already
// approved, and cannot be pointed at another entry. AI translate's drafts are approved by a person. WEBX_ALLOW_SELF_APPROVAL=1 turns the
// rule off for a deployment with one editor.
//
// Real Studio code and routes (tests/helpers/fake-engine.ts), the engine faked. Made-up workspaces only.
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { api, installFakeEngine, onFetch, removeFakeEngine, resetWorld, show, STRAPI, world } from "./helpers/fake-engine";
import { createdApprovedRefused, ownApprovalRefused, targetChanged, CREATED_APPROVED_MESSAGE, OWN_APPROVAL_MESSAGE, TARGET_CHANGE_MESSAGE } from "../lib/reviewRules";

const ARTICLE = "api::article.article";
const REVIEW = "api::review.review";
const AUDIT = "api::audit-log.audit-log";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[ARTICLE] = [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" },
    { documentId: "art-acme-2", locale: "en", tenant: "acme", title: "ACME prices" },
    { documentId: "art-abe-1", locale: "en", tenant: "acme", createdBy: 42, title: "Written by abe, an Author" },
  ];
  world.tables[REVIEW] = [];
  world.tables[AUDIT] = [];
});
afterEach(() => { delete process.env.WEBX_ALLOW_SELF_APPROVAL; });

const reviews = () => world.tables[REVIEW];
const stored = (over: Record<string, unknown> = {}) => reviews().push({
  documentId: "rv-1", documentRef: "art-acme-1", contentType: ARTICLE, title: "A review", stage: "in_review", kind: "review", tenant: "acme",
  requestedBy: "abe@acme.test", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const fileAs = (who: "ann" | "abe", over: Record<string, unknown> = {}) =>
  api.post(who, REVIEW, { documentRef: "art-abe-1", contentType: ARTICLE, title: "A review", stage: "in_review", history: [], ...over });
/** What the entry editor sends on a resubmit (components/entry/useEntryEditor.ts submitReview): the same row, back into review. */
const resubmit = (who: "ann" | "abe") => api.put(who, REVIEW, String(reviews()[0].documentId), { stage: "in_review", title: "A review" });
const move = (who: "ann" | "abe", stage: string) => api.put(who, REVIEW, String(reviews()[0].documentId), { stage });

describe("who submitted a review's round", () => {
  it("is the person signed in when it is filed, whatever name the request carries", async () => {
    const r = await fileAs("ann", { requestedBy: "someone-else@acme.test" });
    assert.ok(r.status < 300, show(r.json));
    assert.equal(reviews()[0].requestedBy, "ann@acme.test");
  });
  it("is not changed by a write that does not resubmit it", async () => {
    stored();
    const r = await api.put("ann", REVIEW, "rv-1", { requestedBy: "ann@acme.test", note: "looked at it" });
    assert.ok(r.status < 300, show(r.json));
    assert.equal(reviews()[0].requestedBy, "abe@acme.test");
  });
  it("is whoever moves it back into review, and a name sent with the move is not believed", async () => {
    stored({ stage: "published" });
    const r = await api.put("ann", REVIEW, "rv-1", { stage: "in_review", requestedBy: "abe@acme.test" });
    assert.ok(r.status < 300, show(r.json));
    assert.equal(reviews()[0].requestedBy, "ann@acme.test");
  });
});

describe("approving a review", () => {
  it("is refused to the person who submitted it, and leaves it as it was", async () => {
    stored({ requestedBy: "ann@acme.test" });
    const r = await move("ann", "approved");
    assert.equal(r.status, 403, show(r.json));
    assert.equal(r.json.error, OWN_APPROVAL_MESSAGE);
    assert.equal(reviews()[0].stage, "in_review");
  });
  it("is refused to them however their address is written, and when they skip approval", async () => {
    stored({ requestedBy: " ANN@acme.test " });
    assert.equal((await move("ann", "approved")).status, 403);
    assert.equal((await move("ann", "published")).status, 403);
  });
  it("is open to anyone else", async () => {
    stored();
    assert.ok((await move("ann", "approved")).status < 300);
    assert.equal(reviews()[0].stage, "approved");
  });
  it("lets the submitter ask for changes, and publish a round someone else approved", async () => {
    stored({ requestedBy: "ann@acme.test" });
    assert.ok((await move("ann", "changes")).status < 300);
    reviews()[0].stage = "approved";
    assert.ok((await move("ann", "published")).status < 300);
  });
  it("lets a person approve what AI translate drafted", async () => {
    stored({ requestedBy: "AI translate", kind: "translation" });
    assert.ok((await move("ann", "approved")).status < 300);
  });
  it("is open to the submitter where the deployment turns the rule off", async () => {
    process.env.WEBX_ALLOW_SELF_APPROVAL = "1";
    stored({ requestedBy: "ann@acme.test" });
    assert.ok((await move("ann", "approved")).status < 300);
  });
  it("is refused when the stored review cannot be read, rather than allowed", async () => {
    stored();
    onFetch(`${STRAPI}/content-manager/collection-types/${REVIEW}/rv-1`, () => new Response(JSON.stringify({ error: { status: 500, name: "InternalServerError", message: "Internal Server Error" } }), { status: 500, headers: { "content-type": "application/json" } }));
    const r = await move("ann", "approved");
    assert.ok(r.status >= 400, show(r.json));
    assert.equal(reviews()[0].stage, "in_review");
  });
});

describe("a second round on the same review row", () => {
  it("abe submits round 1 and ann approves it; ann resubmits her own changes: ann is refused, abe approves", async () => {
    assert.ok((await fileAs("abe")).status < 300);
    assert.ok((await move("ann", "approved")).status < 300);
    assert.ok((await move("ann", "published")).status < 300);
    assert.ok((await resubmit("ann")).status < 300);
    assert.equal(reviews()[0].requestedBy, "ann@acme.test");
    assert.equal((await move("ann", "approved")).status, 403, "ann approving her own round");
    const abe = await move("abe", "approved");
    assert.ok(abe.status < 300, show(abe.json));
  });
  it("ann submits round 1; abe resubmits his changes: ann approves them, abe is refused", async () => {
    assert.ok((await fileAs("ann")).status < 300);
    assert.ok((await move("ann", "changes")).status < 300);
    assert.ok((await resubmit("abe")).status < 300);
    assert.equal(reviews()[0].requestedBy, "abe@acme.test");
    assert.equal((await move("abe", "approved")).status, 403, "abe approving his own round");
    const ann = await move("ann", "approved");
    assert.ok(ann.status < 300, show(ann.json));
  });
});

describe("filing a review", () => {
  for (const stage of ["approved", "published"]) {
    it(`refuses one filed as ${stage}, and files nothing`, async () => {
      const r = await fileAs("ann", { stage });
      assert.equal(r.status, 403, show(r.json));
      assert.equal(r.json.error, CREATED_APPROVED_MESSAGE);
      assert.deepEqual(reviews(), []);
    });
  }
  it("files one in review", async () => {
    assert.ok((await fileAs("ann")).status < 300);
  });
});

describe("the entry a review names", () => {
  for (const stage of ["in_review", "approved"]) {
    it(`cannot be changed on a ${stage} review, even to another entry the writer can read`, async () => {
      stored({ stage });
      const r = await api.put("ann", REVIEW, "rv-1", { documentRef: "art-acme-2" });
      assert.equal(r.status, 403, show(r.json));
      assert.equal(r.json.error, TARGET_CHANGE_MESSAGE);
      assert.equal(reviews()[0].documentRef, "art-acme-1");
    });
  }
});

describe("the pure rules", () => {
  it("ask only about what they are for", () => {
    const own = { stage: "in_review", requestedBy: "a@x.test" };
    assert.equal(ownApprovalRefused(own, { stage: "approved" }, "a@x.test", false), true);
    assert.equal(ownApprovalRefused(own, { note: "x" } as { stage?: unknown }, "a@x.test", false), false);
    assert.equal(ownApprovalRefused({ ...own, stage: "approved" }, { stage: "approved" }, "a@x.test", false), false);
    assert.equal(ownApprovalRefused(null, { stage: "approved" }, "a@x.test", false), false);
    assert.equal(ownApprovalRefused(own, { stage: "approved" }, "", false), false);
    assert.equal(createdApprovedRefused({ stage: "in_review" }, false), false);
    assert.equal(createdApprovedRefused({ stage: "approved" }, true), false);
    assert.equal(targetChanged({ contentType: "t", documentRef: "a" }, { documentRef: "a", stage: "approved" }), false);
    assert.equal(targetChanged({ contentType: "t", documentRef: "a" }, { contentType: "u" }), true);
  });
});
