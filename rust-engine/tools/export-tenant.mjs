#!/usr/bin/env node
// One workspace out of Strapi, to move it into the Rust engine: its published entries exactly as Strapi's public API
// serves them (so its site builds the same from the engine), every draft, and its files. Reads only: nothing in Strapi
// changes.
//
//   STRAPI_API_TOKEN=<token> node tools/export-tenant.mjs --tenant acme [--strapi http://localhost:1337] [--out snapshot/move-acme]
//   webx-read-engine move-in --from snapshot/move-acme --db <engine.db> --uploads <folder>            (a dry run)
//   webx-read-engine move-in --from snapshot/move-acme --db <engine.db> --uploads <folder> --apply
//
// The token is for what an anonymous visitor is not meant to get: the drafts and the list of files. Make one in Strapi's
// admin panel (Settings, API Tokens, type "Read-only") and delete it when the move is done. The folder written holds
// unpublished content: keep it as you would a database backup.
//
// Not exported: what webx-control keeps (visitors' form submissions, the audit log, reviews, releases and the rest:
// docs/migration-runbook.md) and Strapi's own users.
import { writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { schemaMap, exportPopulate } from "./schema-map.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : def;
};
const TENANT = arg("tenant", "");
const STRAPI = arg("strapi", process.env.STRAPI_URL || "http://localhost:1337").replace(/\/$/, "");
const OUT = resolve(arg("out", join(here, "..", "snapshot", `move-${TENANT}`)));
const MODEL = resolve(arg("model", join(here, "..", "..", "content-model")));
const TOKEN = process.env.STRAPI_API_TOKEN || "";
const LOCALES = ["th", "en"];
const PAGE = 100; // Strapi's maxLimit (config/api.ts)

const stop = (message) => { console.error(`[export] ${message}`); process.exit(1); };
if (!TENANT) stop("--tenant <key> is required");
if (!TOKEN) stop("STRAPI_API_TOKEN is required: a read-only API token (Strapi admin: Settings, API Tokens)");
if (existsSync(OUT) && readdirSync(OUT).length) stop(`${OUT} is not empty: give an empty or new folder (--out)`);

