#!/usr/bin/env node
// C3: tools/migrate-records.mjs against the real webx-control binary and a fake Strapi (a small HTTP server that answers the few
// calls the tool makes: login, the tenant keys, and the content-manager list with paging and a tenant filter). Page templates,
// page versions and the agent's threads move as they are; reviews and releases carry a `tenant` relation in Strapi and the
// control plane keeps the workspace's key instead. With --types: C3's rest, and C5's cookie choices (cut as a new one is, marked
// as Strapi's copies), search statistics (merged once, a rerun adding what Strapi counted since, nothing like personal data) and
// the agent's schedules (kept as they were, never overwritten). Menu items have drafts, as in Strapi 5: the content-manager lists
// the drafts and gives the published versions with status=published, and the published version is what is copied.
//
//   node tools/migrate-records-test.mjs [--port 1410]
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
const PORT = arg("port", "1410");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "migrate-admin-token", SERVICE = "migrate-service-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const control = (method, path, body) => fetch(`${BASE}/internal${path}`, { method, headers: { authorization: `Bearer ${SERVICE}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
const read = async (c, id) => { const r = await control("GET", `/records/${c}/${id}`); return r.ok ? (await r.json()).data : null; };
const list = async (c, ...filters) => (await (await control("GET", `/records/${c}?pageSize=500${filters.map((f) => "&filter=" + encodeURIComponent(f)).join("")}`)).json()).data;

