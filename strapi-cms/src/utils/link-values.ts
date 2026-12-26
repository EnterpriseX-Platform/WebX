/* How a write names the files and entries it links.
 *
 * A media field and a relation are given a value in one of many shapes: a number, a string, a record, a list of them, `{ set }`,
 * `{ connect }`, `{ disconnect }`. Strapi reads those shapes in its own way, in more than one place, and the shapes it reads are more
 * than the ones the admin panel and the content API are known to send:
 *
 *   - the document service reads a string of digits only as an entry's number and any other string as a document's number (Strapi 5.48.0
 *     read every string that starts with a digit as a number, whatever follows the digit, and this module keeps that wider rule: a string
 *     that starts with a digit is a number here or it is refused; the numbers Strapi makes for a document start with a letter), and it
 *     changes an entry's number to the number of the entry of the same document in the status the write needs (a record's `documentId`,
 *     when it has one, is read instead of its `id`);
 *   - the database layer takes any string as a number, and the database turns "+5", "5.0", "5e0" and "0005" into 5;
 *   - the database layer copies a record's `__pivot` into the row that makes the link, after the columns that name the two ends of it;
 *   - a clone deep-merges the data it is given into the entry it copies, so a list can arrive as a record keyed by position, and a
 *     component or a dynamic zone's item can arrive without saying what it is;
 *   - the database layer reads a relation that a type keeps in a column of its own (who made an entry, `createdBy`, is kept in
 *     `created_by_id`) from the column's name when the data does not name the relation, so that a body can name an account without
 *     naming a relation at all.
 *
 * A rule that reads a value in another way than these checks something other than what is written. So the rule is asked about what this
 * module reads, and what this module reads is what is written: it reads each such value once, in the one form it understands, and puts
 * that form back in the data in the place of the value it was given. The forms are
 *
 *   - for a file: a number (`5`), a list of numbers, `{ set: [5] }`, `{ connect: [5], disconnect: [5] }`; a file as the admin panel sends
 *     it back (a record with an `id`, and the rest of the file's columns) is read as its number;
 *   - for an entry: the same, and a document's number in the place of a number (`{ documentId, locale, status }`), and a `position`
 *     (`start`, `end`, `before`, `after`) in a record that connects.
 *
 * and nothing else is accepted: not `__pivot` or `__type`, not a number written as anything but the number itself ("+5"), not a string
 * that is no number in the place of a file's number, not a record keyed by anything but `set`, `connect` and `disconnect`, not a list in a
 * list, not a repeatable component or a dynamic zone that is not a list (but for the one record that the content-manager's clone sends for
 * a field inside a repeatable component, which is read as a row), nor a zone's item that does not say which component it is, nor a key
 * that is the name of a column that holds who made an entry (`created_by_id`, `updated_by_id`): the engine records that itself. The write
 * is refused as a whole, with the one answer the rule for that kind of link gives (a file, an entry), so that the answer says nothing about
 * what exists. A value that names nothing (`null`, `[]`, `{}`, `{ set: null }`) is kept as it is: it lets go of what an entry links.
 * A key of a row that is no attribute of its type is no link, and is passed on as it came: Strapi writes a row from the attributes of its
 * type, and joins a component to its entry with a row it builds itself (tests/link-semantics.test.ts reads the installed Strapi to be sure
 * of both).
 *
 * What the value names is returned with the data: the numbers of the files, and the entries by number or by document's number, by type.
 * `{ disconnect }` names what to let go of, and is read for its shape and not collected. At most MOST_NAMED files and MOST_NAMED entries
 * are named by one write.
 *
 * The hook in src/index.ts reads the data of every write (create, update, clone) of a workspace-scoped type, puts the result in the write,
 * and asks the rules in utils/media-links.ts and utils/relation-links.ts about what it names.
 */
import { errors } from '@strapi/utils';

export const NOT_LINKABLE = 'A file can be linked here only if this workspace holds it or you uploaded it yourself.';
export const NOT_LINKABLE_ENTRY = 'An entry can be linked here only if this workspace holds it.';
export const NOT_ACCEPTED = 'The data names components in a form that is not accepted here.';
export const NOT_WRITABLE = 'The data names a field that cannot be written here.';

/** a component inside a component inside…: the content model has two levels; this is only a stop for one that loops */
const DEPTH = 8;
/** the most files, and the most entries, one write may name */
export const MOST_NAMED = 1000;
/** the longest document's number, locale or status that is read */
const LONGEST = 255;

export type EntryRef = { uid: string; id?: number; documentId?: string };
export type Links = {
  /** the data, with every media field, relation, component and dynamic zone of it in the form this module understands */
  data: any;
  /** the numbers of the files the write names */
  files: number[];
  /** the entries the write names, in the type each is of */
  entries: EntryRef[];
};

