/* Which entries an entry may link.
 *
 * A relation is a link from an entry to another entry, and an entry of a workspace-scoped type is one workspace's (the `tenant` the hook in
 * src/index.ts stamps on it). The content-manager's relation picker gives a person the entries of their own workspace and no others
 * (utils/relation-routes.ts); a link made in an entry is held to the same rule, so that an entry is no way to the entries of another
 * workspace. An entry of a workspace links
 *
 *   - an entry of its own workspace (a document is its workspace's when every copy of it is: a draft, a published copy, a locale; and an
 *     entry's number names its document as a document's number does, because Strapi 5.68.0 reads it as the entry of the same document and
 *     language that the write needs, a draft for a draft's write and a published copy for a publication);
 *   - an entry of a type that holds no workspace (a workspace's own record, an admin account): the rule is about the types a workspace
 *     holds, and about those only;
 *   - an entry it already links, in any of its drafts, published copies and locales: a write that sends it again with the rest of the
 *     entry makes no new link;
 *
 * and no other: not an entry of another workspace, and not a number that is no entry at all (the same answer for each, so that it is no
 * way of learning which entries exist). A Super Admin acts on every workspace, and links what they choose; so does a request that
 * signed in with a full-access API token, which reaches every workspace's content already (utils/media-links.ts says the same of files).
 * `{ disconnect }` names what to let go of and not what to link, and is let alone. The write that names an entry it may not link is
 * refused as a whole, before anything is written.
 *
 * The entries a write names are read by utils/link-values.ts, from the relations of the type itself, of its components and of its dynamic
 * zones' components, in the forms it accepts: an entry's number, a document's number (`{ documentId }`), a list of them, `{ set }` and
 * `{ connect }`, with or without a `position`, whose `before` and `after` name entries too. A relation that is the other side of one
 * (`mappedBy`) is read like any other: what it names is what the write links.
 *
 * The hook in src/index.ts asks this for the writes (create, update, clone) of the workspace-scoped types, next to the rule for files.
 */
import { errors } from '@strapi/utils';
import { NOT_LINKABLE_ENTRY, type EntryRef } from './link-values';

export { NOT_LINKABLE_ENTRY };

/** a component inside a component inside…: the content model has two levels; this is only a stop for one that loops */
const DEPTH = 8;
const CHUNK = 500;

const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []);

type Held = (uid: string) => boolean;

/** The populate (in the database layer's own form) that reads the entries an entry links through its relations to the types a workspace
 * holds, or undefined for a type with none in it. */
