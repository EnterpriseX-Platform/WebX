// Maps Strapi's admin users and tenants to what webx-control keeps (track C4, steps 3 and 4, decision D22): users with their
// workspaces, base role and custom role, each workspace's sign-in settings, and the report an operator reads before writing.
// Pure, so it can be tested without a Strapi or a control plane.
//
// A user's workspaces are the tenants whose adminEmails list them, which is how Studio scopes an editor today
// (resolveEffectiveTenant). Their base role there (webx-control/src/roles.rs) comes from their Strapi role: Super Admin -> admin,
// Editor -> editor, Author -> author, any other role -> viewer (reported, as it may be too little). A Strapi super admin listed
// on no tenant is unscoped in Studio, so becomes a super admin here. A custom-role assignment (tenant.customRoleAssignments,
// e-mail -> roleKey) becomes the membership's customRole. An inactive or blocked Strapi account is disabled.
//
// Who manages a workspace changes (D22). Today every member may add and remove people, create, delete and assign custom roles and
// change the SSO settings: Studio checks only that the workspace is theirs, custom role or not. Members without a custom role may
// also change the security settings and the agent's policy. In webx-control only an `admin` without a custom role may do any of it.
// The report lists, per workspace, who keeps that and who loses it; a workspace with members and no such admin is refused unless the
// operator names one (`promote`, "tenant:email").
//
// What webx-control would refuse is refused here first (`valid`), so a copy whose dry run passes does not stop half-way.
//
// A WordPress workspace's people (tenant.engine "wordpress": HOOLI, Umbrella) sign in to Studio today with their WordPress
// login and an application password; WordPress gives Studio their e-mail, and the workspace is the one whose roster (adminEmails,
// in Strapi's registry) lists it. So their memberships come from WordPress's accounts (`wordpressUsers`), each with its WordPress
// role: administrator -> admin, editor -> editor, author and contributor -> author, subscriber -> viewer, any other a viewer
// (reported). The service users (`isServiceAccount`: svc-<key>, WORDPRESS_SCHEDULER_USERNAME, WEBX_WP_SERVICE_ACCOUNTS) are not
// people and are skipped; an account on no WordPress workspace's roster is reported, not copied (an administrator among them is one
// Studio lets in unscoped today: making one a super admin here is left to the operator). A person with accounts on both engines is
// one record, each workspace with its own engine's role; when only their Strapi account is inactive or blocked, the record keeps
// the WordPress workspaces (where they still sign in) and leaves out Strapi's. Someone on a WordPress workspace's roster with only a
// Strapi account is not made a member of it (they cannot work in it today), and is reported. Without `wordpressUsers` the WordPress
// workspaces are not spoken for (`spokenFor`): none of their memberships is decided here, and that is reported.

export const BASE_ROLES = ["admin", "editor", "author", "viewer"];
const FROM_STRAPI = { "strapi-super-admin": "admin", "strapi-editor": "editor", "strapi-author": "author" };
const FROM_WORDPRESS = { administrator: "admin", editor: "editor", author: "author", contributor: "author", subscriber: "viewer" };
const RANK = { admin: 3, editor: 2, author: 1, viewer: 0 };
const lower = (s) => String(s ?? "").trim().toLowerCase();
const bytes = (s) => Buffer.byteLength(String(s), "utf8");

/** What webx-control accepts, as it checks it (identity.rs valid_email and valid_tenant, roles.rs valid_custom_role_key,
 *  sessions.rs valid_issuer and the client id rule). Lengths are in bytes where control counts bytes. */
