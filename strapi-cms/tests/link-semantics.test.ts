// What Strapi links from a value, read the way Strapi reads it, is what the check read (src/utils/link-values.ts).
//
// Strapi reads a link in its own way in more than one place: the document service turns a document's number into an entry's, the database
// layer takes any string for a number and copies a record's `__pivot` into the row that makes the link, and a clone deep-merges the data it
// is given into the entry it copies. The check reads a value once and writes back the one form it understands. This test reads that form the
// way the database layer, the document service and a clone do, and asks that every link they make is one the check named.
//
// The database layer's way of reading a link is copied below (and the document service's is the installed one), and the installed Strapi is
// asked to still read a link as the copy says: a Strapi that reads it otherwise is looked at before it is trusted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readLinks } from '../src/utils/link-values';

const fp = require('lodash/fp');
const packageDir = (name: string): string => path.dirname(require.resolve(`${name}/package.json`));
const text = (name: string, file: string): string => fs.readFileSync(path.join(packageDir(name), file), 'utf8');

// ---- the way the database layer reads a link (@strapi/database, entity-manager) ----------------------------------------------------------

const isValidId = (v: unknown): boolean => typeof v === 'string' || Number.isInteger(v);
const isRecord = (v: unknown): v is Record<string, any> => v !== null && v !== undefined && (typeof v === 'object' || typeof v === 'function');

function toIdArray(data: unknown): any[] {
  const array = fp.castArray(data).filter((d: unknown) => !fp.isNil(d)).map((datum: any) => {
    if (isValidId(datum)) return { id: datum, __pivot: {} };
    if (!(isRecord(datum) && 'id' in datum && isValidId(datum.id))) throw new Error('Invalid id');
    return datum;
  });
  return fp.uniqWith(fp.isEqual, array);
}

function toAssocs(data: any): { set?: any[] | null; connect?: any[]; disconnect?: any[] } {
  if (Array.isArray(data) || typeof data === 'string' || typeof data === 'number' || data === null || (isRecord(data) && 'id' in data)) {
    return { set: data === null ? data : toIdArray(data) };
  }
  if (data?.set) return { set: data.set === null ? data.set : toIdArray(data.set) };
  return {
    connect: toIdArray(data?.connect).map((e: any) => ({ id: e.id, position: e.position ? e.position : { end: true }, __pivot: e.__pivot ?? {}, __type: e.__type })),
    disconnect: toIdArray(data?.disconnect),
  };
}

/** The number a database makes of what is stored in a number's column: "+5", "5.0", "5e0", "0005" and " 5" are 5 (whatever the database, one of them is). */
const databaseNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(String(v).trim()));

type Row = { file_id: unknown; related_id: unknown; related_type: unknown; [column: string]: unknown };
/** The rows a media field's value makes for the entry `owner`: the columns the layer sets from the value, and then the value's own pivot over them. */
function rowsOf(value: unknown, owner: { id: number; type: string }): Row[] {
  const assoc = toAssocs(value);
  const rows: Row[] = [];
  for (const d of [...(assoc.set ?? []), ...(assoc.connect ?? [])]) rows.push({ file_id: d.id, related_id: owner.id, related_type: owner.type, ...(d.__pivot || {}) });
  return rows;
}

// ---- the model, and what is written ------------------------------------------------------------------------------------------------------

const GALLERY = 'api::gallery.gallery';
const ARTICLE = 'api::article.article';
const MODELS: Record<string, any> = {
  [GALLERY]: {
    attributes: {
      title: { type: 'string' },
      coverImage: { type: 'media' },
      images: { type: 'media', multiple: true },
      related: { type: 'relation', relation: 'manyToMany', target: ARTICLE },
      seo: { type: 'component', component: 'shared.seo' },
      items: { type: 'component', component: 'block.item', repeatable: true },
    },
  },
};
const COMPONENTS: Record<string, any> = {
  'shared.seo': { attributes: { ogImage: { type: 'media' } } },
  'block.item': { attributes: { photo: { type: 'media' } } },
};
const strapi: any = { getModel: (uid: string) => MODELS[uid], components: COMPONENTS };
const OWNER = { id: 77, type: GALLERY };

