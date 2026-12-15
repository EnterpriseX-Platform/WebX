#!/usr/bin/env node
// Serves a folder of static files on a port, for the smoke test of the public site (README.md): the folder is public-site's
// `out`, which `next build` writes. A path without an extension is the .html file of that name or the folder's index.html, as
// a web host that serves a Next.js static export does.
//
//   node e2e/smoke/serve-out.mjs public-site/out 8095
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".map": "application/json",
};

/** The file a request path stands for inside `root`, or null. */
export function fileFor(root, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath.split("?")[0].split("#")[0]); } catch { return null; }
  const abs = path.resolve(root, "." + path.posix.normalize("/" + rel));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  for (const candidate of [abs, abs + ".html", path.join(abs, "index.html")]) {
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* the next one */ }
  }
  return null;
}

export function serve(root, port, host = "127.0.0.1") {
  const base = path.resolve(root);
  const server = http.createServer((req, res) => {
    const file = req.method === "GET" || req.method === "HEAD" ? fileFor(base, req.url ?? "/") : null;
    if (!file) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("not found"); return; }
    res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
    if (req.method === "HEAD") res.end(); else fs.createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

// Run as a command, not imported (the tests import it): the same file as the one this module is, with links and the letter case of a Windows path put aside.
const real = (p) => { let r; try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); } return process.platform === "win32" ? r.toLowerCase() : r; };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const [root, port = "8095"] = process.argv.slice(2);
  if (!root || !fs.existsSync(root)) { console.error("usage: node serve-out.mjs <folder> [port]"); process.exit(2); }
  await serve(root, Number(port));
  console.log(`serving ${path.resolve(root)} at http://127.0.0.1:${port}/`);
}
