/* A policy added to the routes of a plugin, or of Strapi's admin package, that are named. The route list is changed, and nothing else: the
 * policy comes after the ones the route has, once, however many times it is applied to the same route objects (they are the module's own and
 * stay the same for as long as the process lives). Reads `routes.admin` only: the content API's routes are built when they are first asked
 * for, and are the API tokens' own.
 *
 * A route is named as `METHOD /path`, as its package spells it. A route that is not named is as the package has it. */
export function addPolicy(plugin: any, held: readonly string[], policy: string): any {
  const list: any[] | undefined = plugin?.routes?.admin?.routes;
  if (!Array.isArray(list)) return plugin;
  for (const route of list) {
    if (!held.includes(`${route.method} ${route.path}`)) continue;
    const policies: any[] = route.config?.policies || [];
    if (policies.some((p) => (typeof p === 'string' ? p : p?.name) === policy)) continue;
    route.config = { ...(route.config || {}), policies: [...policies, policy] };
  }
  return plugin;
}
