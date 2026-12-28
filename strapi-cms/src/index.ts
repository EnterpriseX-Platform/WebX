import fs from 'fs';
import path from 'path';
import type { Core } from '@strapi/strapi';
import { errors } from '@strapi/utils';
import {
  ensureThaiLocale, ensurePublicPermissions, backfillTenant, grantLocalesToEditorRoles, seedScheduler,
  ensureEditorPublishPermissions, ensurePageBuilderEditorPermissions, ensureBlockTypeFieldPermissions, ensureAuthorsReadWholeWorkspace,
  ensureBreakingNewsPermissions,
  removePlatformTypeAccessFromPersonRoles,
} from './setup';
import { adminTenantFor, resolveCustomRolePerms } from './utils/custom-role';
import { allTenantRows } from './utils/tenants';
import { auditedByWebx } from './utils/governed-audit';
import { acting as actingWiring, actingConfig, validTenantKey, verifyActingToken, type ActingClaims } from './utils/webx-token';
import { actingAccess, contentActionOf, policyRoleName } from './utils/acting-rules';
import { isServiceAccount, workspaceOfServiceAccount } from './utils/service-accounts';
import { controlHolds } from './utils/control-holds';
import { assertFileLinks, filesMadeHere, signedInWithFullAccessToken } from './utils/media-links';
import { personsOwnAccount } from './utils/media-caller';
import { assertRelationLinks } from './utils/relation-links';
import { readLinks } from './utils/link-values';
import { pinRelationReads } from './utils/relation-routes';
import { holdAdminRoutes } from './utils/admin-routes';
import { cachedPolicies, forbiddenFor, readAll, readControlPolicies, type PolicySlot } from './utils/field-policy';
import { publishedOnly } from './utils/published-only';
import { PLATFORM_READ_REFUSED, PLATFORM_WRITE_REFUSED, READ_ACTIONS, ownRows } from './utils/platform-types';
import { noteMissingKey } from './utils/mfa';

/** content type ที่ผูกกับ tenant (ต้อง scope) — exported so
 * api/internal/controllers/internal.ts's tenantOf() can validate its own
 * caller-supplied `uid` against the same set, rather than accepting any
 * content-type uid at all. */
export const SCOPED = new Set([
  'api::home-page.home-page',
  'api::article.article', 'api::service.service', 'api::faq.faq', 'api::job.job',
  'api::banner.banner', 'api::video.video', 'api::award.award',
  'api::complaint.complaint', 'api::application.application', 'api::registration.registration',
  'api::consent-log.consent-log',
  'api::download.download', 'api::ebook.ebook', 'api::gallery.gallery', 'api::popup.popup', 'api::poll.poll',
  'api::landing.landing', 'api::page.page',
  'api::blog.blog', 'api::catalog.catalog', 'api::weblink.weblink', 'api::top-graphic.top-graphic',
  'api::event.event', 'api::location.location', 'api::sitemap-node.sitemap-node',
  'api::menu-item.menu-item', 'api::contact-message.contact-message',
  'api::breaking-news.breaking-news',
  'api::dataset.dataset',
  'api::search-stat.search-stat',
  // block-type, icon, release, review: each carries a `tenant` relation
  // (same shape as everything else above), so each belongs in this set.
  // This middleware return-nexts immediately for anything not in SCOPED, so
  // a type missing here has ZERO tenant filter/stamp/ownership-check: with
  // Editor/Author holding full content-manager CRUD on block-type and icon
  // (seed.ts), any tenant's editor could read/write/delete another tenant's
  // custom block definitions and icon library. release/review are not
  // granted to non-super-admin roles, but carry the same relation. This Set
  // is hand-enumerated rather than derived from "has a `tenant` relation",
  // which is why the boot-time check below
  // (warnIfTenantRelationMissingFromScoped) warns on any tenant-relation
  // content type missing here.
  'api::block-type.block-type', 'api::icon.icon', 'api::release.release', 'api::review.review',
  // Deliberately NOT 'plugin::upload.file' here (the media library:
  // search/tag/reuse/crop/caption): NEITHER path this
  // middleware could otherwise ride on actually reaches it — the upload
  // plugin's own /upload/* routes call strapi.db.query(FILE_MODEL_UID)
  // directly (never strapi.documents(uid), per its dist source), and
  // content-manager's generic collection-types route 403s on it too (the
  // plugin marks it `content-manager: { visible: false }`). Tenant scoping
  // for media instead lives entirely in its own purpose-built API —
  // src/api/media-meta — which does the same filter/stamp/guard job this
  // middleware does for everything else, just explicitly.
]);
const READS = new Set(['findMany', 'findFirst', 'findOne', 'count']);
// the actions on the entry a call names (its document number): it is the writer's workspace's, or no workspace's. A clone is made of the entry it copies.
const GUARDED = new Set(['update', 'delete', 'publish', 'unpublish', 'clone']);
// the types whose entries that no workspace holds are the platform's: a block type that belongs to no workspace is an entry of the shared
// block library (webx-studio lib/cms/governance.ts, blockLibrary) or an operator's own, written by the platform's service account, and a
// workspace's people install a copy of their own through Studio instead. For these, none of the actions above is a workspace person's on
// such an entry (an update would otherwise also claim it for the writer's workspace).
export const PLATFORM_WHEN_NO_WORKSPACE = new Set(['api::block-type.block-type']);
// the shared block library's marks on a block type: written by the platform's service account on an entry that no workspace holds. A
// workspace person's write of them is dropped (below), whatever their role's fields hold: Strapi gives its default roles every field of
// a type at their first start.
export const LIBRARY_MARKS: Readonly<Record<string, readonly string[]>> = { 'api::block-type.block-type': ['sharedFrom', 'sharedKey'] };
const WRITE_ACTIONS = new Set(['create', 'update', 'delete', 'publish', 'unpublish']);

