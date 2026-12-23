import { fetchGa4Metrics } from '../../../utils/ga4';
import { controlConfig, controlAudit, controlConsent, controlForms } from '../../../utils/control-plane';
import { actingHold, actsAsSuperAdmin, placedFor } from '../../../utils/admin-scope';
import { TENANT_UID } from '../../../utils/tenants';

// When Studio's audit log and the public site's cookie choices live in the WebX control plane (webx-control), the
// dashboard reads them from there: see utils/control-plane.ts. Cookie choices and form submissions are read from BOTH (the
// control plane's are added to Strapi's own, which stay in Strapi, leaving out the control plane's copies of Strapi's
// rows, which the migration tools mark: nothing is counted twice); the audit log from the control plane alone, as Studio does.
// A control plane that cannot be reached is logged and left out, so the dashboard still loads.
const warn = (what: string) => (e: any) => {
  (global as any).strapi?.log?.warn(`analytics: ${what} from the control plane left out: ${e?.message || e}`);
  return null;
};

/** The workspace a dashboard request is for. A Super Admin (an operator, the scheduler) names it, as the tenant middleware reads it
 * (?tenant=, X-Tenant or the Host), and names none to count every workspace together. Anyone else's is the one the engine places them in
 * and no other, whatever the request names: the counts, titles, polls, settings and audit rows (with their administrators' addresses) are
 * the workspace's own. An account no workspace lists has none to count (`refused`). A workspace's own service account is on no roster: its
 * workspace is the one webx-control's token names, when it is the account's own (utils/admin-scope.ts), and none without one. */
async function scopeOf(strapi: any, ctx: any): Promise<{ refused?: true; why?: string; unknown?: true; tenantId?: number; tenantKey?: string; own?: { key: string; name: string } }> {
  const admin = ctx.state?.adminUser || {};
  if (await actsAsSuperAdmin(strapi, admin)) {
    // a request made for a person (webx-control's acting headers) is for the one workspace they name, and lists no other (utils/admin-scope.ts)
    const hold = await actingHold(ctx);
    if (hold) {
      if (hold.refused) return { refused: true, why: hold.refused };
      const row = await strapi.db.query(TENANT_UID).findOne({ where: { key: hold.held.key }, select: ['id', 'key', 'name'] });
      return row ? { tenantId: row.id, tenantKey: row.key, own: { key: row.key, name: row.name } } : { unknown: true };
    }
    if (ctx.state?.tenantUnknown) return { unknown: true };
    return { tenantId: ctx.state?.tenantId, tenantKey: ctx.state?.tenantKey };
  }
  const mine = (await placedFor(strapi, ctx, ['name']).catch(() => undefined))?.row;
  if (!mine) return { refused: true };
  return { tenantId: mine.id, tenantKey: mine.key, own: { key: mine.key, name: mine.name } };
}

/**
 * analytics controller — สรุปสถิติเว็บไซต์สำหรับแดชบอร์ดหลังบ้าน
 * - ดึงสถิติ first-party จริงจากฐานข้อมูล (ต่อ tenant)
 * - นับเนื้อหา (published), ฟอร์มที่ส่งเข้ามา (จำนวนรวม — ไม่เปิดเผยตัวเรคคอร์ด/PDPA),
 *   สถิติความยินยอมคุกกี้ (PDPA), บทความยอดนิยม, ผลโพล, กิจกรรมแอดมินล่าสุด
 * - ป้องกันด้วย policy global::admin-only (ต้องล็อกอิน admin)
 * - tenant: Super Admin = อ่านจาก ctx.state.tenantId (ตั้งโดย tenant middleware จาก ?tenant); ไม่ระบุ = รวมทุก tenant
 *           คนอื่น = tenant ที่ engine จัดให้ (adminTenantFor) เท่านั้น ไม่สนใจ ?tenant / X-Tenant / Host (scopeOf ด้านบน)
 */
