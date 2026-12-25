// A workspace's custom blocks and custom icons on a page, against a stub CMS that answers as Strapi's public API does: a filter on
// the `tenant` relation is refused (400, "Invalid key tenant"), and ?tenant names the workspace whose entries a list holds. The
// renderer turns any failed read into an empty library, so a refused request would look like "this workspace has none" and no
// custom block or icon would show on a page. Own file: BlockRenderer reads STRAPI_URL when first imported, and each test file
// runs in its own process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { renderToStaticMarkup } from "react-dom/server";

test("custom blocks and icons are asked for with ?tenant, and drawn", async () => {
  const seen: string[] = [];
  let refused = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://x");
    seen.push(req.url || "");
    const json = (status: number, body: unknown) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    if ([...url.searchParams.keys()].some((k) => k.startsWith("filters") && k.includes("[tenant]"))) {
      refused++;
      return json(400, { data: null, error: { status: 400, name: "ValidationError", message: "Invalid key tenant", details: {} } });
    }
    const mine = url.searchParams.get("tenant") === "acme";
    if (url.pathname === "/api/block-types") {
      return json(200, { data: mine ? [{ id: 1, documentId: "b1", key: "promo", name: "Promo", fieldsSchema: [{ key: "title", type: "text" }, { key: "body", type: "richtext" }], template: "<h3>{{title}}</h3>{{body}}" }] : [] });
    }
    if (url.pathname === "/api/icons") {
      return json(200, { data: mine ? [{ id: 1, documentId: "i1", key: "mine", name: "Mine", image: { url: "/uploads/mine.png" } }] : [] });
    }
    return json(200, { data: [] });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.STRAPI_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  delete process.env.WEBX_CONTROL_URL;
  delete process.env.WEBX_ENGINE_URLS;
  try {
    const { default: BlockRenderer } = await import("@/components/blocks/BlockRenderer");
    const blocks = [
      { __component: "block.custom", typeKey: "promo", props: { title: "Hello <b>there</b>", body: "<p>ok</p><script>alert(1)</script>" } },
      { __component: "block.feature-grid", heading: "Grid", items: [{ icon: "mine", title: "Mine" }] },
    ];
    const html = renderToStaticMarkup(await BlockRenderer({ blocks, tenant: "acme" }));
    assert.equal(refused, 0, "no read names the tenant relation in a filter");
    assert.ok(seen.some((u) => u.startsWith("/api/block-types?tenant=acme")), "the block types are asked for with ?tenant");
    assert.ok(seen.some((u) => u.startsWith("/api/icons?tenant=acme")), "the icons are asked for with ?tenant");
    assert.match(html, /<h3>Hello &lt;b&gt;there&lt;\/b&gt;<\/h3><p>ok<\/p>/, "the custom block is drawn from its type: text escaped, rich text kept and cleaned");
    assert.ok(!html.includes("<script"), "a script in a custom block's rich text is not drawn");
    assert.match(html, /<img src="[^"]*\/uploads\/mine\.png"/, "the custom icon is drawn from its picture");

    // another workspace has neither: its blocks draw nothing and its icon id falls back to the sprite
    const other = renderToStaticMarkup(await BlockRenderer({ blocks, tenant: "other" }));
    assert.ok(!other.includes("<h3>Hello") && !other.includes("mine.png"), "another workspace's page does not get this one's block or icon");
    assert.equal(refused, 0);
  } finally {
    server.close();
  }
});
