#!/usr/bin/env node
// Moves page templates, page versions, the agent's threads, reviews and releases from Strapi into
// webx-control (track C3), and when named with --types the rest of C3's types and C5's cookie choices, search statistics
// and schedules (below). Safe to run again: rows keep their documentId, and ones already imported are skipped.
//
//   STRAPI_URL=http://localhost:1337 STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... \
//   WEBX_CONTROL_URL=http://localhost:1400 WEBX_CONTROL_SERVICE_TOKEN=... \
//     node tools/migrate-records.mjs [--dry-run] [--default-tenant <key>] [--types <collection>,...]
//
// Run it before switching Studio over (WEBX_CONTROL_URL + WEBX_CONTROL_SERVICE_TOKEN),
// so the templates (and threads, reviews, releases) are there when it does. Reads through Strapi's
// content-manager as a super admin.
//
// Reviews and releases carry a `tenant` relation in Strapi, where the control plane keeps the workspace's key (`tenantKey`).
// The key of each row is found by asking Strapi for the rows of each workspace (the keys come from /api/tenants/keys). A row
// that no workspace's filter reaches (one made before rows were stamped with their workspace) is reported and left in Strapi;
// --default-tenant files such rows under that workspace instead.
//
// C3's rest (2026-12-01): field policies, menu items and the workspaces' own records move only when named, one at a time, before
// the operator names the same in WEBX_CONTROL_HOLDS (Studio, Strapi, the public site's build):
//     node tools/migrate-records.mjs --types field-policy,menu-item,tenant
// A menu item keeps its publishedAt (the public sites show the published ones), a workspace's record Strapi's id as strapiId (the
// engines' content names it by that, until C6). Without --types the five types above move, as before.
// Menu items have drafts in Strapi and one version here. The content-manager lists the drafts (publishedAt empty), so an item
// with a published version is copied as that version (its fields and publishedAt: the public sites show the same items), and one
// never published as its draft. An item whose draft has changes not yet published is reported: those changes are not copied, so
// publish or discard them in Studio before the copy.
//
// C5's visitors' rows and the agent's schedules (2026-12-05), also only when named:
//     node tools/migrate-records.mjs --types consent-log,search-stat     once the public site posts to webx-control (PUBLIC_CONTROL_URL)
//     node tools/migrate-records.mjs --types agent-schedule              right after Studio's WEBX_CONTROL_QUEUE=1, see below
//  - consent-log: a cookie choice keeps its documentId and times and only what webx-control keeps of a new one, cut at the same
//    limits (visitors.rs); one a visitor's post would not have been taken with (no action, say) is reported and left in Strapi.
//    Strapi keeps its rows, so each copy is marked as one (`engineCopy: "strapi"`): Strapi's analytics and form export count
//    Strapi's table and leave the copies out of webx-control's numbers, and Studio's list leaves them out while it reads Strapi,
//    so a choice is counted once before WEBX_CONTROL_OWNS=1, after it and after a rollback.
//  - search-stat: Strapi's per-query counts are merged into webx-control's (search_stats.rs): each Strapi row once, a rerun adding
//    only what that row has counted since, so run it again just before WEBX_CONTROL_OWNS=1 to take what Strapi counted after the first
//    run. A query that looks like personal data, or one new to a workspace that already keeps 20,000, is not taken. What came from
//    Strapi is kept apart, and Studio's search insights leave it out while they also read Strapi's own counts.
//  - agent-schedule: a schedule keeps its documentId, runSeq, nextRunAt, whether it is on and every other field; one already in
//    webx-control is skipped, never overwritten. Jobs are not copied. The order: let Strapi's queue drain (no job queued, running or
//    paused that still matters), set Studio's WEBX_CONTROL_QUEUE=1 (from then on its tick reads webx-control, and Strapi's schedules
//    stop moving), then run this at once: a schedule that came due meanwhile runs at the next tick, and none runs twice, because
//    the copy is taken after Strapi stopped advancing them.
// These read Strapi's content-manager, which answers 410 for them once Strapi has WEBX_CONTROL_OWNS=1: run them before that.
//
// Exit code: 0 done, 1 something failed (what is said on stderr), 2 a setting is missing.

