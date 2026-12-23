/* Whether the call being served is a Super Admin's.
 *
 * A Super Admin is the account that names the workspace it acts on (utils/admin-scope.ts, actsAsSuperAdmin). A call that Studio makes for
 * a person signed in through webx-control comes on a service account's credential, and the account that carries it is the same for every
 * person of every workspace: who the call is for, and whether they are a Super Admin, is what webx-control's signed token says
 * (X-WebX-Acting), never what the carrying account is. So:
 *
 *   - a call from an account that is no service account is a Super Admin's when the account holds the Super Admin role;
 *   - a call a service account makes for a person is a Super Admin's when the token is good and says so, and no one's when the token is
 *     not good, names a workspace this engine does not have, or is missing where one is needed (a workspace's own service account never
 *     acts without one);
 *   - a call the shared service account makes for no one (its own session: the scheduler, Studio's own bookkeeping) is the account's own,
 *     and is a Super Admin's by its role.
 *
 * The media library's routes place a call by the same rule (utils/media-caller.ts); this is the question alone, for the routes that are
 * a Super Admin's and are for no workspace in particular.
 */
import { actsAsSuperAdmin } from './admin-scope';
import { carriedFor } from './media-caller';
import { isServiceAccount } from './service-accounts';

/** `ctx` is the request: Koa's context, or the one Strapi hands a policy (which holds the request and its state, not Koa's own getters). */
export async function isSuperAdminCall(strapi: any, ctx: any, admin: any = ctx?.state?.user): Promise<boolean> {
  const email = admin?.email;
  if (typeof email !== 'string' || !email) return false;
  if (isServiceAccount(email)) {
    // the getters of Koa's context (`get`, `query`) are not on the context a policy is given: the request's own header and query are
    const request = { state: ctx?.state, request: ctx?.request, query: ctx?.query ?? ctx?.request?.query, get: typeof ctx?.get === 'function' ? ctx.get.bind(ctx) : undefined };
    const by = await carriedFor(strapi, request, email);
    if (by) return 'claims' in by && Boolean(by.row) && by.claims.superAdmin === true;
  }
  return actsAsSuperAdmin(strapi, admin);
}
