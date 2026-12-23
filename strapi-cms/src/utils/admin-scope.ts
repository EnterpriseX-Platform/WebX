/* Which workspace an admin account acts on, in the routes that take it from the account and not from what the request says.
 *
 * The console's routes (src/api/console) and the dashboard's (src/api/analytics) are the admin panel's own, opened to an admin's session
 * token with the policy global::admin-only. A person who is no Super Admin acts in the one workspace the engine places them in: the newest
 * roster that lists them (utils/custom-role.ts adminTenantFor, the map the hook in src/index.ts scopes their content by), so for a person
 * two workspaces list the console's Branding screen writes the workspace Studio shows and the hook scopes to. The dashboard counts that
 * workspace whatever the request names (?tenant=, X-Tenant or the Host, which the tenant middleware reads for every /api/ request), so an
 * Author of one workspace sees its counts, titles, polls, audit rows with their administrators' addresses and analytics settings, and no
 * other workspace's. A Super Admin (an operator, the scheduler) names the workspace.
 *
 * A workspace's own service account (svc-<key>@<domain>, C4 step 10) is on no roster: its name says which workspace it belongs to, and a
 * name alone places nobody (a credential that leaks gives nothing on its own, utils/service-accounts.ts). Studio calls with it for a
 * person signed in through webx-control, always with webx-control's signed token (X-WebX-Acting), so the workspace is the one that token
 * names, when it is the account's own, and the person's role is the token's. The dashboard and the console place it there, so a person
 * signed in through webx-control in a workspace with a credential of its own has Analytics, the monthly report, the content counts and
 * the Branding and footer screens. */
import { TENANT_UID } from './tenants';
import { adminTenantFor } from './custom-role';
import { workspaceOfServiceAccount } from './service-accounts';
import { acting as actingWiring, actingConfig, validTenantKey, verifyActingToken, type ActingClaims } from './webx-token';
import { actingAccess } from './acting-rules';
import { requestedTenant } from './tenant-param';

const lc = (s: any) => String(s || '').toLowerCase();

/** The codes of the roles an admin account holds, read from its own record. `[]` when they cannot be read, which is neither a Super Admin
 * nor an Editor: what is asked of them is then refused or narrowed, never widened. */
export async function roleCodes(strapi: any, adminId: any): Promise<string[]> {
  try {
    const full = await strapi.db.query('admin::user').findOne({ where: { id: adminId }, populate: { roles: true } });
    return (full?.roles || []).map((r: any) => String(r?.code || ''));
  } catch { return []; }
}

/** Whether this admin account names the workspace it acts on: a Super Admin. Not a workspace's own service account, whatever role it was
 * given: its workspace is the one webx-control's token names, or none (the hook holds it the same way, src/index.ts). `codes` are the
 * account's role codes, when the caller has read them already. */
export async function actsAsSuperAdmin(strapi: any, admin: any, codes?: string[]): Promise<boolean> {
  if (workspaceOfServiceAccount(admin?.email)) return false;
  return (codes ?? (await roleCodes(strapi, admin?.id))).includes('strapi-super-admin');
}

/** The record of the workspace this address is placed in, with the columns asked for (and its number, key and roster, which are always
 * there), or undefined when the engine places them in none. The place is the map's; the record is read now, and a person taken off the
 * roster is in none: the map is kept for 30 seconds, and a person who was taken off is not served for the rest of it. */
export async function placedTenant(strapi: any, email: string, select: string[] = []): Promise<any | undefined> {
  const placed = await adminTenantFor(strapi, email);
  if (!placed) return undefined;
  const row = await strapi.db.query(TENANT_UID).findOne({ where: { id: placed.id }, select: [...new Set([...select, 'id', 'key', 'adminEmails'])] });
  return row && (row.adminEmails || []).map(lc).includes(lc(email)) ? row : undefined;
}

