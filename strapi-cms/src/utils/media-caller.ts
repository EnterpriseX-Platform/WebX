/* Who calls the media library, and which account's uploads are theirs (src/api/media-meta, utils/upload-placement.ts).
 *
 * A person who signs in to the engine itself acts in the workspace whose roster lists their account, as that account. A service account
 * (utils/service-accounts.ts) is not a person: Studio calls with it for someone signed in through webx-control, on webx-control's signed
 * token (X-WebX-Acting), which names the person and their workspace. That call acts in the workspace the token names, as the person, who is
 * a Super Admin only when the token says so, whatever the account that carries the call is. Every person of every workspace calls through
 * the same carrier, so nothing the carrier is, or uploaded, is any one person's: the files that are "the caller's own" are those of the
 * person's own engine account, when they have one, and never the carrier's (the document hook reads that account the same way, src/index.ts).
 * An account is the person's own only when the address on the token is theirs here too: not a service account's, not a Super Admin's unless
 * the token says the person is one, and not the account of someone the roster of the token's workspace does not list (personsOwnAccount).
 */
import { adminTenantFor } from './custom-role';
import { actingHold, actsAsSuperAdmin, ownAccountActing } from './admin-scope';
import { isServiceAccount, workspaceOfServiceAccount } from './service-accounts';
import { TENANT_UID } from './tenants';
import type { ActingClaims } from './webx-token';

/** The person a service account's call is made for, from a token that is good for it, and their workspace's record (`row` is undefined when
 * the token names a workspace this engine does not have). */
export type Carried = { claims: ActingClaims; row: { id: number; key: string } | undefined };

/**
 * What a service account's call says about who it is for: the person and their workspace, when the request carries a good token of
 * webx-control's (the checks are the document hook's, and those of the other routes that place a service account, utils/admin-scope.ts);
 * `{ refused }` when it names a person on anything else: a token that is not good or that this engine cannot check, headers that
 * disagree with it, a token or a workspace that is not the one account's own, or only the unsigned headers, which place no one here;
 * and null for a call that names no one, which is the account's own (the shared account's, for the operators' own sessions). A workspace's
 * own service account acts only for someone, on a token for its own workspace, so it is never null.
 */
export async function carriedFor(strapi: any, ctx: any, email: string): Promise<Carried | { refused: string } | null> {
  const own = workspaceOfServiceAccount(email);
  let claims: ActingClaims | null | undefined;
  if (own) {
    claims = await ownAccountActing(ctx, own);
    if (!claims) return { refused: "A workspace's service account acts only for someone in its own workspace, on webx-control's token (X-WebX-Acting)." };
  } else {
    const hold = await actingHold(ctx);
    if (!hold) return null;
    if (hold.refused) return { refused: hold.refused };
    claims = hold.held?.claims;
    if (!claims) return { refused: "This engine believes who a call is for from webx-control's token (X-WebX-Acting), and the request carries none." };
  }
  const row = await strapi.db.query(TENANT_UID).findOne({ where: { key: claims.tenantKey }, select: ['id', 'key'] });
  return { claims, row: row ?? undefined };
}

/**
 * The engine account of the person a token names (with its roles), when it is theirs: what "their own uploads" and "their own entries" are.
 * The token carries an address, and an address is not yet a person: the account that has it is theirs when it is active and is
 *   - not a service account (an account that carries every person's call is no one's own, utils/service-accounts.ts);
 *   - not a Super Admin's, unless the token says the person is one (what the token says is what the person is here);
 *   - otherwise one that the roster of the workspace the token names lists, and no other workspace's, nor none.
 * Any other account with that address is no account of theirs: they have none, as a person who has never had one.
 */
export async function personsOwnAccount(strapi: any, claims: Pick<ActingClaims, 'email' | 'tenantKey' | 'superAdmin'>): Promise<any | null> {
  const user = await strapi.db.query('admin::user').findOne({ where: { email: claims.email }, populate: ['roles'] });
  if (!user || user.isActive === false || isServiceAccount(user.email)) return null;
  const holdsSuperAdmin = (user.roles || []).some((r: any) => r?.code === 'strapi-super-admin');
  if (holdsSuperAdmin) return claims.superAdmin === true ? user : null;
  // theirs where the roster of the workspace the token names lists the address, whichever other rosters list it too: a person that two
  // workspaces list is the account's owner in each of them (the workspace the engine places a session of their own in is the newest roster's,
  // which a call made for them in the older one does not use). The roster is read now, so a person taken off it is no one's owner there at once.
  const row = await strapi.db.query(TENANT_UID).findOne({ where: { key: claims.tenantKey }, select: ['id', 'key', 'adminEmails'] });
  return row && (row.adminEmails || []).some((e: string) => String(e).toLowerCase() === String(user.email).toLowerCase()) ? user : null;
}

export type MediaCaller = {
  /** the record of the workspace the call acts in */
  eff: any;
  /** whether the call acts as a Super Admin (for a call made for a person: whether the token says so) */
  superAdmin: boolean;
  /** the engine account whose uploads are the caller's own, or null when there is none: the account itself for a person who signed in to the
   * engine, the person's own account for a call made for them (read when it is asked for), never the service account that carries it */
  account: () => Promise<{ id?: number | string } | null>;
};

/** Where the admin account `admin` acts, for this request, and as whom; null when the engine places it nowhere. */
export async function mediaCaller(strapi: any, ctx: any, admin: any): Promise<MediaCaller | null> {
  const email = admin?.email;
  if (!email) return null;
  if (isServiceAccount(email)) {
    const by = await carriedFor(strapi, ctx, email);
    if (by && 'claims' in by) {
      if (!by.row) return null;
      let own: Promise<{ id: number | string } | null> | undefined;
      return { eff: by.row, superAdmin: by.claims.superAdmin === true, account: () => (own ??= personsOwnAccount(strapi, by.claims)) };
    }
  }
  const eff = await adminTenantFor(strapi, email);
  return eff ? { eff, superAdmin: await actsAsSuperAdmin(strapi, admin), account: async () => admin } : null;
}
