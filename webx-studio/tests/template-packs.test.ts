// Template packs (lib/templatePack.ts): what a pack adds to the block catalogue, the block dialects, the strings and the
// preview. The packs here are made up. Which ones an edition really carries is that edition's own business (the
// Community edition carries none), and nothing below depends on it.
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import communityPacks from "../components/community/templatePacks";
import { BUILT_IN_TEMPLATE, TEMPLATE_PACKS, builtInText, packOf, previewPathOf, type TemplatePack } from "../lib/templatePack";

// a template with a dialect of its own: two block types, a heading for them, a preview in both languages
const SAMPLE: TemplatePack = {
  id: "sample",
  dialect: true,
  types: [
    { comp: "sample.banner", key: "vb.sample.banner", icon: "doc", cat: "sample", tpl: "sample", fields: [{ k: "heading" }], def: { heading: "" } },
    { comp: "sample.list", key: "vb.sample.list", icon: "grid", cat: "sample", tpl: "sample", fields: [{ k: "heading" }],
      items: { key: "items", fields: [{ k: "title" }], def: { title: "" } }, def: { heading: "", items: [] } },
  ],
  categoryLabel: "vb.cat.sample",
  preview: { th: "/sample/preview", en: "/en/sample/preview" },
  strings: {
    "vb.cat.sample": { en: "Sample blocks", th: "บล็อกตัวอย่าง" },
    "vb.sample.banner": { en: "Banner", th: "แบนเนอร์" },
    "vb.sample.list": { en: "List", th: "รายการ" },
  },
};
// a template that draws standard blocks in its own design: no dialect, some of the blocks, one field more, its own canvas
const SKIN: TemplatePack = {
  id: "sample-skin",
  blocks: ["block.hero", "block.richtext"],
  fields: { "block.hero": ["headingAccent"] },
  preview: { th: "/sample-skin/preview", canvas: true },
};
// What the Community file holds as it is written: taken before the made-up packs go in, because in the Community
// edition TEMPLATE_PACKS is that same list.
const communityAsWritten = [...communityPacks];
TEMPLATE_PACKS.push(SAMPLE, SKIN);
// the built-in template's texts: an edition may give some already, so this adds one to whatever is there
let builtIn = packOf(BUILT_IN_TEMPLATE);
if (!builtIn) TEMPLATE_PACKS.push((builtIn = { id: BUILT_IN_TEMPLATE }));
(builtIn.texts ??= {})["sample.text"] = "from the pack";

// The catalogue and the strings are built when their modules load, so they load here, after the packs above are in place.
let catalog: typeof import("../lib/blockCatalog");
let dialects: typeof import("../lib/blockDialect");
let i18n: typeof import("../lib/i18n");
before(() => {
  catalog = require("../lib/blockCatalog");
  dialects = require("../lib/blockDialect");
  i18n = require("../lib/i18n");
});

describe("the Community edition", () => {
  it("carries no template pack: the built-in template is its only one", () => {
    assert.deepEqual(communityAsWritten, []);
  });
});

describe("a template pack and the block dialects", () => {
  it("gives a template a dialect of its own only when it says so", () => {
    assert.equal(dialects.dialectOf("sample"), "sample");
    assert.equal(dialects.dialectOf("sample-skin"), BUILT_IN_TEMPLATE, "it draws standard blocks");
    assert.equal(dialects.dialectOf(BUILT_IN_TEMPLATE), BUILT_IN_TEMPLATE);
    for (const unknown of ["no-such-template", "", null, undefined]) assert.equal(dialects.dialectOf(unknown), BUILT_IN_TEMPLATE, JSON.stringify(unknown));
    assert.equal(dialects.isTemplateDialect("sample"), true);
    assert.equal(dialects.isTemplateDialect(BUILT_IN_TEMPLATE), false);
  });

  it("takes a page's blocks to the builder and back under the template's name, the shared types bare", () => {
    const stored = [{ type: "banner", heading: "x" }, { type: "table", rows: [] }];
    const inBuilder = dialects.toBuilder(stored, "sample");
    assert.deepEqual(inBuilder, [{ __component: "sample.banner", heading: "x" }, { __component: "table", rows: [] }]);
    assert.deepEqual(dialects.toWire(inBuilder, "sample"), stored);
  });

  it("leaves standard blocks as they are", () => {
    const blocks = [{ __component: "block.hero", heading: "x" }];
    assert.equal(dialects.toBuilder(blocks, BUILT_IN_TEMPLATE), blocks);
    assert.equal(dialects.toWire(blocks, BUILT_IN_TEMPLATE), blocks);
  });
});