const strapiRows = {
  "api::review.review": [
    { id: 1, documentId: "rev00000000000000000001a", tenant: "acme", documentRef: "art-1", contentType: "api::article.article", title: "ตรวจบทความ", stage: "in_review", kind: "review", requestedBy: "editor@acme.local", note: "โปรดตรวจ", history: [{ from: "draft", to: "in_review", by: "editor@acme.local", at: "2026-11-01T01:00:00.000Z" }], payload: null, createdAt: "2026-11-01T01:00:00.000Z", updatedAt: "2026-11-02T01:00:00.000Z", createdBy: { id: 1 }, publishedAt: null },
    { id: 2, documentId: "rev00000000000000000002b", tenant: "initech", documentRef: "art-2", contentType: "api::article.article", title: "[EN] translation", stage: "approved", kind: "translation", payload: { targetLocale: "en", fields: { title: "Hello" } }, history: [], createdAt: "2026-11-03T01:00:00.000Z", updatedAt: "2026-11-03T02:00:00.000Z" },
    { id: 3, documentId: "rev00000000000000000003c", tenant: null, documentRef: "art-3", contentType: "api::article.article", title: "no workspace", stage: "in_review", createdAt: "2026-05-01T01:00:00.000Z", updatedAt: "2026-05-01T01:00:00.000Z" },
  ],
  "api::release.release": [
    { id: 1, documentId: "rel00000000000000000001a", tenant: "acme", name: "Quarterly", state: "done", scheduledAt: "2026-11-04T01:00:00.000Z", publishedAt: "2026-11-04T01:00:07.000Z", items: [{ contentType: "api::article.article", documentRef: "art-1", title: "A" }, { contentType: "wp:post", documentRef: "12", title: "B" }], note: "ok", createdAt: "2026-11-01T01:00:00.000Z", updatedAt: "2026-11-04T01:00:07.000Z" },
    { id: 2, documentId: "rel00000000000000000002b", tenant: "initech", name: "Draft", state: "draft", scheduledAt: null, publishedAt: null, items: [], createdAt: "2026-11-05T01:00:00.000Z", updatedAt: "2026-11-05T01:00:00.000Z" },
  ],
  "api::page-template.page-template": [
    { id: 1, documentId: "tpl00000000000000000001a", tenantKey: "acme", key: "hero", name: "Hero", blocks: [{ type: "hero" }], publishedAt: "2026-10-01T01:00:00.000Z", createdAt: "2026-10-01T01:00:00.000Z", updatedAt: "2026-10-01T01:00:00.000Z" },
  ],
  "api::page-version.page-version": Array.from({ length: 450 }, (_, i) => ({ id: i + 1, documentId: "ver" + String(i + 1).padStart(21, "0"), tenantKey: i % 2 ? "initech" : "acme", documentRef: "p" + (i % 5), label: "v" + i, snapshot: { n: i }, createdAt: "2026-10-01T01:00:00.000Z", updatedAt: "2026-10-01T01:00:00.000Z" })),
  "api::agent-thread.agent-thread": [
    { id: 1, documentId: "thr00000000000000000001a", tenantKey: "acme", ownerEmail: "editor@acme.local", title: "Thread", messages: [{ role: "user", content: "hi" }], createdAt: "2026-10-02T01:00:00.000Z", updatedAt: "2026-10-02T02:00:00.000Z" },
  ],
  // C3's rest, moved only with --types
  "api::field-policy.field-policy": [
    { id: 1, documentId: "fpl00000000000000000001a", role: "Author", contentType: "api::article.article", hidden: ["seo"], readonly: ["slug"], createdAt: "2026-10-05T01:00:00.000Z", updatedAt: "2026-10-05T01:00:00.000Z" },
  ],
  // the drafts, as Strapi 5's content-manager lists a type with drafts: publishedAt empty, and each with its status
  "api::menu-item.menu-item": [
    { id: 1, documentId: "mnu00000000000000000001a", tenant: "acme", label: "บริการ", labelEn: "Services", url: "/services", order: 1, openNewTab: false, megaMenu: null, publishedAt: null, status: "published", createdAt: "2026-10-06T01:00:00.000Z", updatedAt: "2026-10-06T01:00:00.000Z" },
    { id: 2, documentId: "mnu00000000000000000002b", tenant: "initech", label: "ข่าว", url: "/news", order: 2, publishedAt: null, status: "draft", createdAt: "2026-10-06T01:00:00.000Z", updatedAt: "2026-10-06T01:00:00.000Z" },
    // published, then changed and not published again
    { id: 4, documentId: "mnu00000000000000000003c", tenant: "acme", label: "ติดต่อเรา (ใหม่)", url: "/contact-us", order: 3, openNewTab: false, megaMenu: null, publishedAt: null, status: "modified", createdAt: "2026-10-07T01:00:00.000Z", updatedAt: "2026-11-20T01:00:00.000Z" },
  ],
  "api::tenant.tenant": [
    { id: 7, documentId: "tnt00000000000000000007a", key: "acme", name: "ACME", engine: "strapi", plan: "pro", adminEmails: ["editor@acme.local"], features: { agent: { level: "draft" } }, createdAt: "2026-09-01T01:00:00.000Z", updatedAt: "2026-11-01T01:00:00.000Z" },
  ],
  // C5's visitors' rows and the agent's schedules, also only with --types
  "api::consent-log.consent-log": [
    // ipAddress stands for anything a Strapi row might carry that a new choice would not keep
    { id: 1, documentId: "csl00000000000000000001a", tenant: "acme", consentId: "c-1", action: "accept_all", categories: { necessary: true, analytics: true }, language: "th", path: "/" + "ก".repeat(600), userAgent: "Mozilla/5.0", ipAddress: "203.0.113.9", createdAt: "2026-11-10T01:00:00.000Z", updatedAt: "2026-11-10T01:00:00.000Z" },
    { id: 2, documentId: "csl00000000000000000002b", tenant: "initech", consentId: "c-2", action: "reject_all", categories: { necessary: true }, language: "en", path: "/en", userAgent: null, createdAt: "2026-11-11T01:00:00.000Z", updatedAt: "2026-11-11T01:00:00.000Z" },
    { id: 3, documentId: "csl00000000000000000003c", tenant: "acme", consentId: "c-3", action: null, categories: null, language: "th", path: "/", createdAt: "2026-11-12T01:00:00.000Z", updatedAt: "2026-11-12T01:00:00.000Z" },
  ],
  "api::search-stat.search-stat": [
    { id: 1, documentId: "sst00000000000000000001a", tenant: "acme", query: "ภาษี", locale: "th", count: 5, results: 3, zeroCount: 1, lastAt: "2026-11-20T01:00:00.000Z", createdAt: "2026-11-01T01:00:00.000Z", updatedAt: "2026-11-20T01:00:00.000Z" },
    { id: 2, documentId: "sst00000000000000000002b", tenant: "acme", query: "Tax  Form", locale: "en", count: 2, results: 7, zeroCount: 0, lastAt: "2026-11-21T01:00:00.000Z", createdAt: "2026-11-02T01:00:00.000Z", updatedAt: "2026-11-21T01:00:00.000Z" },
    // the same query once normalised (a row from before Strapi normalised): merged into the one above
    { id: 3, documentId: "sst00000000000000000003c", tenant: "acme", query: "tax form", locale: "en", count: 1, results: 9, zeroCount: 0, lastAt: "2026-11-22T01:00:00.000Z", createdAt: "2026-11-03T01:00:00.000Z", updatedAt: "2026-11-22T01:00:00.000Z" },
    { id: 4, documentId: "sst00000000000000000004d", tenant: "initech", query: "ค่าไฟ", locale: "th", count: 4, results: 0, zeroCount: 4, lastAt: "2026-11-23T01:00:00.000Z", createdAt: "2026-11-04T01:00:00.000Z", updatedAt: "2026-11-23T01:00:00.000Z" },
    // what looks like personal data never enters the control plane's statistics
    { id: 5, documentId: "sst00000000000000000005e", tenant: "initech", query: "somchai@example.com", locale: "th", count: 1, results: 0, zeroCount: 1, lastAt: "2026-11-24T01:00:00.000Z", createdAt: "2026-11-05T01:00:00.000Z", updatedAt: "2026-11-24T01:00:00.000Z" },
    { id: 6, documentId: "sst00000000000000000006f", tenant: "initech", query: "081-234-5678", locale: "th", count: 2, results: 0, zeroCount: 2, lastAt: "2026-11-24T01:00:00.000Z", createdAt: "2026-11-06T01:00:00.000Z", updatedAt: "2026-11-24T01:00:00.000Z" },
  ],
  "api::agent-schedule.agent-schedule": [
    { id: 1, documentId: "sch00000000000000000001a", tenantKey: "acme", ownerEmail: "editor@acme.local", ownerUserId: "u-1", engine: "strapi", name: "Weekly digest", template: "digest", params: { topic: "news" }, lang: "th", recurrence: { freq: "weekly", byWeekday: [1], hour: 9, minute: 0, tz: "Asia/Bangkok" }, enabled: true, nextRunAt: "2030-01-07T02:00:00.000Z", lastRunAt: "2026-11-30T02:00:00.000Z", lastJobId: "job-9", countedJobId: "job-9", consecutiveFailures: 0, authorizedAt: "2026-11-01T01:00:00.000Z", authorizedUntil: "2027-01-30T01:00:00.000Z", requiredLevel: "draft", policySnapshot: { level: "draft" }, budget: { maxSteps: 10 }, runSeq: 17, createdAt: "2026-10-01T01:00:00.000Z", updatedAt: "2026-11-30T02:00:05.000Z" },
    { id: 2, documentId: "sch00000000000000000002b", tenantKey: "initech", ownerEmail: "ops@initech.local", ownerUserId: "u-2", name: "Daily report", template: "report", recurrence: { freq: "daily", hour: 6, minute: 30, tz: "Asia/Bangkok" }, enabled: false, disabledReason: "failures", disabledAt: "2026-11-15T00:00:00.000Z", consecutiveFailures: 3, nextRunAt: null, requiredLevel: "draft", runSeq: 4, createdAt: "2026-10-02T01:00:00.000Z", updatedAt: "2026-11-15T00:00:00.000Z" },
    // came due while Studio switched its queue over: runs at the control plane's next tick
    { id: 3, documentId: "sch00000000000000000003c", tenantKey: "acme", ownerEmail: "editor@acme.local", ownerUserId: "u-1", name: "Monthly", template: "digest", recurrence: { freq: "monthly", byMonthDay: 1, hour: 7, minute: 0, tz: "Asia/Bangkok" }, enabled: true, nextRunAt: "2026-12-01T00:00:00.000Z", requiredLevel: "draft", runSeq: 2, createdAt: "2026-10-03T01:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" },
  ],
};
// the published versions of a type with drafts (status=published): ids of their own, and the time each was published
const publishedRows = {
  "api::menu-item.menu-item": [
    { id: 3, documentId: "mnu00000000000000000001a", tenant: "acme", label: "บริการ", labelEn: "Services", url: "/services", order: 1, openNewTab: false, megaMenu: null, publishedAt: "2026-10-06T01:00:00.000Z", status: "published", createdAt: "2026-10-06T01:00:00.000Z", updatedAt: "2026-10-06T01:00:00.000Z" },
    { id: 5, documentId: "mnu00000000000000000003c", tenant: "acme", label: "ติดต่อเรา", url: "/contact", order: 3, openNewTab: false, megaMenu: null, publishedAt: "2026-10-07T01:00:00.000Z", status: "modified", createdAt: "2026-10-07T01:00:00.000Z", updatedAt: "2026-10-07T01:00:00.000Z" },
  ],
};
const broken = new Set();
const fake = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.method === "POST" && u.pathname === "/admin/login") return json({ data: { token: "jwt-fake" } });
  if (u.pathname === "/api/tenants/keys") return json({ data: [{ key: "acme" }, { key: "initech" }] });
  if (!/^Bearer jwt-fake$/.test(req.headers.authorization || "")) return json({ error: "no" }, 401);
  const m = /^\/content-manager\/collection-types\/([^/]+)$/.exec(u.pathname);
  if (!m || !(decodeURIComponent(m[1]) in strapiRows)) return json({ error: "nope" }, 404);
  const uid = decodeURIComponent(m[1]);
  if (broken.has(uid)) return json({ error: "boom" }, 500);
  const tenant = u.searchParams.get("filters[tenant][key][$eq]");
  const versions = u.searchParams.get("status") === "published" && publishedRows[uid] ? publishedRows[uid] : strapiRows[uid];
  const all = versions.filter((r) => (tenant ? r.tenant === tenant : true));
  const page = Number(u.searchParams.get("page") || 1), size = Number(u.searchParams.get("pageSize") || 25);
  // a relation comes back as a summary, not a comparable value: the tool must not rely on it
  json({ results: all.slice((page - 1) * size, page * size).map(({ tenant: t, ...r }) => (t === undefined ? r : { ...r, tenant: t ? { count: 1 } : { count: 0 } })), pagination: { page, pageSize: size, pageCount: Math.max(1, Math.ceil(all.length / size)), total: all.length } });
});
await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
const STRAPI = `http://127.0.0.1:${fake.address().port}`;

