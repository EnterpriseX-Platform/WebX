/**
 * console controller — บริการสำหรับ WebX Console (หลังบ้านรวมศูนย์ต่อ tenant)
 * ทุก endpoint ป้องกันด้วย policy global::admin-only (ctx.state.adminUser ถูกตั้งโดย policy)
 *
 * context : คืนข้อมูลผู้ล็อกอิน + รายการ tenant ที่เข้าถึงได้ (super admin = ทุก tenant,
 *           editor = เฉพาะ tenant ที่อีเมลอยู่ใน adminEmails) พร้อมแบรนด์ของแต่ละ tenant
 */
import { controlConfig, controlRecords } from '../../../utils/control-plane';
import { CONTROL_COLLECTION, mergeExportRows } from '../../../utils/form-export';
import { allTenantRows } from '../../../utils/tenants';
import { accountsOf, actsAsSuperAdmin, isAdministrator, mayChangeBranding, mayExport, placedFor, roleCodes } from '../../../utils/admin-scope';
import { isServiceAccount } from '../../../utils/service-accounts';

const lc = (s: any) => String(s || '').toLowerCase();

/** Why one of a workspace's administrators may not put these addresses on its roster, or null. The refusals of Studio's Add, one answer
 * whichever it is: an address another workspace lists, an address the engine already has an account for (an operator's, the scheduler's, a
 * person's whom no roster lists) and a service account's address by name are an operator's to add, since the engine places whoever a roster
 * lists in that workspace and no other (independent read of 18 Dec 2026, E3 and N3). */
async function refusalToAdd(strapi: any, target: any, added: string[]): Promise<{ status: number; error: string } | null> {
  const operators = { status: 409, error: 'ไม่สามารถเพิ่มบัญชีนี้ได้: เป็นสมาชิกของหน่วยงานอื่นอยู่แล้ว หรือเป็นบัญชีของผู้ดูแลระบบหรือบัญชีบริการ ต้องให้ผู้ดูแลระบบส่วนกลางเป็นผู้เพิ่ม' };
  if (added.some((a) => isServiceAccount(a))) return operators;
  const wanted = new Set(added.map(lc));
  let rosters: any[]; let accounts: any[];
  try {
    rosters = await allTenantRows(strapi, ['id', 'key', 'adminEmails']);
    accounts = await accountsOf(strapi, added);
  } catch { return { status: 503, error: 'ตรวจสอบรายชื่อไม่ได้ในขณะนี้ ลองใหม่อีกครั้ง' }; }
  if (rosters.some((t: any) => t.id !== target.id && (t.adminEmails || []).some((e: string) => wanted.has(lc(e))))) return operators;
  if (accounts.length) return operators;
  return null;
}

const isSuperAdmin = (strapi: any, admin: any) => actsAsSuperAdmin(strapi, admin);

/* Which workspace a request acts on. A Super Admin names it (?tenant=), as the routes always had it. Anyone else acts in the one the engine
 * places them in, the newest roster that lists them (utils/admin-scope.ts placedTenant, the map the hook scopes their content by): these
 * routes took the OLDEST roster that listed them, so for a person two workspaces list the Branding screen wrote another workspace from the
 * one Studio showed (independent read of 18 Dec 2026, N1). A workspace's own service account is on no roster: it acts in the workspace that
 * webx-control's token names, for the person the token names (placedFor), which is how a person signed in through webx-control in such a
 * workspace reaches the context, the branding and the export (E4: these refused the account, and so did main). */