describe("a template pack and the block catalogue", () => {
  it("offers a dialect its pack's block types and the shared ones, and nothing of another template", () => {
    const comps = catalog.typesFor("sample").map((t: any) => t.comp);
    for (const c of ["sample.banner", "sample.list", "table", "faq", "notice", "cta-band"]) assert.ok(comps.includes(c), c);
    assert.deepEqual(comps.filter((c: string) => c.includes(".") && !c.startsWith("sample.")), []);
  });

  it("offers the built-in template the standard blocks, and no template's own types", () => {
    const comps = catalog.typesFor(BUILT_IN_TEMPLATE).map((t: any) => t.comp);
    assert.ok(comps.includes("block.hero"));
    assert.deepEqual(comps.filter((c: string) => c.includes(".") && !c.startsWith("block.")), []);
  });

  // A page of the built-in template is stored as the builder holds it (toWire changes nothing: "leaves standard blocks as
  // they are", above), in the page model's `blocks`. So a type that model lacks cannot be saved, and the list must not
  // offer one. The four shared types name no template, as the built-in template's own types do, and are not offered to it: the page
  // model has no place for them.
  it("offers the built-in template nothing the page model cannot store", () => {
    const model = JSON.parse(fs.readFileSync(path.join(__dirname, "../../content-model/api/page/page/schema.json"), "utf8"));
    const stored: string[] = model.attributes.blocks.components;
    assert.ok(stored.includes("block.hero"), "the page model's block list was not read");
    const comps = catalog.typesFor(BUILT_IN_TEMPLATE).map((t: any) => t.comp);
    assert.deepEqual(comps.filter((c: string) => !stored.includes(c)), []);
    for (const shared of catalog.GENERIC_TYPES) assert.equal(comps.includes(shared.comp), false, shared.comp);
  });

  it("finds a pack's block type by name, labelled in both languages", () => {
    assert.equal(catalog.metaOf("sample.banner")?.tpl, "sample");
    assert.equal(i18n.translate("en", "vb.sample.banner"), "Banner");
    assert.equal(i18n.translate("th", "vb.sample.banner"), "แบนเนอร์");
  });

  it("heads its block types with a category of their own, after the shared one", () => {
    const keys = catalog.BLOCK_CATEGORIES.map((c) => c.key);
    assert.deepEqual(catalog.BLOCK_CATEGORIES.find((c) => c.key === "sample"), { key: "sample", labelKey: "vb.cat.sample" });
    assert.ok(keys.indexOf("sample") > keys.indexOf("wp-shared"));
    assert.equal(keys.includes("sample-skin"), false, "a template with no block types of its own has no category");
    assert.equal(i18n.translate("en", "vb.cat.sample"), "Sample blocks");
  });

  it("limits a template that draws only some standard blocks to those", () => {
    assert.deepEqual(catalog.TEMPLATE_BLOCKS["sample-skin"], ["block.hero", "block.richtext"]);
    assert.equal(catalog.TEMPLATE_BLOCKS["sample"], undefined);
    assert.equal(catalog.TEMPLATE_BLOCKS["no-such-template"], undefined);
  });

  it("shows a field only some templates draw to the templates whose pack names it", () => {
    const accent = catalog.metaOf("block.hero")?.fields.find((f) => f.k === "headingAccent");
    assert.equal(accent?.packOnly, true);
    assert.equal(catalog.fieldShown(accent!, "block.hero", "sample-skin", {}), true);
    assert.equal(catalog.fieldShown(accent!, "block.hero", "sample", {}), false);
    assert.equal(catalog.fieldShown(accent!, "block.hero", "no-such-template", {}), false);
    assert.equal(catalog.fieldShown(accent!, "block.richtext", "sample-skin", {}), false, "named for another block");
  });

  it("shows every other field: always, or when the block's own values say so", () => {
    assert.equal(catalog.fieldShown({ k: "heading" }, "block.hero", "no-such-template", {}), true);
    const gated = { k: "columns", when: (b: any) => b.layout === "cards" };
    assert.equal(catalog.fieldShown(gated, "sample.list", "sample", { layout: "cards" }), true);
    assert.equal(catalog.fieldShown(gated, "sample.list", "sample", { layout: "banner" }), false);
  });

  it("names every block type of every pack after its template, so no two templates' types can collide", () => {
    for (const pack of TEMPLATE_PACKS) {
      for (const type of pack.types || []) {
        assert.ok(type.comp.startsWith(pack.id + "."), type.comp);
        assert.equal(type.tpl, pack.id, type.comp);
        assert.equal(type.cat, pack.id, type.comp);
        for (const lang of ["en", "th"] as const) assert.notEqual(i18n.translate(lang, type.key), type.key, `${type.comp} has no ${lang} label`);
      }
      if (pack.types?.length) {
        assert.equal(pack.dialect, true, pack.id + " has block types of its own, so it has a dialect");
        assert.ok(pack.categoryLabel && i18n.DICT[pack.categoryLabel], pack.id + " has a heading for its block types");
      }
    }
  });
});

