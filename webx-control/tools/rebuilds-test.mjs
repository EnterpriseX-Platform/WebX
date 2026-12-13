#!/usr/bin/env node
// C6: the public sites' rebuild trigger (src/rebuilds.rs) on the real binary, with a fake build hook. A burst of requests makes one
// call once things are quiet, carrying every workspace asked for and the hook's secret; a request while it runs makes one more
// call after it; only the service credential asks; without a hook requests are only counted.
//
//   node tools/rebuilds-test.mjs [--port 1415]
//
// Needs the release build.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1415");
const BASE = `http://localhost:${PORT}`;
const SERVICE = "rebuild-service-token", ADMIN = "rebuild-admin-token", SECRET = "rebuild-hook-secret";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the build hook: records each call, and takes a while to answer when asked to
const calls = [];
let slow = 0;
const hook = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    calls.push({ secret: req.headers["x-webx-rebuild-secret"], body: JSON.parse(raw || "{}") });
    if (slow) await sleep(slow);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
await new Promise((ok) => hook.listen(0, "127.0.0.1", ok));
const HOOK = `http://127.0.0.1:${hook.address().port}/hook`;

const dir = mkdtempSync(join(tmpdir(), "webx-rebuilds-"));
let server, stopped;
async function up(env) {
  server = spawn(exe, ["--port", PORT, "--db", join(dir, `control-${Date.now()}.db`)], { env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  stopped = new Promise((ok) => server.on("exit", ok));
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    if (n > 300) throw new Error("webx-control did not start");
    await sleep(100);
  }
}
const down = async () => { server.kill("SIGTERM"); await stopped; };
const ask = (body, token = SERVICE) => fetch(`${BASE}/internal/rebuilds`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const status = async () => (await (await fetch(`${BASE}/internal/rebuilds`, { headers: { authorization: `Bearer ${SERVICE}` } })).json()).data;
async function until(cond, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await sleep(100); }
  return false;
}

try {
  await up({ WEBX_REBUILD_HOOK: HOOK, WEBX_REBUILD_HOOK_SECRET: SECRET, WEBX_REBUILD_DEBOUNCE_SECS: "1" });
  check("only the service credential asks for a rebuild", (await ask({}, ADMIN)).status === 401 && (await ask({}, "nope")).status === 401);
  check("a workspace key that is not one is refused", (await ask({ tenantKey: "Not A Key" })).status === 400);
  for (const t of ["acme", "initech", "acme"]) check(`a request for ${t} is taken (202)`, (await ask({ tenantKey: t })).status === 202);
  check("nothing is called before things are quiet", calls.length === 0);
  check("then one call, with every workspace asked for and the hook's secret", await until(() => calls.length === 1) && calls[0].secret === SECRET && JSON.stringify(calls[0].body.tenants) === JSON.stringify(["acme", "initech"]), JSON.stringify(calls));
  await sleep(1500);
  check("and only one", calls.length === 1);
  const s = await status();
  check("the status says so", s.hook === true && s.calls === 1 && s.waiting === 0 && s.lastResult === "HTTP 200", JSON.stringify(s));

  // a request while the hook runs makes one more call after it
  slow = 2500;
  await ask({ tenantKey: "hooli" });
  check("a slow build starts", await until(() => calls.length === 2));
  await ask({});
  await sleep(500);
  check("one asked for while it runs waits for it", calls.length === 2 && (await status()).running === true);
  slow = 0;
  check("and is called after it, for every site", await until(() => calls.length === 3) && JSON.stringify(calls[2].body.tenants) === '["*"]', JSON.stringify(calls));
  await down();

  // without a hook, requests are only counted
  await up({ WEBX_REBUILD_HOOK: "" });
  await ask({ tenantKey: "acme" });
  await sleep(1500);
  const quiet = await status();
  check("without a hook nothing is called, and the request is counted", calls.length === 3 && quiet.hook === false && quiet.waiting === 1, JSON.stringify(quiet));
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (server) { try { await down(); } catch {} }
  hook.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control rebuild trigger: all checks passed");
process.exitCode = failures ? 1 : 0;
