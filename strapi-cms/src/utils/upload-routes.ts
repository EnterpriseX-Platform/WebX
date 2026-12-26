/* Which routes of the stock upload plugin (the media library of Strapi's admin panel) a person who is no Super Admin may use
 * (policies/upload-scope.ts says why).
 *
 *   open    only make a file from the bytes the request carries, or are the plugin's own settings (the write of them is kept to a Super Admin
 *           by a permission; the read of them has been anyone's who may read files since Strapi 5.68.0, and says only the library's four
 *           stored options, how many uploads a panel may send at once and whether an AI provider is there: the same for the whole engine,
 *           and nothing of any workspace), or read the library's view;
 *   whenId  one route that makes a file when the request names none (?id=) and changes or replaces the one it names when it does;
 *   every other route reads, changes or removes a file or a folder that is there, makes a folder or changes the library's view (one folder
 *   tree and one view for the whole engine, whatever workspace asks), or fetches the addresses a request names from the engine's own
 *   network: a Super Admin's.
 *
 * A route the plugin gains in a later version is in no list, so it is a Super Admin's until someone reads it and says otherwise, and the
 * test of this list (tests/upload-routes.test.ts) fails on the route that is in none, so that is the first thing an upgrade shows.
 */
export const OPEN_ROUTES = [
  'GET /settings', // permission plugin::upload.read (plugin::upload.settings.read before Strapi 5.68.0)
  'PUT /settings', // permission plugin::upload.settings.read
  'POST /files', // makes one file from the bytes of the request (POST /unstable/upload-file before Strapi 5.68.0)
  'GET /configuration', // the library's view (page size, sort)
];
export const WHEN_ID_ROUTES = ['POST /'];
export const SCOPED_ROUTES = [
  'GET /files', 'GET /files/:id', 'DELETE /files/:id',
  'PUT /files/:id', 'POST /files/:id/replace', // change the information of, or replace the bytes of, a file that is there (Strapi 5.68.0)
  'GET /files/:id/references', 'POST /files/usage-count', // which documents use a file or a selection of them (Strapi 5.68.0; answer 404 unless its future flag is on)
  'GET /folders', 'GET /folders/:id', 'PUT /folders/:id', 'GET /folder-structure',
  'POST /actions/bulk-delete', 'POST /actions/bulk-move', 'POST /actions/bulk-update',
  'POST /actions/generate-ai-metadata', // AI metadata of a selection; the three below are the library-wide job (their Strapi 5.68.0 names); both need a Strapi licence that this engine has not got
  'POST /ai-metadata-jobs', 'GET /ai-metadata-jobs/pending-count', 'GET /ai-metadata-jobs/latest',
  'POST /actions/upload-from-urls', // fetches the addresses the request names, from the engine's own network, and makes a file of each (POST /unstable/stream-from-urls before Strapi 5.68.0)
  'POST /folders', // makes a folder in the one tree of the whole engine
  'PUT /configuration', // the library's view (page size, sort), the same for the whole engine
];

const POLICY = 'global::upload-scope';

/** A plugin's route list with the policy added to every route that is not open, after the policies it has. Reads `routes.admin` and
 * `routes.viewConfiguration` only: the content API's routes are built when they are first asked for, and are not this. */
export function holdUploadRoutes(plugin: any): any {
  for (const set of ['admin', 'viewConfiguration']) {
    const list: any[] | undefined = plugin?.routes?.[set]?.routes;
    if (!Array.isArray(list)) continue;
    for (const route of list) {
      const key = `${route.method} ${route.path}`;
      if (OPEN_ROUTES.includes(key)) continue;
      const policies: any[] = route.config?.policies || [];
      // the plugin's route objects are its module's own, and the same ones for as long as the process lives: once is enough
      if (policies.some((p) => (typeof p === 'string' ? p : p?.name) === POLICY)) continue;
      const entry = WHEN_ID_ROUTES.includes(key) ? { name: POLICY, config: { mode: 'when-id' } } : POLICY;
      route.config = { ...(route.config || {}), policies: [...policies, entry] };
    }
  }
  return plugin;
}
