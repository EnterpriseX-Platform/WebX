// The WebX Agent's tools take a content type from a model and call governed.* with it, in the signed-in person's own session (or a
// background job's). With no list of allowed types for the workspace (the default) the one check of the type was its shape, so a model,
// or text it had been given to read, could name any uid the content model has: Studio's own records among them (page versions, the
// search index, the A/B counters, the payment ledger, the workspace registry, sign-in records, ...). governed.* scopes or refuses each of
// those for the caller, and tests/generic-route-coverage.test.ts asks it of the generic routes, but the agent has no use for them, so its
// tools refuse them before any call is made (lib/agent/tools.ts, assertContentTypeAllowed), and these tests ask that through the tools
// themselves, with no stub of the content store behind them: a person of a made-up workspace, an engine faked by tables of rows
// (tests/helpers/fake-engine.ts), nothing that reaches a network or a key.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { AgentRunContext } from "../lib/agent/types";
import { TENANT, api, asJob, asMember, callsFor, governance, idsOf, installFakeEngine, removeFakeEngine, resetWorld, show, world } from "./helpers/fake-engine";

const VERSION = "api::page-version.page-version";
const LANDING = "api::landing.landing";

/** Studio's own records: the types the tools must not take from a model (and none of which is a workspace's content). */
const STUDIO_RECORDS = [
  VERSION, "api::doc-embedding.doc-embedding", "api::stripe-webhook-event.stripe-webhook-event", "api::ab-event.ab-event",
  "api::audit-log.audit-log", "api::tenant.tenant", "api::field-policy.field-policy", "api::release.release", "api::review.review",
  "api::custom-role.custom-role", "api::page-template.page-template", "api::agent-thread.agent-thread", "api::agent-job.agent-job",
  "api::agent-schedule.agent-schedule", "api::sso-credential.sso-credential", "api::mfa-enrollment.mfa-enrollment",
];
/** What a workspace's content is: a page, the entries of the content types the engine scopes, and the two bookkeeping types that are content. */
const CONTENT = [LANDING, "api::page.page", "api::article.article", "api::menu-item.menu-item", "api::consent-log.consent-log", "api::search-stat.search-stat", "api::dataset.dataset", "wp:page"];

let executeTool: typeof import("../lib/agent/tools").executeTool;
before(async () => {
  await installFakeEngine();
  ({ executeTool } = await import("../lib/agent/tools")); // after the fake engine: Studio reads its settings when its modules load
});
after(removeFakeEngine);

const ctx = (over: Partial<AgentRunContext> = {}): AgentRunContext => ({
  user: { id: 41, email: "ann@acme.test", roles: ["editor"], isSuperAdmin: false },
  tenantKey: "acme", level: "draft_submit", allowedTools: null, allowedContentTypes: null, model: "", runId: "run-1", threadId: "thread-1",
  lang: "en", ref: { kind: "none" }, dialect: "gov-portal", engine: "strapi", ...over,
});
/** Every tool that takes a content type, with arguments that would be well formed for a type that is content. */
const TOOLS_WITH_A_TYPE: [string, (uid: string) => Record<string, unknown>][] = [
  ["get_content_type_schema", (uid) => ({ uid })],
  ["search_content", (uid) => ({ uid })],
  ["get_entry", (uid) => ({ uid, id: "row-1" })],
  ["audit_entry", (uid) => ({ uid, id: "row-1" })],
  ["write_draft_fields", (uid) => ({ uid, id: "row-1", fields: { label: "changed" } })],
  ["create_draft_entry", (uid) => ({ uid, fields: { label: "planted" } })],
  ["translate_fields", (uid) => ({ uid, id: "row-1", targetLocale: "th" })],
  ["submit_for_review", (uid) => ({ uid, id: "row-1" })],
  ["list_block_types", (uid) => ({ uid })],
  ["get_page_blocks", (uid) => ({ uid, id: "row-1" })],
  ["insert_blocks", (uid) => ({ uid, id: "row-1", at: 0, blocks: [{ comp: "block.hero" }] })],
  ["replace_block", (uid) => ({ uid, id: "row-1", index: 0, comp: "block.hero" })],
  ["remove_block", (uid) => ({ uid, id: "row-1", index: 0 })],
];

beforeEach(() => {
  resetWorld();
  // a row of each of Studio's own records but the workspace registry (resetWorld made that: the two workspaces), of acme's and with text
  // that must not come out: what an Editor of acme is given by the engine
  for (const uid of STUDIO_RECORDS.filter((u) => u !== TENANT)) world.tables[uid] = [{ documentId: "row-1", tenantKey: "acme", tenant: "acme", key: "acme", documentRef: "land-acme-1", label: "SECRET of " + uid }];
  world.tables[LANDING] = [{ documentId: "land-acme-1", tenant: "acme", title: "ACME home", createdBy: 41, blocks: [{ __component: "block.hero", heading: "Welcome" }] }];
  world.tables["api::article.article"] = [{ documentId: "art-1", tenant: "acme", title: "ACME news" }];
});

