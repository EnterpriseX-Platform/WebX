/* A file that a service account uploads for a person is made in that person's workspace.
 *
 * Studio uploads with the shared service account, or a workspace's own, for a person signed in through webx-control, and every person of
 * every workspace calls through the same account. The upload is recorded as the account's, which says nothing about which workspace the
 * file is for (utils/media-ownership.ts), so the upload service places the file as it makes it: in the workspace of the person the call is
 * for, which webx-control's signed token names (X-WebX-Acting, utils/media-caller.ts). Studio's claim, straight after, has then nothing
 * left to decide.
 *
 *   - A call that names a person on a token that is not good, or that this engine cannot check, is refused before anything is made, as the
 *     document hook refuses it. So is a workspace's own service account's call that brings no token for its own workspace: that account
 *     acts only for someone.
 *   - A call that names no one is the account's own (an operator's session): its files stay with no workspace, a Super Admin's alone.
 *   - An account that is a person's own, and a call with no account (a visitor's form, the seed), are the plugin's own.
 *   - A file that cannot be placed is not left behind: what the call made is removed, and the call fails.
 */
import { errors } from '@strapi/utils';
import { carriedFor } from './media-caller';
import { isServiceAccount } from './service-accounts';
import { onUploadService } from './upload-service';

const FILE_UID = 'plugin::upload.file';
const PLACED = Symbol.for('webx.upload-placement-held');

function placeFiles(service: any): void {
  const original = service.upload;
  service.upload = async function upload(this: any, ...args: any[]) {
    const strapi = (globalThis as any).strapi;
    const account = args[1]?.user;
    const reqCtx = strapi?.requestContext?.get?.();
    const by = reqCtx && isServiceAccount(account?.email) ? await carriedFor(strapi, reqCtx, account.email) : null;
    if (by && 'refused' in by) throw new errors.ForbiddenError(by.refused);
    const workspace = by && 'claims' in by ? by.row : undefined;
    if (by && !workspace) throw new errors.ForbiddenError('The token names a workspace this engine does not have.');
    const made = await original.apply(this, args);
    if (!workspace) return made;
    const files = (Array.isArray(made) ? made : [made]).filter((file) => file && file.id !== undefined && file.id !== null);
    try {
      for (const file of files) await strapi.db.query(FILE_UID).update({ where: { id: file.id }, data: { tenant: workspace.id } });
    } catch (e) {
      for (const file of files) await service.remove(file).catch(() => undefined);
      throw e;
    }
    return made;
  };
}

/** The plugin's definition with its upload service made to place what a service account uploads for a person. The service is the plugin's
 * own, made as it makes it (a function of the application, or an object), and only its `upload` is wrapped. */
export function placeUploads(plugin: any): any {
  return onUploadService(plugin, PLACED, placeFiles);
}