type Kind = 'file' | 'entry' | 'shape' | 'column';
const refusal = (kind: Kind) =>
  new errors.ForbiddenError(kind === 'file' ? NOT_LINKABLE : kind === 'entry' ? NOT_LINKABLE_ENTRY : kind === 'column' ? NOT_WRITABLE : NOT_ACCEPTED);

/** The columns that hold who made an entry, and who changed it last (tests/link-semantics.test.ts looks for any other relation a type of
 * this engine keeps in a column of its own). */
const CREATOR_COLUMNS = ['created_by_id', 'updated_by_id'];

const isPlain = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** The number a number or a string is, when it is written the one way a whole number above zero is written: what the database layer
 * reads as that number whatever the database is ("5", not "+5", "05", "5.0", "5e0" or " 5"). */
export function plainId(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : undefined;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 && String(n) === v ? n : undefined;
  }
  return undefined;
}

/** a reference to an entry or a file: its number, or its document's number */
type Ref = number | string;
type Position = { start?: true; end?: true; before?: Ref; after?: Ref; locale?: string; status?: string };
type Element = { id?: number; documentId?: string; locale?: string; status?: string; position?: Position };

const text = (v: unknown, kind: Kind): string => {
  if (typeof v !== 'string' || v.length > LONGEST) throw refusal(kind);
  return v;
};

/** The number a reference is, or the document's number it is. The document service of Strapi 5.48.0 read a string that starts with a digit
 * as a number (`parseInt`), whatever follows it; 5.68.0 reads a string of digits only as one. This stays on the wider rule, which holds
 * for both: a string that starts with a digit is a number here or it is refused. */
function refOf(v: unknown, kind: Kind): Ref {
  if (typeof v === 'number') {
    const id = plainId(v);
    if (id === undefined) throw refusal(kind);
    return id;
  }
  if (typeof v === 'string') {
    if (!Number.isNaN(parseInt(v, 10))) {
      const id = plainId(v);
      if (id === undefined) throw refusal(kind);
      return id;
    }
    // Strapi links a file by its number only
    if (kind === 'file' || v === '' || v.length > LONGEST) throw refusal(kind);
    return v;
  }
  throw refusal(kind);
}

function positionOf(p: unknown, kind: Kind): Position {
  if (!isPlain(p) || has(p, '__pivot') || has(p, '__type')) throw refusal(kind);
  const out: Position = {};
  if (p.start) out.start = true;
  if (p.end) out.end = true;
  for (const k of ['before', 'after'] as const) if (p[k] !== undefined && p[k] !== null) out[k] = refOf(p[k], kind);
  for (const k of ['locale', 'status'] as const) if (p[k] !== undefined && p[k] !== null) out[k] = text(p[k], kind);
  return out;
}

/** One link, read from a number, a string or a record; none for what names nothing (`null`). */
function elementOf(v: unknown, kind: Kind): Element | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number' || typeof v === 'string') {
    const ref = refOf(v, kind);
    return typeof ref === 'number' ? { id: ref } : { documentId: ref };
  }
  if (!isPlain(v) || has(v, '__pivot') || has(v, '__type')) throw refusal(kind);
  const out: Element = {};
  // the document service reads a record's `documentId` when it has one (and a file is linked by its number only)
  if (kind === 'entry' && v.documentId) {
    out.documentId = text(v.documentId, kind);
    for (const k of ['locale', 'status'] as const) if (v[k] !== undefined && v[k] !== null) out[k] = text(v[k], kind);
  } else {
    const id = plainId(v.id);
    if (id === undefined) throw refusal(kind);
    out.id = id;
  }
  if (v.position !== undefined && v.position !== null) out.position = positionOf(v.position, kind);
  return out;
}

/** The links in a list, or in the one link that stands for a list of one. */
function elementsOf(v: unknown, kind: Kind): Element[] {
  const out: Element[] = [];
  for (const item of Array.isArray(v) ? v : [v]) {
    const element = elementOf(item, kind);
    if (element) out.push(element);
  }
  return out;
}

const fileOut = (el: Element): unknown => (el.position ? { id: el.id, position: el.position } : el.id);
const entryOut = (el: Element): unknown => {
  if (el.documentId === undefined) return el.position ? { id: el.id, position: el.position } : el.id;
  const out: Record<string, unknown> = { documentId: el.documentId };
  if (el.locale !== undefined) out.locale = el.locale;
  if (el.status !== undefined) out.status = el.status;
  if (el.position) out.position = el.position;
  return out;
};

/**
 * Reads what the data of a write names, and puts each media field, relation, component and dynamic zone of it in the form above. The
 * data that was given is not changed: what comes back is a copy of it, down the components and zones that hold a link. Refuses
 * (ForbiddenError) a value in any other form.
 */
