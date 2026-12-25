/**
 * search-stat controller — counts a visitor's search (aggregated, anonymous).
 * Stored per tenant + language + normalised query: how often, how many results
 * the last time, how often it found nothing. Never stores who searched (no IP,
 * user agent, cookie or path), and drops queries that look like personal data
 * (an email address, a phone/ID number) instead of storing them.
 */
import { factories } from '@strapi/strapi';
import { normaliseQuery } from '../../../utils/search-query';
import { countKey } from '../../../utils/client-address';
import { windowCount } from '../../../utils/window-count';

const counts = windowCount(30, 60_000); // 30 searches / minute / IP (an IPv6 one by its /64; held in memory only and never stored: utils/window-count.ts says when a key is dropped)

export default factories.createCoreController('api::search-stat.search-stat', ({ strapi }) => ({
  async log(ctx: any) {
    if (!counts.allow(countKey(ctx) || '?')) { ctx.status = 429; ctx.body = { error: 'Too many requests' }; return; }

    // a tenant key nobody has is a 404, as in webx-control (decision D9); never counted under another tenant
    if (ctx.state?.tenantUnknown) { ctx.status = 404; ctx.body = { error: 'unknown tenant' }; return; }
    const tenantId = ctx.state?.tenantId;
    if (!tenantId) { ctx.status = 400; ctx.body = { error: 'tenant required' }; return; }
    const b = ctx.request.body || {};
    const query = normaliseQuery(b.q);
    if (!query) { ctx.status = 204; return; } // empty or looked like personal data: not stored
    const locale = b.locale === 'en' ? 'en' : 'th';
    const results = Math.max(0, Math.min(10_000, Math.floor(Number(b.results) || 0)));

    const db = strapi.db.query('api::search-stat.search-stat');
    const row: any = await db.findOne({ where: { query, locale, tenant: { id: tenantId } } });
    if (row) {
      await db.update({ where: { id: row.id }, data: { count: (row.count || 0) + 1, results, zeroCount: (row.zeroCount || 0) + (results ? 0 : 1), lastAt: new Date() } });
    } else {
      await strapi.documents('api::search-stat.search-stat').create({ data: { query, locale, results, count: 1, zeroCount: results ? 0 : 1, lastAt: new Date(), tenant: tenantId } as any });
    }
    ctx.status = 204;
  },
}));
