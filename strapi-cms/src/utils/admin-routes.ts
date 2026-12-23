/* The routes of Strapi's own admin package (not of a plugin) that a policy of the engine is added to (utils/route-policy.ts). Strapi reads
 * the engine's extensions for its plugins only, and the admin package is not one, so the engine's `register` adds them to the package's route
 * list before the server reads it (src/index.ts).
 *
 *   PUT /users/me   the account's own profile: the engine places an account in its workspace by its e-mail address (utils/custom-role.ts) and
 *                   treats the address of a workspace's own service account as that account (utils/service-accounts.ts), so the address is
 *                   not the account's to change (policies/own-address.ts).
 *
 * A route of the package that is not here is the package's own, or is said to be of another kind in tests/admin-route-answers.test.ts; that
 * test fails on a route that it does not name, which is the first thing an upgrade of Strapi shows. */
import { addPolicy } from './route-policy';

export const ADMIN_OWN_ADDRESS_ROUTES = ['PUT /users/me'];

/** Strapi's admin package (`strapi.admin`) with the policies of the engine added to the routes named */
export const holdAdminRoutes = (admin: any): any => addPolicy(admin, ADMIN_OWN_ADDRESS_ROUTES, 'global::own-address');
