#!/usr/bin/env node
// Hands the platform's field policies to the workspaces (15 Dec 2026). A field policy names the workspace it is for; the rows made
// before that name none, hold every workspace, and only an operator can change them (tools/field-policy-assign.mjs says how this
// decides). This gives each workspace a copy of what held it, which its administrators then manage, and takes the platform's rows away
// once every workspace holds them. Nothing is loosened: a workspace's own row for the same role and content type keeps what it has and
// gets the platform's fields added. It is safe to run again; a second run finds nothing to do.
//
// It shows what it would do and writes nothing, unless it is run with --apply:
//
//   STRAPI_URL=http://localhost:1337 STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... \
//     node tools/assign-field-policies.mjs [--apply] [--to <key>,<key>] [--keep-platform]
//
//   WEBX_CONTROL_URL=http://localhost:1400 WEBX_CONTROL_SERVICE_TOKEN=... \
//     node tools/assign-field-policies.mjs --holder control [--apply] [--to <key>,<key>] [--keep-platform]
//
// Where the policies are kept is what WEBX_CONTROL_HOLDS says (it is read here as in Studio and the engines: field-policy in it means
// webx-control), or --holder strapi | control. Studio and the engines read the policies again within 15 seconds.
//
// Which workspaces there are is read from the tenants table itself, every row of it, the inactive ones too: the people of an inactive
// workspace are held by its policies all the same, and the public list (/api/tenants/keys) leaves them out, and everything past its 200th.
// The table is Strapi's (STRAPI_URL and its sign-in), or webx-control's when WEBX_CONTROL_HOLDS names tenant. With --holder control and the
// tenants still in Strapi (the runbook moves field-policy first), give STRAPI_URL, STRAPI_ADMIN_EMAIL and STRAPI_ADMIN_PASSWORD as well;
// without them the list is webx-control's registry, which is filled from the public list and may lack a workspace.
//
// The platform's rows are taken away only when the workspaces read are shown to be every one there is: the tenants table says how many
// it holds, and the tool counts what it read. When it cannot show that (the registry gives no count, or the counts differ) it writes
// nothing and says so; --keep-platform makes the copies and leaves the platform's rows where they are.
//
// Each row it makes is read back from the engine's answer. One kept without the workspace it was made for (an engine from before field
// policies named one, or a proxy that cut the key) would be the platform's, and hold every workspace: the run stops there, takes that row
// away again, writes nothing more and takes no platform row away.
//
//   --to <keys>        hand them to these workspaces only (default: every workspace). The platform's rows are then kept, since the
//                      others are still held by them; run it again naming none to hand over the rest and take the rows away.
//   --keep-platform    leave the platform's rows where they are, so that they go on holding every workspace
//
// Exit code: 0 done (or shown), 1 something failed (what is said on stderr; no platform row is taken away then) or the workspaces could
// not be shown to be every one (nothing is written), 2 a setting is missing.
import { pathToFileURL } from "node:url";
import { plan } from "./field-policy-assign.mjs";

const UID = "api::field-policy.field-policy";
const TENANT_UID = "api::tenant.tenant";
const usage = () => { throw Object.assign(new Error(), { exit: 2 }); };
const needIn = (env) => (k) => { const v = env[k]; if (!v) { console.error(`${k} is required`); usage(); } return v; };

/** Every row of a list, a page at a time. `total` is the count the engine gives with the pages (null when it gives none), to be compared
 * with what was read. */
async function readPages(plain, url, auth, { size, rowsOf, pagination }) {
  const rows = [];
  let total = null;
  for (let page = 1; ; page++) {
    const r = await plain(`${url}?page=${page}&pageSize=${size}&sort=id:asc`, { headers: auth });
    if (!r.ok) throw new Error(`reading page ${page}: HTTP ${r.status}`);
    const j = await r.json();
    const got = rowsOf(j);
    rows.push(...got);
    const p = pagination(j);
    total = typeof p?.total === "number" ? p.total : null;
    if (!got.length || page >= (p?.pageCount ?? 1)) return { rows, total };
  }
}
const inStrapi = (size) => ({ size, rowsOf: (j) => j.results ?? j.data ?? [], pagination: (j) => j.pagination });
const inControl = (size) => ({ size, rowsOf: (j) => j.data ?? [], pagination: (j) => j.meta?.pagination });
/** A workspace as this needs it: its key, and whether it is active (a row with no flag is, as the table's default has it). */
const asTenant = (r) => ({ key: typeof r?.key === "string" ? r.key : "", active: r?.active !== false });

