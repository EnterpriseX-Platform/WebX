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
