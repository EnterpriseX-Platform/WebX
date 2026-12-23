/* What a request names as its workspace.
 *
 * A workspace is named by one string: `?tenant=acme`, or the header `X-Tenant: acme`. Strapi's query parser (qs) can also hand a route the
 * same parameter as an array (`?tenant[]=acme`, `?tenant=acme&tenant=other`) or as an object (`?tenant[a]=b`). Those name no workspace and
 * are never turned into a string: a request that names a workspace in any other form than one string is for a workspace nobody has, the
 * same as a key nobody has (decision D9): a list reads empty, and anything aimed at one document, or any write, is a 404.
 *
 * qs reads no more than 1,000 parameters of a query. What Studio's proxy forwards is therefore built from the few parameters a route takes
 * (webx-studio/app/api/strapi), and what is read here is read as one string or not at all. */

/** The key of a workspace no workspace has, for a request that names one in a form that names none. A workspace's key is lower-case
 * letters, digits and hyphens (utils/webx-token.ts validTenantKey), so this is nobody's. */
export const NO_SUCH_WORKSPACE = '?';

export type TenantParam = {
  /** the key the request names, lower-cased; '' when it names none (or names one in a form that names none: see `malformed`) */
  key: string;
  /** the request names a workspace in a form that is not one string: it is for a workspace nobody has */
  malformed: boolean;
};

const none: TenantParam = { key: '', malformed: false };

/** The workspace a request names, from `?tenant=` and then the X-Tenant header (what the tenant middleware reads); an empty value names
 * none. */
export function requestedTenant(query: any, xTenant?: unknown): TenantParam {
  const q = query?.tenant;
  if (typeof q === 'string' && q) return { key: q.toLowerCase(), malformed: false };
  if (q !== undefined && q !== null && typeof q !== 'string') return { key: '', malformed: true };
  if (typeof xTenant === 'string' && xTenant) return { key: xTenant.toLowerCase(), malformed: false };
  if (xTenant !== undefined && xTenant !== null && typeof xTenant !== 'string') return { key: '', malformed: true };
  return none;
}

/** The workspace `?tenant=` names, and nothing else (the console's routes read no header). */
export const tenantParam = (query: any): TenantParam => requestedTenant(query);

/** The key to look a request's workspace up by: the one it names, or one nobody has when it names one in a form that names none. */
export const keyOf = (t: TenantParam): string => (t.malformed ? NO_SUCH_WORKSPACE : t.key);
