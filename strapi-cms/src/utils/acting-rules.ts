/* What a person may do with content when Strapi acts for them on webx-control's signed token (C4 step 8): their base role's
 * content actions, from webx-control's catalogue (webx-control/src/roles.rs, decision D22), then their custom role, which can only
 * take away (utils/custom-role.ts). The call itself is a service account's, so Strapi's own admin roles do not narrow it: these do.
 *
 *            read   create  update/delete  publish
 *   admin    all    yes     all            yes
 *   editor   all    yes     all            yes
 *   author   own*   yes     own            no      (Strapi's Author: what they made; "own" is the entry's createdBy)
 *   viewer   all    no      none           no
 *   a super admin acting in a workspace: everything there. A role the catalogue does not know: nothing.
 *
 * * An author reads every entry of the workspace of the types in READ_WHOLE_WORKSPACE: the block types and icons a page is built from,
 *   whoever made them. What an author changes or deletes of those is still what they made.
 */
export type Access = 'all' | 'own' | 'none';
export type ContentAction = 'read' | 'create' | 'update' | 'delete' | 'publish';

const READ: Record<string, Access> = { admin: 'all', editor: 'all', author: 'own', viewer: 'all' };
const CHANGE: Record<string, Access> = { admin: 'all', editor: 'all', author: 'own' };
const CREATE = new Set(['admin', 'editor', 'author']);
const PUBLISH = new Set(['admin', 'editor']);

/** The content types an author reads whole: every block type and icon of the workspace, which they place in the pages they build, and
 * not only the ones they made. The Author role's own read of them, for a person's own session, is the same (src/setup.ts,
 * ensureAuthorsReadWholeWorkspace). */
export const READ_WHOLE_WORKSPACE: ReadonlySet<string> = new Set(['api::block-type.block-type', 'api::icon.icon']);

/** What `role` may do with `action`, on content type `uid` where one is named (READ_WHOLE_WORKSPACE). */
export function actingAccess(role: string | null, superAdmin: boolean, action: ContentAction, uid?: string): Access {
  if (superAdmin) return 'all';
  const r = role || '';
  switch (action) {
    case 'read': {
      const read = READ[r] ?? 'none';
      return read === 'own' && uid !== undefined && READ_WHOLE_WORKSPACE.has(uid) ? 'all' : read;
    }
    case 'create':
      return CREATE.has(r) ? 'all' : 'none';
    case 'update':
    case 'delete':
      return CHANGE[r] ?? 'none';
    case 'publish':
      return PUBLISH.has(r) ? 'all' : 'none';
  }
}

/** The Document Service action as one of the catalogue's: anything not known to read is taken as a change (the stricter). */
export function contentActionOf(action: string): ContentAction {
  if (action === 'findMany' || action === 'findFirst' || action === 'findOne' || action === 'count') return 'read';
  if (action === 'create' || action === 'clone') return 'create';
  if (action === 'delete') return 'delete';
  if (action === 'publish' || action === 'unpublish') return 'publish';
  return 'update';
}

/** The Strapi role name field policies are written for, for a base role: field policies match Strapi's role names
 * (api::field-policy.field-policy), so a person acting on a token is policed as the Strapi role their base role stands for. */
export function policyRoleName(role: string | null): string | null {
  if (role === 'admin' || role === 'editor') return 'Editor';
  if (role === 'author') return 'Author';
  if (role === 'viewer') return 'Viewer';
  return null;
}
