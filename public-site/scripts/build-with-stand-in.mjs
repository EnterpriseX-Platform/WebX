#!/usr/bin/env node
// Builds the public site against a stand-in for the CMS, twice: as a fresh install sees it (the CMS lists no workspace yet),
// and with one made-up workspace, acme, that has no content. `npm run build` reads everything it renders from a CMS
// (STRAPI_URL), and a build that cannot reach one fails on purpose (lib/cms.ts), so this is how the build is checked
// where there is no CMS: the public repository's workflow runs it, and so does community/prove.mjs.
//
// The stand-in answers the calls that decide which pages exist (the list of workspaces, and one workspace's identity)
// and, for every content type, an empty list. It is not a CMS and holds no content.
//
//   node scripts/build-with-stand-in.mjs
//
// Exit code 0 when both builds passed. A build includes scripts/check-export.mjs, its last step, so a page without a
// <main> or a <title>, a broken link, or a CMS address in the output fails it.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The one made-up workspace of the second build. */
export const WORKSPACE = {
  key: "acme",
  name: "Acme Co.",
  brand: { orgName: { th: "บริษัท แอคมี จำกัด", en: "Acme Co." }, primaryColor: "#0f766e" },
  contact: { email: "hello@acme.example.org" },
};

/**
 * What the stand-in says to a GET: { status, body }. `withWorkspace` false is the CMS of a fresh install.
 * A workspace key the CMS has not got is a 404 NotFoundError, as the CMS answers it (lib/cms.ts getTenant).
 */
export function answer(withWorkspace, url) {
  const u = new URL(url, "http://stand-in.test");
  if (u.pathname === "/api/tenants/keys") return { status: 200, body: { data: withWorkspace ? [{ key: WORKSPACE.key }] : [] } };
  if (u.pathname === "/api/tenants/resolve") {
    if (withWorkspace && u.searchParams.get("tenant") === WORKSPACE.key) return { status: 200, body: { data: WORKSPACE } };
    return { status: 404, body: { error: { status: 404, name: "NotFoundError", message: "Not Found" } } };
  }
  return { status: 200, body: { data: [], meta: { pagination: { page: 1, pageSize: 25, pageCount: 0, total: 0 } } } };
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "out");

// What a person's own settings would change in the build: the check starts from none of them.
const SETTINGS = /^(PUBLIC_|WEBX_|STRAPI_|NEXT_|WORDPRESS_|CHECK_)/i;

/** The two builds, and what each must leave in `out/`. */
export const BUILDS = [
  { name: "no workspace (a fresh install)", withWorkspace: false, has: ["index.html", "en.html"], hasNot: ["acme.html"] },
  { name: "one workspace (acme)", withWorkspace: true, has: ["index.html", "en.html", "acme.html", "en/acme.html"], hasNot: [] },
];

function build(withWorkspace) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const a = answer(withWorkspace, req.url || "/");
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
    server.listen(0, "127.0.0.1", () => {
      const env = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !SETTINGS.test(k) && !/^NODE_ENV$/i.test(k)) env[k] = v;
      Object.assign(env, { STRAPI_URL: `http://127.0.0.1:${server.address().port}`, NEXT_TELEMETRY_DISABLED: "1" });
      fs.rmSync(OUT, { recursive: true, force: true });
      // Through the shell: npm is a script on Windows.
      const child = spawn("npm run build", { cwd: ROOT, env, shell: true, stdio: "inherit", windowsHide: true });
      child.on("error", () => { server.close(); resolve(-1); });
      child.on("close", (code) => { server.close(); resolve(code ?? -1); });
    });
  });
}

async function main() {
  const failed = [];
  for (const b of BUILDS) {
    console.log(`\n== build with ${b.name} ==\n`);
    const code = await build(b.withWorkspace);
    const missing = b.has.filter((f) => !fs.existsSync(path.join(OUT, ...f.split("/"))));
    const extra = b.hasNot.filter((f) => fs.existsSync(path.join(OUT, ...f.split("/"))));
    if (code !== 0) failed.push(`${b.name}: npm run build exited ${code}`);
    else if (missing.length || extra.length) failed.push(`${b.name}: ${missing.length ? `out/ lacks ${missing.join(", ")}` : ""}${missing.length && extra.length ? "; " : ""}${extra.length ? `out/ has ${extra.join(", ")}` : ""}`);
    else console.log(`\nbuild with ${b.name}: passed`);
  }
  console.log("");
  if (failed.length) {
    for (const f of failed) console.log(`FAILED  ${f}`);
    return 1;
  }
  console.log(`build-with-stand-in: ${BUILDS.length} builds passed`);
  return 0;
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
// No top-level await: the tests import this file for the stand-in.
if (process.argv[1] && real(process.argv[1]).toLowerCase() === real(fileURLToPath(import.meta.url)).toLowerCase()) main().then((code) => { process.exitCode = code; });