const FIRST = {
  "api::page-template.page-template": "page-template",
  "api::page-version.page-version": "page-version",
  "api::agent-thread.agent-thread": "agent-thread",
  "api::review.review": "review",
  "api::release.release": "release",
};
// C3's rest and C5's rows: moved only when named with --types
const LATER = {
  "api::field-policy.field-policy": "field-policy",
  "api::menu-item.menu-item": "menu-item",
  "api::tenant.tenant": "tenant",
  "api::consent-log.consent-log": "consent-log",
  "api::search-stat.search-stat": "search-stat",
  "api::agent-schedule.agent-schedule": "agent-schedule",
};
// the types whose rows name their workspace by a relation in Strapi, by a key here
const BY_TENANT = new Set(["api::review.review", "api::release.release", "api::menu-item.menu-item", "api::consent-log.consent-log", "api::search-stat.search-stat"]);
// Strapi's own bookkeeping, not part of the record
const DROP = new Set(["id", "createdBy", "updatedBy", "publishedAt", "locale", "localizations", "status"]);
// a release's publishedAt is when it was published, a menu item's whether it is shown, a search's locale its language: fields of
// the record, not Strapi's
const KEEP = { "api::release.release": ["publishedAt"], "api::menu-item.menu-item": ["publishedAt"], "api::search-stat.search-stat": ["locale"] };
// types with drafts in Strapi: the published version is the record (see the header)
const DRAFTS = new Set(["api::menu-item.menu-item"]);
// what a draft and its published version are compared on: their own fields, not Strapi's bookkeeping or the relation's summary
const NOT_COMPARED = new Set(["id", "createdAt", "updatedAt", "publishedAt", "createdBy", "updatedBy", "status", "locale", "localizations", "tenant"]);
const contentOf = (r) => JSON.stringify(Object.keys(r).filter((k) => !NOT_COMPARED.has(k)).sort().map((k) => [k, r[k] ?? null]));
// a workspace's record keeps Strapi's id, which the engines' content names it by
const STRAPI_ID = new Set(["api::tenant.tenant"]);
// rows Strapi keeps after the copy: marked as copies, so whoever counts Strapi's table next to webx-control's counts them once
const MARKED = new Set(["api::consent-log.consent-log"]);
// where a type's rows are sent, when it is not the records collection's own import
const IMPORT_PATH = { "search-stat": "/internal/records/search-stat/import", "agent-schedule": "/internal/schedules/import" };

/** What one type's import came to, as a line: what the control plane answered, added up over the batches. */
function outcome(collection, t, refused) {
  const n = (k) => t[k] || 0;
  const counts = collection === "search-stat"
    ? `${n("added")} added, ${n("merged")} merged into a query already counted, ${n("updated")} counted more since, ${n("skipped")} already there, ${n("rejected")} not taken (empty or like personal data), ${n("capped")} over the workspace's cap`
    : `${n("added")} added, ${n("skipped")} already there`;
  const shown = refused.slice(0, 20).map((r) => `${r.documentId}: ${r.reason}`).join("; ");
  return counts + (refused.length ? `; ${refused.length} refused and left in Strapi (${shown}${refused.length > 20 ? `; and ${refused.length - 20} more` : ""})` : "");
}

/** The types to move: --types names some (by collection: field-policy, menu-item, tenant, or the first five's), else the first five. */
function typesFromArgs() {
  const i = process.argv.indexOf("--types");
  if (i < 0) return FIRST;
  const want = new Set(String(process.argv[i + 1] || "").split(",").map((s) => s.trim()).filter(Boolean));
  const all = { ...FIRST, ...LATER };
  const picked = Object.fromEntries(Object.entries(all).filter(([, c]) => want.has(c)));
  const unknown = [...want].filter((c) => !Object.values(all).includes(c));
  if (unknown.length || !Object.keys(picked).length) {
    console.error(`--types takes ${Object.values(all).join(", ")}${unknown.length ? ` (not ${unknown.join(", ")})` : ""}`);
    throw Object.assign(new Error(), { exit: 2 });
  }
  return picked;
}
const PAGE = 200;