describe("the WebX Agent's tools, in a person's own session", () => {
  it("refuse Studio's own records named by a model, every tool, before the engine is asked anything about them", async () => {
    const before = JSON.stringify(world.tables);
    for (const uid of STUDIO_RECORDS) {
      for (const [tool, args] of TOOLS_WITH_A_TYPE) {
        const r = await asMember("ann", () => executeTool(ctx(), tool, JSON.stringify(args(uid))));
        assert.equal(r.ok, false, `${tool} ${uid}: ${show(r)}`);
        assert.match(r.summary, /holds Studio's own records, not content/, `${tool} ${uid}: ${r.summary}`);
        assert.equal(JSON.stringify(r).includes("SECRET"), false, `${tool} ${uid} gave a row away`);
        assert.equal(r.retryable, false, `${tool} ${uid}: a refusal is not worth a retry`);
      }
      assert.deepEqual(callsFor(uid), [], uid + ": the engine was asked");
    }
    assert.equal(JSON.stringify(world.tables), before, "no row was read into a change, made or removed");
  });

  it("refuse them in a background job's session as well", async () => {
    for (const uid of [VERSION, "api::doc-embedding.doc-embedding", "api::ab-event.ab-event"]) {
      const r = await asJob("ann", "acme", () => executeTool(ctx(), "get_entry", JSON.stringify({ uid, id: "row-1" })));
      assert.equal(r.ok, false, uid);
      assert.match(r.summary, /holds Studio's own records, not content/, uid);
      assert.deepEqual(callsFor(uid), [], uid);
    }
  });

  it("refuse them in an operator's session as well, though the generic routes and governed.* give an operator the search index, the ledger and the counters", async () => {
    const operator = ctx({ user: { id: 3, email: "root@webx.test", roles: ["Super Admin"], isSuperAdmin: true } });
    for (const uid of ["api::doc-embedding.doc-embedding", "api::stripe-webhook-event.stripe-webhook-event", "api::ab-event.ab-event"]) {
      for (const [tool, args] of TOOLS_WITH_A_TYPE) {
        const r = await asMember("root", () => executeTool(operator, tool, JSON.stringify(args(uid))));
        assert.equal(r.ok, false, `${tool} ${uid}: ${show(r)}`);
        assert.match(r.summary, /holds Studio's own records, not content/, `${tool} ${uid}: ${r.summary}`);
      }
      assert.deepEqual(callsFor(uid), [], uid + ": the engine was asked");
    }
  });

  it("refuse them whatever the workspace's own list of allowed types says", async () => {
    const r = await asMember("ann", () => executeTool(ctx({ allowedContentTypes: [VERSION, LANDING] }), "get_entry", JSON.stringify({ uid: VERSION, id: "row-1" })));
    assert.equal(r.ok, false);
    assert.match(r.summary, /holds Studio's own records, not content/);
    assert.deepEqual(callsFor(VERSION), []);
  });

  it("still work with a workspace's content, a menu item and a cookie choice included", async () => {
    const found = await asMember("ann", () => executeTool(ctx(), "search_content", JSON.stringify({ uid: "api::article.article" })));
    assert.equal(found.ok, true, show(found));
    assert.deepEqual(found.data.map((r: { id: string }) => r.id), ["art-1"]);
    const page = await asMember("ann", () => executeTool(ctx(), "get_entry", JSON.stringify({ uid: LANDING, id: "land-acme-1" })));
    assert.equal(page.ok, true, show(page));
    for (const uid of ["api::menu-item.menu-item", "api::consent-log.consent-log"]) {
      const r = await asMember("ann", () => executeTool(ctx(), "search_content", JSON.stringify({ uid })));
      assert.equal(r.ok, true, uid + ": " + show(r));
    }
  });

  it("still take their own snapshot of a page before an edit, filed under the workspace, and the page's History lists it", async () => {
    const edit = await asMember("ann", () => executeTool(ctx(), "remove_block", JSON.stringify({ uid: LANDING, id: "land-acme-1", index: 0 })));
    assert.equal(edit.ok, true, show(edit));
    const snapshots = (world.tables[VERSION] ?? []).filter((r) => r.label === "agent:run-1");
    assert.equal(snapshots.length, 1, "one snapshot");
    assert.equal(snapshots[0].tenantKey, "acme");
    assert.equal(snapshots[0].documentRef, "land-acme-1");
    assert.equal(snapshots[0].contentType, LANDING);
    const filter = [{ field: "documentRef", op: "eq" as const, value: "land-acme-1" }, { field: "contentType", op: "eq" as const, value: LANDING }];
    const mine = await api.list("ann", VERSION, { filter });
    assert.deepEqual(idsOf(mine), [snapshots[0].documentId]);
    assert.deepEqual(idsOf(await api.list("nan", VERSION, { filter })), []);
  });
});

describe("which content types are Studio's own records (governance.isStudioRecordType)", () => {
  it("are the bookkeeping, sign-in and system types that are not a workspace's content, and no content type", () => {
    const { isStudioRecordType } = governance();
    for (const uid of STUDIO_RECORDS) assert.equal(isStudioRecordType(uid), true, uid);
    for (const uid of CONTENT) assert.equal(isStudioRecordType(uid), false, uid);
    for (const uid of [undefined, null, 42, "", "api::made-up.made-up"]) assert.equal(isStudioRecordType(uid), false, String(uid));
  });
});