/**
 * The demo content is a pack of its own, which not every edition carries: a start writes it only where the pack is, and
 * there the pack decides whether this start should (a fresh database only: utils/demo-seed.ts).
 */
async function seedDemoContent(strapi: Core.Strapi) {
  const pack = ['demo.js', 'demo.ts'].map((f) => path.join(__dirname, 'seed', f)).find((f) => fs.existsSync(f));
  if (!pack) {
    strapi.log.info('[seed] no demo content: this edition has no demo pack');
    return;
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  await require(pack).seedDemoContent(strapi);
}

/** Boot-time backstop for exactly the bug class SCOPED's own comment above
 * describes (a content type with a `tenant` relation that is missing from
 * this hand-enumerated set) — a loud, impossible-to-miss warning in server
 * logs on every boot if there is one, rather than relying on someone
 * noticing it by reading the code. Diagnostic only: logs, never throws
 * or blocks boot, since a content type CAN legitimately carry a `tenant`
 * relation without needing this middleware's scoping (e.g. a type that's
 * handled by its own purpose-built API, the way media-meta handles
 * uploads) — a human still has to look and decide, this just makes sure
 * they're prompted to. */
function warnIfTenantRelationMissingFromScoped(strapi: any) {
  const missing: string[] = [];
  for (const [uid, model] of Object.entries<any>(strapi.contentTypes || {})) {
    if (!uid.startsWith('api::') || uid === 'api::tenant.tenant' || SCOPED.has(uid)) continue;
    const attrs = model?.attributes || {};
    const hasTenantRelation = Object.values<any>(attrs).some(
      (a: any) => a?.type === 'relation' && a?.target === 'api::tenant.tenant'
    );
    if (hasTenantRelation) missing.push(uid);
  }
  if (missing.length) {
    strapi.log.warn(
      `[tenant-scoping] ${missing.length} content type(s) carry a 'tenant' relation but are NOT in src/index.ts's SCOPED set — reads/writes for them get NO tenant filter/stamp/ownership-check from this middleware: ${missing.join(', ')}. Add them to SCOPED if they should be tenant-isolated, or note here why not if they're deliberately handled elsewhere (e.g. their own dedicated API).`
    );
  }
}

/** Field-level RBAC — policy cache + strip ฟิลด์ที่ role ปัจจุบันไม่มีสิทธิ์เขียน (hidden/readonly) */
/** A policy row names the workspace it is for (utils/field-policy.ts): what holds a workspace's people is its own rows and the platform's
 * (those that name none), so the cache is one list for each workspace, and the one for no workspace is every row. */
const policyCache = new Map<string, PolicySlot>();
/** C3: once Studio keeps the field policies in webx-control (WEBX_CONTROL_HOLDS names field-policy, here as on Studio), they are read
 * from there (GET /engine/field-policies, with the engines' credential), not from this Strapi's own copy, which stops changing. The
 * workspace is asked for (`?tenant=`), so that the answer is its rows and not the first 500 of every workspace's; a webx-control that does not
 * know the parameter answers with every row, and the rows are narrowed to the workspace here either way (policiesFor). */
async function getFieldPolicies(strapi: any, tenantKey: string | null) {
  // a read that fails keeps the last list (none at the very start) and is asked for again in 15 seconds, with a line in the log each time
  return cachedPolicies(policyCache, tenantKey || '', Date.now(), async () => {
    const cfg = controlHolds('field-policy') ? actingConfig() : null;
    if (cfg) return readControlPolicies(cfg, tenantKey);
    // a workspace's rows and the platform's (no key, or an empty one), read to the end
    const where = tenantKey ? { $or: [{ tenantKey }, { tenantKey: null }, { tenantKey: '' }] } : {};
    return readAll((offset, limit) => strapi.db.query('api::field-policy.field-policy').findMany({ where, orderBy: { id: 'asc' }, offset, limit }));
  }, (message) => strapi.log.warn(message));
}
async function roleNamesOf(strapi: any, user: any): Promise<string[]> {
  const roles = user?.roles || [];
  const names = roles.map((r: any) => r?.name).filter(Boolean);
  if (names.length) return names;
  const ids = roles.map((r: any) => r?.id).filter(Boolean);
  if (!ids.length) return [];
  try { const rs = await strapi.db.query('admin::role').findMany({ where: { id: { $in: ids } }, select: ['name'] }); return rs.map((r: any) => r.name); }
  catch { return []; }
}
async function isSuperAdmin(strapi: any, user: any): Promise<boolean> {
  const roles = user?.roles || [];
  if (roles.some((r: any) => r?.code === 'strapi-super-admin' || r?.name === 'Super Admin')) return true;
  const ids = roles.map((r: any) => r?.id).filter(Boolean);
  if (!ids.length) return false;
  try { const rs = await strapi.db.query('admin::role').findMany({ where: { id: { $in: ids } }, select: ['code'] }); return rs.some((r: any) => r.code === 'strapi-super-admin'); }
  catch { return false; }
}
/** An engine admin account (what the admin panel's sessions carry: a list of roles) that is no Super Admin, for the one question the
 * hook below asks when it finds no workspace for a request: whether this is someone to refuse. A Super Admin (an operator, the scheduler)
 * is on no roster by design and acts on every workspace; nobody signed in (a visitor, an API token, the engine's own work at start) and
 * an account that is not an admin's (a site's visitor with a login) are not what this is about. */
export async function isUnplacedAdmin(strapi: any, reqCtx: any): Promise<boolean> {
  const user = reqCtx?.state?.user;
  if (!user || !Array.isArray(user.roles)) return false;
  return !(await isSuperAdmin(strapi, user));
}
/** A person's own engine session: an admin account (what a session of the admin panel carries, and what Studio's calls with a person's own token
 * do) that is neither a service account nor a Super Admin. The platform's own record types (utils/platform-types.ts) are held to it below. The
 * shared account, a Super Admin, a service account, an API token, a visitor and the engine's own work are not such a session. */
async function isPersonsSession(strapi: any, reqCtx: any): Promise<boolean> {
  const user = reqCtx?.state?.user;
  if (!user || !Array.isArray(user.roles) || isServiceAccount(user.email)) return false;
  return !(await isSuperAdmin(strapi, user));
}

/** What a person's own session does with a content type of this engine that is outside the scoped set (utils/platform-types.ts): it changes
 * none of them; it reads the rows of its own workspace of a type that has a workspace and is not withheld, and nothing else; a type that has
 * no answer there is refused altogether. Strapi's own types (`admin::`, `plugin::`) are held by their own permissions and are not this. The
 * workspace is the one whose roster lists the account, whatever the request names. */
async function holdPlatformType(strapi: any, reqCtx: any, context: any): Promise<void> {
  if (!String(context.uid).startsWith('api::')) return;
  if (!READ_ACTIONS.has(context.action)) throw new errors.ForbiddenError(PLATFORM_WRITE_REFUSED);
  const place = await adminTenantFor(strapi, reqCtx.state.user.email);
  if (!place) throw new errors.ForbiddenError('This account belongs to no workspace.');
  const own = ownRows(context.uid, place.key);
  if (!own) throw new errors.ForbiddenError(PLATFORM_READ_REFUSED);
  const [field] = Object.keys(own);
  context.params = context.params || {};
  if (context.action === 'findOne' && context.params.documentId) {
    const row = await strapi.db.query(context.uid).findOne({ where: { documentId: context.params.documentId }, select: [field] });
    if (row && row[field] !== place.key) throw new errors.ForbiddenError(PLATFORM_READ_REFUSED);
  }
  context.params.filters = context.params.filters ? { $and: [context.params.filters, own] } : own;
}

/** `signed`: the call is made for someone on webx-control's token (C4 step 8), who is policed as the Strapi role their base role stands
 * for (utils/acting-rules.ts), and as a super admin only if webx-control says they are one. */
async function stripPolicyFields(strapi: any, user: any, uid: string, data: any, signed: ActingClaims | undefined, tenantKey: string | null) {
  if (!data || typeof data !== 'object') return data;
  if (signed ? signed.superAdmin : await isSuperAdmin(strapi, user)) return data; // super admins bypass field policies
  const policies = await getFieldPolicies(strapi, tenantKey);
  if (!policies.length) return data;
  const names = signed ? [policyRoleName(signed.role)].filter((n): n is string => Boolean(n)) : await roleNamesOf(strapi, user);
  if (!names.length) return data;
  // the workspace's own rows and the platform's: what another workspace's administrators set does not hold this one's people
  const forbidden = forbiddenFor(policies, tenantKey, uid, names);
  if (!forbidden.size) return data;
  const out: any = {};
  for (const k of Object.keys(data)) if (!forbidden.has(k)) out[k] = data[k];
  return out;
}

/**
 * tenant ที่มีผลต่อ request ปัจจุบัน:
 * - public API: มาจาก HTTP middleware (Host/X-Tenant/?tenant) → ctx.state.tenantKey
 * - หลังบ้าน (content-manager): มาจากอีเมล admin ที่ล็อกอิน → Tenant.adminEmails
 * - super admin / ตอน seed: คืน null → ไม่ scope (เห็น/แก้ได้ทุก tenant)
 */
async function effectiveTenant(strapi: any) {
  const reqCtx: any = strapi.requestContext?.get?.();
  if (!reqCtx) return null;
  // unknown: the request named a tenant that does not exist (decision D9, src/middlewares/tenant.ts)
  if (reqCtx.state?.tenantKey) return { key: reqCtx.state.tenantKey, id: reqCtx.state.tenantId, unknown: reqCtx.state.tenantUnknown === true };
  const email = reqCtx.state?.user?.email;
  if (email) return await adminTenantFor(strapi, email);
  return null;
}

/** Who a request acts for and in which workspace: the person a service account acts for (their workspace), else the workspace the account
 * is listed in, and none for a Super Admin, who acts on every workspace. An admin account that is no Super Admin and that no workspace
 * lists is refused. With no workspace the rest of the hook applies none (no filter, no stamp, no ownership check), which is how a Super
 * Admin reads every workspace, and how such an account would too, were it not refused. The hook asks it for every document; the routes
 * of Strapi's admin panel that list entries below the hook ask it through placeOfRequest. */
async function placeRequest(strapi: any, reqCtx: any): Promise<{ acting: Acting | null; eff: any }> {
  const acting = await actingIdentity(strapi, reqCtx);
  const eff = acting ? acting.tenant : await effectiveTenant(strapi);
  if (!acting && !eff && (await isUnplacedAdmin(strapi, reqCtx))) {
    throw new errors.ForbiddenError('This account belongs to no workspace.');
  }
  return { acting, eff };
}

/** The data of a write, without the number of an entry or of a document in it: Strapi numbers a new entry and its document itself, and a
 * write changes the entry it is made on and no other, so a request chooses neither. */
function withoutNumbers(data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data || {};
  const { id: _entry, documentId: _document, ...rest } = data;
  return rest;
}

/** Whether the person who writes may link what they choose, in a workspace that does not hold it: a Super Admin (whom webx-control says is
 * one, when a service account acts for someone), and a request that signed in with a full-access API token. */
async function mayLinkAnything(strapi: any, reqCtx: any, acting: Acting | null): Promise<boolean> {
  if (acting?.signed) return acting.signed.superAdmin === true;
  const adminUser = acting ? acting.user : reqCtx?.state?.user;
  return signedInWithFullAccessToken(reqCtx) || (Boolean(adminUser) && (await isSuperAdmin(strapi, adminUser)));
}

/** The workspace the request being served acts in, as the hook above places it for a document (none for a Super Admin who no workspace
 * lists), and whether it links what it chooses. A request the engine can place in no workspace and that is no Super Admin's is refused,
 * here as there. */
export async function placeOfRequest(strapi: any): Promise<{ workspace: { key: string; id?: number; unknown?: boolean } | null; linksAnything: boolean }> {
  const reqCtx = strapi.requestContext?.get?.();
  const { acting, eff } = await placeRequest(strapi, reqCtx);
  return { workspace: eff ?? null, linksAnything: eff ? await mayLinkAnything(strapi, reqCtx, acting) : true };
}

function requestHeader(reqCtx: any, name: string): string {
  const v = reqCtx?.get ? reqCtx.get(name) : reqCtx?.request?.header?.[name];
  return typeof v === 'string' ? v : '';
}

type Acting = { email: string; tenant: any; user: any; signed?: ActingClaims };

/** A workspace by its key, for a call made for someone on webx-control's token (the token names the workspace by key). */
let tenantKeys: { at: number; map: Map<string, { key: string; id: number }> } = { at: 0, map: new Map() };
export async function tenantByKey(strapi: any, key: string) {
  const now = Date.now();
  if (now - tenantKeys.at > 30_000 || !tenantKeys.map.has(key)) {
    // every workspace, as the map of who belongs to whom reads them (utils/tenants.ts), so a token that names the 1001st workspace names
    // one the engine has
    const list = await allTenantRows(strapi, ['id', 'key']);
    tenantKeys = { at: now, map: new Map(list.map((t: any) => [t.key, { key: t.key, id: t.id }])) };
  }
  return tenantKeys.map.get(key) || null;
}

/**
 * Who a call is made for, when a service account (utils/service-accounts.ts) makes it on someone else's behalf: a person signed in
 * through webx-control, or a background job's owner. From any other account the acting headers are ignored, since its own session
 * scopes it.
 *
 * C4 step 8: X-WebX-Acting carries webx-control's signed 60-second token (utils/webx-token.ts), and the person, their workspace,
 * their base role and their custom role are taken from it: their workspace's people are webx-control's then, not this roster's.
 * The unsigned headers (X-WebX-Acting-Email, X-WebX-Acting-Tenant) are believed only for a workspace that does not sign in
 * through webx-control (whose people are the roster's, which they are checked against): in one that does, whoever
 * holds a service account's credential could otherwise name anyone. WEBX_LEGACY_ACTING=1 believes them everywhere (a rollback); with
 * WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN unset, step 8 is off and the unsigned headers are all there is.
 */
async function actingIdentity(strapi: any, reqCtx: any): Promise<Acting | null> {
  const token = requestHeader(reqCtx, 'x-webx-acting');
  const email = requestHeader(reqCtx, 'x-webx-acting-email').toLowerCase();
  const tenantKey = requestHeader(reqCtx, 'x-webx-acting-tenant');
  // C4 step 10: a workspace's own service account acts only for someone in that workspace, on webx-control's token: on its own it
  // may do nothing (a credential that leaks gives nothing), and the unsigned headers are not for it
  const ownWorkspace = workspaceOfServiceAccount(reqCtx?.state?.user?.email);
  if (ownWorkspace && !token) {
    throw new errors.ForbiddenError("A workspace's service account acts only for someone, on webx-control's token (X-WebX-Acting).");
  }
  if (!token && !email && !tenantKey) return null;
  if (!isServiceAccount(reqCtx?.state?.user?.email)) return null;
  const cfg = actingConfig();
  if (token) {
    if (!cfg) throw new errors.ForbiddenError('This Strapi does not check acting tokens: set WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN.');
    const v = await verifyActingToken(token, actingWiring(cfg).keyFor, Math.floor(Date.now() / 1000));
    if (v.ok === false) throw new errors.ForbiddenError(`The acting token is not good: ${(v as { why: string }).why}.`);
    const c = (v as { claims: ActingClaims }).claims;
    if (ownWorkspace && ownWorkspace !== c.tenantKey) throw new errors.ForbiddenError('This service account acts only in its own workspace.');
    // the unsigned headers, sent beside it for an engine that does not check tokens, have to say the same
    if ((email && email !== c.email) || (tenantKey && tenantKey !== c.tenantKey)) throw new errors.ForbiddenError('The acting headers do not match the token.');
    const tenant = await tenantByKey(strapi, c.tenantKey);
    if (!tenant) throw new errors.ForbiddenError('The token names a workspace this Strapi does not have.');
    // their own engine account, if they have one: what "their own" entries are (createdBy), and who is recorded as having written. An
    // address on a token is theirs only where the account that has it is (utils/media-caller.ts, personsOwnAccount)
    const user = await personsOwnAccount(strapi, c);
    return {
      email: c.email,
      tenant: { ...tenant, customRoleAssignments: c.customRole ? { [c.email]: c.customRole } : {} },
      user,
      signed: c,
    };
  }
  // C4 step 11: once the engines' own sign-in is retired (WEBX_LEGACY_SIGN_IN=off) every workspace signs in through webx-control,
  // and the unsigned headers are believed nowhere (WEBX_LEGACY_ACTING does not change that)
  if (process.env.WEBX_LEGACY_SIGN_IN === 'off') {
    throw new errors.ForbiddenError("The old acting headers are retired: who is acting is believed only from webx-control's signed token (X-WebX-Acting).");
  }
  if (cfg && process.env.WEBX_LEGACY_ACTING !== '1') {
    if (!validTenantKey(tenantKey)) throw new errors.ForbiddenError('The acting workspace is not named.');
    let mode: string;
    try {
      mode = await actingWiring(cfg).mode(tenantKey);
    } catch {
      throw new errors.ForbiddenError('webx-control cannot be asked whether this workspace needs a signed acting token.');
    }
    if (mode !== 'legacy') throw new errors.ForbiddenError('This workspace signs in through webx-control: who is acting is believed only from its signed token (X-WebX-Acting).');
  }
  const tenant = email ? await adminTenantFor(strapi, email) : null;
  if (!tenant || tenant.key !== tenantKey) throw new errors.ForbiddenError('The acting user does not belong to this workspace.');
  const user = await strapi.db.query('admin::user').findOne({ where: { email }, populate: ['roles'] });
  if (!user || user.isActive === false) throw new errors.ForbiddenError('The acting user is not an active account.');
  return { email, tenant, user };
}

/** The id of the engine account an entry was made by (createdBy), for "own" entries. */
async function createdByOf(strapi: any, uid: string, documentId: string): Promise<number | null> {
  const row = await strapi.db.query(uid).findOne({ where: { documentId }, populate: { createdBy: true } });
  return row?.createdBy?.id ?? null;
}

/** ล้างข้อมูล log/version/event ที่เก่ากว่า 90 วัน (กันตารางบวม) */
async function cleanupOldRecords(strapi: any) {
  const day = 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - 90 * day).toISOString();
  for (const uid of ['api::audit-log.audit-log', 'api::ab-event.ab-event', 'api::page-version.page-version', 'api::agent-thread.agent-thread']) {
    try { await strapi.db.query(uid).deleteMany({ where: { createdAt: { $lt: cutoff } } }); } catch (e) { /* noop */ }
  }
  // Agent jobs: finished jobs are kept 90 days; their checkpoints (the bulk of a row) only 7.
  try {
    const finished = { $in: ['done', 'failed', 'cancelled'] };
    const jobs = strapi.db.query('api::agent-job.agent-job');
    await jobs.deleteMany({ where: { runState: finished, finishedAt: { $lt: new Date(Date.now() - 90 * day) } } });
    await jobs.updateMany({ where: { runState: finished, finishedAt: { $lt: new Date(Date.now() - 7 * day) }, checkpoint: { $notNull: true } }, data: { checkpoint: null } });
  } catch (e) { /* noop */ }
  // Agent schedules: one that has been turned off is deleted 180 days later.
  try {
    await strapi.db.query('api::agent-schedule.agent-schedule').deleteMany({ where: { enabled: false, disabledAt: { $lt: new Date(Date.now() - 180 * day) } } });
  } catch (e) { /* noop */ }
}

