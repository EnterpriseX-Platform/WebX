import { isSuperAdminCall } from '../utils/super-admin';

/**
 * global::upload-scope — who may use the routes of the stock upload plugin that read, change or remove a file or a folder that is already there.
 *
 * The plugin's own routes (the media library of Strapi's admin panel) work on every file, whichever workspace holds it: a file's workspace
 * is a relation this engine adds (src/extensions/upload), which the plugin does not know, and its permissions are granted over all files
 * (the Editor's), or over all that the account made (the Author's). A library that is for one workspace at a time is src/api/media-meta,
 * which places the person in their workspace and no other, and it is what Studio uses: a file is made with POST /upload, and is then
 * claimed, listed, changed and removed there.
 *
 * So the plugin's routes that read, change or remove a file or a folder that is already there are a Super Admin's: the account that names
 * the workspace it acts on, or for a call that Studio makes for a person on a service account, the person, when webx-control's token says
 * they are one and never because of the account that carries the call (utils/super-admin.ts). The routes that only make a file stay as the
 * plugin has them. Which route is which is in utils/upload-routes.ts.
 *
 * Config: `{ mode: 'when-id' }` is for the plugin's upload route, which makes a file when the request names none (?id=) and changes or
 * replaces the one it names when it does: refused only when the request names one. Without it the route is refused to anyone who is
 * no Super Admin. It runs after the plugin's own check that the request is an admin's, which sets the account.
 */
export default async (policyCtx: any, config: any, { strapi }: { strapi: any }) => {
  if (config?.mode === 'when-id') {
    const query = policyCtx.request?.query;
    if (!query || !Object.prototype.hasOwnProperty.call(query, 'id')) return true;
  }
  const admin = policyCtx.state?.user;
  if (!admin) return false;
  return isSuperAdminCall(strapi, policyCtx, admin);
};