/** a small generator of values, from a seed so that a failure can be replayed */
function generator(seed: number) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
  const atoms: unknown[] = [1, 2, 3, 9, 5, '9', '+9', '9.0', '9e0', '0000000000000009', ' 9', '9 ', '09', '9abc', '0x9', 'a1', 'doc', '', 0, -9, 1.5, true, null, undefined, 2 ** 60];
  const keys = ['id', 'documentId', 'position', 'set', 'connect', 'disconnect', 'options', '__pivot', '__type', '0', '1', 'before', 'after', 'file_id', 'related_id', 'related_type', 'field', 'name'];
  const pivots = (): unknown => pick<unknown>([{ file_id: 9 }, { file_id: '9' }, { file_id: '+9' }, { related_id: 5 }, { related_type: 'api::banner.banner' }, { field: 'images' }, { order: 1 }, { file_id: 9, related_id: 5 }, {}]);
  const element = (): unknown => pick<unknown>([1, 2, '3', 9, '9', { id: 1 }, { id: 2, name: 'file.png', url: '/uploads/file.png' }, { id: 9 }, { id: 1, position: { end: true } }, { id: 1, __pivot: pivots() }, { id: 9, __pivot: pivots() }]);
  const plausible = (): unknown => {
    const r = next();
    if (r < 0.2) return [element(), element()];
    if (r < 0.4) return { connect: [element()], disconnect: [element()] };
    if (r < 0.6) return { set: [element()] };
    if (r < 0.7) return { set: [element()], connect: [element()] };
    return element();
  };
  const value = (depth: number): unknown => {
    const r = next();
    if (depth === 0 && r < 0.35) return plausible();
    if (depth > 3 || r < 0.35) return pick(atoms);
    if (r < 0.6) return Array.from({ length: Math.floor(next() * 4) }, () => value(depth + 1));
    const o: Record<string, unknown> = {};
    for (let i = Math.floor(next() * 4); i >= 0; i--) o[pick(keys)] = value(depth + 1);
    return o;
  };
  return { value, pick, next };
}

// ---- the installed Strapi reads a link as the copy says ----------------------------------------------------------------------------------

test('the installed Strapi reads a link the way this test says it does', () => {
  const layer = text('@strapi/database', 'dist/entity-manager/index.js');
  for (const line of [
    'const isValidId = (value)=>_.isString(value) || Number.isInteger(value);',
    'const isRecord = (value)=>_.isObject(value) && value != null;',
    "if (Array.isArray(data) || _.isString(data) || _.isNumber(data) || data === null || isRecord(data) && 'id' in data) {",
    'if (data?.set) {',
    'connect: toIdArray(data?.connect).map((elm)=>({',
    '__pivot: elm.__pivot ?? {},',
  ]) assert.ok(layer.includes(line), `the database layer no longer reads a link as it did (${line}): read src/utils/link-values.ts and this test again`);
  assert.ok(layer.split('...data.__pivot').length - 1 >= 8, "the database layer copies a record's pivot into the rows it makes in fewer places than it did");
  // a clone gives the data of the request to prepareCloneData, which merges it into the entry it copies (Strapi 5.68.0; before it, the repository did it with fp.merge)
  const service = text('@strapi/core', 'dist/services/document-service/repository.js');
  assert.ok(service.includes('cloneRelations.prepareCloneData(originalData, queryParams.data, contentType'), 'a clone is no longer given the data of the request to merge into the entry it copies');
  const clone = text('@strapi/core', 'dist/services/document-service/utils/clone-relations.js');
  assert.ok(clone.includes('let data = _.merge({}, originalData, submitted);'), 'a clone no longer merges the data it is given into the entry it copies in the way it did');
  const relations = text('@strapi/core', 'dist/services/document-service/transform/relations/utils/map-relation.js');
  // a string is an entry's number only when it is made of digits, and any other string is a document's number (Strapi 5.68.0; before it, a string that began with a digit was a number)
  for (const line of ["if (typeof value === 'string') return /^\\d+$/.test(value);", "if ('id' in relation || 'documentId' in relation) {", 'if (!relation.set && !relation.disconnect && !relation.connect) {'])
    assert.ok(relations.includes(line), `the document service no longer reads a relation as it did (${line}): read src/utils/link-values.ts and this test again`);
  // an entry given by its number is translated by the document service too, to the entry of the same document in the status the write needs (Strapi 5.68.0): of the document the check named, and no other
  const ids = text('@strapi/core', 'dist/services/document-service/transform/relations/transform/data-ids.js');
  for (const line of ['if (!relation || !relation.documentId) {', 'documentId: entry.documentId,', 'locale: entry.locale,'])
    assert.ok(ids.includes(line), `the document service translates the entries a write names in another way than it did (${line}): read src/utils/link-values.ts and this test again`);
});

