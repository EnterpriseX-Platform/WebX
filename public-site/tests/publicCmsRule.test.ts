// lib/publicCmsRule.mjs: which CMS addresses a public build may hand to the visitor's browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { publicCmsUrl, publicControlUrl, publicPageViews, publicWordpressUrl } from "@/lib/publicCmsRule.mjs";

test("public CMS rule: local CMS on a public site is switched off", () => {
  assert.equal(publicCmsUrl({}), "http://localhost:1337", "local dev keeps working");
  assert.equal(publicCmsUrl({ PUBLIC_SITE_URL: "https://hub.example.org" }), "", "no localhost in a public build");
  assert.equal(publicCmsUrl({ STRAPI_URL: "https://cms.example.org/", PUBLIC_SITE_URL: "https://hub.example.org" }), "https://cms.example.org");
  assert.equal(publicCmsUrl({ PUBLIC_CMS_URL: "https://api.example.org", PUBLIC_SITE_URL: "https://hub.example.org" }), "https://api.example.org");
  assert.equal(publicCmsUrl({ PUBLIC_CMS_URL: "off" }), "");
  // WordPress tenants: same rule
  assert.equal(publicWordpressUrl({}), "http://localhost:8081/wp-json", "local dev keeps working");
  assert.equal(publicWordpressUrl({ PUBLIC_SITE_URL: "https://acme.example.org" }), "", "no localhost:8081 in a public build");
  assert.equal(publicWordpressUrl({ WORDPRESS_URL: "https://wp.example.org/wp-json/", PUBLIC_SITE_URL: "https://acme.example.org" }), "https://wp.example.org/wp-json");
  assert.equal(publicWordpressUrl({ NEXT_PUBLIC_WORDPRESS_URL: "https://wp.example.org/wp-json", PUBLIC_SITE_URL: "https://acme.example.org" }), "https://wp.example.org/wp-json", "older variable still honoured");
  assert.equal(publicWordpressUrl({ PUBLIC_WORDPRESS_URL: "off", NEXT_PUBLIC_WORDPRESS_URL: "https://wp.example.org/wp-json" }), "");
});

test("page views rule: off by default, and only exactly PUBLIC_PAGE_VIEWS=on switches the counter on", () => {
  assert.equal(publicPageViews({}), "", "nothing counts on a site whose build says nothing");
  assert.equal(publicPageViews({ PUBLIC_CONTROL_URL: "https://control.example.org" }), "", "a control plane named is not a request to count");
  assert.equal(publicPageViews({ PUBLIC_PAGE_VIEWS: "on" }), "on");
  for (const other of ["", "off", "ON", "On", "true", "TRUE", "1", "yes", "enabled", " on", "on ", "on\n", "0", "false"]) {
    assert.equal(publicPageViews({ PUBLIC_PAGE_VIEWS: other }), "", JSON.stringify(other) + " is not on");
  }
  assert.equal(publicPageViews({ NEXT_PUBLIC_PAGE_VIEWS: "on", WEBX_PAGE_VIEWS: "on", PAGE_VIEWS: "on" }), "", "no other name counts");
});

test("public control plane rule: no default, off by itself, explicit address used as is", () => {
  assert.equal(publicControlUrl({}), "", "the control plane is optional: the browser's calls go to the CMS");
  assert.equal(publicControlUrl({ WEBX_CONTROL_URL: "http://localhost:1400" }), "", "the address the BUILD reads is not the browser's");
  assert.equal(publicControlUrl({ PUBLIC_CONTROL_URL: "https://control.example.org/" }), "https://control.example.org");
  assert.equal(publicControlUrl({ PUBLIC_CONTROL_URL: "off" }), "");
  assert.equal(publicControlUrl({ PUBLIC_CONTROL_URL: "" }), "");
});
