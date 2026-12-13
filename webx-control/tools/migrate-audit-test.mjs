#!/usr/bin/env node
// C3: tools/migrate-audit.mjs against the real webx-control binary and a fake Strapi (a small HTTP server that answers the few
// calls the tool makes: the admin login and the content-manager list of the audit log, a page of 200 at a time, both behind
// STRAPI_INTERNAL_SECRET as a Strapi that has one set answers them).
//
//   node tools/migrate-audit-test.mjs [--port 1414]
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
const PORT = arg("port", "1414");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "migrate-audit-admin-token", SERVICE = "migrate-audit-service-token", SECRET = "strapi-internal-secret";
const UID = "api::audit-log.audit-log";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const control = async (path) => { const r = await fetch(`${BASE}/internal${path}`, { headers: { authorization: `Bearer ${SERVICE}` } }); return { status: r.status, json: await r.json().catch(() => null) }; };
const total = async (q = "") => (await control(`/audit?pageSize=1${q}`)).json.meta.pagination.total;

// Strapi's audit rows as its content-manager gives them: the audit fields, nulls for what a row does not have, and Strapi's own
// bookkeeping, which is not carried
const ACTIONS = ["create", "update", "publish", "delete", "agent_run"];
const row = (n) => {
  const agent = n % 5 === 0;
  const at = new Date(Date.UTC(2026, 9, 1) + n * 60_000).toISOString();
  return {
    id: n, documentId: "aud" + String(n).padStart(21, "0"), action: ACTIONS[(n - 1) % 5], contentType: agent ? null : "api::article.article",
    entryId: agent ? null : String(1000 + n), adminEmail: n % 3 ? "editor@acme.local" : null, tenantKey: n % 2 ? "acme" : "initech", at,
    actor: agent ? "agent:editor@acme.local" : null, targetRef: agent ? `art-${n}` : null, method: agent ? "POST" : null, path: agent ? "/api/agent/run" : null,
    tokens: agent ? 1000 + n : null, createdAt: at, updatedAt: at, publishedAt: null, locale: null, createdBy: { id: 1 }, updatedBy: null,
  };
};
const strapiRows = Array.from({ length: 450 }, (_, i) => row(i + 1));
const reads = [];
let failPage = 0;
const fake = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.headers["x-internal-secret"] !== SECRET) return json({ data: null, error: { status: 403, name: "ForbiddenError", message: "Forbidden" } }, 403);
  if (req.method === "POST" && u.pathname === "/admin/login") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const b = JSON.parse(body || "{}");
      if (b.email !== "admin@acme.local" || b.password !== "right") return json({ data: null, error: { status: 400, name: "ValidationError", message: "Invalid credentials" } }, 400);
      json({ data: { token: "jwt-fake", user: { email: b.email } } });
    });
    return;
  }
  if (!/^Bearer jwt-fake$/.test(req.headers.authorization || "")) return json({ error: "no" }, 401);
  if (req.method !== "GET" || decodeURIComponent(u.pathname) !== `/content-manager/collection-types/${UID}`) return json({ error: "nope" }, 404);
  const page = Number(u.searchParams.get("page") || 1), size = Number(u.searchParams.get("pageSize") || 10);
  reads.push({ page, size, sort: u.searchParams.get("sort") });
  if (page === failPage) return json({ error: "boom" }, 500);
  const sorted = [...strapiRows].sort((a, b) => a.id - b.id);
  json({ results: sorted.slice((page - 1) * size, page * size), pagination: { page, pageSize: size, pageCount: Math.max(1, Math.ceil(sorted.length / size)), total: sorted.length } });
});
await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
const STRAPI = `http://127.0.0.1:${fake.address().port}`;

const dir = mkdtempSync(join(tmpdir(), "webx-migrate-audit-"));
const server = spawn(exe, ["--port", PORT, "--db", join(dir, "control.db")], { env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE }, stdio: ["ignore", "ignore", "inherit"] });
const stopped = new Promise((ok) => server.on("exit", ok));
// asynchronous on purpose: the fake Strapi lives in this process, so a blocking call here would leave it unable to answer the tool.
// `env` changes the tool's settings (undefined leaves one out).
const run = (env = {}, ...args) => new Promise((ok) => {
  const child = spawn(process.execPath, [join(root, "tools", "migrate-audit.mjs"), ...args], { env: { ...process.env, STRAPI_URL: STRAPI, STRAPI_ADMIN_EMAIL: "admin@acme.local", STRAPI_ADMIN_PASSWORD: "right", STRAPI_INTERNAL_SECRET: SECRET, WEBX_CONTROL_URL: BASE, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, ...env } });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.on("exit", (code) => ok({ code, out, err }));
});

