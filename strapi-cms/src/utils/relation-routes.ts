/* The routes of Strapi's own admin panel that offer, and list, the entries a relation links (the panel's relation picker), and what each
 * of them shows a person who is in a workspace.
 *
 * The routes of the content-manager that read an entry go through the document service, which the hook in src/index.ts scopes to the
 * person's workspace. The two below read the entries of a relation straight from the database, so they would list the entries of every
 * workspace:
 *
 *   GET /relations/:model/:targetField       the entries that can be chosen for a relation (the picker's list);
 *   GET /relations/:model/:id/:targetField   the entries a given entry links now (the picker's chips and "load more").
 *
 * So each is a route with a policy (policies/relation-scope.ts) that places the request in its workspace, and the database reads of the
 * workspace-scoped types made while it is served are limited to that workspace (pinRelationReads): the picker offers the entries of the
 * person's workspace and of the types no workspace holds, an entry named in `:id` or in `?id=` that is another workspace's is not found
 * (as an entry that is not there is not), and the counts that make its pages are the workspace's. A relation to a workspace's record offers
 * that workspace's own (holdRelationCandidates). A request that links what it chooses (a Super Admin, whatever workspace lists them, and one
 * signed in with an API token) is placed in none, so the routes are the panel's own for it.
 *
 * The i18n plugin has two routes of the same kind, and they are held the same way (I18N_HELD_ROUTES, extensions/i18n/strapi-server.ts):
 *
 *   POST /content-manager/actions/get-non-localized-fields   the fields an entry has in common between its languages, for the entry
 *                                                            whose number the request names (a single type has no number: its row);
 *   GET /content-manager/get-fill-from-locale/:model         the entry in another language, with the entries it links in that language.
 *
 * Every other route of the content-manager is said below to be one of: configuration, which holds no entry; a read or write of
 * an entry through the document service; an answer that is a number or a yes-or-no; or a route of a feature that is off (FLAG_GATED_ROUTES).
 * A route in none of the lists fails the test of this file (tests/relation-routes.test.ts): it is the first thing an upgrade of Strapi shows.
 * The routes of every other installed plugin are said to be one of these in tests/plugin-admin-routes.test.ts.
 */

export const HELD_ROUTES = ['GET /relations/:model/:targetField', 'GET /relations/:model/:id/:targetField'];
/** the routes of the i18n plugin that read an entry from the database below the hook */
export const I18N_HELD_ROUTES = ['POST /content-manager/actions/get-non-localized-fields', 'GET /content-manager/get-fill-from-locale/:model'];

/** configuration and preview addresses: no entry is read (`GET /preview/script` is the one script file of the package, which the preview's page loads) */
export const CONFIG_ROUTES = [
  'GET /init', 'GET /content-types', 'GET /content-types-settings', 'GET /content-types/:uid/configuration', 'PUT /content-types/:uid/configuration',
  'GET /components', 'GET /components/:uid/configuration', 'PUT /components/:uid/configuration', 'GET /preview/url/:contentType', 'GET /preview/script',
];
/** The routes of a feature that Strapi keeps off until a future flag is switched on (config/features), which this engine does not do: the
 * route answers 404 while the flag is off (tests/relation-routes.test.ts asks both). The feature, when it is on, moves rows with queries of its
 * own below the hook, over every workspace's entries of the type, so these routes are not said to go through the document service: switching
 * the flag on is a change to read first, and a Super Admin's to hold (holdToSuperAdmin) before. */
export const FLAG_GATED_ROUTES = ['POST /collection-types/:model/:id/actions/move'];
/** reads and writes of entries through the document service, which the hook scopes */
export const DOCUMENT_ROUTES = [
  'GET /single-types/:model', 'PUT /single-types/:model', 'DELETE /single-types/:model',
  'POST /single-types/:model/actions/publish', 'POST /single-types/:model/actions/unpublish', 'POST /single-types/:model/actions/discard',
  'GET /collection-types/:model', 'POST /collection-types/:model', 'POST /collection-types/:model/clone/:sourceId', 'POST /collection-types/:model/auto-clone/:sourceId',
  'GET /collection-types/:model/:id', 'PUT /collection-types/:model/:id', 'DELETE /collection-types/:model/:id',
  'POST /collection-types/:model/actions/publish', 'POST /collection-types/:model/:id/actions/publish', 'POST /collection-types/:model/:id/actions/unpublish',
  'POST /collection-types/:model/:id/actions/discard', 'POST /collection-types/:model/actions/bulkDelete', 'POST /collection-types/:model/actions/bulkFindForValidation',
  'POST /collection-types/:model/actions/bulkPublish', 'POST /collection-types/:model/actions/bulkUnpublish',
  'GET /homepage/recent-documents',
];
/** the two routes the plugin registers in an edition of Strapi that has the history of an entry (a licensed feature; the engine's edition has
 * none). The history keeps copies of entries in a table of its own and reads them below the hook, so an edition that has it needs these held
 * before it is run. */