// ---- the installed Strapi, asked and not read

test("the database layer makes of a value the list this test says it makes of it: the same rows for a value, and the same refusal for a value that is none", () => {
  const { toIdArray: installed } = require(path.join(packageDir('@strapi/database'), 'dist/entity-manager/index.js'));
  assert.equal(typeof installed, 'function', 'the database layer gives out the function that reads a list of links');
  let same = 0, refused = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    const g = generator(seed * 11 + 5);
    const value = g.value(0);
    let copy: unknown, real: unknown, copyThrew = false, realThrew = false;
    try { copy = toIdArray(value); } catch { copyThrew = true; }
    try { real = installed(value); } catch { realThrew = true; }
    assert.equal(realThrew, copyThrew, `seed ${seed}: ${JSON.stringify(value)} is refused by one and not by the other`);
    if (!copyThrew) { assert.deepEqual(real, copy, `seed ${seed}: ${JSON.stringify(value)}`); same++; } else refused++;
  }
  assert.ok(same > 300 && refused > 300, `both are tried: ${same} lists, ${refused} refusals`);
});

test("the document service reads a string as an entry's number only when it is made of digits, so a string the check reads as a number is a number there and one it reads as a document's number is not", () => {
  const { isNumeric } = require(path.join(packageDir('@strapi/core'), 'dist/services/document-service/transform/relations/utils/map-relation.js'));
  assert.equal(typeof isNumeric, 'function', 'the document service gives out the function that says a number from a document\'s number');
  const strings = ['1', '9', '12', '3', '10', '100', '123456', '0', '00', '007', '+9', '-9', '9.0', '9e0', '0x9', ' 9', '9 ', '9\n', '9abc', 'abc', 'a9', '3d52c864df72fcc68ab62ebe', 'doc', 'k4m2n0q8r1s5t7u9v3w6x2y4', '', ' ', '\u0663', '\uff19', '1_0', '2147483648', '9007199254740993', '99999999999999999999'];
  let numbers = 0, documents = 0;
  for (const v of strings) {
    let out: ReturnType<typeof readLinks>;
    try { out = readLinks(strapi, GALLERY, { related: v }); } catch (e: any) { assert.equal(e.name, 'ForbiddenError', JSON.stringify(v)); continue; }
    const named = out.entries[0];
    if (named.id !== undefined) { assert.equal(isNumeric(v), true, `${JSON.stringify(v)} is a number to the check and a document's number to the document service`); assert.equal(Number(v), named.id); numbers++; }
    else { assert.equal(isNumeric(v), false, `${JSON.stringify(v)} is a document's number to the check and a number to the document service`); documents++; }
  }
  assert.ok(numbers >= 5 && documents >= 2, `both are tried: ${numbers} numbers, ${documents} document numbers`);
  // and a number that is not a whole number above zero is refused by the check, whatever the document service makes of it
  for (const n of [0, -1, 1.5, NaN, Infinity, 2 ** 53, 2 ** 60]) assert.throws(() => readLinks(strapi, GALLERY, { related: n }), { name: 'ForbiddenError' }, String(n));
});

// The keys of each `__pivot` the document service builds for the row that joins a component, or a dynamic zone's item, to its entry.
const joinRowKeys = (source: string): string[] =>
  [...source.matchAll(/__pivot: \{([^}]*)\}/g)].map((m) => m[1].split(',').map((s) => s.split(':')[0].trim()).filter(Boolean).sort().join(','));