try {
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) break; } catch {}
    if (n > 100) throw new Error("webx-control did not start");
    await new Promise((r) => setTimeout(r, 100));
  }

  const missing = await run({ WEBX_CONTROL_SERVICE_TOKEN: undefined });
  check("a missing setting is named, exit 2", missing.code === 2 && /WEBX_CONTROL_SERVICE_TOKEN is required/.test(missing.err), missing.out + missing.err);
  const wrongPassword = await run({ STRAPI_ADMIN_PASSWORD: "wrong" });
  check("a login Strapi refuses stops the run, exit 1", wrongPassword.code === 1 && /Strapi login failed \(400\)/.test(wrongPassword.err) && reads.length === 0, wrongPassword.out + wrongPassword.err);
  const noSecret = await run({ STRAPI_INTERNAL_SECRET: undefined });
  check("without the internal secret a Strapi that has one refuses the login, exit 1", noSecret.code === 1 && /Strapi login failed \(403\)/.test(noSecret.err), noSecret.out + noSecret.err);
  check("nothing was written by a run that stopped", (await total()) === 0);

  const dry = await run({}, "--dry-run");
  check("a dry run reads and reports, and writes nothing", dry.code === 0 && /dry run: 450 row\(s\) in Strapi, nothing written/.test(dry.out) && (await total()) === 0, dry.out + dry.err);
  check("it reads the log a page of 200 at a time, in Strapi's order", reads.map((r) => `${r.page}/${r.size}/${r.sort}`).join() === "1/200/id:asc,2/200/id:asc,3/200/id:asc", JSON.stringify(reads));

  const first = await run();
  check("a run moves every row", first.code === 0 && /read 450 row\(s\) from Strapi: 450 added, 0 already there/.test(first.out) && (await total()) === 450, first.out + first.err);
  const acme = strapiRows.filter((r) => r.tenantKey === "acme").length;
  check("each row keeps its workspace", (await total("&filter=tenantKey:eq:acme")) === acme && (await total("&filter=tenantKey:eq:initech")) === 450 - acme);
  const edit = (await control(`/audit/${strapiRows[0].documentId}`)).json?.data;
  check("a row keeps its id, action, what it was about, who did it, and its times", edit && edit.action === "create" && edit.contentType === "api::article.article" && edit.entryId === "1001" && edit.adminEmail === "editor@acme.local" && edit.tenantKey === "acme" && edit.at === strapiRows[0].at && edit.createdAt === strapiRows[0].createdAt && edit.tokens === null && edit.actor === null, JSON.stringify(edit));
  const agent = (await control(`/audit/${strapiRows[4].documentId}`)).json?.data;
  check("an agent's row keeps its actor, target, request and tokens", agent && agent.action === "agent_run" && agent.actor === "agent:editor@acme.local" && agent.targetRef === "art-5" && agent.method === "POST" && agent.path === "/api/agent/run" && agent.tokens === 1005 && agent.contentType === null, JSON.stringify(agent));
  check("Strapi's own bookkeeping is not carried", edit && edit.id !== undefined && edit.createdBy === undefined && edit.publishedAt === undefined && edit.locale === undefined, JSON.stringify(edit));
  const newest = (await control("/audit?pageSize=1")).json.data[0];
  check("the log reads newest first, by when things happened", newest?.documentId === strapiRows[449].documentId, JSON.stringify(newest));

  const again = await run();
  check("run again it skips every row it moved", again.code === 0 && /read 450 row\(s\) from Strapi: 0 added, 450 already there/.test(again.out) && (await total()) === 450, again.out + again.err);

  // Strapi went on logging; a page that cannot be read stops the run, and the next run takes what is new
  strapiRows.push(row(451), row(452));
  failPage = 3;
  const broken = await run();
  check("a page that cannot be read fails the run and says which", broken.code === 1 && /reading page 3: HTTP 500/.test(broken.err) && (await total()) === 450, broken.out + broken.err);
  failPage = 0;
  const later = await run();
  check("the next run takes only what Strapi logged since", later.code === 0 && /read 452 row\(s\) from Strapi: 2 added, 450 already there/.test(later.out) && (await total()) === 452, later.out + later.err);

  // a row the control plane will not take (no action) stops the run with its answer; the rows before it are in, and safe to read again
  strapiRows.push({ ...row(453), action: null }, row(454));
  const refused = await run();
  check("a row the control plane refuses fails the run with its reason", refused.code === 1 && /import of page 3 failed: HTTP 400 .*action is required/.test(refused.err) && (await total()) === 452, refused.out + refused.err);
  strapiRows.splice(strapiRows.findIndex((r) => r.id === 453), 1);
  const fixed = await run();
  check("once it is put right, a run takes the rest", fixed.code === 0 && /read 453 row\(s\) from Strapi: 1 added, 452 already there/.test(fixed.out) && (await total()) === 453, fixed.out + fixed.err);

  const wrongToken = await run({ WEBX_CONTROL_SERVICE_TOKEN: "not-the-token" });
  check("a token the control plane does not take fails the run, exit 1", wrongToken.code === 1 && /import of page 1 failed: HTTP 401/.test(wrongToken.err), wrongToken.out + wrongToken.err);
  check("and changes nothing", (await total()) === 453);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill("SIGTERM");
  await stopped;
  fake.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control audit migration: all checks passed");
process.exitCode = failures ? 1 : 0;