/** A header of the request, as the context the controller was given holds it: koa's `get`, or the parsed `request.header` of a test's. */
function headerOf(ctx: any, name: string): string {
  const v = typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.request?.header?.[name.toLowerCase()];
  return typeof v === 'string' ? v : '';
}

/**
 * Who a workspace's own service account (`own` is its workspace) is acting for on this request: what webx-control's signed token
 * (X-WebX-Acting) says, when the request carries a good one that names that same workspace. Anything else is null, and the account is
 * placed nowhere: no token, a token that is not good or not for this workspace (another workspace's, or one that this engine cannot check
 * because WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN are not set), the unsigned headers beside it saying something else. The checks are the
 * document hook's (src/index.ts, actingIdentity).
 */
export async function ownAccountActing(ctx: any, own: string): Promise<ActingClaims | null> {
  const token = headerOf(ctx, 'x-webx-acting');
  const cfg = actingConfig();
  if (!token || !cfg) return null;
  let verified: any;
  try { verified = await verifyActingToken(token, actingWiring(cfg).keyFor, Math.floor(Date.now() / 1000)); } catch { return null; }
  if (!verified || verified.ok === false) return null;
  const claims = verified.claims as ActingClaims;
  if (claims.tenantKey !== own) return null;
  const email = lc(headerOf(ctx, 'x-webx-acting-email'));
  const key = headerOf(ctx, 'x-webx-acting-tenant');
  if ((email && email !== claims.email) || (key && key !== claims.tenantKey)) return null;
  return claims;
}

/** The one workspace a request made for a person is held to, and the person when the token says so. */
export type Held = { key: string; email: string | null; claims?: ActingClaims };

/**
 * The workspace a Super Admin's request is for, when it carries webx-control's acting headers: Studio calling for a person signed in
 * through webx-control, on the shared account's credential, in a workspace that has no service account of its own. The request is for the
 * one workspace those headers name, whatever else it says (?tenant=, X-Tenant, the Host), and a request that names another one is refused:
 * the workspace is the token's, when there is a token (it has to be good: checked as the document hook checks it, src/index.ts), else the
 * one the unsigned header names. A request with no acting header is the account's own and names its workspace itself, which is what Studio's
 * own bookkeeping calls do.
 *
 * It only narrows: what it believes of a person is nothing a Super Admin's own credential did not already give, and from an account that
 * is no service account the headers are not believed as an identity at all (the hook) but still hold the request to the workspace they
 * name. `null` for a request that carries none of them.
 */
export type Hold = { held?: Held; refused?: string };
export async function actingHold(ctx: any): Promise<Hold | null> {
  const token = headerOf(ctx, 'x-webx-acting');
  const email = lc(headerOf(ctx, 'x-webx-acting-email'));
  const key = headerOf(ctx, 'x-webx-acting-tenant');
  if (!token && !email && !key) return null;
  let held: Held;
  if (token) {
    const cfg = actingConfig();
    if (!cfg) return { refused: 'This engine does not check acting tokens: set WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN.' };
    let verified: any;
    try { verified = await verifyActingToken(token, actingWiring(cfg).keyFor, Math.floor(Date.now() / 1000)); } catch { return { refused: 'The acting token cannot be checked.' }; }
    if (!verified || verified.ok === false) return { refused: `The acting token is not good: ${verified?.why || 'not a token'}.` };
    const claims = verified.claims as ActingClaims;
    if ((email && email !== claims.email) || (key && key !== claims.tenantKey)) return { refused: 'The acting headers do not match the token.' };
    held = { key: claims.tenantKey, email: claims.email, claims };
  } else {
    if (!validTenantKey(key)) return { refused: 'The acting workspace is not named.' };
    held = { key, email: email || null };
  }
  const asked = requestedTenant(ctx?.query, headerOf(ctx, 'x-tenant'));
  if (asked.malformed || (asked.key && asked.key !== held.key)) return { refused: 'This request acts in one workspace and names another.' };
  return { held };
}

/** Where an admin request acts: the workspace's record, and, for a workspace's own service account, the person the token names. */
export type Placed = { row: any; acting?: ActingClaims };

