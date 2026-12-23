/* Which files an entry may link.
 *
 * A media field is a link from an entry to a file, and a file is one workspace's or no workspace's yet (utils/media-ownership.ts). The
 * media library's routes give a person the files of their own workspace and no others; a link made in an entry is held to the same
 * rule, so that an entry is no way to a file the library would not give. An entry of a workspace links
 *
 *   - a file that workspace holds;
 *   - a file that no workspace holds, when the person who makes the change uploaded it (the account Strapi records as `createdBy`);
 *   - a file this very request made (a visitor's form that attaches what it was sent: markFilesMadeHere), which is the only link a
 *     visitor makes;
 *   - a file the entry already links: a write that sends it again with the rest of the entry makes no new link;
 *
 * and no other: not a file another workspace holds, not one that nobody holds and that someone else uploaded or a form attached, and not a
 * number that is no file at all (the same answer for each, so that it is no way of finding out which files exist). A Super Admin acts on
 * every workspace, and links what they choose; so does a request that signed in with a full-access API token, which reaches every
 * workspace's content and files already. The write that names a file it may not link is refused as a whole, before anything is written.
 *
 * The files a write names are read by utils/link-values.ts, which accepts a file by its number only, written as the number it is.
 *
 * The hook in src/index.ts asks this for the writes (create, update, clone) of the workspace-scoped types, which are the writes of the
 * content-manager, of the content API and of the engine's own code alike. The upload route's own way of linking a new file to an entry
 * is held in utils/upload-links.ts.
 */
import { errors } from '@strapi/utils';
import { NOT_LINKABLE } from './link-values';
import { isServiceAccount } from './service-accounts';

export { NOT_LINKABLE };

const FILE_UID = 'plugin::upload.file';
/** a component inside a component inside…: the content model has two levels; this is only a stop for one that loops */
const DEPTH = 8;
const CHUNK = 500;

/** Whether a request signed in with a full-access API token (Strapi's `content-api-token` strategy; the `type` of the token is on its
 * credentials). Such a token reaches the workspace it names and lists every file, as the tools that seed, move or back up a site use it,
 * so it links what it chooses, as a Super Admin does. A read-only or custom token, and an admin's own token, are held as any other
 * request is. */
export function signedInWithFullAccessToken(reqCtx: any): boolean {
  const auth = reqCtx?.state?.auth;
  return auth?.strategy?.name === 'content-api-token' && auth?.credentials?.type === 'full-access';
}

const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);

