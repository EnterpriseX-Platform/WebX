#!/usr/bin/env node
// C5, the visitors' routes (decision D12): the real webx-control binary, over HTTP, called the way a visitor's
// browser calls it. A cookie choice is logged for a registered workspace, an unknown one is refused (404, decision
// D9) and one with no workspace is filed under the first tenant, bad bodies are refused, an address that logs too much is
// slowed, and what was logged can be read back by the control plane's records API.
//
//   node tools/visitors-test.mjs [--port 1407]
//
// Needs the release build.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1407");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "visitors-admin-token", SERVICE = "visitors-service-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

const dir = mkdtempSync(join(tmpdir(), "webx-visitors-"));
const db = join(dir, "control.db");
let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const call = async (method, path, { token, body, headers } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...(headers || {}) }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j, headers: Object.fromEntries(r.headers) };
};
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
const consent = { data: { consentId: "c-1", action: "accept_all", categories: { necessary: true, analytics: true, marketing: false }, language: "th", path: "/initech", userAgent: "Mozilla/5.0" } };
const logs = async (extra = "") => (await call("GET", `/internal/records/consent-log?pageSize=100${extra}`, { token: SERVICE })).json;

try {
  await up();
  for (const key of ["acme", "initech"]) await call("PUT", `/admin/tenants/${key}`, { token: ADMIN, body: { engine: "strapi", publicTemplate: "gov-portal" } });

  const a = await call("POST", "/api/consent-logs?tenant=initech", { body: consent, headers: { "x-forwarded-for": "10.0.0.1" } });
  check("a visitor's cookie choice is logged without signing in: 201", a.status === 201 && typeof a.json.data.documentId === "string", JSON.stringify(a));
  const stored = (await call("GET", `/internal/records/consent-log/${a.json.data.documentId}`, { token: SERVICE })).json.data;
  check("it is stored as given, for the workspace in the URL", stored.tenantKey === "initech" && stored.consentId === "c-1" && stored.action === "accept_all" && stored.categories.analytics === true && stored.path === "/initech" && stored.createdAt, JSON.stringify(stored));

  const u = await call("POST", "/api/consent-logs?tenant=nobody", { body: consent, headers: { "x-forwarded-for": "10.0.0.2" } });
  check("an unregistered tenant is refused: 404, never filed under another (decision D9)", u.status === 404 && u.json?.error?.name === "NotFoundError", JSON.stringify(u.json));
  check("the tenant lookup refuses it the same way, and reads a key in capitals as that workspace", (await call("GET", "/api/tenants/resolve?tenant=nobody")).status === 404 && (await call("GET", "/api/tenants/resolve?tenant=INITECH")).json?.data?.key === "initech");
  check("no tenant named: the first one too", (await call("POST", "/api/consent-logs", { body: consent, headers: { "x-forwarded-for": "10.0.0.2" } })).status === 201);

  const long = "x".repeat(3000);
  const c = await call("POST", "/api/consent-logs?tenant=acme", { body: { data: { action: "custom", path: long, userAgent: long, injected: "no" } }, headers: { "x-forwarded-for": "10.0.0.3" } });
  const cut = (await call("GET", `/internal/records/consent-log/${c.json.data.documentId}`, { token: SERVICE })).json.data;
  check("long text is cut and unknown fields are dropped", cut.path.length === 512 && cut.userAgent.length === 512 && cut.injected === undefined, JSON.stringify(cut).slice(0, 200));

  check("a body that is not JSON: 400", (await call("POST", "/api/consent-logs?tenant=acme", { body: "not json", headers: { "x-forwarded-for": "10.0.0.4" } })).status === 400);
  check("a choice without an action: 400", (await call("POST", "/api/consent-logs?tenant=acme", { body: { data: { path: "/" } }, headers: { "x-forwarded-for": "10.0.0.4" } })).status === 400);
  check("categories that are not an object: 400", (await call("POST", "/api/consent-logs?tenant=acme", { body: { data: { action: "x", categories: [1] } }, headers: { "x-forwarded-for": "10.0.0.4" } })).status === 400);
  const big = await call("POST", "/api/consent-logs?tenant=acme", { body: { data: { action: "x", categories: { k: "y".repeat(40_000) } } }, headers: { "x-forwarded-for": "10.0.0.4" } });
  check("a body past 16 KB is refused: 413", big.status === 413, String(big.status));

  // one address logging too much is slowed; others are not
  let limited = 0;
  for (let n = 0; n < 40; n++) if ((await call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": "10.9.9.9" } })).status === 429) limited++;
  check("an address that logs 40 times in a minute is rate-limited after 30: 429", limited === 10, `limited ${limited}`);
  check("another address is not affected", (await call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": "10.9.9.8" } })).status === 201);

  // the visitor's route cannot read or change anything, and the records API still needs the service token
  check("the public route is write-only: a GET is not served", (await call("GET", "/api/consent-logs?tenant=initech")).status !== 200);
  check("reading the log needs the service token: 401", (await call("GET", "/internal/records/consent-log")).status === 401);
  const mine = await logs(`&filter=${encodeURIComponent("tenantKey:eq:initech")}`);
  check("the control plane lists a workspace's log by tenantKey", mine.meta.pagination.total === 1 && mine.data[0].consentId === "c-1", JSON.stringify(mine).slice(0, 200));

  // search statistics: what visitors search for, counted without who searched
  const search = (tenant, body, ip = "10.1.0.1", extra = {}) => call("POST", `/api/search-stats/log${tenant === null ? "" : "?tenant=" + tenant}`, { body, headers: { "x-forwarded-for": ip, ...extra } });
  const stats = async (q = "") => (await call("GET", `/internal/records/search-stat?pageSize=100${q}`, { token: SERVICE })).json;
  const initechStats = (extra = "") => stats(`&filter=${encodeURIComponent("tenantKey:eq:initech")}${extra}`);
  const s1 = await search("initech", { q: "  Open   DATA ", locale: "en", results: 7 });
  check("a search is counted and answered 204 with no body", s1.status === 204 && s1.json === null, JSON.stringify(s1));
  await search("initech", { q: "open data", locale: "en", results: 0 });
  await search("initech", { q: "OPEN DATA", locale: "en", results: 3 });
  const row = (await initechStats()).data.find((r) => r.query === "open data");
  check("the same search, however it was typed, is one row that counts up", row && row.count === 3 && row.locale === "en" && row.tenantKey === "initech", JSON.stringify(row));
  check("it remembers the last result count and how often it found nothing", row.results === 3 && row.zeroCount === 1 && typeof row.lastAt === "string" && typeof row.documentId === "string", JSON.stringify(row));
  await search("initech", { q: "open data", locale: "th", results: 1 });
  await search("initech", { q: "budget", locale: "xx", results: "12" });
  const all = (await initechStats()).data;
  check("each language is its own row; an unknown language is Thai", all.some((r) => r.query === "open data" && r.locale === "th") && all.find((r) => r.query === "budget").locale === "th");
  check("a result count sent as text is read; the rest are clamped", all.find((r) => r.query === "budget").results === 12);
  await search("initech", { q: "huge", results: 999999 });
  await search("initech", { q: "negative", results: -5 });
  await search("initech", { q: "junk", results: "lots" });
  const clamped = Object.fromEntries((await initechStats()).data.map((r) => [r.query, r.results]));
  check("results are clamped to 0..10000 and junk is 0", clamped.huge === 10000 && clamped.negative === 0 && clamped.junk === 0, JSON.stringify(clamped));
  for (const q of ["somchai@example.com", "081-234-5678", "1 2345 67890 12 3", "", "   "]) {
    check(`a query that is empty or looks like personal data is dropped, still 204: "${q}"`, (await search("initech", { q, results: 1 })).status === 204);
  }
  const names = (await initechStats()).data.map((r) => r.query);
  check("none of them was stored", !names.some((n) => /@|081|2345|^$/.test(n)), JSON.stringify(names));
  check("a year in a query is kept", (await search("initech", { q: "EGDI 2026", results: 2 })).status === 204 && (await initechStats()).data.some((r) => r.query === "egdi 2026"));
  const top = (await initechStats("&sort=count:DESC")).data;
  check("the list is most searched first", top[0].query === "open data" && top[0].count === 3 && top[1].count <= top[0].count, JSON.stringify(top.map((r) => [r.query, r.count])));
  check("it filters by language", (await initechStats(`&filter=${encodeURIComponent("locale:eq:en")}`)).data.every((r) => r.locale === "en"));
  check("and pages with a total", (await stats(`&filter=${encodeURIComponent("tenantKey:eq:initech")}&page=2&pageSize=2`)).meta.pagination.pageSize === 2);
  check("a search with no tenant is filed under the first workspace", (await search(null, { q: "no tenant", results: 1 })).status === 204 && (await stats(`&filter=${encodeURIComponent("tenantKey:eq:acme")}`)).data.some((r) => r.query === "no tenant"));
  check("an unregistered tenant is refused: 404, as Strapi does (decision D9)", (await search("nobody", { q: "stranger", results: 1 })).status === 404);
  check("and its search is counted nowhere", !(await stats()).data.some((r) => r.query === "stranger"));
  check("a body that is not JSON: 400", (await call("POST", "/api/search-stats/log?tenant=initech", { body: "nope", headers: { "x-forwarded-for": "10.1.0.2" } })).status === 400);
  check("a body past 4 KB is refused: 413", (await search("initech", { q: "x", pad: "y".repeat(5000) }, "10.1.0.3")).status === 413);
  check("the statistics cannot be changed through the records API: 404", (await call("POST", "/internal/records/search-stat", { token: SERVICE, body: { data: { query: "forged" } } })).status === 404);
  check("reading them needs the service token: 401", (await call("GET", "/internal/records/search-stat")).status === 401);
  check("an unknown filter is refused: 400", (await call("GET", `/internal/records/search-stat?filter=${encodeURIComponent("tenant.key:eq:initech")}`, { token: SERVICE })).status === 400);
  // its own allowance: 30 a minute per address, not shared with the consent log's
  let slowed = 0;
  for (let k = 0; k < 40; k++) if ((await search("initech", { q: "flood " + k, results: 1 }, "10.2.2.2")).status === 429) slowed++;
  check("an address that searches 40 times in a minute is rate-limited after 30: 429", slowed === 10, `limited ${slowed}`);
  check("the consent log's allowance for that address is its own", (await call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": "10.2.2.2" } })).status === 201);
  check("the browser's preflight is answered for it too", (await call("OPTIONS", "/api/search-stats/log?tenant=initech", { headers: { origin: "http://localhost:3100", "access-control-request-method": "POST" } })).headers["access-control-allow-origin"] === "http://localhost:3100");

  // the captcha: a sum the forms ask for; its answer never leaves the service
  const cap = (ip, extra = {}) => call("GET", "/api/captcha", { headers: { "x-forwarded-for": ip, ...extra } });
  const c1 = await cap("10.3.0.1", { origin: "http://localhost:3100" });
  check("a captcha is a sum with an id and no answer, and is not cached", c1.status === 200 && /^[0-9a-f]{18}$/.test(c1.json.data.id) && /^\d \+ \d = \?$/.test(c1.json.data.question) && Object.keys(c1.json.data).length === 2 && /no-store/.test(c1.headers["cache-control"] || ""), JSON.stringify(c1));
  check("the browser may read it from the public site's origin", c1.headers["access-control-allow-origin"] === "http://localhost:3100");
  check("each one is new", (await cap("10.3.0.1")).json.data.id !== c1.json.data.id);
  let capSlowed = 0;
  for (let k = 0; k < 35; k++) if ((await cap("10.3.0.9")).status === 429) capSlowed++;
  check("an address that asks for 35 in a minute is rate-limited after 30: 429", capSlowed === 5, `limited ${capSlowed}`);
  check("its search allowance is its own", (await search("initech", { q: "captcha allowance", results: 1 }, "10.3.0.9")).status === 204);

  // a visitor's browser is on the public site's origin, not this service's: CORS names the origins that may call
  const site = "http://localhost:3100", other = "https://evil.example.com";
  const pre = await call("OPTIONS", "/api/consent-logs?tenant=initech", { headers: { origin: site, "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
  check("a preflight from the public site's origin is answered 204 naming that origin", pre.status === 204 && pre.headers["access-control-allow-origin"] === site && /POST/.test(pre.headers["access-control-allow-methods"] || "") && /content-type/i.test(pre.headers["access-control-allow-headers"] || ""), JSON.stringify(pre.headers));
  const withOrigin = await call("POST", "/api/consent-logs?tenant=initech", { body: consent, headers: { origin: site, "x-forwarded-for": "10.0.0.5" } });
  check("the post itself carries the origin too, and Vary: Origin", withOrigin.status === 201 && withOrigin.headers["access-control-allow-origin"] === site && /origin/i.test(withOrigin.headers.vary || ""), JSON.stringify(withOrigin.headers));
  const evilPre = await call("OPTIONS", "/api/consent-logs?tenant=initech", { headers: { origin: other, "access-control-request-method": "POST" } });
  check("an origin that is not listed gets no permission from the preflight", evilPre.status === 204 && evilPre.headers["access-control-allow-origin"] === undefined, JSON.stringify(evilPre.headers));
  check("nor on the post", (await call("POST", "/api/consent-logs?tenant=initech", { body: consent, headers: { origin: other, "x-forwarded-for": "10.0.0.6" } })).headers["access-control-allow-origin"] === undefined);
  check("the tenant lookup a browser makes is covered too", (await call("GET", "/api/tenants/resolve?tenant=initech", { headers: { origin: site } })).headers["access-control-allow-origin"] === site);
  check("a server call with no Origin gets no CORS headers", (await call("GET", "/api/tenants/keys")).headers["access-control-allow-origin"] === undefined);
  check("/internal is never opened to a browser", (await call("GET", "/internal/records/consent-log", { token: SERVICE, headers: { origin: site } })).headers["access-control-allow-origin"] === undefined);
  check("nor is the sign-in check", (await call("GET", "/api/auth/me", { headers: { origin: site } })).headers["access-control-allow-origin"] === undefined);

  // the numbers an analytics screen shows, from the control plane (service token)
  const sum = async (q = "") => (await call("GET", `/internal/consent/summary${q}`, { token: SERVICE }));
  const initech = (await sum("?tenant=initech")).json.data;
  check("the consent summary counts a workspace's choices by kind", initech.total === 3 && initech.accept === 3 && initech.reject === 0 && initech.custom === 0, JSON.stringify(initech));
  const acme = (await sum("?tenant=acme")).json.data;
  check("the other workspace has its own numbers", acme.total === 34 && acme.accept === 33 && acme.custom === 1, JSON.stringify(acme));
  check("no tenant: every workspace together", (await sum()).json.data.total === initech.total + acme.total);
  check("a window that has not started yet has none", (await sum(`?tenant=acme&from=${encodeURIComponent(new Date(Date.now() + 86400000).toISOString())}`)).json.data.total === 0);
  check("a window that ended before has none", (await sum("?before=2020-01-01T00:00:00Z")).json.data.total === 0);
  check("a window around now has them all", (await sum(`?tenant=acme&from=${encodeURIComponent(new Date(Date.now() - 86400000).toISOString())}&before=${encodeURIComponent(new Date(Date.now() + 86400000).toISOString())}`)).json.data.total === 34);
  check("a bad time is refused: 400", (await sum("?from=yesterday")).status === 400);
  check("an unknown parameter is refused: 400", (await sum("?colour=red")).status === 400);
  check("the summary needs the service token: 401", (await call("GET", "/internal/consent/summary")).status === 401);

  // the same log survives a restart
  await down();
  await up();
  check("the log is still there after a restart", (await logs()).meta.pagination.total >= 4);
  check("a registered workspace is still accepted", (await call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": "10.0.1.1" } })).status === 201);

  // a deployment names its public sites in WEBX_PUBLIC_SITE_ORIGINS (a trailing slash is ignored), or "*" for any
  await down();
  await up([], { WEBX_PUBLIC_SITE_ORIGINS: "https://initech.example.go.th/, https://wonka.example.go.th" });
  const named = await call("OPTIONS", "/api/consent-logs", { headers: { origin: "https://initech.example.go.th", "access-control-request-method": "POST" } });
  check("an origin named in WEBX_PUBLIC_SITE_ORIGINS is allowed", named.headers["access-control-allow-origin"] === "https://initech.example.go.th", JSON.stringify(named.headers));
  check("the development origins stay allowed", (await call("OPTIONS", "/api/consent-logs", { headers: { origin: site, "access-control-request-method": "POST" } })).headers["access-control-allow-origin"] === site);
  check("an unnamed one is still refused", (await call("OPTIONS", "/api/consent-logs", { headers: { origin: other, "access-control-request-method": "POST" } })).headers["access-control-allow-origin"] === undefined);
  await down();
  await up([], { WEBX_PUBLIC_SITE_ORIGINS: "*" });
  check("\"*\" allows any origin", (await call("OPTIONS", "/api/consent-logs", { headers: { origin: other, "access-control-request-method": "POST" } })).headers["access-control-allow-origin"] === "*");

  // the address the limits count is the one our own proxy added to X-Forwarded-For (one proxy unless told otherwise), never one
  // the caller wrote to its left: writing a fresh address each time must not buy a fresh allowance
  await down();
  await up();
  const behindProxy = (written, added) => call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": `${written}, ${added}` } });
  let spoofed = 0;
  for (let n = 0; n < 40; n++) if ((await behindProxy(`198.18.0.${n}`, "203.0.113.50")).status === 429) spoofed++;
  check("a caller who writes a new address in front of the proxy's own each time is still one caller: 429 after 30", spoofed === 10, `limited ${spoofed}`);
  check("another address added by the proxy is another caller", (await behindProxy("198.18.1.1", "203.0.113.51")).status === 201);
  await down();
  await up([], { WEBX_TRUSTED_PROXIES: "0" });
  let direct = 0;
  for (let n = 0; n < 40; n++) if ((await call("POST", "/api/consent-logs?tenant=acme", { body: consent, headers: { "x-forwarded-for": `198.19.0.${n}` } })).status === 429) direct++;
  check("with WEBX_TRUSTED_PROXIES=0 the header is ignored: a changing one makes no difference, 429 after 30", direct === 10, `limited ${direct}`);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (server) { try { await down(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control visitors: all checks passed");
process.exit(failures ? 1 : 0);