async function get(path, token) {
  const r = await fetch(STRAPI + path, { headers: { Accept: "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

/** Every entry of a collection the workspace has in a locale, in id order. */
async function all(plural, locale, query, token) {
  const rows = [];
  for (let page = 1; ; page++) {
    const r = await get(`/api/${plural}?tenant=${encodeURIComponent(TENANT)}&locale=${locale}&sort=id:asc&pagination[pageSize]=${PAGE}&pagination[page]=${page}${query ? "&" + query : ""}`, token);
    if (r.status !== 200) stop(`/api/${plural} (${locale}) answered HTTP ${r.status}${token ? " to the API token" : ""}`);
    rows.push(...(r.body.data || []));
    if (page >= (r.body.meta?.pagination?.pageCount || 1)) return rows;
  }
}

// ---- the workspace ------------------------------------------------------
const keys = await get("/api/tenants/keys");
if (keys.status !== 200) stop(`${STRAPI}/api/tenants/keys answered HTTP ${keys.status}`);
const mine = (keys.body.data || []).find((t) => t.key === TENANT);
if (!mine) stop(`Strapi has no workspace "${TENANT}" (it has: ${(keys.body.data || []).map((t) => t.key).join(", ")})`);
if (mine.engine && mine.engine !== "strapi") stop(`"${TENANT}" is a ${mine.engine} workspace: its content is not in this Strapi`);
const resolved = await get(`/api/tenants/resolve?tenant=${encodeURIComponent(TENANT)}&locale=th`);

// ---- its content --------------------------------------------------------
const { types, components } = schemaMap(MODEL);
// the content types visitors can read: the ones the engine serves
const moved = {};
for (const plural of Object.keys(types).sort()) {
  if ((await get(`/api/${plural}?tenant=${encodeURIComponent(TENANT)}&pagination[pageSize]=1`)).status === 200) moved[plural] = types[plural];
}
if (!Object.keys(moved).length) stop("no content type answers: is this a Strapi with WebX's content types?");
const movedUids = new Set(Object.values(moved).map((t) => t.uid));
// a relation to something that is not content (the workspace's own record, an account) is never in what visitors read
const isContent = (a) => a.type !== "relation" || movedUids.has(a.target);

/** A draft as the API token gets it, without what the public read would never have shown. */
function asPublicWould(row, attrs) {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const a = attrs?.[k];
    if (a && !isContent(a)) continue;
    if (a?.type === "component") out[k] = Array.isArray(v) ? v.map((x) => asPublicWould(x, components[a.component]?.attrs)) : asPublicWould(v, components[a.component]?.attrs);
    else if (a?.type === "dynamiczone") out[k] = Array.isArray(v) ? v.map((x) => asPublicWould(x, components[x?.__component]?.attrs)) : v;
    else if (k !== "createdBy" && k !== "updatedBy" && k !== "localizations") out[k] = v;
  }
  return out;
}

const data = {};
const drafts = {};
const counts = { published: 0, drafts: 0, changed: 0, never: 0 };
for (const [plural, t] of Object.entries(moved)) {
  data[plural] = {};
  drafts[plural] = {};
  for (const locale of LOCALES) {
    const published = await all(plural, locale, exportPopulate(t));
    const saved = await all(plural, locale, ["status=draft", exportPopulate(t, isContent)].filter(Boolean).join("&"), TOKEN);
    const live = new Map(published.map((p) => [p.documentId, p]));
    const rows = saved.map((d) => {
      const p = live.get(d.documentId);
      live.delete(d.documentId);
      // Strapi's own rule: a draft has changes when it was saved after what is published. Without any, the draft is what
      // is published, exactly, so the engine does not take it for changed.
      if (p && !(Date.parse(d.updatedAt) > Date.parse(p.updatedAt))) return { ...p, publishedAt: null };
      if (p) counts.changed++;
      else counts.never++;
      return asPublicWould(d, t.attrs);
    });
    // anything published whose draft did not come back is still editable
    for (const p of live.values()) rows.push({ ...p, publishedAt: null });
    data[plural][locale] = published;
    drafts[plural][locale] = rows;
    counts.published += published.length;
    counts.drafts += rows.length;
  }
}

// ---- its files ----------------------------------------------------------
const isFile = (o) => typeof o.url === "string" && typeof o.mime === "string" && typeof o.documentId === "string";
const shown = new Map(); // documentId -> the file as an entry shows it
const written = new Set(); // names of uploads written into text (a picture inside an article's body)
(function look(v) {
  if (typeof v === "string") {
    for (const m of v.matchAll(/\/uploads\/([^\s"'<>()?#\\/]+)/g)) written.add(m[1]);
  } else if (Array.isArray(v)) {
    v.forEach(look);
  } else if (v && typeof v === "object") {
    if (isFile(v)) shown.set(v.documentId, v);
    Object.values(v).forEach(look);
  }
})([data, drafts]);

const every = [];
for (let start = 0; ; ) {
  const r = await get(`/api/upload/files?populate[tenant][fields][0]=key&sort=id:asc&pagination[start]=${start}&pagination[limit]=${PAGE}`, TOKEN);
  const page = Array.isArray(r.body) ? r.body : r.body?.results ?? r.body?.data;
  if (r.status !== 200 || !Array.isArray(page)) stop(`/api/upload/files answered HTTP ${r.status}`);
  const fresh = page.filter((f) => !every.some((x) => x.id === f.id));
  every.push(...fresh);
  if (!fresh.length) break;
  start += page.length;
}
if (every.length && every.every((f) => f.tenant === undefined)) stop("Strapi's list of files does not say which workspace owns each: is the token a Read-only or Full access one?");

/** "/uploads/<name>" -> name; null for a file kept somewhere else. */
const nameOf = (url) => /^\/uploads\/([^/\\?#]+)$/.exec(url || "")?.[1] ?? null;
const namesOf = (f) => [f.url, ...Object.values(f.formats || {}).map((x) => x?.url)].map(nameOf).filter(Boolean);
// the workspace's own library, and any other file its entries show
const library = every.filter((f) => f.tenant?.key === TENANT || shown.has(f.documentId) || namesOf(f).some((n) => written.has(n)));
for (const [documentId, f] of shown) if (!every.some((x) => x.documentId === documentId)) library.push(f);

mkdirSync(join(OUT, "files"), { recursive: true });
let bytes = 0;
const problems = [];
async function download(name) {
  const r = await fetch(`${STRAPI}/uploads/${name.split("/").map(encodeURIComponent).join("/")}`);
  if (!r.ok) return null;
  const content = Buffer.from(await r.arrayBuffer());
  writeFileSync(join(OUT, "files", name), content);
  bytes += content.length;
  return content.length;
}
const media = [];
for (const f of library) {
  const name = nameOf(f.url);
  if (!name) { problems.push(`${f.name}: kept elsewhere (${f.url}), stays there`); continue; }
  const size = await download(name);
  if (size === null) { problems.push(`${f.name}: Strapi lists it but cannot serve it (${f.url})`); continue; }
  const formats = {};
  for (const [key, x] of Object.entries(f.formats || {})) {
    const n = nameOf(x?.url);
    if (n && (await download(n)) !== null) formats[key] = x;
    else problems.push(`${f.name}: its ${key} copy cannot be read`);
  }
  media.push({
    id: f.id, documentId: f.documentId, name: f.name, mime: f.mime, file: name, size,
    caption: f.caption ?? null, alt: f.alternativeText ?? null, tags: f.tags ?? null, createdAt: f.createdAt ?? null,
    width: f.width ?? null, height: f.height ?? null, formats: Object.keys(formats).length ? formats : null,
  });
}

writeFileSync(join(OUT, "tenant.json"), JSON.stringify({
  format: 1, kind: "webx-tenant", tenant: TENANT, exportedAt: new Date().toISOString(), source: STRAPI, locales: LOCALES,
  schema: { types: moved, components },
  special: { "tenants/keys": { data: [mine] }, "tenants/resolve": resolved.status === 200 ? { [TENANT]: resolved.body } : {} },
  data, drafts, media,
}));

console.log(`[export] ${TENANT} from ${STRAPI}: ${Object.keys(moved).length} content type(s), ${counts.published} published entries, ${counts.drafts} drafts (${counts.changed} with changes not yet published, ${counts.never} never published), ${media.length} file(s), ${(bytes / 1e6).toFixed(1)} MB`);
for (const p of problems) console.log(`[export] note: ${p}`);
console.log(`[export] written to ${OUT}`);
console.log("[export] next: webx-read-engine move-in --from <that folder> --db <engine.db> --uploads <folder>   (a dry run; --apply moves it)");