/** The populate (in the database layer's own form) that reads the files an entry links, or undefined for a type with no media in it. */
function mediaPopulate(strapi: any, schema: any, depth: number): Record<string, any> | undefined {
  if (!schema || depth > DEPTH) return undefined;
  const out: Record<string, any> = {};
  for (const [name, attr] of Object.entries<any>(schema.attributes || {})) {
    if (attr?.type === 'media') out[name] = true;
    else if (attr?.type === 'component') {
      const inner = mediaPopulate(strapi, strapi.components?.[attr.component], depth + 1);
      if (inner) out[name] = { populate: inner };
    } else if (attr?.type === 'dynamiczone') {
      const on: Record<string, any> = {};
      for (const component of attr.components || []) {
        const inner = mediaPopulate(strapi, strapi.components?.[component], depth + 1);
        if (inner) on[component] = { populate: inner };
      }
      if (Object.keys(on).length) out[name] = { on };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** The numbers of the files a document links now, in any of its drafts, published copies and locales, in the rows that are the writer's
 * workspace's or no workspace's: a row that another workspace holds is that workspace's entry, and what it links is not this write's. */
async function filesLinkedBy(strapi: any, uid: string, documentId: string, tenantKey: string): Promise<Set<number>> {
  const linked = new Set<number>();
  const model = strapi.getModel?.(uid) ?? strapi.contentTypes?.[uid];
  const populate = mediaPopulate(strapi, model, 0);
  if (!populate) return linked;
  const held = Boolean(model?.attributes?.tenant);
  const found = await strapi.db.query(uid).findMany({ where: { documentId }, populate: held ? { ...populate, tenant: { select: ['key'] } } : populate });
  const rows = held ? (found || []).filter((row: any) => !row?.tenant?.key || row.tenant.key === tenantKey) : found;
  const read = (schema: any, row: any, depth: number): void => {
    if (!schema || !row || typeof row !== 'object' || depth > DEPTH) return;
    for (const [name, attr] of Object.entries<any>(schema.attributes || {})) {
      const value = row[name];
      if (value === undefined || value === null) continue;
      if (attr?.type === 'media') for (const file of listOf(value)) { if (Number.isSafeInteger(file?.id)) linked.add(file.id); }
      else if (attr?.type === 'component') for (const item of listOf(value)) read(strapi.components?.[attr.component], item, depth + 1);
      else if (attr?.type === 'dynamiczone') for (const item of listOf(value)) read(strapi.components?.[item?.__component], item, depth + 1);
    }
  };
  for (const row of rows || []) read(model, row, 0);
  return linked;
}

type FileRow = { id: number; documentId: string; tenant?: { key?: string } | null; createdBy?: { id?: number | string; email?: string } | null };

/** The files these numbers name, each with the key of the workspace that holds it and the account that uploaded it. */
async function readFiles(strapi: any, ids: readonly number[]): Promise<Map<number, FileRow>> {
  const rows = new Map<number, FileRow>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const found = await strapi.db.query(FILE_UID).findMany({
      where: { id: { $in: ids.slice(i, i + CHUNK) } }, select: ['id', 'documentId'], populate: { tenant: { select: ['key'] }, createdBy: { select: ['id', 'email'] } },
    });
    for (const row of found || []) rows.set(row.id, row);
  }
  return rows;
}

export type Writer = {
  /** the key of the workspace the entry is in */
  tenantKey: string;
  /** whether a person makes the change (an admin account's, or one made for someone on webx-control's token), and not a visitor of a site */
  person: boolean;
  /** the engine account the change is made by: the person's own, when they have one */
  account: { id?: number | string } | null | undefined;
  /** whether the change is a Super Admin's, or made with a full-access API token (asked only when a link is made that the rules above would otherwise refuse) */
  isSuperAdmin: () => Promise<boolean>;
  /** the files this request has made itself */
  madeHere: ReadonlySet<number>;
};

/**
 * Refuses (ForbiddenError) a write that links a file its writer may not link. `files` are the numbers the write names (utils/link-values.ts),
 * `documentId` the entry it is made on (none for a new one), whose own links are let alone.
 */
export async function assertFileLinks(strapi: any, uid: string, files: readonly number[], documentId: string | undefined, who: Writer): Promise<void> {
  if (!files.length) return;
  const rows = await readFiles(strapi, files);
  // the links this write has to account for: those that are not the workspace's own files or the writer's own uploads
  const uploader = who.account?.id;
  const open: number[] = [];
  for (const id of files) {
    const file = rows.get(id);
    if (!file) { open.push(id); continue; }
    if (who.madeHere.has(file.id)) continue;
    const holder = file.tenant?.key;
    const made = file.createdBy?.id;
    // a file that a service account uploaded was made for whichever person called through it: it is no one's own (utils/media-ownership.ts)
    const uploadedByWriter = uploader !== undefined && uploader !== null && made !== undefined && made !== null && String(made) === String(uploader)
      && !isServiceAccount(file.createdBy?.email);
    if (who.person && (holder === who.tenantKey || (!holder && uploadedByWriter))) continue;
    open.push(file.id);
  }
  if (!open.length) return;
  if (await who.isSuperAdmin()) return;
  // a link the entry has already is not made by this write
  const linked = documentId ? await filesLinkedBy(strapi, uid, documentId, who.tenantKey) : new Set<number>();
  if (open.every((id) => linked.has(id))) return;
  throw new errors.ForbiddenError(NOT_LINKABLE);
}

/** A form that attaches a file it has just made says so, so that the write that links it is not refused (the file is no workspace's yet,
 * and the visitor who sent it is no account). The request's own state is the record: nothing that arrives with the request can set it. */
export function markFilesMadeHere(ctx: any, ids: unknown[]): void {
  if (!ctx || typeof ctx !== 'object') return;
  ctx.state = ctx.state || {};
  const list: number[] = Array.isArray(ctx.state.filesMadeHere) ? ctx.state.filesMadeHere : (ctx.state.filesMadeHere = []);
  for (const id of ids) if (typeof id === 'number' && Number.isSafeInteger(id)) list.push(id);
}

export function filesMadeHere(reqCtx: any): ReadonlySet<number> {
  const list = reqCtx?.state?.filesMadeHere;
  return new Set(Array.isArray(list) ? list.filter((id: unknown) => typeof id === 'number') : []);
}
