/* The routes of Strapi's plugins that act on the whole engine and that no permission keeps to a Super Admin, held to one by a policy
 * (policies/super-admin-only.ts).
 *
 *   email            POST /                            sends a message, from the engine's own mail account, to whoever the request names;
 *   i18n             PUT  /settings                    the plugin's one setting, which is the engine's and not a workspace's;
 *   content-manager  PUT  /components/:uid/configuration   the layout of a component's form in the panel, which every workspace's people see
 *                                                      the same (the plugin has no permission on it, as it has on a content type's).
 *
 * The plugin's own route list is changed, and nothing else: the policy is added after the plugin's own, to the routes named, once. A route
 * of a plugin that is not here is the plugin's own, or is said to be of another kind in tests/plugin-admin-routes.test.ts; that test fails
 * on a route no list names, which is the first thing an upgrade of Strapi, or a plugin that is installed, shows.
 */
import { addPolicy } from './route-policy';

export const EMAIL_SUPER_ADMIN_ROUTES = ['POST /'];
export const I18N_SUPER_ADMIN_ROUTES = ['PUT /settings'];
export const CONTENT_MANAGER_SUPER_ADMIN_ROUTES = ['PUT /components/:uid/configuration'];

/** A plugin's route list with the policy added to the routes named (`METHOD /path`, as the plugin spells them), after the policies they
 * have, once. */
export const holdToSuperAdmin = (plugin: any, held: readonly string[]): any => addPolicy(plugin, held, 'global::super-admin-only');
