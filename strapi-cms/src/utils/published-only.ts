/**
 * Visitors read published content only.
 *
 * Strapi 5 gives a draft to anyone who may read a type and asks for it (`?status=draft`), and a server-side read that
 * names no status gets the draft too, so a search, a sitemap or an llms.txt built on such a read would show drafts. So a read
 * made while answering a request is made as `published`, whatever was asked, unless the request is the admin side's (the admin
 * panel, Studio) or carries an API token (the tools that move or back up a site). Anyone else is a visitor, signed in as a
 * member or not. Seeds, cron and lifecycle hooks answer no request and read what they ask for.
 */
const READS = new Set(['findMany', 'findFirst', 'findOne', 'count']);
/** Strapi's names for how a request signed in (`ctx.state.auth.strategy.name`). */
const SEES_DRAFTS = new Set(['admin', 'admin-token', 'content-api-token']);

/** The parameters a document service call runs with, while answering `request` (undefined when there is none). */
export function publishedOnly(action: string, params: any, request: any): any {
  if (!request || !READS.has(action) || SEES_DRAFTS.has(request.state?.auth?.strategy?.name)) return params;
  const { publicationFilter: _, ...rest } = params || {};
  return { ...rest, status: 'published' };
}
