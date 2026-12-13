#!/usr/bin/env node
// C4 step 11 (docs/c4-identity-plan.md, decisions D21 and D23): retire the engines' own sign-in, once every workspace has signed in
// through webx-control alone ("control") for the agreed soak. What it does cannot be undone by running it again, so it is a dry run
// unless --apply, and it refuses to apply before the soak, or without naming the emergency super admin to keep (D21).
//
//   node tools/retire-legacy.mjs --keep <emergency Strapi super admin e-mail> [--keep-wp <login>] [--soak-days 30] [--apply]
//   node tools/retire-legacy.mjs purge-mfa [--after-days 30] [--apply]    Strapi's old second-factor enrolments, read-only meanwhile
//
// Applying:
//   - Strapi: every person's account is set inactive (D21: copied to webx-control, then set inactive), but the service accounts
//     (STRAPI_SCHEDULER_EMAIL, WEBX_SERVICE_ACCOUNTS, svc-<key>@WEBX_SERVICE_ACCOUNT_DOMAIN) and --keep; the old SSO's shadow
//     passwords (`sso-credential` rows) are deleted, so nothing is left encrypted under WEBX_ENCRYPTION_KEY, which is then rotated.
//   - WordPress (when WORDPRESS_URL is set): every person's application passwords are revoked and their role becomes subscriber
//     (D19: editors have none), but the service users (WORDPRESS_SCHEDULER_USERNAME, svc-<key>) and --keep-wp.
//   - webx-control: the retirement is written in its audit log (`legacy_retired`), which purge-mfa counts its 30 days from.
// Then the operator sets WEBX_LEGACY_SIGN_IN=off on Studio and Strapi (the old routes answer 410), and rotates WEBX_ENCRYPTION_KEY.
// Rollback after --apply is a restore from backup (the plan says so).
//
// Settings: WEBX_CONTROL_URL, WEBX_CONTROL_ADMIN_TOKEN, WEBX_CONTROL_SERVICE_TOKEN; STRAPI_URL, STRAPI_OPERATOR_EMAIL,
// STRAPI_OPERATOR_PASSWORD (a Super Admin; STRAPI_INTERNAL_SECRET where /admin asks a second factor); WORDPRESS_URL (…/wp-json),
// WORDPRESS_OPERATOR_USER, WORDPRESS_OPERATOR_APP_PASSWORD when there is a WordPress.
// Exit code: 0 done (or a dry run that could apply), 1 something failed, 2 a setting is missing, 3 refused (not yet).
import { pathToFileURL } from "node:url";

const DAY = 86_400_000;