/** Signed in to Strapi's admin API as a super admin: what its content-manager is asked with. */
async function strapiSession(env, plain) {
  const need = needIn(env);
  const base = need("STRAPI_URL").replace(/\/$/, "");
  const secret = env.STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": env.STRAPI_INTERNAL_SECRET } : {};
  const login = await plain(`${base}/admin/login`, { method: "POST", headers: { "content-type": "application/json", ...secret }, body: JSON.stringify({ email: need("STRAPI_ADMIN_EMAIL"), password: need("STRAPI_ADMIN_PASSWORD") }) });
  const jwt = (await login.json().catch(() => null))?.data?.token;
  if (!login.ok || !jwt) throw new Error(`Strapi login failed (${login.status})`);
  const auth = { Authorization: `Bearer ${jwt}`, ...secret };
  const url = (uid, id) => `${base}/content-manager/collection-types/${uid}${id ? `/${encodeURIComponent(id)}` : ""}`;
  return {
    auth,
    url,
    /** every row of the tenants table, active or not, and how many rows it says it holds */
    async tenants() {
      const { rows, total } = await readPages(plain, url(TENANT_UID), auth, inStrapi(100));
      return { source: "Strapi's tenants table", tenants: rows.map(asTenant), total };
    },
  };
}

/** The field policies of an engine that keeps them itself: Strapi's content-manager, as a super admin. */
async function strapiHolder(env, plain) {
  const session = await strapiSession(env, plain);
  const { auth } = session;
  const url = (id) => session.url(UID, id);
  const send = async (method, id, body) => {
    const r = await plain(url(id), { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error(`${method} ${id || "a new row"}: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
    return (await r.json().catch(() => null))?.data ?? null; // the row, for one just made
  };
  return {
    name: "Strapi",
    tenants: () => session.tenants(),
    async rows() { return (await readPages(plain, url(), auth, inStrapi(100))).rows; },
    create: (row) => send("POST", null, row),
    update: (id, patch) => send("PUT", id, patch),
    remove: (id) => send("DELETE", id),
  };
}

/** The field policies where webx-control keeps them (WEBX_CONTROL_HOLDS names field-policy). */
async function controlHolder(env, plain) {
  const need = needIn(env);
  const base = need("WEBX_CONTROL_URL").replace(/\/$/, "");
  const auth = { Authorization: `Bearer ${need("WEBX_CONTROL_SERVICE_TOKEN")}` };
  const url = (id) => `${base}/internal/records/field-policy${id ? `/${encodeURIComponent(id)}` : ""}`;
  const send = async (method, id, body) => {
    const r = await plain(url(id), { method, headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error(`${method} ${id || "a new row"}: HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
    return (await r.json().catch(() => null))?.data ?? null; // the row, for one just made
  };
  return {
    name: "webx-control",
    async tenants() {
      // the tenants table where it is kept: webx-control's when WEBX_CONTROL_HOLDS names tenant, else Strapi's, when it can be signed in to
      if (holds(env, "tenant")) {
        const { rows, total } = await readPages(plain, `${base}/internal/records/tenant`, auth, inControl(500));
        return { source: "webx-control's tenants table", tenants: rows.map(asTenant), total };
      }
      if (env.STRAPI_URL && env.STRAPI_ADMIN_EMAIL && env.STRAPI_ADMIN_PASSWORD) return (await strapiSession(env, plain)).tenants();
      // neither: the registry, what webx-control answers the public with. It was filled from what Strapi answered once, so it can lack a
      // workspace (an inactive one, one made later), and it gives no count to check the list by
      const list = (await (await plain(`${base}/api/tenants/keys`)).json().catch(() => null))?.data ?? [];
      return { source: "webx-control's registry", tenants: list.map(asTenant), total: null };
    },
    async rows() { return (await readPages(plain, url(), auth, inControl(500))).rows; },
    create: (row) => send("POST", null, row),
    update: (id, patch) => send("PUT", id, patch),
    remove: (id) => send("DELETE", id),
  };
}

/** A run that ends at once: what was found means nothing more is written. */
class Stopped extends Error {}

/** Whether WEBX_CONTROL_HOLDS names a collection (Studio and the engines read it the same way). */
const holds = (env, collection) => new RegExp(`(^|[,\\s])${collection}([,\\s]|$)`).test(env.WEBX_CONTROL_HOLDS || "");

/** What the arguments ask for: { apply, to, keepPlatform, holder } */
export function parseArgs(argv, env) {
  const out = { apply: false, to: [], keepPlatform: false, holder: holds(env, "field-policy") ? "control" : "strapi" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--keep-platform") out.keepPlatform = true;
    else if (a === "--to") out.to = String(argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--holder") out.holder = argv[++i];
    else { console.error(`unknown argument ${a}`); usage(); }
  }
  if (out.holder !== "strapi" && out.holder !== "control") { console.error("--holder is strapi or control"); usage(); }
  return out;
}

export async function run(argv, env) {
  const args = parseArgs(argv, env);
  // connections are not kept alive: the tool ends as soon as it is done
  const plain = (url, init = {}) => fetch(url, { ...init, headers: { connection: "close", ...(init.headers || {}) } });
  const held = await (args.holder === "control" ? controlHolder : strapiHolder)(env, plain);

  const list = await held.tenants();
  const keys = [...new Set(list.tenants.map((t) => t.key).filter(Boolean))];
  if (!keys.length) { console.error(`${list.source} lists no workspaces`); return 1; }
  const inactive = new Set(list.tenants.filter((t) => !t.active).map((t) => t.key));
  const rows = await held.rows();
  let todo;
  try { todo = plan(rows, keys, { to: args.to, keepPlatform: args.keepPlatform }); } catch (e) { console.error(e.message); return 2; }

  console.log(`${held.name} keeps ${rows.length} field polic${rows.length === 1 ? "y" : "ies"}: ${todo.platform} of the platform's, ${rows.length - todo.platform - todo.orphans} of the ${keys.length} workspace(s), ${todo.orphans} of none registered`);
  console.log(`  workspaces, from ${list.source} (${keys.length}${list.total === null ? "" : " of " + list.total}): ${keys.map((k) => (inactive.has(k) ? `${k} (inactive)` : k)).join(", ")}`);
  for (const k of keys) {
    const made = todo.create.filter((c) => c.tenantKey === k).length, changed = todo.update.filter((c) => c.tenantKey === k).length;
    if (args.to.length && !args.to.includes(k)) continue;
    console.log(`  ${k}${inactive.has(k) ? " (inactive)" : ""}: ${made} to make, ${changed} to add fields to${changed ? " (" + todo.update.filter((c) => c.tenantKey === k).map((c) => `${c.role} on ${c.contentType}`).join("; ") + ")" : ""}`);
  }
  if (todo.empty) console.log(`  ${todo.empty} of the platform's rows hide and lock nothing, so none is copied`);
  console.log(todo.remove.length ? `  ${todo.remove.length} of the platform's rows to take away, once every workspace holds what they held` : "  no platform row is taken away");
  for (const n of todo.notes) console.log(`  note: ${n}`);

  // the platform's rows hold every workspace, so they go only when it is shown that every workspace was handed its copy: the table says how
  // many it holds, and that is what was read. A list that cannot be shown to be the whole table (the registry, a count that differs) leaves them
  if (todo.remove.length && (list.total === null || list.total !== keys.length)) {
    console.error(list.total === null
      ? `${list.source} gives no count to check the list of workspaces against, so it cannot be shown that every workspace was read`
      : `${list.source} holds ${list.total} workspace(s) and ${keys.length} key(s) were read from it, so it cannot be shown that every workspace was read`);
    console.error("the platform's rows hold the workspaces that were not read, and would be taken away from them: nothing was written");
    if (list.total === null && args.holder === "control") console.error("  to read the tenants table: give STRAPI_URL, STRAPI_ADMIN_EMAIL and STRAPI_ADMIN_PASSWORD (it is Strapi's), or name tenant in WEBX_CONTROL_HOLDS (it is webx-control's)");
    console.error("  to make the copies all the same and leave the platform's rows where they are: run it again with --keep-platform");
    return 1;
  }

  if (!args.apply) { console.log("nothing written: run it again with --apply to do this"); return 0; }

  let failed = false, stopped = false;
  const attempt = async (what, fn) => {
    if (stopped) return; // an engine that dropped a key is not written to again
    try { await fn(); } catch (e) { console.error(`${what}: ${e.message}`); failed = true; if (e instanceof Stopped) stopped = true; }
  };
  for (const c of todo.create) {
    await attempt(`making ${c.role} on ${c.contentType} for ${c.tenantKey}`, async () => {
      const made = await held.create(c);
      if (String(made?.tenantKey ?? "") === c.tenantKey) return;
      // the engine kept the row without the workspace it was made for (an engine from before field policies named one, or a proxy that cut
      // the key): the row is the platform's now, and holds every workspace. Take it away again, and go no further
      let undone = "it is still there";
      if (made?.documentId) { try { await held.remove(made.documentId); undone = "it was taken away again"; } catch (e) { undone = `taking it away failed (${e.message})`; } }
      throw new Stopped(`${held.name} kept the row without its workspace (it answered ${made ? `tenantKey ${JSON.stringify(made.tenantKey ?? null)}` : "no row"}, not "${c.tenantKey}"), so it holds every workspace; ${undone}${made?.documentId ? ` (documentId ${made.documentId})` : ""}. Is the engine older than 15 Dec 2026? Nothing more was written`);
    });
  }
  for (const u of todo.update) await attempt(`changing ${u.role} on ${u.contentType} for ${u.tenantKey}`, () => held.update(u.documentId, { hidden: u.hidden, readonly: u.readonly }));
  if (failed) { console.error("not every copy was made, so no platform row was taken away: run it again once that is put right"); return 1; }
  for (const r of todo.remove) await attempt(`taking away the platform's ${r.role} on ${r.contentType}`, () => held.remove(r.documentId));
  console.log(failed ? "some platform rows were not taken away (they go on holding every workspace): run it again" : `done: ${todo.create.length} made, ${todo.update.length} changed, ${todo.remove.length} taken away`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2), process.env).then((code) => { process.exitCode = code; }, (e) => {
    if (e?.exit) { process.exitCode = e.exit; return; }
    console.error(e?.message || e);
    process.exitCode = 1;
  });
}