export default {
  async summary(ctx: any) {
    const strapi = (global as any).strapi;
    const who = await scopeOf(strapi, ctx);
    // a tenant key nobody has: nothing to count (D9), and never "every tenant", which is what no tenant id means here
    if (who.unknown) return ctx.notFound('unknown tenant');
    if (who.refused) { ctx.status = 403; ctx.body = { error: who.why || 'ไม่พบหน่วยงานที่มีสิทธิ์เข้าถึง' }; return; }
    const tenantId: number | undefined = who.tenantId;
    const tenantKey: string | undefined = who.tenantKey;
    const scope = tenantId ? { tenant: tenantId } : {};
    const control = controlConfig();

    // นับเนื้อหาที่ "เผยแพร่แล้ว" (draft&publish → นับเฉพาะเวอร์ชัน published)
    const pub = { ...scope, publishedAt: { $notNull: true } };
    const countPub = (uid: string) => strapi.db.query(uid).count({ where: pub }).catch(() => 0);
    const countAll = (uid: string) => strapi.db.query(uid).count({ where: scope }).catch(() => 0);

    const [
      articles, services, jobs, faqs, downloads, ebooks, galleries, banners, videos, awards, popups, polls, landings,
    ] = await Promise.all([
      countPub('api::article.article'), countPub('api::service.service'), countPub('api::job.job'),
      countPub('api::faq.faq'), countPub('api::download.download'), countPub('api::ebook.ebook'),
      countPub('api::gallery.gallery'), countPub('api::banner.banner'), countPub('api::video.video'),
      countPub('api::award.award'), countPub('api::popup.popup'), countPub('api::poll.poll'),
      countPub('api::landing.landing'),
    ]);

    // ฟอร์มที่ส่งเข้ามา — นับจำนวนรวมเท่านั้น (ไม่ดึงเนื้อหาเรคคอร์ด เพื่อกัน PDPA)
    const [complaints, applications, registrations] = await Promise.all([
      countAll('api::complaint.complaint'), countAll('api::application.application'), countAll('api::registration.registration'),
    ]);

    // forms the control plane took are added to the engine's own (utils/control-plane.ts), like the cookie choices below
    const ctlForms = control ? await controlForms(control, { tenantKey }).catch(warn('form counts')) : null;

    // ความยินยอมคุกกี้ (PDPA) — แยกตาม action
    const consentRows: any[] = await strapi.db.query('api::consent-log.consent-log')
      .findMany({ where: scope, select: ['action'], limit: 100000 }).catch(() => []);
    const consent = { total: consentRows.length, accept: 0, reject: 0, custom: 0 };
    consentRows.forEach((r) => {
      const a = String(r.action || '').toLowerCase();
      if (a.indexOf('accept') >= 0 || a === 'all' || a === 'opt-in') consent.accept++;
      else if (a.indexOf('reject') >= 0 || a === 'none' || a === 'opt-out') consent.reject++;
      else consent.custom++;
    });
    if (control) {
      const c = await controlConsent(control, { tenantKey }).catch(warn('cookie-consent counts'));
      if (c) { consent.total += c.total; consent.accept += c.accept; consent.reject += c.reject; consent.custom += c.custom; }
    }

    // บทความยอดนิยม (ตามยอดเข้าชม) + ยอดเข้าชมรวม
    const topArticles: any[] = await strapi.db.query('api::article.article')
      .findMany({ where: pub, select: ['title', 'views'], orderBy: { views: 'desc' }, limit: 5 }).catch(() => []);
    const totalViews = (await strapi.db.query('api::article.article')
      .findMany({ where: pub, select: ['views'], limit: 100000 }).catch(() => []))
      .reduce((s: number, r: any) => s + (r.views || 0), 0);

    // ผลโพล
    const pollRows: any[] = await strapi.db.query('api::poll.poll')
      .findMany({ where: scope, select: ['question', 'options', 'totalVotes'], limit: 20 }).catch(() => []);

    // กิจกรรมแอดมินล่าสุด (audit log)
    const auditWhere = tenantKey ? { tenantKey } : {};
    const fromControl: any[] | null = control
      ? await controlAudit(control, { tenantKey, limit: 10 }).catch(warn('the audit log'))
      : null;
    const recentAudit: any[] = fromControl ?? await strapi.db.query('api::audit-log.audit-log')
      .findMany({ where: auditWhere, select: ['action', 'contentType', 'adminEmail', 'at'], orderBy: { at: 'desc' }, limit: 10 }).catch(() => []);

    // ค่าตั้ง analytics ของ tenant (GA4 / Clarity) สำหรับลิงก์ไปแดชบอร์ดภายนอก
    // — และดึงตัวเลขจริงจาก GA4 Data API ด้วย เมื่อ tenant ตั้ง
    // ga4PropertyId ไว้และมี service-account credentials (GA4_SERVICE_ACCOUNT_
    // EMAIL/KEY) อยู่ในสภาพแวดล้อม — ถ้าขาดอย่างใดอย่างหนึ่ง จะ echo
    // แค่ tracking id แทนที่จะพัง — ดู utils/ga4.ts's เหตุผลแบบเต็ม
    let externalAnalytics: any = null;
    if (tenantId) {
      const t = await strapi.db.query('api::tenant.tenant')
        .findOne({ where: { id: tenantId }, select: ['key', 'name', 'analytics'] }).catch(() => null);
      externalAnalytics = t?.analytics || null;
      const propertyId = externalAnalytics?.ga4PropertyId;
      if (propertyId) {
        const real = await fetchGa4Metrics(String(propertyId));
        if (real) externalAnalytics = { ...externalAnalytics, ga4Metrics: real };
      }
    }

    // รายชื่อ tenant สำหรับตัวสลับในแดชบอร์ด (a Super Admin's switcher; anyone else's list is their own workspace)
    const tenants: any[] = who.own ? [who.own] : await strapi.db.query('api::tenant.tenant')
      .findMany({ select: ['key', 'name'], limit: 100 }).catch(() => []);

    ctx.body = {
      scope: tenantKey || 'all',
      generatedAt: new Date().toISOString(),
      tenants,
      content: { articles, services, jobs, faqs, downloads, ebooks, galleries, banners, videos, awards, popups, polls, landings },
      contentTotal: articles + services + jobs + faqs + downloads + ebooks + galleries + banners + videos + awards + popups + polls + landings,
      submissions: { complaints: complaints + (ctlForms?.complaint ?? 0), applications: applications + (ctlForms?.application ?? 0), registrations: registrations + (ctlForms?.registration ?? 0), total: complaints + applications + registrations + (ctlForms ? ctlForms.complaint + ctlForms.application + ctlForms.registration : 0) },
      consent,
      engagement: { totalArticleViews: totalViews, topArticles },
      polls: pollRows,
      recentAudit,
      externalAnalytics,
    };
  },

  /**
   * Monthly report. Same first-party metrics as summary() above, scoped to
   * one calendar month, delivered as a real downloadable .xlsx workbook —
   * uses the same xlsx-generation pattern as console.exportData for
   * form-submission exports, just a different sheet set.
   * ?month=YYYY-MM (defaults to the current month if missing/malformed).
   */
  async report(ctx: any) {
    const strapi = (global as any).strapi;
    const XLSX = require('xlsx');
    const who = await scopeOf(strapi, ctx);
    if (who.unknown) return ctx.notFound('unknown tenant'); // as in summary (D9)
    if (who.refused) { ctx.status = 403; ctx.body = { error: who.why || 'ไม่พบหน่วยงานที่มีสิทธิ์เข้าถึง' }; return; }
    const tenantId: number | undefined = who.tenantId;
    const tenantKey: string | undefined = who.tenantKey;
    const scope = tenantId ? { tenant: tenantId } : {};
    const control = controlConfig();

    const m = /^(\d{4})-(\d{2})$/.exec(String(ctx.query.month || ''));
    const now = new Date();
    const year = m ? Number(m[1]) : now.getUTCFullYear();
    const monthIdx = m ? Number(m[2]) - 1 : now.getUTCMonth();
    const rangeStart = new Date(Date.UTC(year, monthIdx, 1));
    const rangeEnd = new Date(Date.UTC(year, monthIdx + 1, 1));
    const monthLabel = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
    const inMonth = { ...scope, createdAt: { $gte: rangeStart.toISOString(), $lt: rangeEnd.toISOString() } };
    const inMonthPub = { ...inMonth, publishedAt: { $notNull: true } };
    const countInMonthPub = (uid: string) => strapi.db.query(uid).count({ where: inMonthPub }).catch(() => 0);
    const countInMonth = (uid: string) => strapi.db.query(uid).count({ where: inMonth }).catch(() => 0);

    const contentTypes: [string, string][] = [
      ['Articles', 'api::article.article'], ['Services', 'api::service.service'], ['Jobs', 'api::job.job'],
      ['FAQs', 'api::faq.faq'], ['Downloads', 'api::download.download'], ['E-books', 'api::ebook.ebook'],
      ['Galleries', 'api::gallery.gallery'], ['Banners', 'api::banner.banner'], ['Videos', 'api::video.video'],
      ['Awards', 'api::award.award'], ['Popups', 'api::popup.popup'], ['Polls', 'api::poll.poll'], ['Landing pages', 'api::landing.landing'],
    ];
    const contentCounts = await Promise.all(contentTypes.map(([, uid]) => countInMonthPub(uid)));

    const submissionTypes: [string, string][] = [
      ['Complaints', 'api::complaint.complaint'], ['Applications', 'api::application.application'], ['Registrations', 'api::registration.registration'],
    ];
    const engineSubmissionCounts = await Promise.all(submissionTypes.map(([, uid]) => countInMonth(uid)));
    // the forms the control plane took in the month are added to the engine's own
    const ctlForms = control ? await controlForms(control, { tenantKey, from: rangeStart.toISOString(), before: rangeEnd.toISOString() }).catch(warn('form counts')) : null;
    const ctlOf = [ctlForms?.complaint, ctlForms?.application, ctlForms?.registration];
    const submissionCounts = engineSubmissionCounts.map((n, i) => n + (ctlOf[i] ?? 0));

    const consentRows: any[] = await strapi.db.query('api::consent-log.consent-log')
      .findMany({ where: inMonth, select: ['action'], limit: 100000 }).catch(() => []);
    const consent = { accept: 0, reject: 0, custom: 0 };
    consentRows.forEach((r) => {
      const a = String(r.action || '').toLowerCase();
      if (a.indexOf('accept') >= 0 || a === 'all' || a === 'opt-in') consent.accept++;
      else if (a.indexOf('reject') >= 0 || a === 'none' || a === 'opt-out') consent.reject++;
      else consent.custom++;
    });
    if (control) {
      const c = await controlConsent(control, { tenantKey, from: rangeStart.toISOString(), before: rangeEnd.toISOString() }).catch(warn('cookie-consent counts'));
      if (c) { consent.accept += c.accept; consent.reject += c.reject; consent.custom += c.custom; }
    }
    const consentTotal = consent.accept + consent.reject + consent.custom;

    // Article views are a cumulative counter, not naturally month-scoped —
    // reported as an all-time snapshot (clearly labeled below), not
    // fabricated into a monthly figure the data can't actually support.
    const topArticles: any[] = await strapi.db.query('api::article.article')
      .findMany({ where: { ...scope, publishedAt: { $notNull: true } }, select: ['title', 'views'], orderBy: { views: 'desc' }, limit: 5 }).catch(() => []);

    const auditWhere = tenantKey ? { tenantKey, ...inMonth } : inMonth;
    const auditFromControl: any[] | null = control
      ? await controlAudit(control, { tenantKey, from: rangeStart.toISOString(), to: new Date(rangeEnd.getTime() - 1).toISOString(), limit: 500 }).catch(warn('the audit log'))
      : null;
    const auditRows: any[] = auditFromControl ?? await strapi.db.query('api::audit-log.audit-log')
      .findMany({ where: auditWhere, select: ['action', 'contentType', 'adminEmail', 'at'], orderBy: { at: 'desc' }, limit: 500 }).catch(() => []);

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
      { Metric: 'Tenant', Value: tenantKey || 'all' },
      { Metric: 'Month', Value: monthLabel },
      { Metric: 'Generated at', Value: new Date().toISOString() },
      { Metric: 'Content published this month', Value: contentCounts.reduce((a, b) => a + b, 0) },
      { Metric: 'Form submissions this month', Value: submissionCounts.reduce((a, b) => a + b, 0) },
      { Metric: 'Cookie-consent events this month', Value: consentTotal },
      { Metric: 'Admin actions this month', Value: auditRows.length },
      { Metric: 'Total article views (all-time snapshot, not month-scoped)', Value: topArticles.reduce((s, a) => s + (a.views || 0), 0) },
    ]), 'Summary');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
      contentTypes.map(([label], i) => ({ 'Content type': label, 'Published this month': contentCounts[i] }))
    ), 'Content Published');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
      submissionTypes.map(([label], i) => ({ 'Form': label, 'Submissions this month': submissionCounts[i] }))
    ), 'Form Submissions');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
      { Response: 'Accepted', Count: consent.accept }, { Response: 'Rejected', Count: consent.reject }, { Response: 'Custom', Count: consent.custom },
    ]), 'Cookie Consent');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
      topArticles.map((a) => ({ Title: a.title, Views: a.views || 0 }))
    ), 'Top Articles (all-time)');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
      auditRows.map((r) => ({ At: r.at, Action: r.action, 'Content type': r.contentType, Admin: r.adminEmail }))
    ), 'Admin Activity');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    ctx.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    ctx.set('Content-Disposition', `attachment; filename="monthly-report-${tenantKey || 'all'}-${monthLabel}.xlsx"`);
    ctx.body = buf;
  },
};
