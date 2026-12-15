// The post-build check (scripts/check-export.mjs) fails a build with a broken
// page: it is the last step of `npm run build`, so a non-zero exit stops it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkExport } from "../scripts/check-export.mjs";

const page = (title: string, body: string) => `<!DOCTYPE html><html lang="th"><head><title>${title}</title></head><body>${body}</body></html>`;

function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "webx-export-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

const good = {
  "acme.html": page("Hub", '<main id="main-content"><a href="/acme/about">About</a> <a href="/acme/data/catalog.json">API</a> <a href="https://example.org">ext</a></main>'),
  "acme/about.html": page("About", '<main><a href="/acme">Home</a> <a href="/acme/search?q=x">Search</a></main>'),
  "acme/search.html": page("Search", "<main></main>"),
  "acme/data/catalog.json": '{"datasets":[]}',
  "acme/search-index.json": "[]", // a tenant that publishes one is built from the static site kit: its links are checked by default
  "en/_/_.html": '<html id="__next_error__"><title>x</title></html>',
  "_next/static/chunks/a.js": 'fetch("https://cms.example.org/api")',
};
const env = { PUBLIC_SITE_URL: "https://hub.example.org", STRAPI_URL: "http://localhost:1337" };

test("a healthy export passes (the \"_\" placeholder route is not a page)", () => {
  const dir = fixture(good);
  try { assert.deepEqual(checkExport(dir, env), []); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("broken pages, links, JSON and leaked CMS addresses are reported", () => {
  const dir = fixture({
    ...good,
    "acme/policy.html": '<html id="__next_error__"><head><title>Error</title></head><body></body></html>',
    "acme/empty.html": page("Empty", "<div>no main</div>"),
    "acme/links.html": page("Links", '<main><a href="/acme/missing">x</a></main>'),
    "acme/data/bad.json": "{nope",
    "_next/static/chunks/b.js": 'fetch("http://localhost:1337/api/consent-logs")',
    "_next/static/chunks/c.js": 'fetch("http://localhost:8081/wp-json/wp/v2/poll/1")',
  });
  try {
    const p = checkExport(dir, env).join("\n");
    assert.match(p, /\/acme\/policy\.html: rendered as a Next\.js error page/);
    assert.match(p, /\/acme\/empty\.html: no <main> landmark/);
    assert.match(p, /\/acme\/links\.html: broken link \/acme\/missing/);
    assert.match(p, /\/acme\/data\/bad\.json: invalid JSON/);
    assert.match(p, /b\.js: contains the build machine's CMS address localhost:1337/);
    assert.match(p, /c\.js: contains the build machine's CMS address localhost:8081/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CHECK_LINKS names the tenants whose links are checked: none, or all", () => {
  const dir = fixture({ ...good, "acme/links.html": page("Links", '<main><a href="/acme/missing">x</a></main>'), "globex/links.html": page("Links", '<main><a href="/globex/missing">x</a></main>') });
  try {
    const by = (links?: string) => checkExport(dir, links === undefined ? env : { ...env, CHECK_LINKS: links }).join("\n");
    assert.match(by(), /acme\/links\.html: broken link/, "by default: the tenants that publish a search-index.json");
    assert.doesNotMatch(by(), /globex\/links\.html/);
    assert.equal(by(""), "", "empty: no tenant");
    assert.match(by("globex"), /globex\/links\.html: broken link/);
    assert.doesNotMatch(by("globex"), /acme\/links\.html/);
    assert.match(by("*"), /globex\/links\.html: broken link/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a build that reads tenants from a local control plane must not ship its address either", () => {
  const dir = fixture({ ...good, "_next/static/chunks/d.js": 'fetch("http://localhost:1400/api/consent-logs")' });
  try {
    assert.match(checkExport(dir, { ...env, WEBX_CONTROL_URL: "http://localhost:1400" }).join("\n"), /d\.js: contains the build machine's CMS address localhost:1400/);
    assert.deepEqual(checkExport(dir, env), [], "without WEBX_CONTROL_URL there is nothing to compare against");
    assert.deepEqual(checkExport(dir, { ...env, WEBX_CONTROL_URL: "https://control.example.org" }), [], "a hosted control plane's address may be in the JS");
    assert.match(checkExport(dir, { ...env, PUBLIC_CONTROL_URL: "http://localhost:1400" }).join("\n"), /d\.js: contains the build machine's CMS address localhost:1400/, "a browser address that is a local one is a mistake on a public site");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the script exits non-zero on a broken page, so `npm run build` fails", () => {
  const dir = fixture({ ...good, "acme/policy.html": '<html id="__next_error__"><title>Error</title></html>' });
  try {
    const r = spawnSync(process.execPath, ["scripts/check-export.mjs", dir], { encoding: "utf8", env: { ...process.env, ...env } });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /policy\.html: rendered as a Next\.js error page/);
    const ok = fixture(good);
    try {
      const r2 = spawnSync(process.execPath, ["scripts/check-export.mjs", ok], { encoding: "utf8", env: { ...process.env, ...env } });
      assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    } finally { rmSync(ok, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