async function main() {
  const TYPES = typesFromArgs();
  const need = (k) => { const v = process.env[k]; if (!v) { console.error(`${k} is required`); throw Object.assign(new Error(), { exit: 2 }); } return v; };
  const STRAPI = need("STRAPI_URL").replace(/\/$/, "");
  const CONTROL = need("WEBX_CONTROL_URL").replace(/\/$/, "");
  const TOKEN = need("WEBX_CONTROL_SERVICE_TOKEN");
  const EMAIL = need("STRAPI_ADMIN_EMAIL"), PASSWORD = need("STRAPI_ADMIN_PASSWORD");
  const dry = process.argv.includes("--dry-run");
  const dt = process.argv.indexOf("--default-tenant");
  const DEFAULT_TENANT = dt > 0 ? process.argv[dt + 1] : "";
  const SECRET = process.env.STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": process.env.STRAPI_INTERNAL_SECRET } : {};
  // connections are not kept alive: the tool ends as soon as it is done
  const plain = (url, init = {}) => fetch(url, { ...init, headers: { connection: "close", ...(init.headers || {}) } });

  const login = await plain(`${STRAPI}/admin/login`, { method: "POST", headers: { "content-type": "application/json", ...SECRET }, body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  const jwt = (await login.json().catch(() => null))?.data?.token;
  if (!login.ok || !jwt) { console.error(`Strapi login failed (${login.status})`); return 1; }

  let keys = [];
  if ([...BY_TENANT].some((u) => u in TYPES)) {
    keys = (await (await plain(`${STRAPI}/api/tenants/keys`)).json().catch(() => null))?.data?.map((t) => t.key) ?? [];
    if (!keys.length) { console.error("Strapi lists no tenants"); return 1; }
  }

  /** a page of rows at a time, of a content type, optionally only one workspace's, optionally only its published versions */
  async function* pagesOf(uid, tenant, status) {
    for (let page = 1; ; page++) {
      const filter = (tenant ? `&filters[tenant][key][$eq]=${encodeURIComponent(tenant)}` : "") + (status ? `&status=${status}` : "");
      const r = await plain(`${STRAPI}/content-manager/collection-types/${uid}?page=${page}&pageSize=${PAGE}&sort=id:asc${filter}`, { headers: { Authorization: `Bearer ${jwt}`, ...SECRET } });
      if (!r.ok) throw new Error(`reading page ${page}${tenant ? ` of ${tenant}` : ""}: HTTP ${r.status}`);
      const j = await r.json();
      const rows = j.results ?? j.data ?? [];
      if (rows.length) yield rows;
      if (page >= (j.pagination?.pageCount ?? 1) || rows.length === 0) return;
    }
  }

  let failed = false;
  for (const [uid, collection] of Object.entries(TYPES)) {
    const byTenant = BY_TENANT.has(uid);
    const keep = KEEP[uid] || [];
    const clean = (row, tenant) => {
      const doc = Object.fromEntries(Object.entries(row).filter(([k, v]) => v !== undefined && (!DROP.has(k) || keep.includes(k)) && !(byTenant && k === "tenant")));
      if (tenant) doc.tenantKey = tenant;
      if (STRAPI_ID.has(uid)) doc.strapiId = row.id;
      if (MARKED.has(uid)) doc.engineCopy = "strapi";
      return doc;
    };
    let read = 0, unassigned = 0, unpublished = 0;
    const tally = {}, refused = [];
    const seen = new Set();
    // a type with drafts: its published versions by documentId, each draft listed swapped for its published version
    const published = new Map();
    const asRecord = (r) => {
      const pub = published.get(r.documentId);
      if (!pub) return r;
      if (r.status === "modified" || contentOf(r) !== contentOf(pub)) unpublished++;
      return { ...pub, tenant: r.tenant };
    };
    const send = async (docs) => {
      read += docs.length;
      if (!docs.length || dry) return;
      const w = await plain(`${CONTROL}${IMPORT_PATH[collection] || `/internal/records/${collection}/import`}`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(docs) });
      const res = await w.json().catch(() => null);
      if (!w.ok) throw new Error(`import failed: HTTP ${w.status} ${JSON.stringify(res)}`);
      for (const [k, v] of Object.entries(res)) if (typeof v === "number") tally[k] = (tally[k] || 0) + v;
      refused.push(...(res.refused || []));
    };
    try {
      if (DRAFTS.has(uid)) for await (const rows of pagesOf(uid, null, "published")) for (const r of rows) published.set(r.documentId, r);
      if (byTenant) {
        for (const key of keys) {
          for await (const rows of pagesOf(uid, key)) {
            const fresh = rows.filter((r) => !seen.has(r.documentId));
            fresh.forEach((r) => seen.add(r.documentId));
            await send(fresh.map((r) => clean(asRecord(r), key)));
          }
        }
        // rows no workspace's filter reached: reported, and filed under --default-tenant when one is given
        for await (const rows of pagesOf(uid)) {
          const rest = rows.filter((r) => !seen.has(r.documentId));
          rest.forEach((r) => seen.add(r.documentId));
          unassigned += rest.length;
          if (DEFAULT_TENANT) await send(rest.map((r) => clean(asRecord(r), DEFAULT_TENANT)));
        }
      } else {
        for await (const rows of pagesOf(uid)) await send(rows.map((r) => clean(asRecord(r))));
      }
    } catch (e) {
      console.error(`${collection}: ${e.message}`);
      failed = true;
      continue;
    }
    const tail = (!unassigned ? "" : DEFAULT_TENANT ? `; ${unassigned} row(s) had no tenant (filed under ${DEFAULT_TENANT})` : `; ${unassigned} row(s) had no tenant and were left`)
      + (unpublished ? `; ${unpublished} had changes not yet published, which were not copied (publish or discard them in Studio first)` : "");
    console.log(dry ? `${collection}: ${read} row(s) in Strapi, nothing written${tail}` : `${collection}: read ${read}: ${outcome(collection, tally, refused)}${tail}`);
  }
  return failed ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  if (e?.exit) { process.exitCode = e.exit; return; }
  console.error(e?.message || e);
  process.exitCode = 1;
});
