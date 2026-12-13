#!/usr/bin/env node
// Decision D3: moving a deployment from its SQLite file to Postgres. The real binary fills a SQLite database through its APIs
// (workspaces, a user, a template, a complaint and the file sent with it, a job, an audit row, a visitor's search), then
// `webx-control copy-db --from <file>` copies it into an empty Postgres schema, and the service started on Postgres must answer
// every read the same: the same rows and ids, the same signing key, the personal data still decrypting under the same key.
// New rows go on numbering after the copied ones, and a second copy into the same schema is refused.
//
//   WEBX_TEST_DATABASE_URL=postgres://user:password@host/db node tools/copy-db-test.mjs [--port 1411]
//
// Needs the release build and a Postgres; without WEBX_TEST_DATABASE_URL it says so and checks nothing.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deepStrictEqual } from "node:assert";

const PG = process.env.WEBX_TEST_DATABASE_URL;
if (!PG) {
  console.log("webx-control copy-db: WEBX_TEST_DATABASE_URL is not set, so there is no Postgres to copy into; nothing checked");
  process.exit(0);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1411");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "copy-admin-token", SERVICE = "copy-service-token";
const KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

const dir = mkdtempSync(join(tmpdir(), "webx-copy-"));
const file = join(dir, "control.db");
const schema = `copy_${process.pid}_${Date.now()}`;
const target = `${PG}${PG.includes("?") ? "&" : "?"}schema=${schema}`;
// the SQLite run must not be sent to Postgres by a variable the job sets for the other tests
const base = { ...process.env };
delete base.WEBX_CONTROL_DATABASE_URL;
const env = { ...base, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, WEBX_PII_KEY: KEY, WEBX_CAPTCHA: "off" };

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const same = (name, a, b) => {
  try { deepStrictEqual(b, a); check(name, true); } catch { check(name, false, `\n  before: ${JSON.stringify(a)}\n  after:  ${JSON.stringify(b)}`); }
};
const call = async (method, path, { token, body, raw, headers } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(raw ? {} : { "content-type": "application/json" }), ...(headers || {}) }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const bytes = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(bytes.toString("utf8")); } catch {}
  return { status: r.status, json, bytes };
};
let server;
async function up(extra = {}) {
  server = spawn(exe, ["--port", PORT, "--db", file], { env: { ...env, ...extra }, stdio: ["ignore", "ignore", "inherit"] });
  server.done = new Promise((ok) => server.on("exit", ok));
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    if (n > 150) throw new Error("webx-control did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const down = async () => { server.kill("SIGTERM"); await server.done; };
const copy = () => spawnSync(exe, ["copy-db", "--from", file], { env: { ...env, WEBX_CONTROL_DATABASE_URL: target }, encoding: "utf8", timeout: 120_000 });

const PDF = Buffer.from("%PDF-1.4\n% หลักฐาน\n");
let ref, fileId;
// every read a deployment relies on, as the service answers it
async function reads() {
  const internal = (p) => call("GET", `/internal/${p}`, { token: SERVICE });
  return {
    tenants: (await call("GET", "/admin/tenants", { token: ADMIN })).json,
    keys: (await call("GET", "/api/tenants/keys")).json,
    resolve: (await call("GET", "/api/tenants/resolve?tenant=acme")).json,
    users: (await call("GET", "/admin/users", { token: ADMIN })).json,
    templates: (await internal("records/page-template")).json,
    complaints: (await internal("records/complaint")).json,
    track: (await call("GET", `/api/complaints/track/${encodeURIComponent(ref)}?tenant=acme`)).json,
    file: (await internal(`files/${fileId}`)).bytes.toString("base64"),
    jobs: (await internal("jobs")).json,
    audit: (await internal("audit")).json,
    searches: (await internal("records/search-stat")).json,
    jwks: (await call("GET", "/.well-known/jwks.json")).json,
  };
}

try {
  // 1. a deployment on SQLite, with something in every kind of table
  await up();
  check("a workspace is made", (await call("PUT", "/admin/tenants/acme", { token: ADMIN, body: { engine: "strapi", publicTemplate: "gov-portal", resolve: { key: "acme", name: "บริษัท แอคมี จำกัด" } } })).status < 300);
  check("and another", (await call("PUT", "/admin/tenants/initech", { token: ADMIN, body: { engine: "rust", publicTemplate: "initech" } })).status < 300);
  check("a user with a membership", (await call("PUT", "/admin/users/ann@example.org", { token: ADMIN, body: { name: "Ann", memberships: [{ tenantKey: "acme", role: "editor" }] } })).status < 300);
  for (const n of [9, 10]) {
    check(`a template (${n})`, (await call("POST", "/internal/records/page-template", { token: SERVICE, body: { data: { tenantKey: "acme", key: `t${n}`, name: "หน้าแรก", n } } })).status === 200);
  }
  const c = await call("POST", "/internal/records/complaint", { token: SERVICE, body: { data: { tenantKey: "acme", subject: "ไฟดับ", detail: "ทั้งซอย", name: "สมชาย ใจดี", email: "somchai@example.com", phone: "0812345678" } } });
  ref = c.json?.data?.ref;
  check("a complaint gets its reference", c.status === 200 && /^REF-CMP-/.test(ref ?? ""), JSON.stringify(c.json));
  const f = await call("POST", "/internal/files?tenant=acme&collection=complaint&name=evidence.pdf", { token: SERVICE, raw: PDF });
  fileId = f.json?.data?.id ?? f.json?.data?.documentId;
  check("a file is kept", f.status === 200 && !!fileId, JSON.stringify(f.json));
  check("a job is queued", (await call("POST", "/internal/jobs", { token: SERVICE, body: { data: { tenantKey: "acme", ownerEmail: "ann@example.org", title: "ตรวจหน้า" } } })).status === 200);
  check("an audit row is written", (await call("POST", "/internal/audit", { token: SERVICE, body: { data: { action: "copy_test", tenantKey: "acme", adminEmail: "ann@example.org" } } })).status === 200);
  check("a visitor's search is counted", (await call("POST", "/api/search-stats/log?tenant=acme", { body: { q: "ภาษี", locale: "th", results: 3 }, headers: { "x-forwarded-for": "10.9.0.1" } })).status === 204);
  const before = await reads();
  check("the complaint reads back decrypted", before.complaints?.data?.[0]?.email === "somchai@example.com", JSON.stringify(before.complaints));
  check("there is something to compare", before.tenants?.data?.length === 2 && before.users?.data?.length === 1 && before.templates?.data?.length === 2 && before.jobs?.data?.length === 1 && before.audit?.data?.length >= 1 && before.searches?.data?.length === 1 && before.jwks?.keys?.length >= 1 && before.file.length > 0, JSON.stringify(before).slice(0, 800));
  await down();

  // 2. the copy into an empty schema
  const r = copy();
  check("copy-db succeeds", r.status === 0, r.stderr);
  check("and says what it copied", /copied \d+ row\(s\) in \d+ table\(s\)/.test(r.stderr), r.stderr);
  const password = new URL(PG).password;
  check("without the database's password", !password || !r.stderr.includes(`:${password}@`), r.stderr);

  // 3. the same service on Postgres answers the same
  await up({ WEBX_CONTROL_DATABASE_URL: target });
  const after = await reads();
  for (const k of Object.keys(before)) same(`after the copy, ${k} reads the same`, before[k], after[k]);
  const t = await call("POST", "/internal/records/page-template", { token: SERVICE, body: { data: { tenantKey: "acme", key: "t11", name: "ใหม่" } } });
  const maxId = Math.max(...before.templates.data.map((x) => x.id), ...before.complaints.data.map((x) => x.id));
  check("a new record is numbered after the copied ones", t.status === 200 && t.json.data.id > maxId, `${t.json?.data?.id} after ${maxId}`);
  const tracked = await call("GET", `/api/complaints/track/${encodeURIComponent(ref)}?tenant=acme`);
  check("a citizen still tracks the complaint by its reference", tracked.status === 200, JSON.stringify(tracked.json));
  await down();

  // 4. a second copy would mix two databases: refused
  const again = copy();
  check("a copy into a schema that has rows is refused", again.status !== 0 && /already has/.test(again.stderr), again.stderr);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (server && server.exitCode === null) { try { await down(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control copy-db: all checks passed");
process.exit(failures ? 1 : 0);
