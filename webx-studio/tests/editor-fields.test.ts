// What the entry editor offers an editor to type into (lib/editorFields.ts). The editor offers every text and number field an
// entry has, so a key that an engine puts on an entry without storing it must not look like a field: the WordPress adapter's
// `tenantKey` (the workspace the entry's wtenant term names, which governance checks to keep workspaces apart) is not offered as an
// input, since WordPress ignores what is typed there on save.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { editorFields } from "../lib/editorFields";

const keys = (fields: { key: string }[]) => fields.map((f) => f.key);

describe("the fields the entry editor offers", () => {
  it("are the entry's text and number fields: plain inputs first, then long text, then rich text", () => {
    const fields = editorFields({ content: "<p>b</p>", excerpt: "e", title: "t", order: 3, slug: "s", note: "x\ny", long: "x".repeat(101) });
    assert.deepEqual(keys(fields), ["title", "order", "slug", "excerpt", "note", "long", "content"]);
    assert.deepEqual(fields.map((f) => f.kind), ["input", "input", "input", "textarea", "textarea", "textarea", "rich"]);
    assert.deepEqual(fields.find((f) => f.key === "order"), { key: "order", value: "3", initial: "3", kind: "input" });
  });

  it("leave out what is not text or a number, and what the engine fills in itself", () => {
    const fields = editorFields({
      id: 5, documentId: "5", createdAt: "x", updatedAt: "x", publishedAt: null, locale: "th", status: "draft", createdBy: "u", localizations: [],
      title: "t", blocks: [{ type: "hero" }], active: true, cover: { url: "u" },
    });
    assert.deepEqual(keys(fields), ["title"]);
  });

  it("include an empty body that the entry has as null, as a new entry has", () => {
    assert.deepEqual(editorFields({ title: "t", body: null }).map((f) => [f.key, f.kind, f.value]), [["title", "input", "t"], ["body", "rich", ""]]);
  });

  it("offer a tenantKey only for a content type that declares one", () => {
    const entry = { title: "t", tenantKey: "hooli", icon: "i-book" };
    assert.deepEqual(keys(editorFields(entry)), ["title", "icon"], "a WordPress entry carries its workspace's key, which WordPress does not store");
    assert.deepEqual(keys(editorFields(entry, { declaresTenantKey: false })), ["title", "icon"]);
    assert.deepEqual(keys(editorFields(entry, { declaresTenantKey: true })), ["title", "tenantKey", "icon"], "a type with a real tenantKey field keeps it");
  });

  it("are all of the longest entry's: a WordPress complaint with an attachment, whose custom fields come first", () => {
    // the shape lib/cms/wordpress.ts gives it: ACF's fields, then the post's own
    const complaint = {
      ref: "HOOLI-CMP-2569-1", type: "complaint", subject: "s", agency: "a", detail: "d", anonymous: false, name: "n", email: "e@hooli.local",
      phone: "1", stage: "received", date: "2026-01-01", steps: [], attachment: 55,
      id: 7, documentId: "7", title: "t", status: "published", publishedAt: "x", createdAt: "x", updatedAt: "x", slug: "t-7", tenantKey: "hooli",
    };
    const offered = keys(editorFields(complaint));
    assert.equal(offered.length, 13, offered.join(", "));
    assert.ok(offered.includes("title") && offered.includes("slug"), offered.join(", "));
  });

  it("with the type's attributes, include every field it declares, empty ones too, as a new entry lacks them", () => {
    // the Rust engine's article as GET _types lists it, and a new article as it is made: a title and the workspace's row id
    const attributes = {
      tenant: { type: "relation" }, title: { type: "string", required: true }, slug: { type: "uid" },
      kind: { type: "enumeration", required: true, enum: ["news", "article"] }, excerpt: { type: "text" }, body: { type: "customField" },
      coverImage: { type: "media" }, publishDate: { type: "date" }, featured: { type: "boolean" }, tags: { type: "json" }, related: { type: "relation" },
    };
    const fields = editorFields({ id: 9, documentId: "d", title: "t", tenant: 1, locale: "th", status: "draft" }, { attributes });
    assert.deepEqual(keys(fields), ["title", "slug", "kind", "publishDate", "excerpt", "body"], "no relation, media, boolean or JSON, and not the workspace's row id");
    assert.deepEqual(fields.find((f) => f.key === "kind"), { key: "kind", value: "", initial: "", kind: "input", options: ["news", "article"], required: true });
    assert.equal(fields.find((f) => f.key === "title")?.required, true);
    assert.equal(fields.find((f) => f.key === "body")?.kind, "rich");
    assert.equal(fields.find((f) => f.key === "excerpt")?.kind, "textarea");
  });

  it("with the type's attributes, keep an entry's own values and offer each field once", () => {
    const fields = editorFields({ title: "t", slug: "s", kind: "news" }, { attributes: { title: { type: "string" }, slug: { type: "uid" }, kind: { type: "enumeration" } } });
    assert.deepEqual(fields.map((f) => [f.key, f.value]), [["title", "t"], ["slug", "s"], ["kind", "news"]]);
    assert.equal(fields.find((f) => f.key === "kind")?.options, undefined, "an enumeration listed without its values is typed");
  });

  it("are at most 20", () => {
    const entry = Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["f" + i, "v"]));
    assert.equal(editorFields(entry).length, 20);
  });
});