export const valid = {
  tenant: (k) => typeof k === "string" && /^[a-z0-9-]{2,32}$/.test(k),
  email: (e) => {
    if (typeof e !== "string" || bytes(e) > 254 || /\s/u.test(e)) return false;
    const at = e.indexOf("@");
    if (at < 1) return false;
    const domain = e.slice(at + 1);
    return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
  },
  customRoleKey: (k) => typeof k === "string" && [...k].length >= 1 && [...k].length <= 64 && /^[a-z0-9ก-๙-]+$/u.test(k),
  issuer: (s) => {
    if (typeof s !== "string" || bytes(s) > 2048 || /[\s\p{Cc}?#@]/u.test(s)) return false;
    const i = s.indexOf("://");
    if (i < 0) return false;
    const scheme = s.slice(0, i);
    const host = s.slice(i + 3).split("/")[0];
    if (!host) return false;
    const port = /^(.*):(\d+)$/.exec(host);
    const name = port ? port[1] : host;
    if (scheme === "https") return true;
    return scheme === "http" && (name === "localhost" || name === "127.0.0.1" || name === "[::1]" || name.endsWith(".localhost"));
  },
  clientId: (c) => typeof c === "string" && /^[\x21-\x7e]{1,255}$/.test(c),
};

/** A display name within control's 200 bytes, cut at a character, never in the middle of one. */
function fitName(name) {
  if (name === null || bytes(name) <= 200) return name;
  let out = "";
  for (const ch of name) {
    if (bytes(out + ch) > 200) break;
    out += ch;
  }
  return out;
}

/** The base role a Strapi account gets: the highest its roles map to; an unknown role is a viewer. */
export function baseRole(roles) {
  let best = null;
  for (const r of roles || []) {
    const b = FROM_STRAPI[r?.code] ?? "viewer";
    if (best === null || RANK[b] > RANK[best]) best = b;
  }
  return best ?? "viewer";
}

/** The base role a WordPress account gets (its roles are slugs: ["editor"]): the highest they map to; any other role, or none, is
 *  a viewer. */
export function wordpressRole(roles) {
  let best = null;
  for (const r of roles || []) {
    const b = FROM_WORDPRESS[lower(r)] ?? "viewer";
    if (best === null || RANK[b] > RANK[best]) best = b;
  }
  return best ?? "viewer";
}

const isWordPress = (t) => t?.engine === "wordpress";

/**
 * @param strapiUsers Strapi's admin users ({email, firstname, lastname, isActive, blocked, roles: [{code, name}]})
 * @param tenants Strapi's tenants ({key, engine, adminEmails, customRoleAssignments})
 * @param opts.promote ["tenant:email", ...]: members made admin of that workspace
 * @param opts.customRoles Strapi's custom roles ({tenantKey, roleKey}), to report assignments to a role that does not exist
 * @param opts.wordpressUsers WordPress's users ({id, username, name, email, roles: ["editor"]}, as /wp/v2/users?context=edit gives
 *   them), the people of the WordPress workspaces; leave it out when WordPress is not read, and those workspaces are not spoken for
 * @param opts.isServiceAccount (login) => true for a WordPress service user, which is not a person and is skipped
 * @returns {users: [{email, body}], report: [{tenantKey, members, admins, losing, promoted, noAdmin}], notes: [string],
 *   blocking: [string], spokenFor: [tenantKey]: the workspaces whose memberships these users' records decide,
 *   wordpress: {read, copied, service, unlisted: [string]} | null}
 */
export function mapUsers(strapiUsers, tenants, opts = {}) {
  const notes = [];
  const blocking = [];
  const promote = new Map(); // tenant -> Set(email)
  for (const p of opts.promote || []) {
    const [t, e] = String(p).split(":");
    if (!t || !e) { blocking.push(`--promote ${p}: write it as tenant:email`); continue; }
    if (!promote.has(t)) promote.set(t, new Set());
    promote.get(t).add(lower(e));
  }
  for (const t of tenants) {
    if (!valid.tenant(t.key)) blocking.push(`workspace key "${t.key}" is not one webx-control accepts (2 to 32 of a-z, 0-9 and -)`);
  }
  const roleKeys = new Set((opts.customRoles || []).map((r) => `${r.tenantKey}\u0000${r.roleKey}`));
  const listedOn = (t, email) => (Array.isArray(t.adminEmails) ? t.adminEmails : []).some((x) => lower(x) === email);
  /** a membership of `t`, with its custom role and a promotion */
  const membership = (t, email, role) => {
    const assigned = Object.entries(t.customRoleAssignments || {}).find(([k]) => lower(k) === email)?.[1] ?? null;
    const customRole = assigned ? String(assigned) : null;
    if (customRole && !valid.customRoleKey(customRole)) blocking.push(`${email} in ${t.key}: custom role key "${customRole}" is not one webx-control accepts`);
    if (customRole && opts.customRoles && !roleKeys.has(`${t.key}\u0000${customRole}`)) {
      notes.push(`${email} in ${t.key}: custom role "${customRole}" does not exist; it allows no content until it does (as in Studio)`);
    }
    const promoted = promote.get(t.key)?.has(email) ?? false;
    return { tenantKey: t.key, role: promoted ? "admin" : role, customRole };
  };

  // WordPress's accounts, by e-mail: the people of the WordPress workspaces whose rosters list them
  const wpGiven = Array.isArray(opts.wordpressUsers);
  const spoken = tenants.filter((t) => wpGiven || !isWordPress(t));
  const wpKeys = tenants.filter(isWordPress).map((t) => t.key);
  if (!wpGiven && wpKeys.length) {
    notes.push(`the people of the WordPress workspaces (${wpKeys.join(", ")}) were not copied, and what webx-control holds for them is left as it is: give WORDPRESS_URL, WP_USER and WP_APP_PASSWORD to copy them`);
  }
  const wp = new Map(); // email -> {login, name, role, workspaces}
  const wordpress = wpGiven ? { read: 0, copied: 0, service: 0, unlisted: [] } : null;
  if (wpGiven) {
    const isService = opts.isServiceAccount || (() => false);
    for (const u of opts.wordpressUsers) {
      wordpress.read++;
      const login = String(u.username ?? u.slug ?? u.id ?? "");
      if (isService(login)) { wordpress.service++; continue; }
      const email = lower(u.email);
      const roles = (Array.isArray(u.roles) ? u.roles : []).map(String);
      if (!email) { notes.push(`WordPress user ${login} has no e-mail: not copied`); continue; }
      if (wp.has(email)) { notes.push(`${email} is in WordPress twice (${wp.get(email).login}, ${login}): the first is used`); continue; }
      const workspaces = tenants.filter((t) => isWordPress(t) && listedOn(t, email));
      if (!workspaces.length) {
        const elsewhere = tenants.filter((t) => listedOn(t, email)).map((t) => t.key);
        const why = elsewhere.length ? `: on the roster of ${elsewhere.join(", ")} only, which do${elsewhere.length === 1 ? "es" : ""} not run on WordPress`
          : roles.some((r) => lower(r) === "administrator") ? ": a WordPress administrator, whom Studio lets in unscoped today; not made a super admin here (do that by hand if they should stay one)" : "";
        wordpress.unlisted.push(`${login} <${email}> (${roles.join(", ") || "no role"})${why}`);
        continue;
      }
      if (!valid.email(email)) { blocking.push(`${email} (WordPress user ${login}): not an e-mail address webx-control accepts`); continue; }
      for (const r of roles) if (!FROM_WORDPRESS[lower(r)]) notes.push(`${email}: WordPress role "${r}" has no base role, read as viewer`);
      if (!roles.length) notes.push(`${email}: has no role on the WordPress site, read as viewer`);
      wp.set(email, { login, name: u.name ? String(u.name) : null, role: wordpressRole(roles), workspaces });
    }
    wordpress.copied = wp.size;
  }

  const users = [];
  const seen = new Set();
  for (const u of strapiUsers) {
    const email = lower(u.email);
    if (!email) { notes.push("a Strapi user has no e-mail: skipped"); continue; }
    if (seen.has(email)) { notes.push(`${email} is in Strapi twice: the first is used`); continue; }
    seen.add(email);
    if (!valid.email(email)) { blocking.push(`${email}: not an e-mail address webx-control accepts`); continue; }
    const codes = (u.roles || []).map((r) => r.code);
    const isSuper = codes.includes("strapi-super-admin");
    const role = baseRole(u.roles);
    for (const r of u.roles || []) {
      if (!FROM_STRAPI[r.code]) notes.push(`${email}: Strapi role "${r.name ?? r.code}" has no base role, read as viewer`);
    }
    const memberships = [];
    for (const t of spoken) {
      if (!listedOn(t, email)) continue;
      if (isWordPress(t)) {
        // a WordPress workspace's people are WordPress's accounts (below): with a Strapi account only, one cannot work in it today
        if (!wp.has(email)) notes.push(`${email} is on the roster of ${t.key}, a WordPress workspace, with no WordPress account: not made a member of it`);
        continue;
      }
      memberships.push(membership(t, email, role));
    }
    const full = [u.firstname, u.lastname].filter(Boolean).join(" ") || null;
    const name = fitName(full);
    if (name !== full) notes.push(`${email}: the name is longer than webx-control keeps (200 bytes) and was cut`);
    const disabled = u.isActive === false || u.blocked === true;
    // unscoped in Studio only when no workspace's roster lists them, a WordPress one included
    users.push({ email, body: { name, disabled, superAdmin: isSuper && !tenants.some((t) => listedOn(t, email)), memberships } });
  }
  // the WordPress workspaces' people: added to the record of someone Strapi has too, else a record of their own
  for (const [email, p] of wp) {
    const memberships = p.workspaces.map((t) => membership(t, email, p.role));
    const have = users.find((x) => x.email === email);
    if (!have) {
      const name = fitName(p.name);
      if (name !== p.name) notes.push(`${email}: the name is longer than webx-control keeps (200 bytes) and was cut`);
      users.push({ email, body: { name, disabled: false, superAdmin: false, memberships } });
      continue;
    }
    if (have.body.disabled) {
      // the Strapi account is inactive or blocked, the WordPress one signs in: the WordPress workspaces only
      const left = have.body.memberships.map((m) => m.tenantKey);
      notes.push(`${email}: the Strapi account is inactive or blocked${left.length ? `, so ${left.join(", ")} ${left.length === 1 ? "is" : "are"} left out` : ""}; the WordPress workspaces (${p.workspaces.map((t) => t.key).join(", ")}) are kept, where the WordPress account still signs in`);
      have.body.memberships = [];
      have.body.disabled = false;
    }
    have.body.memberships.push(...memberships);
    have.body.superAdmin = false;
    if (!have.body.name && p.name) have.body.name = fitName(p.name);
  }
  // the people a promotion names have to be members of that workspace
  for (const [t, emails] of promote) {
    for (const e of emails) {
      const member = users.some((u) => u.email === e && u.body.memberships.some((m) => m.tenantKey === t));
      if (!member) blocking.push(`--promote ${t}:${e}: ${e} is not a member of ${t}`);
    }
  }
  const report = [];
  for (const t of tenants) {
    const inIt = users.filter((u) => u.body.memberships.some((m) => m.tenantKey === t.key));
    if (inIt.length === 0) continue;
    const m = (u) => u.body.memberships.find((x) => x.tenantKey === t.key);
    const manages = (u) => !u.body.disabled && m(u).role === "admin" && !m(u).customRole;
    // today every member manages people, custom roles and SSO (gov: saveCustomRole, assignCustomRole, saveTenantSsoConfig,
    // auth.create and auth.remove check only the workspace); without a custom role, also security and the agent (gov:805, 818, 1870)
    const managesToday = (u) => !u.body.disabled;
    const admins = inIt.filter(manages).map((u) => u.email);
    const losing = inIt.filter((u) => managesToday(u) && !manages(u)).map((u) => `${u.email} (${m(u).role}${m(u).customRole ? " + " + m(u).customRole : ""})`);
    const promoted = [...(promote.get(t.key) || [])];
    const noAdmin = admins.length === 0;
    if (noAdmin) {
      const candidates = inIt.filter(managesToday).map((u) => u.email);
      blocking.push(`${t.key} would have no admin (one with no custom role manages people, roles, sign-in, security and the agent): name one with --promote ${t.key}:<email>${candidates.length ? ` (today's: ${candidates.join(", ")})` : ""}`);
    }
    report.push({ tenantKey: t.key, members: inIt.length, admins, losing, promoted, noAdmin });
  }
  return { users, report, notes, blocking, spokenFor: spoken.map((t) => t.key), wordpress };
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * A tenant's sign-in settings as webx-control keeps them (PUT /admin/tenants/<key>/identity), always `legacy`: copying settings
 * switches nothing. The SSO provider and client come from tenant.sso, the client secret decrypted with `decrypt` (Studio's
 * WEBX_ENCRYPTION_KEY) so control can seal it under its own key; the MFA requirement from tenant.features.security.
 * @param now milliseconds (a start of the MFA requirement after it is not carried)
 * @returns {body: object|null, notes: [string], blocking: [string]} body null: nothing to carry
 */
export function mapWorkspace(tenant, decrypt, now = Date.now()) {
  const notes = [];
  const blocking = [];
  const body = { mode: "legacy", allowJit: false, requireVerifiedEmail: true };
  let carried = false;
  if (!valid.tenant(tenant.key)) {
    blocking.push(`workspace key "${tenant.key}" is not one webx-control accepts (2 to 32 of a-z, 0-9 and -)`);
    return { body: null, notes, blocking };
  }
  const sso = tenant.sso || {};
  if (sso.issuerUrl) {
    if (!valid.issuer(sso.issuerUrl)) {
      notes.push(`${tenant.key}: SSO provider "${sso.issuerUrl}" is not one webx-control accepts (https without a query, fragment, user or spaces; http only on this machine): not copied`);
    } else {
      body.issuer = sso.issuerUrl;
      if (sso.clientId) {
        if (valid.clientId(sso.clientId)) body.clientId = sso.clientId;
        else notes.push(`${tenant.key}: SSO client id is not one webx-control accepts (1 to 255 visible characters): not copied`);
      }
      if (sso.clientSecretEnc) {
        if (!decrypt) blocking.push(`${tenant.key}: WEBX_ENCRYPTION_KEY is needed to carry the SSO client secret`);
        else {
          try { body.clientSecret = decrypt(sso.clientSecretEnc); }
          catch { blocking.push(`${tenant.key}: the SSO client secret does not decrypt (is WEBX_ENCRYPTION_KEY Studio's?)`); }
        }
      }
      carried = true;
      if (!sso.enabled) notes.push(`${tenant.key}: SSO is switched off in Studio; its settings are copied all the same`);
      notes.push(`${tenant.key}: today SSO adds anyone the provider vouches for as Editor; control will not (allowJit off), and never adopts someone who already has an account elsewhere: give people a membership, or allowJit with a jitRole for new people, before the workspace switches`);
    }
  }
  const security = tenant.features?.security || {};
  if (security.mfaRequired) {
    body.mfaRequired = true;
    if (security.mfaRequiredAt && ISO.test(security.mfaRequiredAt)) {
      if (Date.parse(security.mfaRequiredAt) <= now) body.mfaRequiredAt = security.mfaRequiredAt;
      else notes.push(`${tenant.key}: the MFA requirement starts in the future in Strapi (${security.mfaRequiredAt}); in webx-control it starts when it is copied`);
    }
    carried = true;
  }
  return { body: carried ? body : null, notes, blocking };
}
