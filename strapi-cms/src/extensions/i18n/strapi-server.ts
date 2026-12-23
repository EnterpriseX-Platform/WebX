// The stock i18n plugin (the languages of Strapi's admin panel), with a policy on the two routes that read an entry from the database below the
// hook that scopes every document to a workspace: the fields an entry has in common between its languages, and the fill of one language from
// another (policies/relation-scope.ts, utils/relation-routes.ts); and with its one setting, which is the engine's and not a workspace's, a
// Super Admin's (policies/super-admin-only.ts, utils/super-admin-routes.ts). The plugin itself is Strapi's; only its route list is touched.
import { holdRelationRoutes, I18N_HELD_ROUTES } from '../../utils/relation-routes';
import { holdToSuperAdmin, I18N_SUPER_ADMIN_ROUTES } from '../../utils/super-admin-routes';

export default (plugin: any) => holdToSuperAdmin(holdRelationRoutes(plugin, I18N_HELD_ROUTES), I18N_SUPER_ADMIN_ROUTES);