export function readLinks(strapi: any, uid: string, data: unknown): Links {
  const files: number[] = [];
  const entries: EntryRef[] = [];
  const seenFiles = new Set<number>();
  const seenEntries = new Set<string>();

  const nameFile = (ref: Ref): void => {
    if (typeof ref !== 'number' || seenFiles.has(ref)) return;
    if (seenFiles.size >= MOST_NAMED) throw refusal('file');
    seenFiles.add(ref);
    files.push(ref);
  };
  const nameEntry = (type: string, ref: Ref): void => {
    const key = typeof ref === 'number' ? `${type}#${ref}` : `${type}@${ref}`;
    if (seenEntries.has(key)) return;
    if (seenEntries.size >= MOST_NAMED) throw refusal('entry');
    seenEntries.add(key);
    entries.push(typeof ref === 'number' ? { uid: type, id: ref } : { uid: type, documentId: ref });
  };

  /** the value of a media field or a relation, in the form above; `name` collects what a link names; `typed` is false for a relation
   * that can name any type, which this does not read (nothing in the content model is one), so that it may name nothing */
  const valueOf = (value: unknown, kind: Kind, typed: boolean, name: (ref: Ref) => void): unknown => {
    if (value === null) return null;
    const render = kind === 'file' ? fileOut : entryOut;
    const take = (list: Element[], collect: boolean): unknown[] => {
      for (const el of list) {
        if (!typed) throw refusal(kind);
        if (!collect) continue;
        const ref = el.documentId !== undefined ? el.documentId : el.id!;
        name(ref);
        for (const k of ['before', 'after'] as const) if (el.position?.[k] !== undefined) name(el.position[k]!);
      }
      return list.map(render);
    };
    if (Array.isArray(value)) return take(elementsOf(value, kind), true);
    if (isPlain(value) && !has(value, 'id') && !has(value, 'documentId')) {
      if (Object.keys(value).length === 0) return {};
      const out: Record<string, unknown> = {};
      let named = false;
      for (const k of ['set', 'connect', 'disconnect'] as const) {
        if (!has(value, k) || value[k] === undefined) continue;
        named = true;
        const v = value[k];
        if (v === null) { if (k === 'set') out.set = null; continue; }
        out[k] = take(elementsOf(v, kind), k !== 'disconnect');
      }
      if (!named) throw refusal(kind);
      if (isPlain(value.options) && typeof value.options.strict === 'boolean') out.options = { strict: value.options.strict };
      return out;
    }
    const [one] = take([elementOf(value, kind) as Element], true);
    return one;
  };

  const rowOf = (schema: any, row: unknown, depth: number): unknown => {
    if (depth > DEPTH || !isPlain(row)) throw refusal('shape');
    for (const column of CREATOR_COLUMNS) if (has(row, column)) throw refusal('column');
    const out: Record<string, unknown> = { ...row };
    for (const [attribute, attr] of Object.entries<any>(schema?.attributes || {})) {
      if (!has(row, attribute) || row[attribute] === undefined) continue;
      const value = row[attribute];
      if (attr?.type === 'media') {
        out[attribute] = valueOf(value, 'file', true, nameFile);
      } else if (attr?.type === 'relation') {
        const target: string | undefined = attr.target;
        // a relation that can name any type has no target (nothing in the content model is one), and names nothing here
        const typed = Boolean(target) && !String(attr.relation || '').startsWith('morph');
        out[attribute] = valueOf(value, 'entry', typed, (ref) => nameEntry(target as string, ref));
      } else if (attr?.type === 'component') {
        const inner = strapi.components?.[attr.component];
        if (!inner) throw refusal('shape');
        if (value === null) out[attribute] = null;
        else if (attr.repeatable) {
          if (Array.isArray(value)) out[attribute] = value.map((item) => rowOf(inner, item, depth + 1));
          // Where the content-manager's clone blanks a field inside a repeatable component it sends a record (`{ items: { photo: null } }`),
          // which the clone merges into the list it copies. It is read as one row of the component, so long as every key of it is an
          // attribute of the component: a record keyed by position (`{ 0: { photo: 5 } }`) is how a row of the copy is reached.
          else if (isPlain(value) && Object.keys(value).every((k) => has(inner.attributes || {}, k))) out[attribute] = rowOf(inner, value, depth + 1);
          else throw refusal('shape');
        } else {
          if (!isPlain(value)) throw refusal('shape');
          out[attribute] = rowOf(inner, value, depth + 1);
        }
      } else if (attr?.type === 'dynamiczone') {
        if (value === null) out[attribute] = null;
        else {
          if (!Array.isArray(value)) throw refusal('shape');
          out[attribute] = value.map((item) => {
            const component = isPlain(item) ? item.__component : undefined;
            const inner = typeof component === 'string' && Array.isArray(attr.components) && attr.components.includes(component) ? strapi.components?.[component] : undefined;
            if (!inner) throw refusal('shape');
            return rowOf(inner, item, depth + 1);
          });
        }
      }
    }
    return out;
  };

  if (!isPlain(data)) return { data, files, entries };
  const model = strapi.getModel?.(uid) ?? strapi.contentTypes?.[uid];
  if (!model) return { data, files, entries };
  const read = rowOf(model, data, 0);
  return { data: read, files, entries };
}
