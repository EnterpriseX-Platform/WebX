// The workspace whose pages are at "/" (lib/edition.ts, getRootTenantKey in lib/cms.ts): the one WEBX_DEFAULT_TENANT names,
// else the edition's own, else the first one the CMS lists. Own file: lib/cms.ts reads its addresses when first imported,
// and each test file runs in its own process. What the edition's own is differs by edition, so those checks ask the edition.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

test("the root workspace: the environment names it, else the edition, else the first one listed", async () => {
  let tenants: { key: string; publicTemplate?: string }[] = [{ key: "acme" }, { key: "globex" }];
  let asked = 0;
  const server = createServer((_req, res) => {
    asked++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: tenants }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.STRAPI_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  delete process.env.WEBX_CONTROL_URL;
  try {
    const { getRootTenantKey } = await import("@/lib/cms");
    const { edition, rootTenantKey } = await import("@/lib/edition");
    const { homeHref, pageHref } = await import("@/lib/i18n");

    process.env.WEBX_DEFAULT_TENANT = " Globex ";
    assert.equal(rootTenantKey(), "globex", "trimmed and lower-cased, as the CMS reads it");
    assert.equal(await getRootTenantKey(), "globex");
    assert.equal(asked, 0, "a named workspace needs no request");
    assert.equal(homeHref("globex", "th"), "/");
    assert.equal(homeHref("globex", "en"), "/en");
    assert.equal(homeHref("acme", "th"), "/acme");
    assert.equal(homeHref("acme", "en"), "/en/acme");
    assert.equal(pageHref("globex", "en", "about"), "/en/about");
    assert.equal(pageHref("acme", "th", "about"), "/acme/about");

    delete process.env.WEBX_DEFAULT_TENANT;
    assert.equal(rootTenantKey(), edition.rootTenant);
    assert.equal(await getRootTenantKey(), edition.rootTenant || "acme", "the edition's own, else the first one the CMS lists");

    tenants = [];
    assert.equal(await getRootTenantKey(), edition.rootTenant || edition.fallbackTenants[0]?.key || null, "a CMS with no workspace yet: the edition's stand-ins, if it has any");
  } finally {
    delete process.env.WEBX_DEFAULT_TENANT;
    server.close();
  }
});
