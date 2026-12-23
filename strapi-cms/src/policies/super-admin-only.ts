import { isSuperAdminCall } from '../utils/super-admin';

/**
 * global::super-admin-only — a route that a Super Admin alone may call (utils/super-admin-routes.ts says which).
 *
 * The routes of Strapi's admin panel that act on the whole engine, and not on one workspace's content, are each said to be a Super Admin's, or
 * to be kept to a permission that only a Super Admin holds. The ones that are neither are held here, after the plugin's own check that the
 * request is an admin's (which sets the account). Who a Super Admin is: utils/super-admin.ts: the account's role, or for a call Studio
 * makes for a person on a service account, what webx-control's token says of the person and never the account that carries the call.
 */
export default async (policyCtx: any, _config: any, { strapi }: { strapi: any }) => {
  const admin = policyCtx?.state?.user;
  if (!admin) return false;
  return isSuperAdminCall(strapi, policyCtx, admin);
};
