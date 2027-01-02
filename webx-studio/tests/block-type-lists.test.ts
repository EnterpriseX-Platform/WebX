// The block type editor, the page builder and the icon manager: where their lists of block types and icons come from, and what a save
// of one does. They read through the governed route, which keeps the rows to the session's workspace on either engine, and not
// Strapi's admin API through /api/strapi with a filter of their own (this workspace OR none): Strapi 5.68 cuts such a filter down for a
// workspace member until it matches nothing, Strapi's admin second-factor gate (on by default) refuses it, and a Rust workspace has no
// Strapi to answer it. The Rust engine keeps a draft of every type, where these two have no draft stage (content-model:
// draftAndPublish false), so a save it keeps as a draft is published straight after (lib/cms/live-on-save.ts).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { publishIfKeptAsDraft } from "../lib/cms/live-on-save";

const ROOT = path.resolve(__dirname, "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\r\n/g, "\n");

describe("the lists of block types and icons", () => {
  const SCREENS = ["components/BlockTypeEditor.tsx", "components/IconManager.tsx", "components/VisualBuilder.tsx"];

  it("are read through the governed route, with no filter of the screen's own", () => {
    for (const file of SCREENS) {
      const src = read(file);
      assert.doesNotMatch(src, /\/api\/strapi\/content-manager/, file + " reads Strapi's admin API through the proxy");
      assert.doesNotMatch(src, /filters\[\$or\]/, file + " sends a filter of its own");
    }
    assert.match(read("components/BlockTypeEditor.tsx"), /cms\.entries\.list<any>\(BT_UID, \{/);
    assert.match(read("components/IconManager.tsx"), /cms\.entries\.list<any>\(ICON_UID, \{/);
    const builder = read("components/VisualBuilder.tsx");
    assert.match(builder, /cms\.entries\.list<any>\("api::block-type\.block-type", \{/);
    assert.match(builder, /cms\.entries\.list<any>\("api::icon\.icon", \{/);
  });

  it("are not passed on by the engine proxy any more", () => {
    const proxy = read("app/api/strapi/[...path]/route.ts");
    const allowed = proxy.slice(proxy.indexOf("const ALLOWED_EXACT"), proxy.indexOf("};", proxy.indexOf("const ALLOWED_EXACT")));
    assert.ok(allowed.length > 0, "found the proxy's list of routes");
    assert.doesNotMatch(allowed, /content-manager/);
  });

  it("are live after every save in the two editors, the marketplace's install included", () => {
    const editor = read("components/BlockTypeEditor.tsx");
    assert.equal((editor.match(/publishIfKeptAsDraft\(BT_UID, /g) || []).length, 2, "the editor's Save and the marketplace's Install");
    assert.equal((read("components/IconManager.tsx").match(/publishIfKeptAsDraft\(ICON_UID, /g) || []).length, 1, "the icon manager's Save");
  });
});

describe("the block type editor's Share to all tenants and Marketplace", () => {
  // Share puts a copy into the shared library (lib/cms/governance.ts, blockLibrary; tests/block-library.test.ts asks the server's side). A
  // type is never taken out of its own workspace to share it: a type of no workspace is hidden from every workspace's people, and its own
  // workspace's site would lose it.
  it("share into the library and take an entry out of it through Studio's library route, and never take a type out of its workspace", () => {
    const editor = read("components/BlockTypeEditor.tsx");
    assert.doesNotMatch(editor, /tenant:\s*null/, "a type is taken out of its workspace");
    assert.match(editor, /fetch\("\/api\/cms\/block-library", \{ method: "POST"/);
    assert.match(editor, /fetch\("\/api\/cms\/block-library\/" \+ encodeURIComponent\(e\.id\), \{ method: "DELETE" \}\)/);
    const share = read("app/api/cms/block-library/route.ts"), withdraw = read("app/api/cms/block-library/[id]/route.ts");
    assert.match(share, /export async function GET\(\)[\s\S]*blockLibrary\.state\(\)/);
    assert.match(share, /export async function POST\(req: NextRequest\)[\s\S]*blockLibrary\.share\(body\.id\)/);
    assert.match(withdraw, /export async function DELETE\([\s\S]*blockLibrary\.withdraw\(id\)/);
  });

  it("are offered where the server says there is a library, and Share to a workspace's administrators alone", () => {
    const editor = read("components/BlockTypeEditor.tsx");
    assert.match(editor, /\{library\?\.available && \(\s*<div className="seg"/, "the Mine/Marketplace tabs");
    assert.match(editor, /\{cur\.docId && library\?\.available && library\.mayShare && \(/, "the Share button");
    assert.match(editor, /library\.mayInstall && !own && <button className="bt-install"/, "Install");
  });
});

describe("the block type editor's and the icon manager's save and delete", () => {
  // an Author reads every block type and icon of the workspace and changes only the ones they made: the engine refuses the rest (403),
  // and the editor and the icon manager say why rather than a bare status
  it("say that the person's role does not let them change the open type, when the engine refuses the save or the delete", () => {
    const editor = read("components/BlockTypeEditor.tsx");
    const save = editor.slice(editor.indexOf("async function save()"), editor.indexOf("const placeholders"));
    const remove = editor.slice(editor.indexOf("async function removeType()"), editor.indexOf("async function removeType()") + 600);
    for (const [what, body] of [["save", save], ["delete", remove]] as const) assert.match(body, /e\.status === 403 \? t\("bt\.notyours"\)/, what);
    assert.match(read("lib/i18n.ts"), /"bt\.notyours": \{ en: "[^"]+", th: "[^"]+" \}/);
  });
  it("say that the person's role does not let them change the icon, when the engine refuses the save or the delete", () => {
    const manager = read("components/IconManager.tsx");
    const save = manager.slice(manager.indexOf("async function save()"), manager.indexOf("async function remove("));
    const remove = manager.slice(manager.indexOf("async function remove("), manager.indexOf("  return (", manager.indexOf("async function remove(")));
    for (const [what, body] of [["save", save], ["delete", remove]] as const) assert.match(body, /e\.status === 403 \? t\("ic\.notyours"\)/, what);
    assert.doesNotMatch(remove, /catch \{\s*\}/, "a refused delete is not passed over in silence");
    assert.match(read("lib/i18n.ts"), /"ic\.notyours": \{ en: "[^"]+", th: "[^"]+" \}/);
  });
});

describe("the block type editor and the icon manager, for an entry the person may not change", () => {
  // the governed list says which of the listed entries the person may not change or delete (lib/cms/governance.ts, entryAccess;
  // tests/entry-access.test.ts): the two screens show those entries to use, with the form closed to input and the reason given, and
  // offer no Save or Delete of them
  const SCREENS = [["components/BlockTypeEditor.tsx", "BT_UID", "bt\\.readonly"], ["components/IconManager.tsx", "ICON_UID", "ic\\.readonly"]] as const;

  it("ask the list for it, and keep what it says", () => {
    for (const [file, uid] of SCREENS) {
      const src = read(file);
      assert.match(src, new RegExp(`cms\\.entries\\.list<any>\\(${uid}, \\{ pageSize: 100, sort: "updatedAt:DESC", access: true \\}\\)`), file);
      assert.match(src, /listed\.cannot \?\? \{ update: \[\], delete: \[\] \}/, file);
    }
  });

  it("close the open entry's form to input, say why, and offer no Save or Delete the person may not make", () => {
    for (const [file, , note] of SCREENS) {
      const src = read(file);
      assert.match(src, /const readOnly = Boolean\(cur\?\.docId && cannot\.update\.includes\(cur\.docId\)\);/, file);
      const opened = src.match(/<fieldset disabled=\{readOnly\} style=\{lockStyle\}>/g) ?? [];
      assert.ok(opened.length >= 1, file);
      assert.equal((src.match(/<\/fieldset>/g) ?? []).length, opened.length, file + ": each is closed");
      assert.match(src, new RegExp(`\\{readOnly && <div className="muted" role="note"[^\\n]*\\{t\\("${note}"\\)\\}`), file);
      assert.match(src, /\{!readOnly && <button className="btn btn--p" onClick=\{save\}/, file + ": Save");
      assert.equal((src.match(/onClick=\{save\}/g) ?? []).length, 1, file + ": no other Save");
      assert.match(src, /\{cur\.docId && !cannot\.delete\.includes\(cur\.docId\) && <button/, file + ": Delete");
      assert.match(read("lib/i18n.ts"), new RegExp(`"${note}": \\{ en: "[^"]+", th: "[^"]+" \\}`));
    }
  });

  it("close the whole of a block type: its name and icon, its layout, which is not dragged either, and its fields and template", () => {
    const editor = read("components/BlockTypeEditor.tsx");
    const form = editor.slice(editor.indexOf('<div className="bt-form">'), editor.indexOf('{cur && mode === "visual" && ('));
    const closed = form.split(/<fieldset disabled=\{readOnly\} style=\{lockStyle\}>/).slice(1).map((part) => part.slice(0, part.indexOf("</fieldset>"))).join("\n");
    for (const control of ['placeholder="Pricing, Testimonial…"', 'className="bt-icons"', "{PREFABS.map(", "onClick={addField}", "onChange={(e) => setF({ template: e.target.value })}"]) {
      assert.ok(closed.includes(control), control);
    }
    assert.match(form, /\{mode === "visual" \? \(\s*<div className="fld" style=\{readOnly \? \{ pointerEvents: "none" \} : undefined\}>/);
  });

  it("offer no other picture for an icon the person may not change", () => {
    assert.match(read("components/IconManager.tsx"), /\{!readOnly && \(\s*<label className="btn btn--g" style=\{\{ cursor: "pointer" \}\}>\s*<Icon name="img" \/>/);
  });
});

describe("publishIfKeptAsDraft", () => {
  let calls: { url: string; method: string }[] = [];
  let status = 200;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    calls = [];
    status = 200;
    globalThis.fetch = (async (url: unknown, init?: { method?: string }) => {
      calls.push({ url: String(url), method: init?.method || "GET" });
      return new Response(status === 200 ? "{}" : JSON.stringify({ error: "Your role does not permit publishing this content" }), { status });
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  it("asks nothing for an entry the engine keeps no draft of: Strapi sends no status for such a type", async () => {
    assert.equal(await publishIfKeptAsDraft("api::block-type.block-type", { documentId: "d1", key: "team-card", publishedAt: "2026-12-28T05:00:00.000Z" }), true);
    assert.equal(await publishIfKeptAsDraft("api::icon.icon", { documentId: "d2", status: "published" }), true);
    assert.equal(await publishIfKeptAsDraft("api::icon.icon", null), true);
    assert.deepEqual(calls, []);
  });

  it("publishes a draft, or a draft changed since it was published, through the governed publish route", async () => {
    assert.equal(await publishIfKeptAsDraft("api::block-type.block-type", { documentId: "d1", status: "draft" }), true);
    assert.equal(await publishIfKeptAsDraft("api::icon.icon", { id: 7, status: "modified" }), true);
    assert.deepEqual(calls, [
      { url: "/api/cms/entries/api%3A%3Ablock-type.block-type/d1/publish", method: "POST" },
      { url: "/api/cms/entries/api%3A%3Aicon.icon/7/publish", method: "POST" },
    ]);
  });

  it("says the entry stays a draft when the publish is refused, or when the save named no entry", async () => {
    status = 403;
    assert.equal(await publishIfKeptAsDraft("api::block-type.block-type", { documentId: "d1", status: "draft" }), false);
    status = 200;
    assert.equal(await publishIfKeptAsDraft("api::block-type.block-type", { status: "draft" }), false);
    assert.equal(calls.length, 1, "nothing was asked for the draft with no id");
  });
});
