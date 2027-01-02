#!/usr/bin/env node
// Post-build: serve a workspace's pages without React where nothing on them needs it.
//
// Every exported page carries React and Next.js (about 500 KB of JavaScript before compression) so that its client
// components start. On a mid-range phone that start is one task of about 240 ms, and a tap waits for it. Where most of a
// template's pages have only a few client components (a header's controls, a cookie banner, a counter), one small script
// can do what those do. For such a page this step leaves the HTML exactly as React rendered it, takes out React's scripts
// and the page's data for React, and adds that one script. A page with any other client component (a form, search,
// Studio's preview, a block added later) keeps React: the step reads the client components each page names in its data
// for React and compares them with the template's list, so nothing new is ever left without the code it needs.
//
// A template that has such a script says so in static-pages.json in its own folder under templates/:
//   { "script": "/assets/<template>/static-pages.js", "standsInFor": ["components/CookieConsent.tsx", ...] }
// where standsInFor names the client components by their path in public-site.
//
// OFF unless the build names the workspaces: WEBX_STATIC_PAGES=<a comma-separated list of template folders>. Every build
// that names none is unchanged.
import { readdirSync, readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** What a template's static-pages.json says: the script its static pages load and the client components that script stands in for;
 * null when the template has none. */
export function templateTable(t, cwd = process.cwd()) {
  const file = join(cwd, "templates", t, "static-pages.json");
  return /^[a-z0-9_-]+$/.test(t) && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** The client-component module ids a page's data for React names (its `id:I[module,[chunks],"export"]` rows). */
export function clientModules(html) {
  const ids = new Set();
  for (const m of html.matchAll(/<script>self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)<\/script>/g)) {
    let s; try { s = JSON.parse(m[1]); } catch { return null; }
    for (const r of s.matchAll(/^[0-9a-z]+:I\[(\d+),/gm)) ids.add(Number(r[1]));
  }
  return ids;
}

/**
 * The page without React, or null when it must keep React: a client component outside `allowed` (ids of the stood-in
 * components and of Next.js's own), data for React that cannot be read, or content still streamed in by React (a
 * pending Suspense boundary, which only React's script would move into place).
 */
export function staticPage(html, { allowed, scriptTag }) {
  if (!html.includes("self.__next_f")) return null;
  if (html.includes("<!--$?-->") || /<template id="B:/.test(html)) return null;
  const ids = clientModules(html);
  if (!ids || !ids.size) return null;
  for (const id of ids) if (!allowed.has(id)) return null;
  const out = html
    .replace(/<link rel="(?:preload|modulepreload)"[^>]*as="script"[^>]*>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "")
    .replace(/<script src="\/_next\/[^"]*"[^>]*><\/script>/g, "")
    .replace(/<script>\(self\.__next_f=self\.__next_f\|\|\[\]\)\.push\(\[0\]\)<\/script>/g, "")
    .replace(/<script>self\.__next_f\.push\(\[\d+,(?:"(?:[^"\\]|\\.)*")\]\)<\/script>/g, "");
  if (out.includes("/_next/static/chunks/") && /<script[^>]+\/_next\//.test(out)) return null;
  if (out.includes("self.__next_f")) return null;
  return out.replace("</body>", scriptTag + "</body>");
}

/** Module ids by file, from the build's client-reference manifests (the same ids in every route's manifest). */
export function moduleIds(dirs) {
  const byFile = new Map();
  for (const dir of dirs) {
    const app = join(dir, "server", "app");
    if (!existsSync(app)) continue;
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith("_client-reference-manifest.js")) {
          const g = { self: {} }; g.self = g;
          try { new Function("self", "globalThis", readFileSync(p, "utf8"))(g, g); } catch { continue; }
          for (const m of Object.values(g.__RSC_MANIFEST || {}))
            for (const [file, v] of Object.entries(m.clientModules || {})) byFile.set(file.split(sep).join("/"), Number(v.id));
        }
      }
    };
    walk(app);
    if (byFile.size) break; // the newest build's manifests only (see main)
  }
  return byFile;
}

function htmlFiles(dir, list = []) {
  if (!existsSync(dir)) return list;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) htmlFiles(p, list);
    else if (name.endsWith(".html")) list.push(p);
  }
  return list;
}

async function main() {
  const tenants = String(process.env.WEBX_STATIC_PAGES || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!tenants.length) { console.log("[static-pages] off (WEBX_STATIC_PAGES names no workspace)"); return; }
  const cwd = process.cwd(), OUT = join(cwd, process.env.NEXT_DIST_DIR || "out");
  // the manifests are in .next (an export is made there whatever NEXT_DIST_DIR says) or in NEXT_DIST_DIR: the newer
  const dirs = [join(cwd, ".next"), OUT].filter((d) => existsSync(join(d, "server", "app")))
    .sort((a, b) => statSync(join(b, "server", "app")).mtimeMs - statSync(join(a, "server", "app")).mtimeMs);
  const byFile = moduleIds(dirs);
  const next = new Set([...byFile].filter(([f]) => f.includes("/node_modules/next/")).map(([, id]) => id));
  const { publicCmsUrl, publicControlUrl, publicPageViews } = await import("../lib/publicCmsRule.mjs");
  const control = String(publicControlUrl(process.env) || "").replace(/\/$/, ""), cms = String(publicCmsUrl(process.env) || "").replace(/\/$/, "");
  const views = publicPageViews(process.env) === "on" ? control : "";
  const root = String(process.env.WEBX_DEFAULT_TENANT || "").trim().toLowerCase();
  const attr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  for (const t of tenants) {
    const table = templateTable(t, cwd);
    if (!table) { console.log(`[static-pages] ${t}: no static script for this template, left as built`); continue; }
    const ids = table.standsInFor.map((f) => [...byFile].find(([p]) => p.endsWith("/public-site/" + f) || p.endsWith("/" + f))?.[1]);
    if (ids.some((x) => x === undefined) || !next.size) { console.log(`[static-pages] ${t}: the build's manifests do not name every stood-in component, left as built`); continue; }
    const allowed = new Set([...next, ...ids]);
    const file = join(cwd, "public", ...table.script.split("/").filter(Boolean));
    const v = createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 12);
    const scriptTag = `<script src="${table.script}?v=${v}" defer="" data-runtime="${attr(control || cms)}" data-views="${attr(views)}" data-root="${attr(root)}"></script>`;
    const files = [join(OUT, t + ".html"), ...htmlFiles(join(OUT, t)), join(OUT, "en", t + ".html"), ...htmlFiles(join(OUT, "en", t))].filter((f) => existsSync(f));
    let made = 0, kept = 0;
    for (const f of files) {
      const html = readFileSync(f, "utf8"), out = staticPage(html, { allowed, scriptTag });
      if (out) { writeFileSync(f, out); made++; } else kept++;
    }
    console.log(`[static-pages] ${t}: ${made} page(s) without React, ${kept} kept React`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch((e) => { console.error(e); process.exit(1); });
