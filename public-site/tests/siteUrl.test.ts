// lib/seo.ts: each workspace may have a site address of its own (PUBLIC_SITE_URL_<KEY>); the shared PUBLIC_SITE_URL is the fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SITE_URL, siteUrlFor, siteUrlVar } from "@/lib/seo";

test("a workspace's own site address is read from PUBLIC_SITE_URL_<KEY>, and any other workspace gets the shared one", () => {
  assert.equal(siteUrlVar("acme"), "PUBLIC_SITE_URL_ACME");
  assert.equal(siteUrlVar("hooli-inc.2"), "PUBLIC_SITE_URL_HOOLI_INC_2", "any character that is not a letter or a digit becomes an underscore");
  process.env.PUBLIC_SITE_URL_ACME = "https://www.acme.example.org/";
  try {
    assert.equal(siteUrlFor("acme"), "https://www.acme.example.org", "no trailing slash");
    assert.equal(siteUrlFor("globex"), SITE_URL);
  } finally {
    delete process.env.PUBLIC_SITE_URL_ACME;
  }
  assert.equal(siteUrlFor("acme"), SITE_URL, "without its own address, the shared one");
});