// Scheduled-release publishing does not run here (no timer in this process):
// it lives in webx-studio/lib/cms/governance.ts (processDueReleases, Phase 5)
// so it can publish through whichever CmsAdapter a release's items actually
// belong to; this process's own document-service API can only ever reach
// Strapi content, so a WordPress-backed release item could never publish
// from here. It is triggered externally via POST
// /api/internal/releases/process-due on webx-studio — see that route for why.

export default {
  /**
   * Document Service middleware — บังคับ scope ตาม tenant ใต้ชั้น validate ของ REST
   * ครอบคลุมทั้ง public API และหลังบ้าน (content-manager) ของ editor ที่สังกัด tenant
   */
  register({ strapi }: { strapi: Core.Strapi }) {
    // The routes of Strapi's admin package that carry a policy of the engine (utils/admin-routes.ts): the server reads the list after this
    holdAdminRoutes((strapi as any).admin);

    // Visitors read published content only, whatever they ask for (utils/published-only.ts)
    (strapi.documents as any).use(async (context: any, next: any) => {
      context.params = publishedOnly(context.action, context.params, (strapi as any).requestContext?.get?.());
      return next();
    });

    (strapi.documents as any).use(async (context: any, next: any) => {
      const reqCtx: any = (strapi as any).requestContext?.get?.();
      if (!SCOPED.has(context.uid)) {
        // C4 step 10: a workspace's own service account reaches its workspace's content and nothing else (the workspaces' records,
        // field policies, custom roles and the rest are Studio's bookkeeping, made with the shared account)
        if (workspaceOfServiceAccount(reqCtx?.state?.user?.email)) {
          throw new errors.ForbiddenError("A workspace's service account reaches only the workspace's content.");
        }
        // the platform's own records: a person's own session does not change them and reads its own workspace's rows of some
        if (await isPersonsSession(strapi, reqCtx)) await holdPlatformType(strapi, reqCtx, context);
        return next();
      }
      const action = context.action;
      const { acting, eff } = await placeRequest(strapi, reqCtx);
      const adminEmail = acting ? acting.email : reqCtx?.state?.user?.email;
      const adminUser = acting ? acting.user : reqCtx?.state?.user;
      context.params = context.params || {};

      // Custom-role action gate — deny before anything else runs. Super
      // admins never carry a customRoleAssignments entry to begin with
      // (they're not in any tenant's adminEmails), so this is naturally a
      // no-op for them without needing its own isSuperAdmin check.
      // C4 step 8: for someone acting on webx-control's token, their base role's content actions first (utils/acting-rules.ts): the
      // call is a service account's, so Strapi's own admin roles do not narrow it
      const signed = acting?.signed;
      let ownOnly = false;
      if (signed) {
        const access = actingAccess(signed.role, signed.superAdmin, contentActionOf(action), context.uid);
        if (access === 'none') throw new errors.ForbiddenError(`Your role (${signed.role || 'none'}) does not permit this in this workspace.`);
        ownOnly = access === 'own';
      }
      const ownId: number = acting?.user?.id ?? 0; // no engine account: nothing is theirs (0 matches no row)

      const crp = await resolveCustomRolePerms(strapi, eff, adminEmail, context.uid);
      if (crp) {
        const need = action === 'create' ? 'create' : action === 'update' ? 'update' : action === 'delete' ? 'delete'
          : (action === 'publish' || action === 'unpublish') ? 'publish' : null;
        if (need && !(crp as any)[need]) throw new errors.ForbiddenError('This custom role does not permit this action on this content type.');
      }

      if (eff) {
        // Decision D9: the request named a tenant that does not exist. It has no rows, so a list reads empty
        // (the tenant filter below matches nothing) and anything aimed at one document, or any write, is a 404.
        // Never the default tenant's rows, and never a row stamped with no tenant.
        if (eff.unknown && !(READS.has(action) && !context.params.documentId)) {
          throw new errors.NotFoundError('Unknown tenant');
        }
        // Single-document reads (findOne, by documentId) need an explicit
        // ownership check BEFORE falling through to the generic filter
        // merge below: content-manager's own findOne controller returns an
        // EMPTY `data` for another tenant's document once the filter below
        // is merged in (none of the real title/body/PII fields are in it),
        // but still answers HTTP 200 instead of 403/404, and its separate
        // `meta.availableLocales` computation does NOT go through the same
        // filtered query — it exposes a document's existence, timestamps,
        // and a handful of schema fields (harmless for the PII-bearing
        // types, none of which have draftAndPublish enabled, but real for
        // any draftAndPublish type). Throwing here covers both: no meta
        // computation ever runs, and the caller gets a real 403 instead of
        // a misleadingly-empty 200.
        if (context.params.documentId && READS.has(action)) {
          const docId = context.params.documentId;
          const existing = await strapi.db.query(context.uid).findOne({ where: { documentId: docId }, populate: { tenant: true } });
          const owner = existing?.tenant?.key;
          if (owner && owner !== eff.key) {
            throw new errors.ForbiddenError('ไม่มีสิทธิ์เข้าถึงข้อมูลของหน่วยงานอื่น (cross-tenant)');
          }
        }
        if (READS.has(action)) {
          const tf: any = ownOnly ? { $and: [{ tenant: { key: eff.key } }, { createdBy: { id: ownId } }] } : { tenant: { key: eff.key } };
          context.params.filters = context.params.filters ? { $and: [context.params.filters, tf] } : tf;
        } else if (action === 'create' || action === 'clone') {
          // a clone is a new entry in the workspace of the person who makes it, whatever the data they send says about its workspace; and
          // a new entry, a clone included, is numbered by Strapi, not by the request
          context.params.data = { ...withoutNumbers(context.params.data), tenant: eff.id };
        }
        if (GUARDED.has(action)) {
          // กันไม่ให้แก้/ลบ/เผยแพร่ ข้อมูลของ tenant อื่น
          const docId = context.params.documentId;
          if (docId) {
            const existing = await strapi.db.query(context.uid).findOne({ where: { documentId: docId }, populate: { tenant: true } });
            const owner = existing?.tenant?.key;
            if (owner && owner !== eff.key) {
              throw new errors.ForbiddenError('ไม่มีสิทธิ์ดำเนินการกับข้อมูลของหน่วยงานอื่น (cross-tenant)');
            }
            if (existing && !owner && PLATFORM_WHEN_NO_WORKSPACE.has(context.uid)) {
              throw new errors.ForbiddenError('ไม่มีสิทธิ์ดำเนินการกับข้อมูลที่ไม่ได้เป็นของหน่วยงานใด (no workspace): ติดตั้งสำเนาไปใช้ในหน่วยงานแทน');
            }
          }
          if (action === 'update') context.params.data = { ...withoutNumbers(context.params.data), tenant: eff.id };
        }
        const marks = LIBRARY_MARKS[context.uid];
        if (marks && context.params.data && (action === 'create' || action === 'clone' || action === 'update')) {
          context.params.data = Object.fromEntries(Object.entries(context.params.data).filter(([field]) => !marks.includes(field)));
        }
      }

      // C4 step 8: what an author may change is what they made (Strapi's Author: the entry's createdBy)
      if (ownOnly && context.params.documentId && !READS.has(action)) {
        if ((await createdByOf(strapi, context.uid, context.params.documentId)) !== ownId) {
          throw new errors.ForbiddenError('Your role permits this only on entries you made.');
        }
      }
      if (ownOnly && context.params.documentId && READS.has(action)) {
        const made = await createdByOf(strapi, context.uid, context.params.documentId);
        if (made !== null && made !== ownId) throw new errors.ForbiddenError('Your role permits reading only entries you made.');
      }
      // and who wrote it is the person, where they have an engine account, not the service account the call came on
      if (signed && acting?.user && context.params.data && (action === 'create' || action === 'update')) {
        context.params.data = { ...context.params.data, ...(action === 'create' ? { createdBy: acting.user.id } : {}), updatedBy: acting.user.id };
      }

      // Field-level RBAC — strip ฟิลด์ที่ role นี้ห้ามเขียน ก่อนบันทึกจริง
      if ((action === 'create' || action === 'update') && adminEmail && context.params?.data) {
        try { context.params.data = await stripPolicyFields(strapi, adminUser, context.uid, context.params.data, signed, eff?.key ?? null); } catch (e: any) { strapi.log.warn(`[field-policy] not applied to a ${action} of ${context.uid} (fail-open): ${e?.message ?? e}`); }
        if (crp && (crp.hidden.length || crp.readonly.length)) {
          const forbidden = new Set<string>([...crp.hidden, ...crp.readonly]);
          const out: any = {};
          for (const k of Object.keys(context.params.data)) if (!forbidden.has(k)) out[k] = context.params.data[k];
          context.params.data = out;
        }
      }

      // What a write links is read once, in the one form the rules below understand, and that form is what is written (utils/link-values.ts);
      // then the files an entry links are its workspace's, or the writer's own (utils/media-links.ts), and the entries are its workspace's
      // (utils/relation-links.ts). Asked after the field policies, which drop what a role may not write, so that only a link that is
      // going to be made is looked at. A Super Admin, who acts on every workspace, links what they choose, and so does a request that
      // signed in with a full-access API token. The entry that a new one is not made on has no links of its own to let alone.
      if (eff && context.params.data && (action === 'create' || action === 'update' || action === 'clone')) {
        const links = readLinks(strapi, context.uid, context.params.data);
        context.params.data = links.data;
        const linksAnything = () => mayLinkAnything(strapi, reqCtx, acting);
        const onDocument = action === 'create' ? undefined : context.params.documentId;
        await assertFileLinks(strapi, context.uid, links.files, onDocument, {
          tenantKey: eff.key,
          person: Boolean(acting) || (Boolean(adminUser) && Array.isArray(adminUser.roles)),
          account: adminUser,
          isSuperAdmin: linksAnything,
          madeHere: filesMadeHere(reqCtx),
        });
        await assertRelationLinks(strapi, context.uid, links.entries, onDocument, {
          tenantKey: eff.key,
          holdsWorkspace: (uid: string) => SCOPED.has(uid),
          isSuperAdmin: linksAnything,
        });
      }

      const result = await next();

      // Audit Log — บันทึกการเขียนของผู้ดูแลหลังบ้าน (รวม super admin)
      // ข้ามการเขียนตรงนี้ถ้าเรียกผ่าน WebX (webx-studio/lib/cms/governance.ts เขียน
      // audit row ของตัวเองแล้ว หลัง action สำเร็จ) — กันไม่ให้บันทึกซ้ำสอง row ต่อ
      // การกระทำเดียว การเขียนตรงจาก Strapi admin panel (ไม่มี header นี้) ยังถูก
      // บันทึกที่นี่ เป็น backstop ครอบคลุมเส้นทางที่ข้าม WebX
      // ...แต่ header X-WebX-Governed อย่างเดียวไม่นับ: ใครมี login ของ Strapi ก็ส่งเองได้ แล้วการเขียนของตัวเองจะไม่เหลือ
      // audit เลย — ต้องมี X-Internal-Secret ที่ตรงกับ WEBX_INTERNAL_SECRET มาด้วย (ดู utils/governed-audit.ts)
      const governedByWebx = auditedByWebx(
        requestHeader(reqCtx, 'x-webx-governed'), requestHeader(reqCtx, 'x-internal-secret'), process.env.WEBX_INTERNAL_SECRET,
      );
      if (adminEmail && WRITE_ACTIONS.has(action) && !governedByWebx) {
        try {
          await strapi.db.query('api::audit-log.audit-log').create({
            data: {
              action, contentType: context.uid,
              entryId: (result && result.documentId) || context.params.documentId || null,
              adminEmail, tenantKey: eff ? eff.key : null, at: new Date(),
            },
          });
        } catch (e) { /* ไม่ให้ audit ล้มแล้วกระทบงานหลัก */ }
      }
      return result;
    });
  },

  /**
   * Bootstrap. The demo content goes into a fresh database only, where there is a demo pack (seedDemoContent above).
   * Everything else here runs on every start and writes only what is missing (setup.ts): the Thai locale, content with no
   * workspace given to the default one, the scheduler's account and the roles' and the public's permissions. A restart of a site with real content changes none of it, so nothing that fills in,
   * links or publishes content belongs here.
   */
  async bootstrap({ strapi }: { strapi: Core.Strapi }) {
    // the second-factor gate takes no code while it has no key: say so in the log at every start
    noteMissingKey(strapi.log);
    warnIfTenantRelationMissingFromScoped(strapi);
    // the admin panel's relation routes read below the hook: held to the caller's workspace (utils/relation-routes.ts, policies/relation-scope.ts)
    pinRelationReads(strapi, SCOPED);
    try {
      await ensureThaiLocale(strapi);
      try {
        await seedDemoContent(strapi);
      } catch (err) {
        // what follows is needed whether or not the demo content got in
        strapi.log.error('[bootstrap] demo content failed: ' + (err as Error).stack);
      }
      await backfillTenant(strapi);
      await seedScheduler(strapi);
      await grantLocalesToEditorRoles(strapi);
      await ensureEditorPublishPermissions(strapi);
      await ensurePageBuilderEditorPermissions(strapi);
      await ensureBlockTypeFieldPermissions(strapi);
      await ensureAuthorsReadWholeWorkspace(strapi);
      await ensureBreakingNewsPermissions(strapi);
      await removePlatformTypeAccessFromPersonRoles(strapi);
      await ensurePublicPermissions(strapi);
    } catch (err) {
      strapi.log.error('[bootstrap] seed/setup failed: ' + (err as Error).stack);
    }
    // housekeeping: ล้าง log/version เก่า ตอนบูตและทุก 6 ชั่วโมง
    cleanupOldRecords(strapi).catch(() => {});
    setInterval(() => { cleanupOldRecords(strapi).catch(() => {}); }, 6 * 60 * 60 * 1000);
  },
};
