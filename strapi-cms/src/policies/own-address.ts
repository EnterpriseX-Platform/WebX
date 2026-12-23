import { isSuperAdminCall } from '../utils/super-admin';

/**
 * global::own-address — the route of Strapi's admin panel that changes an account's own details (utils/admin-routes.ts says which).
 *
 * The engine places a person in a workspace by the e-mail address of their account: the workspace whose roster lists it (utils/custom-role.ts),
 * or the one a service account's address names (utils/service-accounts.ts). The address is the account's place, so it is not the account's to
 * change through a route that no permission keeps to anyone: a call that names another address than the account's own is refused, and a call
 * that names the same one (the panel's profile form sends it with every save, in any case) goes on. A Super Admin (utils/super-admin.ts: the
 * account's role, or for a call Studio makes for a person on a service account, what webx-control's token says of the person) reaches every
 * workspace already, and changes people's addresses through the people routes.
 */
export default async (policyCtx: any, _config: any, { strapi }: { strapi: any }) => {
  const admin = policyCtx?.state?.user;
  if (!admin) return false;
  const body = policyCtx?.request?.body;
  const named = body && typeof body === 'object' ? (body as any).email : undefined;
  if (named === undefined) return true;
  if (typeof named === 'string' && typeof admin.email === 'string' && named.trim().toLowerCase() === admin.email.trim().toLowerCase()) return true;
  return isSuperAdminCall(strapi, policyCtx, admin);
};
