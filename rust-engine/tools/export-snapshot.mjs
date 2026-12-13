#!/usr/bin/env node
// Snapshot exporter (rust-engine plan, milestone 2). Reads every publicly
// readable collection from a running Strapi through its own REST API, once per
// tenant and locale, and writes one JSON file the Rust engine serves from.
//
//   node tools/export-snapshot.mjs [--strapi http://localhost:1337] [--out snapshot/snapshot.json]
//
// Going through REST (not the database) means Strapi's own tenant scoping,
// draft/publish filter and public permissions decide what is in the snapshot:
// the engine never sees anything an anonymous visitor could not read.
//
// Each entry is exported with "one level inside" populated: media and
// relations, and components / dynamic zones with `populate=*` inside them.
// That is the deepest shape public-site asks for; the engine trims it down to
// whatever a request's `populate` names. The schema map (which attributes are
// media, relations, components or dynamic zones) comes from content-model/
// (schema-map.mjs), so the engine knows what to trim.
//
// This is a copy of what visitors can read, for builds. Moving a workspace into
// the engine, drafts and files included, is export-tenant.mjs.
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { schemaMap, exportPopulate } from "./schema-map.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const STRAPI = arg("strapi", process.env.STRAPI_URL || "http://localhost:1337").replace(/\/$/, "");
const OUT = resolve(arg("out", join(here, "..", "snapshot", "snapshot.json")));
// the content model (../content-model, decision D5): api/<api>/<type>/schema.json, components/<category>/<name>.json
const MODEL = resolve(arg("model", join(here, "..", "..", "content-model")));
const LOCALES = ["th", "en"];
const PAGE = 100; // Strapi's maxLimit (config/api.ts)

const { types, components } = schemaMap(MODEL);

// ---- fetch --------------------------------------------------------------
async function getJson(path) {
  const r = await fetch(STRAPI + path, { headers: { Accept: "application/json" } });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

async function exportCollection(plural, tenant, locale) {
  const pop = exportPopulate(types[plural]);
  const rows = [];
  for (let page = 1; ; page++) {
    const q = `?tenant=${encodeURIComponent(tenant)}&locale=${locale}&sort=id:asc&pagination[pageSize]=${PAGE}&pagination[page]=${page}` + (pop ? "&" + pop : "");
    const r = await getJson(`/api/${plural}${q}`);
    if (r.status !== 200) return { status: r.status, rows: null };
    rows.push(...(r.body.data || []));
    const pc = r.body.meta?.pagination?.pageCount || 1;
    if (page >= pc) break;
  }
  return { status: 200, rows };
}

const keys = await getJson("/api/tenants/keys");
if (keys.status !== 200) { console.error(`[export] ${STRAPI}/api/tenants/keys -> HTTP ${keys.status}`); process.exit(1); }
const tenantKeys = (keys.body.data || []).map((t) => t.key).filter(Boolean);
// The default tenant is Strapi's own (strapi-cms/src/utils/default-tenant.ts): the one it gives a request that names
// none, asked from a host no tenant has. A Strapi that does not answer that leaves the first tenant it lists.
const own = await getJson("/api/tenants/resolve?host=none.invalid");
const ownKey = own.status === 200 ? own.body?.data?.key : null;
const DEFAULT_TENANT = tenantKeys.includes(ownKey) ? ownKey : tenantKeys[0];

const special = { "tenants/keys": keys.body, "tenants/resolve": {} };
for (const t of tenantKeys) {
  const r = await getJson(`/api/tenants/resolve?tenant=${encodeURIComponent(t)}&locale=th`);
  if (r.status === 200) special["tenants/resolve"][t] = r.body;
}

const data = {};
const skipped = [];
let count = 0;
for (const plural of Object.keys(types).sort()) {
  for (const tenant of tenantKeys) {
    for (const locale of LOCALES) {
      const r = await exportCollection(plural, tenant, locale);
      if (r.rows === null) { if (!data[plural]) skipped.push(`${plural} (HTTP ${r.status})`); break; }
      ((data[plural] ||= {})[tenant] ||= {})[locale] = r.rows;
      count += r.rows.length;
    }
    if (!data[plural]) break; // not public: no need to try every tenant
  }
}
// Only public types stay in the schema map.
for (const p of Object.keys(types)) if (!data[p]) delete types[p];

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({
  format: 1, exportedAt: new Date().toISOString(), source: STRAPI, defaultTenant: DEFAULT_TENANT,
  tenants: tenantKeys, locales: LOCALES, schema: { types, components }, special, data,
}));
console.log(`[export] ${Object.keys(data).length} collection(s), ${tenantKeys.length} tenant(s), ${count} row(s) -> ${OUT}`);
if (skipped.length) console.log(`[export] not public, skipped: ${skipped.join(", ")}`);