/** The workspace an admin account that is no Super Admin acts in, for the request in hand, or undefined when it has none: the roster that
 * places it (placedTenant), or, for a workspace's own service account, webx-control's token (ownAccountActing) and no roster. */
export async function placedFor(strapi: any, ctx: any, select: string[] = []): Promise<Placed | undefined> {
  const email = lc(ctx?.state?.adminUser?.email);
  const own = workspaceOfServiceAccount(email);
  if (!own) {
    const row = await placedTenant(strapi, email, select);
    return row ? { row } : undefined;
  }
  const claims = await ownAccountActing(ctx, own);
  if (!claims) return undefined;
  const row = await strapi.db.query(TENANT_UID).findOne({ where: { key: claims.tenantKey }, select: [...new Set([...select, 'id', 'key', 'adminEmails'])] });
  return row ? { row, acting: claims } : undefined;
}

/** Whether the caller changes the workspace's branding (the brand, template, watermark, footer, contact and live-chat settings): an
 * Editor or a Super Admin of the engine. For a person acting through a workspace's own service account the account is an Editor whoever
 * it acts for, so it is the token's role: an administrator or an Editor of the workspace, as Studio holds a session of webx-control's
 * (webx-studio/app/api/strapi), not an Author or a Viewer. */
export function mayChangeBranding(placed: Placed, codes: string[]): boolean {
  const by = placed.acting;
  if (by) return by.superAdmin || by.role === 'admin' || by.role === 'editor';
  return codes.includes('strapi-super-admin') || codes.includes('strapi-editor');
}

/** Whether the caller exports every form submission of the workspace. Whoever the engine places there may; a person acting
 * through a workspace's own service account may when webx-control's catalogue lets their role read all of its content (utils/acting-rules.ts:
 * an administrator, an Editor, a Viewer; an Author reads what they made). */
export function mayExport(placed: Placed): boolean {
  const by = placed.acting;
  return by ? actingAccess(by.role, by.superAdmin, 'read') === 'all' : true;
}

/** Whether the caller may set the workspace's roster, as far as the engine can tell: a Super Admin; for a person acting through a
 * workspace's own service account webx-control's word (an administrator with no custom role, or a Super Admin); for anyone else a member
 * with no custom role who has Strapi's Editor role or its Super Admin's. (Studio's own question for a session of its own is
 * mayChangeSignOnRules, webx-studio/lib/cms/signOnRules.ts.) A person made on the spot with the lowest role (an Author) never changes who
 * is in the workspace. */
export function isAdministrator(placed: Placed, codes: string[], email: string): boolean {
  const by = placed.acting;
  if (by) return by.superAdmin || (by.role === 'admin' && !by.customRole);
  if ((placed.row.customRoleAssignments || {})[lc(email)]) return false;
  return codes.includes('strapi-super-admin') || codes.includes('strapi-editor');
}

/** The admin accounts these addresses belong to (with their roles), and no others: a roster's people, not every account the engine has. The
 * read names the addresses (as written and in lower case, which is how Strapi stores them) a hundred at a time, and what comes back is held
 * to the ones asked for whatever the read made of the question. */
export async function accountsOf(strapi: any, emails: string[]): Promise<any[]> {
  const wanted = new Set(emails.map(lc).filter(Boolean));
  const forms = [...new Set(emails.map((e) => String(e || '').trim()).filter(Boolean).flatMap((e) => [e, lc(e)]))];
  const found: any[] = [];
  for (let i = 0; i < forms.length; i += 100) {
    found.push(...await strapi.db.query('admin::user').findMany({
      where: { email: { $in: forms.slice(i, i + 100) } },
      select: ['id', 'firstname', 'lastname', 'email', 'isActive', 'blocked'],
      populate: { roles: { select: ['name', 'code'] } },
    }));
  }
  return found.filter((u, at) => wanted.has(lc(u.email)) && found.findIndex((x) => x.id === u.id) === at);
}
