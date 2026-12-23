// The stock content-manager plugin (the entries of Strapi's admin panel), with a policy on the two routes that offer and list the entries a
// relation links (policies/relation-scope.ts, utils/relation-routes.ts), and its page of candidates kept to a workspace's own record where a
// relation is to the workspaces; and with the write of a component's layout, which is the engine's and not a workspace's, a Super Admin's
// (policies/super-admin-only.ts, utils/super-admin-routes.ts). The plugin itself is Strapi's; only its route list and that one controller
// action are touched.
import { holdRelationCandidates, holdRelationRoutes } from '../../utils/relation-routes';
import { holdToSuperAdmin, CONTENT_MANAGER_SUPER_ADMIN_ROUTES } from '../../utils/super-admin-routes';

export default (plugin: any) => holdToSuperAdmin(holdRelationCandidates(holdRelationRoutes(plugin)), CONTENT_MANAGER_SUPER_ADMIN_ROUTES);
