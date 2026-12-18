/* The workspace list, read to the end.
 *
 * Every place in the engine that answers "which workspace is this person's?" or "which workspaces are there?" read the first 500 (or 200)
 * workspaces and no more. Past that the engine knew of no workspace for a person who is on the roster of a newer one, and for such an
 * account src/index.ts applied no workspace at all: no filter, no stamp, no ownership check, so what the person read and wrote there was
 * every workspace's (third independent read of the sign-in closure, 18 Dec 2026, finding 1). Studio reads the whole list (its questions
 * about who lists an address must not stop at 500), so the two disagreed exactly for the newest workspaces.
 *
 * The rows are read a page at a time, oldest first (the order Studio reads them in, so that a person two workspaces list is the newest
 * workspace's in both). A table longer than readAll's limit (20,000 rows) is not read further; an account the map then lacks is refused
 * by the hook, not left to read everything (src/index.ts, isUnplacedAdmin). */
import { readAll } from './field-policy';

export const TENANT_UID = 'api::tenant.tenant';

/** Every workspace's row, with the columns asked for (`where` narrows them), read with the query engine. */
export function allTenantRows(strapi: any, select: string[], where?: Record<string, unknown>): Promise<any[]> {
  return readAll((offset, limit) => strapi.db.query(TENANT_UID).findMany({
    select, ...(where ? { where } : {}), orderBy: { id: 'asc' }, offset, limit,
  }));
}

/** Every active workspace, read with the document service (what a public request's own middleware asks). */
export function allActiveTenants(strapi: any, fields?: string[]): Promise<any[]> {
  return readAll((start, limit) => strapi.documents(TENANT_UID).findMany({
    filters: { active: true }, ...(fields ? { fields } : {}), sort: 'id:asc', start, limit,
  }));
}
