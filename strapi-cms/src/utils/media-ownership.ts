/* Whose a file is, for the media library's routes (src/api/media-meta).
 *
 * A file belongs to one workspace (its `tenant` relation) or to none: an upload that has not been claimed yet, an attachment that a
 * visitor's form made, which has no uploader on record either, or a file its workspace released. The people a workspace lists work with its
 * files. A file that no workspace holds is not any workspace's to take, so what may be done to it is narrower than what may be done to a
 * workspace's own:
 *
 *   - it is claimed, changed, released or removed by the person who uploaded it: the admin account that Strapi records as `createdBy`, when
 *     that is a person's own account (for a call that a service account makes for a person on webx-control's token, the person's own engine
 *     account, when they have one: utils/media-caller.ts), or by a Super Admin (an account that names the workspace it acts on; for a call
 *     made for a person, the person: a Super Admin only when the token says so);
 *   - a file that a service account uploaded (the shared account, or a workspace's own) is a Super Admin's alone, and so is one with no
 *     uploader on record. A service account uploads for whichever person calls through it, so the account says nothing about which workspace
 *     the file is for, and a person of one workspace is no one to take what was made for another's. A file uploaded for a person is placed in
 *     that person's workspace as it is made (utils/upload-placement.ts), so what is left with no workspace is what an operator uploaded, an
 *     attachment a visitor's form made, a file a workspace released, and a file made before its engine placed uploads.
 *
 * A workspace's own file is its people's: whoever the workspace lists changes it, releases it to no workspace, or removes it, by one rule.
 * Studio claims a file straight after it uploads it, as the account that uploaded it, and never releases one.
 */
import { actsAsSuperAdmin } from './admin-scope';
import { isServiceAccount } from './service-accounts';

/** Whether the caller may claim, change, release or remove a file that no workspace holds. `actor` is the engine account whose uploads are
 * the caller's own (or null), `file` is read with its `createdBy` populated (its number and its address), and `superAdmin` says whether the
 * caller acts as one when that is not the account's own (a call made for a person). */
export async function mayTouchUnclaimedFile(strapi: any, actor: any, file: any, superAdmin?: boolean): Promise<boolean> {
  const uploader = file?.createdBy;
  const made = uploader?.id;
  const mine = made !== undefined && made !== null && actor?.id !== undefined && actor?.id !== null && String(made) === String(actor.id);
  if (mine && !isServiceAccount(uploader?.email)) return true;
  if (superAdmin !== undefined) return superAdmin;
  return actor?.id !== undefined && actor?.id !== null && (await actsAsSuperAdmin(strapi, actor));
}
