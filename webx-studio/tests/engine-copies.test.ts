// C6: with WEBX_CONTROL_OWNS=1 the engines' copies of what webx-control holds are switched off (Strapi answers 410 for them,
// strapi-cms/src/middlewares/control-owns.ts), so the lists Studio read next to them read webx-control alone.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { controlConsentQuery, engineCopiesOff, mergedList } from "../lib/cms/consent-merge";
import { controlStatQuery, mergedStats } from "../lib/cms/stat-merge";

const engine = async () => ({ data: [{ documentId: "e1", createdAt: "2026-12-01T00:00:00Z", query: "x", locale: "th", count: 2 }], total: 1, pageCount: 1 });
const control = async () => ({ data: [{ documentId: "c1", createdAt: "2026-12-01T01:00:00Z", query: "x", locale: "th", count: 3 }], total: 1, pageCount: 1 });

describe("the engines' copies, switched off (C6)", () => {
  afterEach(() => { delete process.env.WEBX_CONTROL_OWNS; });

  it("off by default: both are read, as before", async () => {
    assert.equal(engineCopiesOff(), false);
    assert.deepEqual((await mergedList<any>(engine, control)).data.map((r) => r.documentId), ["c1", "e1"]);
    assert.equal((await mergedStats<any>(engine, control, undefined, true)).data[0].count, 5);
  });

  it("with WEBX_CONTROL_OWNS=1 the engine is not asked at all", async () => {
    process.env.WEBX_CONTROL_OWNS = "1";
    let asked = false;
    const watched = async () => { asked = true; return engine(); };
    assert.deepEqual((await mergedList<any>(watched, control)).data.map((r) => r.documentId), ["c1"]);
    assert.equal((await mergedStats<any>(watched, control, undefined, true)).data[0].count, 3);
    assert.equal(asked, false);
  });

  // migrate-records.mjs copies Strapi's choices and search counts into webx-control, marked as copies (records.rs engineCopy)
  it("while Strapi is read, the control plane is asked without its copies of Strapi's rows", () => {
    const noCopies = { field: "engineCopy", op: "ne", value: "strapi" };
    assert.deepEqual(controlConsentQuery(undefined, "acme").filter, [{ field: "tenantKey", op: "eq", value: "acme" }, noCopies]);
    assert.deepEqual(controlStatQuery(undefined, "acme").filter, [{ field: "tenantKey", op: "eq", value: "acme" }, noCopies]);
  });

  it("with WEBX_CONTROL_OWNS=1 the control plane is read whole, copies included: each row is there once", () => {
    process.env.WEBX_CONTROL_OWNS = "1";
    assert.deepEqual(controlConsentQuery(undefined, "acme").filter, [{ field: "tenantKey", op: "eq", value: "acme" }]);
    assert.deepEqual(controlStatQuery(undefined, "acme").filter, [{ field: "tenantKey", op: "eq", value: "acme" }]);
  });
});