function relationPopulate(strapi: any, schema: any, holds: Held, depth: number): Record<string, any> | undefined {
  if (!schema || depth > DEPTH) return undefined;
  const out: Record<string, any> = {};
  for (const [name, attr] of Object.entries<any>(schema.attributes || {})) {
    if (attr?.type === 'relation') {
      if (attr.target && holds(attr.target)) out[name] = { select: ['id', 'documentId'] };
    } else if (attr?.type === 'component') {
      const inner = relationPopulate(strapi, strapi.components?.[attr.component], holds, depth + 1);
      if (inner) out[name] = { populate: inner };
    } else if (attr?.type === 'dynamiczone') {
      const on: Record<string, any> = {};
      for (const component of attr.components || []) {
        const inner = relationPopulate(strapi, strapi.components?.[component], holds, depth + 1);
        if (inner) on[component] = { populate: inner };
      }
      if (Object.keys(on).length) out[name] = { on };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

type Linked = Map<string, Set<string>>;

/** The entries a document links now, in any of its drafts, published copies and locales, in the rows that are the writer's workspace's or
 * no workspace's: their document numbers, by the type they are of. A row that another workspace holds is that workspace's entry, and what it
 * links is not this write's. */
async function entriesLinkedBy(strapi: any, uid: string, documentId: string, holds: Held, tenantKey: string): Promise<Linked> {
  const linked: Linked = new Map();
  const model = strapi.getModel?.(uid) ?? strapi.contentTypes?.[uid];
  const populate = relationPopulate(strapi, model, holds, 0);
  if (!populate) return linked;
  const held = Boolean(model?.attributes?.tenant);
  const found = await strapi.db.query(uid).findMany({ where: { documentId }, populate: held ? { ...populate, tenant: { select: ['key'] } } : populate });
  const rows = held ? (found || []).filter((row: any) => !row?.tenant?.key || row.tenant.key === tenantKey) : found;
  const note = (type: string | undefined, entry: any): void => {
    if (!type || typeof entry?.documentId !== 'string') return;
    let slot = linked.get(type);
    if (!slot) linked.set(type, (slot = new Set()));
    slot.add(entry.documentId);
  };
  const read = (schema: any, row: any, depth: number): void => {
    if (!schema || !row || typeof row !== 'object' || depth > DEPTH) return;
    for (const [name, attr] of Object.entries<any>(schema.attributes || {})) {
      const value = row[name];
      if (value === undefined || value === null) continue;
      if (attr?.type === 'relation') for (const entry of listOf(value)) note(attr.target, entry);
      else if (attr?.type === 'component') for (const item of listOf(value)) read(strapi.components?.[attr.component], item, depth + 1);
      else if (attr?.type === 'dynamiczone') for (const item of listOf(value)) read(strapi.components?.[item?.__component], item, depth + 1);
    }
  };
  for (const row of rows || []) read(model, row, 0);
  return linked;
}

type EntryRow = { id: number; documentId: string; tenant?: { key?: string } | null };

/** The entries of a type these numbers name, each with the key of the workspace that holds it. */
async function readEntries(strapi: any, uid: string, wanted: { ids: number[]; documentIds: string[] }): Promise<EntryRow[]> {
  const rows: EntryRow[] = [];
  const read = async (where: any) => {
    const found = await strapi.db.query(uid).findMany({ where, select: ['id', 'documentId'], populate: { tenant: { select: ['key'] } } });
    for (const r of found || []) rows.push(r);
  };
  for (let i = 0; i < wanted.ids.length; i += CHUNK) await read({ id: { $in: wanted.ids.slice(i, i + CHUNK) } });
  for (let i = 0; i < wanted.documentIds.length; i += CHUNK) await read({ documentId: { $in: wanted.documentIds.slice(i, i + CHUNK) } });
  return rows;
}

export type RelationWriter = {
  /** the key of the workspace the entry is in */
  tenantKey: string;
  /** whether the entries of a type belong to a workspace (the workspace-scoped types of the hook); the entries of any other type are no
   * workspace's, and are linked as they are */
  holdsWorkspace: Held;
  /** whether the change is a Super Admin's, or made with a full-access API token (asked only when a link is made that the rules above would otherwise refuse) */
  isSuperAdmin: () => Promise<boolean>;
};

/**
 * Refuses (ForbiddenError) a write that links an entry its writer may not link. `entries` are what the write names (utils/link-values.ts),
 * `documentId` the entry it is made on (none for a new one), whose own links are let alone.
 */
export async function assertRelationLinks(strapi: any, uid: string, entries: readonly EntryRef[], documentId: string | undefined, who: RelationWriter): Promise<void> {
  // what the write names, by type: only the types a workspace holds matter
  const wanted = new Map<string, { ids: Set<number>; documentIds: Set<string> }>();
  for (const t of entries) {
    if (!who.holdsWorkspace(t.uid)) continue;
    let slot = wanted.get(t.uid);
    if (!slot) wanted.set(t.uid, (slot = { ids: new Set(), documentIds: new Set() }));
    if (t.id !== undefined) slot.ids.add(t.id);
    if (t.documentId !== undefined) slot.documentIds.add(t.documentId);
  }
  if (!wanted.size) return;
  // the links this write has to account for: the entries that are not its workspace's own
  const open: { uid: string; documentId?: string }[] = [];
  for (const [type, names] of wanted) {
    const own = (row: EntryRow) => row.tenant?.key === who.tenantKey;
    const rows = await readEntries(strapi, type, { ids: [...names.ids], documentIds: [...names.documentIds] });
    // An entry's number names its document too: Strapi 5.68.0 reads it as the entry of the same document and language that the write needs, so
    // the copies of a document that a number of its own workspace's names are read as well (one read, only for the numbers that need it), and
    // such a number is its workspace's when every copy of the document is, as a document's number is below. A number whose entry is not its
    // workspace's is open already, whatever its document is.
    const read = new Set(rows.map((row) => row.id));
    const copiesToRead = [...new Set(rows.filter((row) => names.ids.has(row.id) && own(row)).map((row) => row.documentId))].filter((documentId) => !names.documentIds.has(documentId));
    if (copiesToRead.length) for (const row of await readEntries(strapi, type, { ids: [], documentIds: copiesToRead })) if (!read.has(row.id)) { read.add(row.id); rows.push(row); }
    const byId = new Map<number, EntryRow>();
    const byDocument = new Map<string, EntryRow[]>();
    for (const row of rows) {
      byId.set(row.id, row);
      const copies = byDocument.get(row.documentId);
      if (copies) copies.push(row); else byDocument.set(row.documentId, [row]);
    }
    for (const id of names.ids) {
      const row = byId.get(id);
      if (!row || !(byDocument.get(row.documentId) ?? [row]).every(own)) open.push({ uid: type, documentId: row?.documentId });
    }
    for (const documentId of names.documentIds) {
      // a document is its workspace's when every copy of it is: a draft, a published copy, a locale
      const copies = byDocument.get(documentId);
      if (!copies || !copies.every(own)) open.push({ uid: type, documentId });
    }
  }
  if (!open.length) return;
  if (await who.isSuperAdmin()) return;
  // a link the entry has already is not made by this write
  const linked: Linked = documentId ? await entriesLinkedBy(strapi, uid, documentId, who.holdsWorkspace, who.tenantKey) : new Map();
  // (an entry that is there says which document it is; a number that is no entry is no link the entry has)
  if (open.every((t) => t.documentId !== undefined && Boolean(linked.get(t.uid)?.has(t.documentId)))) return;
  throw new errors.ForbiddenError(NOT_LINKABLE_ENTRY);
}