// Whether the source takes a `__pivot` from the value it is given (`value.__pivot`, `value['__pivot']`).
const readsPivot = (source: string): boolean => /[.[]\s*['"]?__pivot/.test(source);

test("a component's own row and a dynamic zone's item make no link of their own: the document service builds the row that joins them, and a row is written from the attributes of its type", () => {
  const components = text('@strapi/core', 'dist/services/document-service/components.js');
  const keys = joinRowKeys(components);
  assert.ok(keys.length >= 6, 'the document service builds the rows that join a component to its entry in fewer places than it did: read src/utils/link-values.ts and this test again');
  for (const k of keys) assert.ok(k === 'component_type,field' || k === 'field', `the document service joins a component with a row that names ${k}: read src/utils/link-values.ts and this test again`);
  assert.ok(!readsPivot(components), "the document service takes a pivot from the data of a component: a pivot on a component's own row is then a link");
  assert.ok(components.includes("assignComponentData(schema, componentData, _.omit(data, 'id'))"), 'a component is no longer written from its own data without its number');
  const layer = text('@strapi/database', 'dist/entity-manager/index.js');
  assert.ok(layer.includes('for (const attributeName of Object.keys(attributes)){'), 'the database layer writes a row from more than the attributes of its type');
  // the two checks above can fail
  assert.deepEqual(joinRowKeys('x = { __pivot: { field: a, entity_id: 5 } }'), ['entity_id,field']);
  assert.equal(readsPivot('const p = value.__pivot;'), true);
  assert.equal(readsPivot("const p = value['__pivot'];"), true);
  assert.equal(readsPivot('x = { __pivot: { field: a } }'), false);
});

test('the database layer reads a relation kept in a column from the name of the column when the data does not name the relation, and this engine keeps no relation but who made an entry in a column of its own', () => {
  const layer = text('@strapi/database', 'dist/entity-manager/index.js');
  assert.ok(layer.includes('let attrValue = data[attributeName] !== undefined ? data[attributeName] : data[joinColumnName];'), 'the database layer no longer reads a relation from the name of its column: read src/utils/link-values.ts and this test again');
  // Strapi gives every type who made it and who changed it last, in columns of their own (`created_by_id`, `updated_by_id`)
  const types = text('@strapi/core', 'dist/domain/content-type/index.js');
  assert.equal(types.split('useJoinTable: false').length - 1, 2, 'Strapi keeps a relation in a column of its own in more places than who made an entry and who changed it last');
  assert.ok(text('@strapi/utils', 'dist/content-types.js').includes("const CREATED_BY_ATTRIBUTE = 'createdBy';"), 'the name of the attribute that holds who made an entry is not the one it was');
  assert.ok(text('@strapi/utils', 'dist/content-types.js').includes("const UPDATED_BY_ATTRIBUTE = 'updatedBy';"), 'the name of the attribute that holds who changed an entry last is not the one it was');
  // no schema of this engine asks for another one
  const schemas: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.name.endsWith('.json') && (f.includes(`${path.sep}content-types${path.sep}`) || f.includes(`${path.sep}components${path.sep}`))) schemas.push(f);
    }
  };
  walk(path.join(__dirname, '..', 'src'));
  assert.ok(schemas.length > 20, 'the schemas of the engine were not found');
  for (const f of schemas) assert.ok(!/"useJoinTable"\s*:\s*false/.test(fs.readFileSync(f, 'utf8')), `${path.basename(path.dirname(f))} keeps a relation in a column of its own: name the column in CREATOR_COLUMNS of src/utils/link-values.ts`);
});

test('the database layer reads these values as the files they name, and the check does not read them as nothing', () => {
  const owner = OWNER;
  assert.deepEqual(rowsOf(9, owner).map((r) => databaseNumber(r.file_id)), [9]);
  for (const written of ['9', '+9', '9.0', '9e0', '0000000000000009', ' 9']) assert.deepEqual(rowsOf(written, owner).map((r) => databaseNumber(r.file_id)), [9], `${written} is file 9`);
  assert.deepEqual(rowsOf({ id: 1, __pivot: { file_id: 9 } }, owner).map((r) => databaseNumber(r.file_id)), [9], 'a pivot sets the file');
  assert.deepEqual(rowsOf({ id: 1, __pivot: { related_id: 5 } }, owner).map((r) => r.related_id), [5], 'a pivot sets the entry');
  assert.deepEqual(rowsOf({ set: [1], connect: [2] }, owner).map((r) => r.file_id), [1], '{ set } is read, and { connect } beside it is not');
  assert.deepEqual(rowsOf({ connect: [2], disconnect: [3] }, owner).map((r) => r.file_id), [2], '{ disconnect } makes no row');
  // and the check refuses each of them, so that the files named are the files linked
  for (const written of ['+9', '9.0', '9e0', '0000000000000009', ' 9', { id: 1, __pivot: { file_id: 9 } }, { id: 1, __pivot: { related_id: 5 } }])
    assert.throws(() => readLinks(strapi, GALLERY, { coverImage: written }), { name: 'ForbiddenError' }, JSON.stringify(written));
});