export const LICENSED_ROUTES = ['GET /history-versions', 'PUT /history-versions/:versionId/restore'];
/** answers that are a number, a yes-or-no or a free address, from rows that are not all the workspace's: no entry, and no title, is in them */
export const COUNT_ROUTES = [
  'GET /single-types/:model/actions/countDraftRelations', 'GET /collection-types/:model/:id/actions/countDraftRelations',
  'GET /collection-types/:model/actions/countManyEntriesDraftRelations',
  'POST /uid/generate', 'POST /uid/check-availability', 'GET /homepage/count-documents',
];

const POLICY = 'global::relation-scope';
/** the type of a workspace's own record: each of its entries is a workspace */
const WORKSPACE_TYPE = 'api::tenant.tenant';

/** A plugin's route list with the policy added to the routes named (the two of the relation picker, by default), after the policies they have.
 * Reads `routes.admin` only. */
export function holdRelationRoutes(plugin: any, held: string[] = HELD_ROUTES): any {
  const list: any[] | undefined = plugin?.routes?.admin?.routes;
  if (!Array.isArray(list)) return plugin;
  for (const route of list) {
    if (!held.includes(`${route.method} ${route.path}`)) continue;
    const policies: any[] = route.config?.policies || [];
    // the plugin's route objects are its module's own, and the same ones for as long as the process lives: once is enough
    if (policies.some((p) => (typeof p === 'string' ? p : p?.name) === POLICY)) continue;
    route.config = { ...(route.config || {}), policies: [...policies, POLICY] };
  }
  return plugin;
}

const OWN_ONLY = Symbol.for('webx.relation-candidates-own-workspace');

/**
 * A relation to a workspace's record (the `tenant` of an entry) offers the workspaces' records, each of which is a workspace: to a
 * person in a workspace it offers that workspace's own and no other, so that the picker is no list of the platform's workspaces. The
 * policy has said what the request is (`relationScopeId`, `relationTarget`); a request it placed in none is answered as the panel does.
 * The page is made by the panel's own controller, below the database reads pinRelationReads limits, and this keeps its entry of the
 * workspace's own.
 */
export function holdRelationCandidates(plugin: any): any {
  const controller = plugin?.controllers?.relations;
  const original = controller?.findAvailable;
  if (!controller || typeof original !== 'function' || original[OWN_ONLY]) return plugin;
  const held = async function (this: unknown, ctx: any, ...rest: unknown[]) {
    const result = await original.call(this, ctx, ...rest);
    const own = ctx?.state?.relationScopeId;
    if (typeof own !== 'number' || ctx.state.relationTarget !== WORKSPACE_TYPE) return result;
    const page = ctx.body;
    const results = Array.isArray(page?.results) ? page.results.filter((r: any) => r?.id === own) : [];
    ctx.body = { ...(page && typeof page === 'object' ? page : {}), results, pagination: { ...(page?.pagination || {}), page: 1, pageCount: 1, total: results.length } };
    return result;
  };
  (held as any)[OWN_ONLY] = true;
  plugin.controllers = { ...plugin.controllers, relations: { ...controller, findAvailable: held } };
  return plugin;
}

const PINNED = Symbol.for('webx.relation-reads-pinned');

/**
 * Limits the database reads of the workspace-scoped types made while a held route is served to the workspace the policy placed the
 * request in (`ctx.state.relationScope`, the workspace's key). It subscribes to the database layer's own events for a read of one
 * entry, of many and a count: `findPage`, which makes the picker's pages, is a read of many and a count made from one query, so a
 * query that is already limited is not limited again. Nothing else is touched: a request that no held route has placed is read as it is.
 */
export function pinRelationReads(strapi: any, uids: Iterable<string>): void {
  const pin = (event: any): void => {
    const key = strapi.requestContext?.get?.()?.state?.relationScope;
    const params = event?.params;
    if (typeof key !== 'string' || !params || typeof params !== 'object' || params[PINNED]) return;
    params[PINNED] = true;
    const within = { tenant: { key } };
    params.where = params.where ? { $and: [params.where, within] } : within;
  };
  strapi.db?.lifecycles?.subscribe?.({ models: [...uids], beforeFindOne: pin, beforeFindMany: pin, beforeCount: pin });
}