const dir = mkdtempSync(join(tmpdir(), "webx-migrate-records-"));
const server = spawn(exe, ["--port", PORT, "--db", join(dir, "control.db")], { env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE }, stdio: ["ignore", "ignore", "inherit"] });
const stopped = new Promise((ok) => server.on("exit", ok));
// asynchronous on purpose: the fake Strapi lives in this process, so a blocking call here would leave it unable to answer the tool
const run = (...args) => new Promise((ok) => {
  const child = spawn(process.execPath, [join(root, "tools", "migrate-records.mjs"), ...args], { env: { ...process.env, STRAPI_URL: STRAPI, STRAPI_ADMIN_EMAIL: "a@b.c", STRAPI_ADMIN_PASSWORD: "x", WEBX_CONTROL_URL: BASE, WEBX_CONTROL_SERVICE_TOKEN: SERVICE } });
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

  const dry = await run("--dry-run");
  check("a dry run reads and reports, and writes nothing", dry.code === 0 && /review: 2 row\(s\) in Strapi, nothing written; 1 row\(s\) had no tenant and were left/.test(dry.out) && /release: 2 row\(s\) in Strapi, nothing written/.test(dry.out) && (await read("review", "rev00000000000000000001a")) === null && (await list("page-version")).length === 0, dry.out + dry.err);

  const first = await run();
  check("a run moves every type and reports the review that had no workspace", first.code === 0 && /review: read 2: 2 added, 0 already there; 1 row\(s\) had no tenant and were left/.test(first.out) && /release: read 2: 2 added, 0 already there/.test(first.out) && /page-template: read 1: 1 added/.test(first.out) && /agent-thread: read 1: 1 added/.test(first.out), first.out + first.err);
  check("page versions are read a page at a time and all arrive", /page-version: read 450: 450 added, 0 already there/.test(first.out) && (await list("page-version")).length === 450, first.out);

  const r1 = await read("review", "rev00000000000000000001a");
  check("a review keeps its id, fields, JSON and times, and names its workspace by key", r1 && r1.tenantKey === "acme" && r1.documentRef === "art-1" && r1.contentType === "api::article.article" && r1.title === "ตรวจบทความ" && r1.stage === "in_review" && r1.note === "โปรดตรวจ" && r1.history[0].to === "in_review" && r1.createdAt === "2026-11-01T01:00:00.000Z" && r1.updatedAt === "2026-11-02T01:00:00.000Z", JSON.stringify(r1));
  check("the relation summary and Strapi's own bookkeeping are not carried", r1 && r1.tenant === undefined && r1.createdBy === undefined && r1.publishedAt === undefined, JSON.stringify(r1));
  const r2 = await read("review", "rev00000000000000000002b");
  check("another workspace's review keeps its payload and its own key", r2 && r2.tenantKey === "initech" && r2.payload.fields.title === "Hello" && r2.kind === "translation" && r2.stage === "approved", JSON.stringify(r2));
  check("the review of no workspace was not guessed at", (await read("review", "rev00000000000000000003c")) === null);

  const l1 = await read("release", "rel00000000000000000001a");
  check("a release keeps its items, state, schedule and the time it was published", l1 && l1.tenantKey === "acme" && l1.name === "Quarterly" && l1.state === "done" && l1.scheduledAt === "2026-11-04T01:00:00.000Z" && l1.publishedAt === "2026-11-04T01:00:07.000Z" && l1.items.length === 2 && l1.items[1].contentType === "wp:post" && l1.items[1].documentRef === "12", JSON.stringify(l1));
  const l2 = await read("release", "rel00000000000000000002b");
  check("a draft release stays a draft in its own workspace", l2 && l2.tenantKey === "initech" && l2.state === "draft" && l2.items.length === 0, JSON.stringify(l2));

  const t1 = await read("page-template", "tpl00000000000000000001a");
  check("a page template moves as it is (its key is its own field) without Strapi's publication time", t1 && t1.tenantKey === "acme" && t1.key === "hero" && t1.blocks[0].type === "hero" && t1.publishedAt === undefined, JSON.stringify(t1));

  check("the control plane scopes what moved by workspace", (await list("review", "tenantKey:eq:initech")).length === 1 && (await list("release", "tenantKey:eq:acme")).length === 1 && (await list("page-version", "tenantKey:eq:acme")).length === 225);

  const again = await run();
  check("run again it skips what is there", again.code === 0 && /review: read 2: 0 added, 2 already there/.test(again.out) && /release: read 2: 0 added, 2 already there/.test(again.out) && /page-version: read 450: 0 added, 450 already there/.test(again.out), again.out + again.err);

  const filed = await run("--default-tenant", "acme");
  const r3 = await read("review", "rev00000000000000000003c");
  check("--default-tenant files the review that had no workspace", filed.code === 0 && r3?.tenantKey === "acme" && /1 row\(s\) had no tenant \(filed under acme\)/.test(filed.out), filed.out + filed.err);

  // C3's rest: only when named, one type or more at a time
  check("without --types, C3's rest stays in Strapi", (await list("field-policy")).length === 0 && (await list("menu-item")).length === 0 && (await list("tenant")).length === 0);
  const menuDry = await run("--dry-run", "--types", "menu-item");
  check("a dry run says which menu items have changes not yet published", menuDry.code === 0 && /menu-item: 3 row\(s\) in Strapi, nothing written; 1 had changes not yet published, which were not copied \(publish or discard them in Studio first\)/.test(menuDry.out) && (await list("menu-item")).length === 0, menuDry.out + menuDry.err);
  const later = await run("--types", "field-policy,menu-item,tenant");
  check("--types moves exactly the types it names", later.code === 0 && /field-policy: read 1: 1 added/.test(later.out) && /menu-item: read 3: 3 added, 0 already there; 1 had changes not yet published/.test(later.out) && /tenant: read 1: 1 added/.test(later.out) && !/review:/.test(later.out), later.out + later.err);
  const fp = await read("field-policy", "fpl00000000000000000001a");
  check("a field policy moves as it is", fp && fp.role === "Author" && fp.contentType === "api::article.article" && fp.hidden[0] === "seo" && fp.readonly[0] === "slug", JSON.stringify(fp));
  const m1 = await read("menu-item", "mnu00000000000000000001a"), m2 = await read("menu-item", "mnu00000000000000000002b"), m3 = await read("menu-item", "mnu00000000000000000003c");
  check("a published menu item is copied as published, in its own workspace", m1?.tenantKey === "acme" && m1.publishedAt === "2026-10-06T01:00:00.000Z" && m1.labelEn === "Services" && m1.status === undefined, JSON.stringify(m1));
  check("one never published is copied as its draft, unpublished", m2?.tenantKey === "initech" && m2.label === "ข่าว" && m2.publishedAt === null, JSON.stringify(m2));
  check("one changed since it was published is copied as the public sites show it, not as the draft", m3?.tenantKey === "acme" && m3.label === "ติดต่อเรา" && m3.url === "/contact" && m3.publishedAt === "2026-10-07T01:00:00.000Z", JSON.stringify(m3));
  const t7 = await read("tenant", "tnt00000000000000000007a");
  check("a workspace's record keeps Strapi's id, which the engines' content names it by", t7?.strapiId === 7 && t7.key === "acme" && t7.plan === "pro" && t7.features.agent.level === "draft" && t7.adminEmails[0] === "editor@acme.local", JSON.stringify(t7));
  // the public route answers for a registered workspace only (D9)
  await fetch(`${BASE}/admin/tenants/acme`, { method: "PUT", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ engine: "strapi", publicTemplate: "gov-portal" }) });
  const pub = await fetch(`${BASE}/api/menu-items?tenant=acme`).then((r) => r.json());
  check("the public sites' route gives a workspace's published menu items", pub.data.map((x) => x.label).join() === "บริการ,ติดต่อเรา" && (await fetch(`${BASE}/api/menu-items?tenant=nowhere`)).status === 404, JSON.stringify(pub));
  check("an unknown type is refused before anything moves", (await run("--types", "menu-items")).code === 2);

  // C5: cookie choices, search statistics and schedules, only when named
  const schedule = async (id) => { const r = await control("GET", `/schedules/${id}`); return r.ok ? (await r.json()).data : null; };
  const consent = async (q = "") => (await (await control("GET", `/consent/summary${q}`)).json()).data;
  check("without --types they stay in Strapi", (await list("consent-log")).length === 0 && (await list("search-stat")).length === 0 && (await schedule("sch00000000000000000001a")) === null);
  await fetch(`${BASE}/admin/tenants/initech`, { method: "PUT", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ engine: "strapi", publicTemplate: "gov-portal" }) });
  // the public site already posts its searches here (PUBLIC_CONTROL_URL) when Strapi's counts are brought over
  const logged = await fetch(`${BASE}/api/search-stats/log?tenant=acme`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: "ภาษี", locale: "th", results: 2 }) });
  check("a visitor's search is counted here first", logged.status === 204 && (await list("search-stat", "tenantKey:eq:acme"))[0]?.count === 1, String(logged.status));
  const c5 = await run("--types", "consent-log,search-stat,agent-schedule");
  check("the cookie choices move, and the one a visitor's post would not have been taken with is said and left", c5.code === 0 && /consent-log: read 3: 2 added, 0 already there; 1 refused and left in Strapi \(csl00000000000000000003c: action is required\)/.test(c5.out), c5.out + c5.err);
  check("Strapi's search counts are merged, and what looks like personal data is not taken", /search-stat: read 6: 2 added, 2 merged into a query already counted, 0 counted more since, 0 already there, 2 not taken \(empty or like personal data\), 0 over the workspace's cap/.test(c5.out), c5.out);
  check("the schedules move", /agent-schedule: read 3: 3 added, 0 already there/.test(c5.out), c5.out);

  const k1 = await read("consent-log", "csl00000000000000000001a"), k2 = await read("consent-log", "csl00000000000000000002b");
  check("a cookie choice keeps its id, workspace, times and what a new one keeps, cut at the same limits", k1 && k1.tenantKey === "acme" && k1.action === "accept_all" && k1.consentId === "c-1" && k1.categories.analytics === true && k1.language === "th" && [...k1.path].length === 512 && k1.userAgent === "Mozilla/5.0" && k1.createdAt === "2026-11-10T01:00:00.000Z" && k1.updatedAt === "2026-11-10T01:00:00.000Z" && k2?.tenantKey === "initech" && k2.userAgent === undefined, JSON.stringify([k1, k2]));
  check("nothing else of Strapi's row is kept", k1 && k1.ipAddress === undefined && k1.tenant === undefined && k1.publishedAt === undefined, JSON.stringify(k1));
  check("the refused choice is not here", (await read("consent-log", "csl00000000000000000003c")) === null);
  check("each copied choice is marked as Strapi's", k1?.engineCopy === "strapi" && k2?.engineCopy === "strapi");
  const allConsent = await consent(), ownConsent = await consent("?exceptEngineCopies=strapi"), acmeConsent = await consent("?tenant=acme");
  check("the consent summary counts the copies, and leaves them out for Strapi, which counts its own", allConsent.total === 2 && allConsent.accept === 1 && allConsent.reject === 1 && ownConsent.total === 0 && acmeConsent.total === 1, JSON.stringify([allConsent, ownConsent, acmeConsent]));

  const acmeStats = await list("search-stat", "tenantKey:eq:acme"), initechStats = await list("search-stat", "tenantKey:eq:initech");
  const tax = acmeStats.find((r) => r.query === "ภาษี"), form = acmeStats.find((r) => r.query === "tax form");
  check("a query counted here and in Strapi is one row with both counts, the result count of the latest search", tax && tax.count === 6 && tax.zeroCount === 1 && tax.results === 2 && tax.locale === "th" && tax.createdAt === "2026-11-01T01:00:00.000Z", JSON.stringify(tax));
  check("two of Strapi's rows for one normalised query are one row here, keeping its language", form && form.count === 3 && form.results === 9 && form.locale === "en" && form.lastAt === "2026-11-22T01:00:00.000Z" && acmeStats.length === 2, JSON.stringify(acmeStats));
  check("nothing that looks like personal data is in the statistics", initechStats.map((r) => r.query).join() === "ค่าไฟ" && initechStats[0].zeroCount === 4, JSON.stringify(initechStats));
  const native = await list("search-stat", "tenantKey:eq:acme", "engineCopy:ne:strapi");
  check("the view without Strapi's part has only what was counted here", native.length === 1 && native[0].query === "ภาษี" && native[0].count === 1 && native[0].zeroCount === 0, JSON.stringify(native));

  const s1 = await schedule("sch00000000000000000001a"), s2 = await schedule("sch00000000000000000002b");
  check("a schedule keeps its id, run sequence, next run, times and every other field", s1 && s1.tenantKey === "acme" && s1.ownerEmail === "editor@acme.local" && s1.runSeq === 17 && s1.nextRunAt === "2030-01-07T02:00:00.000Z" && s1.enabled === true && s1.recurrence.byWeekday[0] === 1 && s1.ownerUserId === "u-1" && s1.lastJobId === "job-9" && s1.authorizedUntil === "2027-01-30T01:00:00.000Z" && s1.budget.maxSteps === 10 && s1.createdAt === "2026-10-01T01:00:00.000Z" && s1.updatedAt === "2026-11-30T02:00:05.000Z", JSON.stringify(s1));
  check("a schedule that was off stays off, with why", s2 && s2.enabled === false && s2.nextRunAt === null && s2.disabledReason === "failures" && s2.runSeq === 4 && s2.consecutiveFailures === 3, JSON.stringify(s2));
  const due = (await (await control("GET", "/schedules/due")).json()).schedules.map((s) => s.documentId);
  check("one that came due in between is due here, and only that one", due.join() === "sch00000000000000000003c", JSON.stringify(due));

  // Studio changes a schedule here; Strapi counts more searches; nothing about the choices changes
  await control("PUT", "/schedules/sch00000000000000000001a", { name: "Renamed" });
  Object.assign(strapiRows["api::search-stat.search-stat"][0], { count: 8, zeroCount: 2, lastAt: "2026-11-28T01:00:00.000Z", updatedAt: "2026-11-28T01:00:00.000Z" });
  const c5again = await run("--types", "consent-log,search-stat,agent-schedule");
  check("run again, the choices are skipped", c5again.code === 0 && /consent-log: read 3: 0 added, 2 already there; 1 refused/.test(c5again.out), c5again.out + c5again.err);
  check("run again, only what Strapi counted since is added", /search-stat: read 6: 0 added, 0 merged into a query already counted, 1 counted more since, 3 already there, 2 not taken/.test(c5again.out) && (await list("search-stat", "tenantKey:eq:acme")).find((r) => r.query === "ภาษี")?.count === 9 && (await list("search-stat", "tenantKey:eq:acme", "engineCopy:ne:strapi"))[0]?.count === 1 && (await list("search-stat", "tenantKey:eq:acme")).find((r) => r.query === "tax form")?.count === 3, c5again.out);
  const s1again = await schedule("sch00000000000000000001a");
  check("run again, a schedule already here is skipped, never overwritten", /agent-schedule: read 3: 0 added, 3 already there/.test(c5again.out) && s1again?.name === "Renamed" && s1again.runSeq === 18, c5again.out + JSON.stringify(s1again));
  // with no token, or the operator's admin token: refused
  const as = (token, method, path) => fetch(`${BASE}/internal${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === "DELETE" ? undefined : "[]" });
  const refusedWrites = [];
  for (const token of [null, ADMIN]) {
    for (const [method, path] of [["POST", "/records/search-stat/import"], ["POST", "/schedules/import"], ["POST", "/records/consent-log/import"], ["PUT", "/records/consent-log/csl00000000000000000001a/engine-copy"], ["DELETE", "/records/consent-log/csl00000000000000000001a/engine-copy"]]) {
      refusedWrites.push((await as(token, method, path)).status);
    }
  }
  check("the import and mark routes need the service token", refusedWrites.every((s) => s === 401), JSON.stringify(refusedWrites));
  check("a mark for an engine the control plane does not know is refused, and one for a row not here is a 404", (await control("PUT", "/records/consent-log/csl00000000000000000001a/engine-copy", { engine: "wordpress" })).status === 400 && (await control("PUT", "/records/consent-log/csl0000000000000000000zz/engine-copy", { engine: "strapi" })).status === 404 && (await read("consent-log", "csl00000000000000000001a"))?.engineCopy === "strapi");

  // a page that cannot be read stops that type, says why, and exits non-zero; the other types still move
  strapiRows["api::release.release"].push({ id: 3, documentId: "rel00000000000000000003c", tenant: "acme", name: "Later", state: "draft", items: [], createdAt: "2026-11-06T01:00:00.000Z", updatedAt: "2026-11-06T01:00:00.000Z" });
  strapiRows["api::page-template.page-template"].push({ id: 2, documentId: "tpl00000000000000000002b", tenantKey: "initech", key: "wide", name: "Wide", createdAt: "2026-10-03T01:00:00.000Z", updatedAt: "2026-10-03T01:00:00.000Z" });
  broken.add("api::review.review");
  const bad = await run();
  check("a type that cannot be read fails the run, is named on stderr, and the others still move", bad.code === 1 && /review: reading page 1 of acme: HTTP 500/.test(bad.err) && /release: read 3: 1 added, 2 already there/.test(bad.out) && /page-template: read 2: 1 added, 1 already there/.test(bad.out) && (await read("release", "rel00000000000000000003c"))?.tenantKey === "acme", bad.out + bad.err);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill("SIGTERM");
  await stopped;
  fake.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwebx-control records migration: all checks passed");
process.exitCode = failures ? 1 : 0;