async function call(method, url, { headers = {}, body } = {}) {
  const r = await fetch(url, { method, headers: { connection: "close", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, json };
}
function must(r, what) {
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.json?.error ?? r.json ?? "").slice(0, 300)}`);
  return r.json;
}
const lower = (s) => String(s || "").trim().toLowerCase();

/** The service accounts, kept: Strapi e-mails and WordPress logins. */
export function serviceAccounts(env = process.env) {
  const domain = lower(env.WEBX_SERVICE_ACCOUNT_DOMAIN || "svc.webx.internal");
  const strapi = new Set([lower(env.STRAPI_SCHEDULER_EMAIL || "scheduler@webx.local"), ...String(env.WEBX_SERVICE_ACCOUNTS || "").split(",").map(lower)].filter(Boolean));
  const wp = new Set([lower(env.WORDPRESS_SCHEDULER_USERNAME), ...String(env.WEBX_WP_SERVICE_ACCOUNTS || "").split(",").map(lower)].filter(Boolean));
  return {
    strapi: (email) => strapi.has(lower(email)) || new RegExp(`^svc-[a-z0-9-]{2,32}@${domain.replace(/[.]/g, "\\.")}$`).test(lower(email)),
    wordpress: (login) => wp.has(lower(login)) || /^svc-[a-z0-9-]{2,32}$/.test(lower(login)),
  };
}

/** Whether every workspace has signed in through webx-control alone for `soakDays`: the reasons it has not, none when it has. */
export async function soakProblems(env, soakDays, now = Date.now()) {
  const base = String(env.WEBX_CONTROL_URL || "").replace(/\/$/, "");
  const auth = { Authorization: `Bearer ${env.WEBX_CONTROL_ADMIN_TOKEN}` };
  const tenants = must(await call("GET", `${base}/admin/tenants`, { headers: auth }), "webx-control's workspaces")?.data ?? [];
  const policies = new Map((must(await call("GET", `${base}/admin/identities`, { headers: auth }), "webx-control's sign-in settings")?.data ?? []).map((p) => [p.tenantKey, p]));
  const problems = [];
  if (!tenants.length) problems.push("webx-control has no workspaces");
  for (const t of tenants) {
    const p = policies.get(t.key);
    if (!p || p.mode !== "control") { problems.push(`${t.key} signs in ${p ? `"${p.mode}"` : "the old way (no settings)"}, not "control"`); continue; }
    const since = Date.parse(p.updatedAt || "");
    if (!Number.isFinite(since) || now - since < soakDays * DAY) problems.push(`${t.key} has been on "control" since ${p.updatedAt || "an unknown time"}, less than ${soakDays} day(s)`);
  }
  return problems;
}

async function strapiOperator(env) {
  const base = String(env.STRAPI_URL || "").replace(/\/$/, "");
  const internal = env.STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": env.STRAPI_INTERNAL_SECRET } : {};
  const login = must(await call("POST", `${base}/admin/login`, { headers: internal, body: { email: env.STRAPI_OPERATOR_EMAIL, password: env.STRAPI_OPERATOR_PASSWORD } }), "the operator's Strapi sign-in");
  const auth = { Authorization: `Bearer ${login?.data?.token}`, ...internal };
  const listAll = async (path, pick) => {
    const out = [];
    for (let page = 1; page < 1000; page++) {
      const j = must(await call("GET", `${base}${path}${path.includes("?") ? "&" : "?"}page=${page}&pageSize=100`, { headers: auth }), `reading ${path}`);
      const rows = pick(j);
      out.push(...rows);
      const count = j?.data?.pagination?.pageCount ?? j?.pagination?.pageCount ?? 1;
      if (page >= count || !rows.length) break;
    }
    return out;
  };
  return {
    users: () => listAll("/admin/users", (j) => j?.data?.results ?? []),
    deactivate: async (id) => must(await call("PUT", `${base}/admin/users/${id}`, { headers: auth, body: { isActive: false } }), `setting account ${id} inactive`),
    rows: (uid) => listAll(`/content-manager/collection-types/${uid}`, (j) => j?.results ?? j?.data ?? []),
    remove: async (uid, documentId) => must(await call("DELETE", `${base}/content-manager/collection-types/${uid}/${documentId}`, { headers: auth }), `deleting ${uid} ${documentId}`),
  };
}

function wordpressOperator(env) {
  const base = String(env.WORDPRESS_URL || "").replace(/\/$/, "");
  const auth = { Authorization: `Basic ${Buffer.from(`${env.WORDPRESS_OPERATOR_USER}:${env.WORDPRESS_OPERATOR_APP_PASSWORD}`).toString("base64")}` };
  return {
    async users() {
      const out = [];
      for (let page = 1; page < 1000; page++) {
        const r = await call("GET", `${base}/wp/v2/users?context=edit&per_page=100&page=${page}`, { headers: auth });
        if (r.status === 400 && page > 1) break; // past the last page
        const rows = must(r, "WordPress's users") ?? [];
        out.push(...rows);
        if (rows.length < 100) break;
      }
      return out;
    },
    revokeAppPasswords: async (id) => must(await call("DELETE", `${base}/wp/v2/users/${id}/application-passwords`, { headers: auth }), `revoking user ${id}'s application passwords`),
    demote: async (id) => must(await call("POST", `${base}/wp/v2/users/${id}`, { headers: auth, body: { roles: ["subscriber"] } }), `user ${id} to subscriber`),
  };
}