// ---- what is written is what is linked ---------------------------------------------------------------------------------------------------

/** the files a write links, read from the data the check passed on: the rows the database layer makes for each media field */
function linkedFiles(data: any, owner = OWNER): { files: number[]; rows: Row[] } {
  const rows: Row[] = [];
  const visit = (schema: any, row: any) => {
    for (const [name, attr] of Object.entries<any>(schema.attributes)) {
      if (row?.[name] === undefined) continue;
      if (attr.type === 'media') rows.push(...rowsOf(row[name], owner));
      else if (attr.type === 'component') for (const item of Array.isArray(row[name]) ? row[name] : [row[name]]) if (item && typeof item === 'object') visit(COMPONENTS[attr.component], item);
    }
  };
  visit(MODELS[GALLERY], data);
  return { files: rows.map((r) => databaseNumber(r.file_id)), rows };
}

test('whatever a client sends, the files the database layer links from the data that is passed on are the files the check named', () => {
  let accepted = 0, refused = 0, linkedSome = 0;
  for (let seed = 1; seed <= 6000; seed++) {
    const g = generator(seed);
    const data: any = { title: 't' };
    data[g.pick(['coverImage', 'images'])] = g.value(0);
    if (g.next() < 0.3) data.seo = { ogImage: g.value(0) };
    if (g.next() < 0.3) data.items = [{ photo: g.value(0) }];
    let out: ReturnType<typeof readLinks>;
    try { out = readLinks(strapi, GALLERY, data); } catch (e: any) { assert.equal(e.name, 'ForbiddenError', `seed ${seed}: ${e.message}`); refused++; continue; }
    accepted++;
    const { files, rows } = linkedFiles(out.data);
    for (const f of files) assert.ok(out.files.includes(f), `seed ${seed}: file ${f} is linked and was not named (${JSON.stringify(data)} -> ${JSON.stringify(out.data)})`);
    for (const row of rows) {
      assert.equal(databaseNumber(row.related_id), OWNER.id, `seed ${seed}: a link is made on another entry: ${JSON.stringify(data)}`);
      assert.equal(row.related_type, OWNER.type, `seed ${seed}: a link is made on another type: ${JSON.stringify(data)}`);
    }
    if (files.length) linkedSome++;
  }
  assert.ok(accepted > 300 && refused > 300 && linkedSome > 150, `all kinds are tried: ${accepted} written, ${refused} refused, ${linkedSome} that link a file`);
});

test('whatever a clone is sent, the files it links are the files the check named, or the files the entry it copies has', () => {
  const source = {
    title: 'a',
    coverImage: { id: 1, name: 'one.png', url: '/uploads/one.png', width: 1 },
    images: [{ id: 1, name: 'one.png', url: '/uploads/one.png' }, { id: 2, name: 'two.png', url: '/uploads/two.png' }],
    seo: { id: 40, ogImage: { id: 1, name: 'one.png' } },
    items: [{ id: 50, photo: { id: 2, name: 'two.png' } }, { id: 51, photo: null }],
  };
  const has = new Set([1, 2]);
  let accepted = 0, merged = 0;
  for (let seed = 1; seed <= 6000; seed++) {
    const g = generator(seed * 7 + 3);
    const data: any = {};
    data[g.pick(['coverImage', 'images'])] = g.value(0);
    if (g.next() < 0.4) data.seo = { ogImage: g.value(0) };
    if (g.next() < 0.4) data.items = g.next() < 0.5 ? [{ photo: g.value(0) }, { photo: g.value(0) }] : { photo: g.value(0) };
    let out: ReturnType<typeof readLinks>;
    try { out = readLinks(strapi, GALLERY, data); } catch (e: any) { assert.equal(e.name, 'ForbiddenError'); continue; }
    accepted++;
    const result = fp.merge(source, out.data);
    const { files } = linkedFiles(result);
    for (const f of files) assert.ok(out.files.includes(f) || has.has(f), `seed ${seed}: file ${f} is linked by a clone and was neither named nor the entry's own (${JSON.stringify(data)})`);
    merged += files.length;
  }
  assert.ok(accepted > 300 && merged > 600, `both are tried: ${accepted} clones, ${merged} links`);
});

