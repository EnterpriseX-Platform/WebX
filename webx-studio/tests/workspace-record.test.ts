// The Brand and Footer screens of a Rust workspace save onto the workspace's record through Studio's content routes, where a PUT
// replaces each field it names whole (lib/workspaceRecord.ts). The Brand screen sends the colour and the Footer screen the
// organisation's name, both under `brand`: each must keep what the other saved.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergedPatch } from "../lib/workspaceRecord";

describe("workspace record saves", () => {
  it("merges brand into the stored one and leaves the other fields as sent", () => {
    const stored = { documentId: "w1", key: "hub", brand: { orgName: { th: "แอคมี", en: "Acme" }, logoUrl: "/l.svg" }, footerColumns: [{ heading: { th: "a" }, links: [] }] };
    assert.deepEqual(mergedPatch(stored, { brand: { primaryColor: "#2F54EB" }, template: { key: "classic" } }), {
      brand: { orgName: { th: "แอคมี", en: "Acme" }, logoUrl: "/l.svg", primaryColor: "#2F54EB" }, template: { key: "classic" },
    });
    const footer = mergedPatch({ ...stored, brand: { ...stored.brand, primaryColor: "#2F54EB" } }, { brand: { orgName: { th: "ใหม่" } }, footerColumns: [] });
    assert.equal(footer.brand!.primaryColor, "#2F54EB", "the Footer screen keeps the colour the Brand screen saved");
    assert.deepEqual(footer.brand!.orgName, { th: "ใหม่" });
    assert.deepEqual(footer.footerColumns, [], "a field other than brand replaces the stored one");
  });
  it("sends no brand when the save names none, and works on a record without one", () => {
    assert.deepEqual(mergedPatch({ documentId: "w1" }, { contact: { phone: "1" } }), { contact: { phone: "1" } });
    assert.deepEqual(mergedPatch({ documentId: "w1" }, { brand: { primaryColor: "#000000" } }), { brand: { primaryColor: "#000000" } });
  });
});

// The Menu screen lists its items with a filter on Strapi's relation (`tenant.key`); a menu item the control plane holds names its
// workspace in `tenantKey`, so governance.ts reads that filter as `tenantKey` for a held type (heldTenantFilter).
import { heldTenantFilter } from "../lib/cms/governance";
describe("filters on a type the control plane holds", () => {
  it("reads tenant.key as tenantKey and leaves every other field alone", () => {
    assert.deepEqual(heldTenantFilter([{ field: "tenant.key", op: "eq", value: "hub" }, { field: "label", op: "eq", value: "x" }]), [
      { field: "tenantKey", op: "eq", value: "hub" }, { field: "label", op: "eq", value: "x" },
    ]);
  });
});