/** What retiring would do, and does it with `apply`. */
export async function retire({ env = process.env, keep = [], keepWp = [], soakDays = 30, apply = false, now = Date.now(), log = console.log }) {
  const problems = await soakProblems(env, soakDays, now);
  const kept = serviceAccounts(env);
  const keepSet = new Set(keep.map(lower)), keepWpSet = new Set(keepWp.map(lower));
  const s = await strapiOperator(env);
  const people = (await s.users()).filter((u) => !kept.strapi(u.email) && !keepSet.has(lower(u.email)));
  const active = people.filter((u) => u.isActive !== false);
  const shadows = await s.rows("api::sso-credential.sso-credential");
  let wpPeople = [];
  if (env.WORDPRESS_URL) {
    const wp = wordpressOperator(env);
    wpPeople = (await wp.users()).filter((u) => !kept.wordpress(u.username) && !keepWpSet.has(lower(u.username)));
  }
  const plan = { strapiDeactivate: active.map((u) => u.email), shadowCredentials: shadows.length, wordpressPeople: wpPeople.map((u) => u.username), problems };
  log(`Strapi: ${active.length} person account(s) to set inactive${active.length ? ` (${active.map((u) => u.email).join(", ")})` : ""}; kept: the service accounts${keep.length ? ` and ${keep.join(", ")}` : ""}`);
  log(`Strapi: ${shadows.length} old SSO shadow password(s) to delete`);
  if (env.WORDPRESS_URL) log(`WordPress: ${wpPeople.length} person account(s) to lose their application passwords and become subscribers${wpPeople.length ? ` (${wpPeople.map((u) => u.username).join(", ")})` : ""}`);
  if (problems.length) log(`Not yet: ${problems.join("; ")}`);
  if (!apply) { log(problems.length ? "Dry run: nothing changed, and --apply would be refused." : "Dry run: nothing changed. Run again with --apply to retire the old sign-in."); return { ...plan, applied: false }; }
  if (problems.length) return { ...plan, applied: false, refused: "soak" };
  if (!keep.length) return { ...plan, applied: false, refused: "keep" };

  for (const u of active) await s.deactivate(u.id);
  for (const row of shadows) await s.remove("api::sso-credential.sso-credential", row.documentId);
  if (env.WORDPRESS_URL) {
    const wp = wordpressOperator(env);
    for (const u of wpPeople) { await wp.revokeAppPasswords(u.id); await wp.demote(u.id); }
  }
  const base = String(env.WEBX_CONTROL_URL || "").replace(/\/$/, "");
  must(await call("POST", `${base}/internal/audit`, { headers: { Authorization: `Bearer ${env.WEBX_CONTROL_SERVICE_TOKEN}` }, body: {
    action: "legacy_retired", contentType: "webx::legacy", actor: "operator", at: new Date(now).toISOString(),
    targetRef: `strapi=${active.length} shadows=${shadows.length} wordpress=${wpPeople.length}`,
  } }), "writing the retirement in webx-control's audit log");
  log("Retired. Now set WEBX_LEGACY_SIGN_IN=off on Studio and Strapi, rotate WEBX_ENCRYPTION_KEY, and in 30 days run purge-mfa.");
  return { ...plan, applied: true };
}

/** Strapi's old second-factor enrolments, deleted once the retirement is `afterDays` old (they stay read-only until then). */
export async function purgeMfa({ env = process.env, afterDays = 30, apply = false, now = Date.now(), log = console.log }) {
  const base = String(env.WEBX_CONTROL_URL || "").replace(/\/$/, "");
  const rows = must(await call("GET", `${base}/internal/audit?pageSize=1&filter=${encodeURIComponent("action:eq:legacy_retired")}&sort=${encodeURIComponent("at:asc")}`, { headers: { Authorization: `Bearer ${env.WEBX_CONTROL_SERVICE_TOKEN}` } }), "webx-control's audit log")?.data ?? [];
  const at = Date.parse(rows[0]?.at || "");
  if (!Number.isFinite(at)) { log("The old sign-in has not been retired (no legacy_retired row in webx-control's audit log)."); return { refused: "not_retired" }; }
  if (now - at < afterDays * DAY) { log(`Retired on ${rows[0].at}: the enrolments stay until ${afterDays} day(s) after that.`); return { refused: "too_soon" }; }
  const s = await strapiOperator(env);
  const enrolments = await s.rows("api::mfa-enrollment.mfa-enrollment");
  log(`Strapi: ${enrolments.length} old second-factor enrolment(s) to delete`);
  if (!apply) { log("Dry run: nothing changed."); return { enrolments: enrolments.length, applied: false }; }
  for (const row of enrolments) await s.remove("api::mfa-enrollment.mfa-enrollment", row.documentId);
  log("Deleted.");
  return { enrolments: enrolments.length, applied: true };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const argv = process.argv.slice(2);
  const many = (n) => argv.flatMap((a, i) => (a === `--${n}` && argv[i + 1] ? [argv[i + 1]] : []));
  const one = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  const apply = argv.includes("--apply");
  const env = process.env;
  const need = ["WEBX_CONTROL_URL", "WEBX_CONTROL_ADMIN_TOKEN", "WEBX_CONTROL_SERVICE_TOKEN", "STRAPI_URL", "STRAPI_OPERATOR_EMAIL", "STRAPI_OPERATOR_PASSWORD"].filter((k) => !env[k]);
  if (need.length) { console.error(`set ${need.join(", ")}`); process.exit(2); }
  const run = argv[0] === "purge-mfa"
    ? purgeMfa({ afterDays: Number(one("after-days", 30)), apply })
    : (apply && !many("keep").length ? Promise.resolve({ refused: "keep" }) : retire({ keep: many("keep"), keepWp: many("keep-wp"), soakDays: Number(one("soak-days", 30)), apply }));
  run.then((r) => {
    if (r?.refused === "keep") { console.error("--apply needs --keep <the emergency Strapi super admin's e-mail> (D21)"); process.exit(2); }
    process.exit(r?.refused ? 3 : 0);
  }, (e) => { console.error(String(e?.message ?? e)); process.exit(1); });
}
