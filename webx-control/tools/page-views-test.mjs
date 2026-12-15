#!/usr/bin/env node
// Page views (src/page_views.rs): the real webx-control binary, over HTTP, called the way a public site's beacon and Studio's Visits
// card call it. A page load is counted into its workspace's total for the day, and nothing else is kept; a visitor who sends Do Not
// Track or Global Privacy Control is not counted; one address is limited; an unknown workspace is refused; and the read route answers
// [{ date, views }] to the service credential only, for the days that have a count.
//
//   node tools/page-views-test.mjs [--port 1417]
//
// Needs a build: target/release, or WEBX_CONTROL_BIN naming a binary (a debug build does). Its database is a scratch file in the
// system's temporary folder, made for the run and removed after it; the port is the only other thing it takes.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1417");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "page-views-admin-token", SERVICE = "page-views-service-token";
const exe = process.env.WEBX_CONTROL_BIN || join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first, or set WEBX_CONTROL_BIN`);

const dir = mkdtempSync(join(tmpdir(), "webx-page-views-"));
const db = join(dir, "control.db");
// with WEBX_CONTROL_DATABASE_URL set (CI's Postgres run) the rows are not in the file, so the scan of the file is left to the SQLite run
const onFile = !process.env.WEBX_CONTROL_DATABASE_URL;
let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
let server;
async function up(args = [], env = {}) {
  server = spawn(exe, ["--port", PORT, "--db", db, ...args], { env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  server.done = new Promise((ok) => server.on("exit", ok));
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    if (n > 100) throw new Error("webx-control did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const down = async () => { server.kill("SIGTERM"); await server.done; };

/** a call with a token and a JSON body, for the admin and internal routes */
const call = async (method, path, { token, body, headers } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...(headers || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json, headers: Object.fromEntries(r.headers) };
};
/** what a site's beacon sends: a POST with no body and no content type, from a browser that has given its own headers */
const count = async (tenant, headers = {}, { body } = {}) => {
  const r = await fetch(`${BASE}/api/page-views${tenant === null ? "" : "?tenant=" + encodeURIComponent(tenant)}`, { method: "POST", headers: { "x-forwarded-for": "10.9.0." + (1 + Math.floor(Math.random() * 250)), ...headers }, body });
  const text = await r.text();
  return { status: r.status, text, headers: Object.fromEntries(r.headers) };
};
const dayOf = (offset = 0) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
/** the days a workspace has a count for, in a window around today (a run that crosses midnight UTC is read as one) */
const days = async (workspace, extra = "") => (await call("GET", `/internal/page-views?${workspace === null ? "" : "workspace=" + workspace + "&"}from=${dayOf(-2)}&to=${dayOf(1)}${extra}`, { token: SERVICE }));
const total = (r) => (r.json || []).reduce((n, d) => n + d.views, 0);

try {
  await up();
  for (const key of ["acme", "initech"]) await call("PUT", `/admin/tenants/${key}`, { token: ADMIN, body: { engine: "strapi", publicTemplate: "gov-portal" } });

  // ---- a load is counted
  check("nothing is counted before a site asks: a workspace has no days", (await days("initech")).status === 200 && Array.isArray((await days("initech")).json) && (await days("initech")).json.length === 0);
  const a = await count("initech");
  check("a page load is counted without signing in: 204 and no body", a.status === 204 && a.text === "", JSON.stringify(a));
  const one = await days("initech");
  check("it is one view in today's total for that workspace", one.status === 200 && total(one) === 1 && one.json.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Number.isInteger(d.views)), JSON.stringify(one.json));
  check("each row has a date and a total and nothing else", one.json.every((d) => Object.keys(d).sort().join() === "date,views"), JSON.stringify(one.json));
  check("the date is a UTC day of today", one.json.every((d) => [dayOf(-1), dayOf(0), dayOf(1)].includes(d.date)), JSON.stringify(one.json));

  await Promise.all(Array.from({ length: 50 }, (_, n) => count("initech", { "x-forwarded-for": `198.51.100.${n + 1}` }))).then((rs) => check("fifty at once are all answered 204", rs.every((r) => r.status === 204), JSON.stringify(rs.map((r) => r.status))));
  check("and none is lost: 51 in all", total(await days("initech")) === 51, JSON.stringify((await days("initech")).json));

  check("another workspace has its own total", total(await days("acme")) === 0 && (await count("acme")).status === 204 && total(await days("acme")) === 1);
  check("a key in capitals is the same workspace", (await count("INITECH")).status === 204 && total(await days("initech")) === 52);
  check("a load that names no workspace is the first workspace's, as the other visitors' routes file it", (await count(null)).status === 204 && total(await days("acme")) === 2 && total(await days("initech")) === 52);
  check("an unregistered workspace is refused: 404, and counted nowhere (decision D9)", (await count("nobody")).status === 404 && total(await days("acme")) === 2 && total(await days("initech")) === 52);
  check("a key that is not a key is refused the same way", (await count("../etc")).status === 404 && (await count("a b")).status === 404);

  // ---- a visitor who asks not to be counted is not
  const before = total(await days("initech"));
  const dnt = await count("initech", { dnt: "1" }), gpc = await count("initech", { "sec-gpc": "1" }), both = await count("initech", { dnt: "1", "sec-gpc": "1" });
  check("Do Not Track and Global Privacy Control are answered the same 204, so a caller cannot tell", [dnt, gpc, both].every((r) => r.status === 204 && r.text === ""), JSON.stringify([dnt.status, gpc.status, both.status]));
  check("and neither is counted", total(await days("initech")) === before);
  check("a visitor who says 0 is counted", (await count("initech", { dnt: "0", "sec-gpc": "0" })).status === 204 && total(await days("initech")) === before + 1);
  // such a visitor's address is not even used for the limit: far more than the limit from one address, none refused
  let refused = 0;
  for (let k = 0; k < 150; k++) if ((await count("initech", { dnt: "1", "x-forwarded-for": "192.0.2.77" })).status !== 204) refused++;
  check("150 loads from one address that all ask not to be counted: none is limited, none counted", refused === 0 && total(await days("initech")) === before + 1, `refused ${refused}`);

  // ---- one address is limited, and only that address
  const start = total(await days("initech"));
  let slowed = 0, taken = 0;
  for (let k = 0; k < 130; k++) { const r = await count("initech", { "x-forwarded-for": "192.0.2.99" }); if (r.status === 429) slowed++; else if (r.status === 204) taken++; }
  check("an address that loads 130 pages in a minute is limited after 120: 429 for the rest", slowed === 10 && taken === 120, `limited ${slowed}, counted ${taken}`);
  check("only what was counted is in the total", total(await days("initech")) === start + 120);
  check("another address is not affected", (await count("initech", { "x-forwarded-for": "192.0.2.100" })).status === 204);
  check("a limited answer is the control plane's usual error", (await count("initech", { "x-forwarded-for": "192.0.2.99" })).status === 429);

  // ---- what the request carries is not kept, and not read
  const marks = { ua: "ZebraBrowser/9.9 MARK-UA-71", cookie: "sid=MARK-COOKIE-71", referer: "https://example.org/private/MARK-PATH-71?q=MARK-QUERY-71", lang: "xx-MARK-LANG-71", body: "MARK-BODY-71", ip: "198.51.100.234" };
  const withAll = await count("initech", { "user-agent": marks.ua, cookie: marks.cookie, referer: marks.referer, "accept-language": marks.lang, "x-forwarded-for": marks.ip, "content-type": "application/json", origin: "http://localhost:3100" }, { body: JSON.stringify({ path: "/" + marks.body, userAgent: marks.ua, visitor: marks.body }) });
  check("a request that carries a user agent, cookie, referrer, language, address and a body of its own is counted like any other", withAll.status === 204 && withAll.text === "", JSON.stringify(withAll));
  check("a body it did not ask for is not read: even a large one is answered 204", (await count("initech", { "content-type": "application/json" }, { body: JSON.stringify({ pad: "x".repeat(200000) }) })).status === 204);
  // a control for the scan below: a cookie choice does keep the text it is given (its path), so a scan that finds that text is one that can see
  const seeded = "MARK-SEEN-71";
  await call("POST", "/api/consent-logs?tenant=initech", { body: { data: { action: "reject", path: "/" + seeded } }, headers: { "x-forwarded-for": "10.9.9.9" } });
  if (onFile) {
    // the database is a file: look in every file of it (SQLite may keep the newest rows in a write-ahead file) for what was sent
    const all = readdirSync(dir).filter((f) => f.startsWith("control.db")).map((f) => readFileSync(join(dir, f))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
    const text = all.toString("latin1");
    check("the database is the file this run looked in: it holds the table", text.includes("page_views"), `files: ${readdirSync(dir)}`);
    check("and its rows: a workspace key and a day lie side by side in a record, as the table keeps them", [dayOf(-1), dayOf(0), dayOf(1)].some((d) => text.includes("initech" + d)), `files: ${readdirSync(dir)}`);
    check("the scan can see what a table keeps: the text of a cookie choice's path is found", text.includes(seeded), "the scan is blind to what the database holds");
    for (const [name, mark] of Object.entries(marks)) check(`nothing of the request's ${name} is in the database`, !text.includes(mark), mark);
    check("nor the address the limit counted", !text.includes("192.0.2.99") && !text.includes("198.51.100."), "an address is stored");
  } else {
    console.log("note  this run's database is not a file: the scan of what was stored is made in the SQLite run");
  }

  // ---- the browser's preflight and the origin allowance are the other visitors' routes'
  const site = "http://localhost:3100";
  const pre = await call("OPTIONS", "/api/page-views?tenant=initech", { headers: { origin: site, "access-control-request-method": "POST" } });
  check("a preflight from the public site's origin is answered naming it", pre.status === 204 && pre.headers["access-control-allow-origin"] === site, JSON.stringify(pre.headers));
  const post = await count("initech", { origin: site });
  check("and the post carries the origin too", post.status === 204 && post.headers["access-control-allow-origin"] === site, JSON.stringify(post.headers));
  check("an origin that is not listed is given no permission", (await count("initech", { origin: "https://evil.example.com" })).headers["access-control-allow-origin"] === undefined);
  check("a GET counts nothing", (await fetch(`${BASE}/api/page-views?tenant=initech`)).status >= 400);

  // ---- the read route
  const tokenless = await call("GET", `/internal/page-views?workspace=initech&from=${dayOf(-2)}&to=${dayOf(1)}`);
  check("it needs the service token: 401 without one", tokenless.status === 401);
  check("the admin token does not open it", (await call("GET", `/internal/page-views?workspace=initech&from=${dayOf(-2)}&to=${dayOf(1)}`, { token: ADMIN })).status === 401);
  check("nor a wrong one", (await call("GET", `/internal/page-views?workspace=initech&from=${dayOf(-2)}&to=${dayOf(1)}`, { token: "not-the-token" })).status === 401);
  check("a workspace that is not registered is a 404, never another's days", (await days("nobody")).status === 404);
  check("none named is the first workspace", total(await days(null)) === total(await days("acme")) && total(await days(null)) > 0);
  check("a window with no count in it is an empty list", (await call("GET", "/internal/page-views?workspace=initech&from=2020-01-01&to=2020-01-31", { token: SERVICE })).json?.length === 0);
  for (const [what, q] of [["no from", "workspace=initech&to=2026-12-14"], ["no to", "workspace=initech&from=2026-12-14"], ["a day that is not one", "workspace=initech&from=2026-02-30&to=2026-12-14"], ["a time, not a day", "workspace=initech&from=2026-12-01T00:00:00Z&to=2026-12-14"], ["backwards", "workspace=initech&from=2026-12-14&to=2026-12-01"], ["more than 400 days", "workspace=initech&from=2020-01-01&to=2026-12-14"], ["a parameter it does not know", `workspace=initech&from=${dayOf(-2)}&to=${dayOf(1)}&key=x`], ["a parameter twice", `workspace=initech&from=${dayOf(-2)}&to=${dayOf(1)}&to=${dayOf(1)}`]]) {
    const r = await call("GET", `/internal/page-views?${q}`, { token: SERVICE });
    check(`${what}: 400, and no figures`, r.status === 400 && r.json?.error?.name === "ValidationError" && !Array.isArray(r.json), `${r.status} ${JSON.stringify(r.json)}`);
  }
  check("it is read-only: POST is not a route", (await call("POST", "/internal/page-views", { token: SERVICE, body: { views: 99999 } })).status === 404);
  check("and counts cannot be written through the records API", (await call("POST", "/internal/records/page-view", { token: SERVICE, body: { data: { views: 5 } } })).status === 404);

  // ---- the totals are kept
  const kept = total(await days("initech"));
  await down();
  await up();
  check("they are still there after a restart", total(await days("initech")) === kept, `${total(await days("initech"))} instead of ${kept}`);
  check("and counting goes on from them", (await count("initech")).status === 204 && total(await days("initech")) === kept + 1);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (server) { try { await down(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control page views: all checks passed");
process.exit(failures ? 1 : 0);