// A landing's model takes fewer block types than a page's. Strapi does not refuse a block outside a model's list: it stores
// the block and then leaves it out of every read, so after a save that went through the block is on no page. So the
// catalogue names what such a kind takes (PAGE_KIND_BLOCKS), and the builder's palette and the assistant go by it.
describe("a page's kind and the block catalogue", () => {
  const LANDING = "api::landing.landing";
  const PAGE = "api::page.page";
  // what a content type's model takes in `blocks`: "api::landing.landing" is content-model/api/landing/landing
  const modelBlocks = (uid: string): string[] => {
    const [, api, type] = /^api::([a-z0-9-]+)\.([a-z0-9-]+)$/.exec(uid) || [];
    assert.ok(api && type, uid + " is not a content type of the model");
    const model = JSON.parse(fs.readFileSync(path.join(__dirname, "../../content-model/api", api, type, "schema.json"), "utf8"));
    return model.attributes.blocks.components;
  };

  it("lists for each such kind what its model takes, no more and no less", () => {
    assert.ok(catalog.PAGE_KIND_BLOCKS[LANDING], "a landing is such a kind");
    for (const [uid, list] of Object.entries(catalog.PAGE_KIND_BLOCKS)) assert.deepEqual([...list].sort(), [...modelBlocks(uid)].sort(), uid);
  });

  it("offers a landing nothing its model cannot store, and a page the types a landing cannot take", () => {
    const stored = modelBlocks(LANDING);
    const comps = catalog.typesFor(BUILT_IN_TEMPLATE, LANDING).map((t: any) => t.comp);
    assert.ok(comps.includes("block.hero"));
    assert.deepEqual(comps.filter((c: string) => !stored.includes(c)), []);
    for (const pageOnly of ["block.stat-row", "block.faq"]) {
      assert.equal(comps.includes(pageOnly), false, pageOnly);
      assert.ok(catalog.typesFor(BUILT_IN_TEMPLATE, PAGE).some((t: any) => t.comp === pageOnly), pageOnly + " is still offered to a page");
    }
    for (const dialect of [BUILT_IN_TEMPLATE, "sample"]) {
      for (const uid of [PAGE, "wp:page", undefined]) assert.deepEqual(catalog.typesFor(dialect, uid), catalog.typesFor(dialect), `${dialect} on ${uid}`);
    }
  });

  it("takes any block on a kind that has no list of its own", () => {
    assert.equal(catalog.kindTakes(LANDING, "block.stat-row"), false);
    assert.equal(catalog.kindTakes(LANDING, "block.custom"), true, "a workspace's own block types are in the landing's model");
    for (const uid of [PAGE, "wp:page", undefined, "", "constructor", "toString"]) assert.equal(catalog.kindTakes(uid, "block.stat-row"), true, String(uid));
  });

  it("offers a landing a saved page template only when it keeps every block of it", () => {
    const kept = [{ __component: "block.hero" }, { __component: "block.custom", typeKey: "x" }];
    const dropped = [{ __component: "block.hero" }, { __component: "block.stat-row" }];
    assert.equal(catalog.kindTakesAll(LANDING, kept), true);
    assert.equal(catalog.kindTakesAll(LANDING, dropped), false);
    assert.equal(catalog.kindTakesAll(PAGE, dropped), true);
    assert.equal(catalog.kindTakesAll(LANDING, []), true);
    assert.equal(catalog.kindTakesAll(LANDING, undefined), true);
  });
});

describe("a template pack and the preview", () => {
  it("previews a template on its own route, in the page's language where there is one", () => {
    assert.equal(previewPathOf("sample", "en"), "/en/sample/preview");
    assert.equal(previewPathOf("sample", "th"), "/sample/preview");
    assert.equal(previewPathOf("sample"), "/sample/preview");
    assert.equal(previewPathOf("sample-skin", "en"), "/sample-skin/preview", "Thai stands in");
    assert.equal(previewPathOf("no-such-template"), undefined);
  });

  it("says when that route is the editing canvas as well", () => {
    assert.equal(packOf("sample-skin")?.preview?.canvas, true);
    assert.equal(packOf("sample")?.preview?.canvas, undefined);
  });

  it("takes the built-in template's texts from a pack that gives them, else this edition's own", () => {
    assert.equal(builtInText("sample.text", "this edition's own"), "from the pack");
    assert.equal(builtInText("sample.other", "this edition's own"), "this edition's own");
  });
});