test("a clone merges a record into the list it copies: a key that is a position of the list, or the list's length, is not read", () => {
  const source = { items: [{ id: 50, photo: { id: 2 } }, { id: 51, photo: null }] };
  for (const key of ['0', '1', '2', '99', '01', 'length', '-1', '1.5']) {
    assert.throws(() => readLinks(strapi, GALLERY, { items: { [key]: { photo: 9 } } }), { name: 'ForbiddenError' }, `position ${key}`);
    assert.throws(() => readLinks(strapi, GALLERY, { items: { photo: null, [key]: { photo: 9 } } }), { name: 'ForbiddenError' }, `position ${key} beside a blanked field`);
  }
  // what is read is merged into the copy as the list's own property, which no row is made of: the rows the copy has are the source's
  const out = readLinks(strapi, GALLERY, { items: { photo: null } });
  const merged = fp.merge(source, out.data);
  assert.deepEqual(linkedFiles(merged).files, [2], 'the files the copy links are the source\'s');
  // and the same merge made with a position would have linked a file in the row it names (the control: no refusal, this is what the merge does)
  const direct = fp.merge(source, { items: { 1: { photo: 9 } } });
  assert.deepEqual(linkedFiles(direct).files.sort(), [2, 9], 'a record keyed by position reaches a row of the copy');
});

// ---- an entry: what the document service is asked about ----------------------------------------------------------------------------------

test('every record the document service reads from a relation is one the check named', async () => {
  const { mapRelation } = require(path.join(packageDir('@strapi/core'), 'dist/services/document-service/transform/relations/utils/map-relation.js'));
  let accepted = 0, asked = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const g = generator(seed * 13 + 1);
    const data: any = { related: g.value(0) };
    let out: ReturnType<typeof readLinks>;
    try { out = readLinks(strapi, GALLERY, data); } catch (e: any) { assert.equal(e.name, 'ForbiddenError'); continue; }
    accepted++;
    const named = new Set(out.entries.map((e) => (e.id !== undefined ? `#${e.id}` : `@${e.documentId}`)));
    const records: any[] = [];
    // what is let go of ({ disconnect }) is read by the document service too, and makes no link
    const given = out.data.related;
    const connecting = given && typeof given === 'object' && !Array.isArray(given) && given.id === undefined && given.documentId === undefined ? fp.omit(['disconnect'], given) : given;
    await mapRelation((record: any) => { records.push(record); return record; }, connecting);
    for (const record of records) {
      if (record === null || record === undefined) continue;
      // a record that has neither a number nor a document's number names nothing (`{}`, `{ set: null }`), and the database layer links nothing for it
      if (typeof record === 'object' && record.id === undefined && record.documentId === undefined) {
        for (const [k, v] of Object.entries<any>(record)) assert.ok(['set', 'connect', 'disconnect', 'options'].includes(k) && (k === 'options' || v === null || (Array.isArray(v) && v.length === 0)), `seed ${seed}: ${JSON.stringify(record)} names something`);
        continue;
      }
      // the document service translates a record that has a document's number; any other record goes on to the database layer as it is
      const key = record.documentId ? `@${record.documentId}` : record.id !== undefined ? `#${record.id}` : null;
      assert.ok(key !== null && named.has(key), `seed ${seed}: the document service reads ${JSON.stringify(record)} from ${JSON.stringify(out.data.related)} and the check did not name it`);
      assert.equal(record.__pivot, undefined, `seed ${seed}: a pivot is passed on`);
      asked++;
      for (const k of ['before', 'after']) {
        const p = record.position?.[k];
        if (p !== undefined) assert.ok(named.has(typeof p === 'number' ? `#${p}` : `@${p}`), `seed ${seed}: a position names ${JSON.stringify(p)} and the check did not name it`);
      }
    }
  }
  assert.ok(accepted > 300 && asked > 300, `both are tried: ${accepted} relations, ${asked} records`);
});