export default {
  /**
   * SSO bridge — หน้าเชื่อมล็อกอินเข้า Strapi Admin โดยไม่ต้องล็อกอินซ้ำ
   * รับ token ผ่าน URL fragment (#token=...) ซึ่ง "ไม่ถูกส่งขึ้น server" (ไม่ขึ้น log)
   * ฝั่ง client เขียน token ลง localStorage ของ origin :1337 (คีย์เดียวกับที่ admin ใช้)
   * แล้ว redirect ไปยังหน้า /admin ที่ขอ — จำกัด redirect ให้เป็น /admin เท่านั้น (กัน open-redirect)
   */
  async ssoBridge(ctx: any) {
    // CSP ของ Strapi (helmet) บล็อก inline script (script-src 'self') แต่อนุญาต external same-origin
    // → โหลด logic จาก /api/sso/bridge.js (origin เดียวกัน) เพื่อให้รันได้
    ctx.type = 'text/html';
    ctx.body = `<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="robots" content="noindex,nofollow"><title>กำลังเข้าสู่ระบบ…</title>
<style>body{font-family:'Kanit',system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;color:#334;background:#fafaf8}</style>
</head><body><div>กำลังเข้าสู่ระบบจัดการเนื้อหา…</div>
<script src="/api/sso/bridge.js"></script></body></html>`;
  },

  /** สคริปต์ของ SSO bridge (เสิร์ฟ same-origin เพื่อผ่าน CSP script-src 'self') */
  async ssoBridgeJs(ctx: any) {
    ctx.type = 'application/javascript';
    ctx.body = `(function(){try{
var p=new URLSearchParams(location.hash.slice(1));
var token=p.get('token'),redirect=p.get('redirect')||'/admin';
if(!/^\\/admin(\\/|$|\\?|#)/.test(redirect))redirect='/admin';
if(token){localStorage.setItem('jwtToken',JSON.stringify(token));localStorage.setItem('isLoggedIn','true');}
location.replace(redirect);
}catch(e){location.replace('/admin');}})();`;
  },

  async context(ctx: any) {
    const strapi = (global as any).strapi;
    const admin = ctx.state.adminUser || {};
    const sup = await isSuperAdmin(strapi, admin);

    // a Super Admin's: every workspace, read to the end (utils/tenants.ts: the first 200 were all this saw); anyone else's: the one the engine
    // places them in, and no other, whatever else lists them
    const columns = ['key', 'name', 'adminEmails', 'brand', 'template', 'watermark', 'liveChat', 'footerColumns', 'contact', 'engine'];
    let visible: any[];
    let person = { email: admin.email, firstname: admin.firstname || '' };
    if (sup) visible = await allTenantRows(strapi, columns).catch(() => []);
    else {
      const placed = await placedFor(strapi, ctx, columns).catch(() => undefined);
      visible = placed ? [placed.row] : [];
      // through a workspace's own service account the person is the one the token names, not the account
      if (placed?.acting) person = { email: placed.acting.email, firstname: '' };
    }
    // A Strapi admin session can't operate a WordPress-engine tenant's content
    // (different credential scheme entirely — see the Phase 6 plan), so don't
    // offer it as a switch target here even for super admins.
    const allowed = visible.filter((t: any) => (t.engine || 'strapi') !== 'wordpress');

    ctx.body = {
      admin: { email: person.email, firstname: person.firstname, isSuper: sup },
      tenants: allowed.map((t: any) => ({ key: t.key, name: t.name, brand: t.brand || {}, template: t.template || {}, watermark: t.watermark || {}, liveChat: t.liveChat || {}, footerColumns: t.footerColumns || [], contact: t.contact || {} })),
    };
  },

  /** อัปเดตแบรนด์/เทมเพลต/ลายน้ำ/เมนูฟุตเตอร์ ของ tenant (super=ตาม ?tenant, editor=ของตนเอง) */
  async updateBranding(ctx: any) {
    const strapi = (global as any).strapi;
    const admin = ctx.state.adminUser || {};
    const codes = await roleCodes(strapi, admin.id);
    const sup = await actsAsSuperAdmin(strapi, admin, codes);
    const body = ctx.request.body || {};
    const columns = ['id', 'key', 'adminEmails', 'brand', 'template', 'watermark', 'liveChat', 'footerColumns', 'contact'];
    let target: any;
    if (sup) { const k = lc(ctx.query.tenant); target = (await allTenantRows(strapi, columns).catch(() => [])).find((t: any) => t.key === k); }
    else {
      const placed = await placedFor(strapi, ctx, columns).catch(() => undefined);
      // as Studio holds a person signed in through webx-control (webx-studio/app/api/strapi): an administrator or an Editor changes a
      // workspace's branding, an Author does not (this route took any admin account, whatever its role)
      if (!(placed ? mayChangeBranding(placed, codes) : codes.includes('strapi-editor'))) { ctx.status = 403; ctx.body = { error: 'บทบาทของคุณไม่มีสิทธิ์แก้ไขแบรนด์ของหน่วยงาน' }; return; }
      target = placed?.row;
    }
    if (!target) { ctx.status = 403; ctx.body = { error: 'ไม่พบหน่วยงานที่มีสิทธิ์แก้ไข' }; return; }
    const data: any = {};
    if (body.brand) data.brand = { ...(target.brand || {}), ...body.brand };
    if (body.template) data.template = { ...(target.template || {}), ...body.template };
    if (body.watermark) data.watermark = { ...(target.watermark || {}), ...body.watermark };
    if (body.liveChat) data.liveChat = body.liveChat; // แทนที่ทั้งก้อน (รายการช่องทาง)
    if (body.footerColumns) data.footerColumns = body.footerColumns; // แทนที่ทั้งก้อน (รายการคอลัมน์)
    if (body.contact) data.contact = { ...(target.contact || {}), ...body.contact }; // { phone, email, address:{th,en} }
    if (!Object.keys(data).length) { ctx.status = 400; ctx.body = { error: 'ไม่มีข้อมูลให้อัปเดต' }; return; }
    await strapi.db.query('api::tenant.tenant').update({ where: { id: target.id }, data });
    ctx.body = { ok: true, tenant: target.key, brand: data.brand, template: data.template, watermark: data.watermark, liveChat: data.liveChat, footerColumns: data.footerColumns, contact: data.contact };
  },

  /** ส่งออกข้อมูลฟอร์มเป็น Excel — admin-only, scope ตาม tenant
   *
   * Was resolving its tenant from ctx.state.tenantId — the public,
   * client-suppliable `?tenant=`/X-Tenant/Host resolution the global::tenant
   * middleware sets for EVERY request, not the caller's own admin
   * membership. Every sibling action in this file (updateBranding, users,
   * updateUsers) already resolves tenant correctly (adminEmails membership
   * for a non-super-admin, ?tenant= honored only for a confirmed super
   * admin) — this was the one that wasn't, letting any tenant's editor
   * export another tenant's complaints/applications/registrations/contact
   * messages (PII) by just naming it in the query string. Found in a
   * full-codebase audit (2026-09-12). Fixed to match the pattern already
   * used by every other action here. */
  async exportData(ctx: any) {
    const strapi = (global as any).strapi;
    const XLSX = require('xlsx');
    const MAP: Record<string, string> = {
      application: 'api::application.application',
      complaint: 'api::complaint.complaint',
      registration: 'api::registration.registration',
      contact: 'api::contact-message.contact-message',
    };
    const type = String(ctx.query.type || 'application');
    const uid = MAP[type];
    if (!uid) { ctx.status = 400; ctx.body = { error: 'ชนิดข้อมูลไม่ถูกต้อง' }; return; }

    const admin = ctx.state.adminUser || {};
    const sup = await isSuperAdmin(strapi, admin);
    let target: any;
    if (sup) { const k = lc(ctx.query.tenant); target = k ? (await allTenantRows(strapi, ['id', 'key', 'adminEmails']).catch(() => [])).find((t: any) => t.key === k) : null; }
    else {
      const placed = await placedFor(strapi, ctx, ['id', 'key', 'adminEmails']).catch(() => undefined);
      if (placed && !mayExport(placed)) { ctx.status = 403; ctx.body = { error: 'บทบาทของคุณไม่มีสิทธิ์ส่งออกข้อมูลของหน่วยงาน' }; return; }
      target = placed?.row;
    }
    if (!sup && !target) { ctx.status = 403; ctx.body = { error: 'ไม่พบหน่วยงานที่มีสิทธิ์เข้าถึง' }; return; }
    // A super admin with no ?tenant= exports across every tenant (the same
    // "unscoped sees all" convention used elsewhere in this file/system);
    // one with an unrecognized ?tenant= gets an explicit error rather than
    // silently falling through to that same "export everything" behavior.
    if (sup && ctx.query.tenant && !target) { ctx.status = 404; ctx.body = { error: 'ไม่พบหน่วยงานที่ระบุ' }; return; }
    const tenantId = target?.id;
    const tenantKey = target?.key;

    const where = tenantId ? { tenant: tenantId } : {};
    const rows = await strapi.db.query(uid).findMany({ where, limit: 10000, orderBy: { id: 'desc' } });
    // The submissions the control plane took (the public site posts there once PUBLIC_CONTROL_URL points at it) belong in the
    // same sheet. An export that silently left them out would look complete and not be, so when the control plane is
    // configured and cannot be read the export fails instead.
    let fromControl: any[] = [];
    const control = controlConfig();
    if (control) {
      try {
        fromControl = await controlRecords(control, CONTROL_COLLECTION[type], { tenantKey, limit: 10000 });
      } catch (e: any) {
        strapi.log.error(`console export: the control plane could not be read: ${e?.message || e}`);
        ctx.status = 502; ctx.body = { error: 'อ่านข้อมูลจาก WebX control plane ไม่ได้ จึงยังไม่ส่งออก (ข้อมูลจะไม่ครบ) — ลองใหม่อีกครั้ง' };
        return;
      }
    }
    const clean = mergeExportRows(rows, fromControl);
    const ws = XLSX.utils.json_to_sheet(clean);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, type);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    ctx.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    ctx.set('Content-Disposition', `attachment; filename="${type}-${tenantKey || 'all'}.xlsx"`);
    ctx.body = buf;
  },

  /** รายชื่อผู้ดูแล (admin users) + อีเมลที่เป็นผู้ดูแลของ tenant นั้น */
  async users(ctx: any) {
    const strapi = (global as any).strapi;
    const admin = ctx.state.adminUser || {};
    const sup = await isSuperAdmin(strapi, admin);
    let target: any;
    if (sup) { const k = lc(ctx.query.tenant); target = (await allTenantRows(strapi, ['key', 'name', 'adminEmails']).catch(() => [])).find((t: any) => t.key === k); }
    else { target = (await placedFor(strapi, ctx, ['name']).catch(() => undefined))?.row; }
    if (!target) { ctx.status = 403; ctx.body = { error: 'ไม่พบหน่วยงานที่มีสิทธิ์' }; return; }
    // a Super Admin sees every account the engine has; anyone else the people their workspace's roster lists, and no other account (the
    // engine's accounts are every workspace's, an operator's and the scheduler's: not theirs to list)
    const users = sup
      ? await strapi.db.query('admin::user').findMany({
        select: ['id', 'firstname', 'lastname', 'email', 'isActive', 'blocked'],
        populate: { roles: { select: ['name', 'code'] } }, limit: 500,
      }).catch(() => [])
      : await accountsOf(strapi, target.adminEmails || []).catch(() => []);
    ctx.body = {
      tenant: { key: target.key, name: target.name, adminEmails: target.adminEmails || [] },
      isSuper: sup,
      users: users.map((u: any) => ({
        email: u.email, name: ((u.firstname || '') + ' ' + (u.lastname || '')).trim(),
        active: u.isActive !== false && u.blocked !== true,
        roles: (u.roles || []).map((r: any) => r.name).join(', '),
        isSuper: (u.roles || []).some((r: any) => r.code === 'strapi-super-admin'),
      })),
    };
  },

  /** ตั้งรายชื่อผู้ดูแลเนื้อหาของ tenant (adminEmails = per-tenant RBAC) */
  async updateUsers(ctx: any) {
    const strapi = (global as any).strapi;
    const admin = ctx.state.adminUser || {};
    const codes = await roleCodes(strapi, admin.id);
    const sup = await actsAsSuperAdmin(strapi, admin, codes);
    const body = ctx.request.body || {};
    if (!Array.isArray(body.adminEmails)) { ctx.status = 400; ctx.body = { error: 'adminEmails ต้องเป็นรายการ' }; return; }
    let target: any;
    let placed: any;
    if (sup) { const k = lc(ctx.query.tenant); target = (await allTenantRows(strapi, ['id', 'key', 'adminEmails']).catch(() => [])).find((t: any) => t.key === k); }
    else { placed = await placedFor(strapi, ctx, ['customRoleAssignments']).catch(() => undefined); target = placed?.row; }
    if (!target) { ctx.status = 403; ctx.body = { error: 'ไม่พบหน่วยงานที่มีสิทธิ์แก้ไข' }; return; }
    // who is in a workspace is an administrator's to set, as Studio holds Add and Remove (a Super Admin names the workspace and sets it)
    if (!sup && !isAdministrator(placed, codes, admin.email)) { ctx.status = 403; ctx.body = { error: 'บทบาทของคุณไม่มีสิทธิ์แก้ไขรายชื่อผู้ดูแลของหน่วยงาน' }; return; }
    const clean = Array.from(new Set(body.adminEmails.map((e: any) => String(e).trim()).filter(Boolean)));
    // and an administrator adds no one an operator adds (a Super Admin's list is as before): only the addresses that are new are asked
    if (!sup) {
      const have = new Set((target.adminEmails || []).map(lc));
      const added = clean.filter((e: any) => !have.has(lc(e))) as string[];
      const refused = added.length ? await refusalToAdd(strapi, target, added) : null;
      if (refused) { ctx.status = refused.status; ctx.body = { error: refused.error }; return; }
    }
    await strapi.db.query('api::tenant.tenant').update({ where: { id: target.id }, data: { adminEmails: clean } });
    ctx.body = { ok: true, tenant: target.key, adminEmails: clean };
  },
};
