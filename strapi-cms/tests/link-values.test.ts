// How a write names the files and entries it links (src/utils/link-values.ts).
//
// A media field or a relation is given a value in one of many shapes, and Strapi reads those shapes in more than one place, each in its
// own way. The module reads each value once, in the one form it understands, and what it puts back in the data is that form: so that what
// the rules in utils/media-links.ts and utils/relation-links.ts are asked about is what is written. Any other form is refused as a whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readLinks, plainId, MOST_NAMED, NOT_LINKABLE, NOT_LINKABLE_ENTRY, NOT_ACCEPTED, NOT_WRITABLE } from '../src/utils/link-values';

const MODELS: Record<string, any> = {
  'api::gallery.gallery': {
    attributes: {
      title: { type: 'string' },
      coverImage: { type: 'media' },
      images: { type: 'media', multiple: true },
      related: { type: 'relation', relation: 'manyToMany', target: 'api::article.article' },
      parent: { type: 'relation', relation: 'manyToOne', target: 'api::article.article', inversedBy: 'children' },
      children: { type: 'relation', relation: 'oneToMany', target: 'api::article.article', mappedBy: 'parent' },
      any: { type: 'relation', relation: 'morphToMany' },
      loose: { type: 'relation', relation: 'oneToMany' },
      seo: { type: 'component', component: 'shared.seo' },
      items: { type: 'component', component: 'block.item', repeatable: true },
      blocks: { type: 'dynamiczone', components: ['block.hero', 'block.text'] },
    },
  },
  'api::loop.loop': { attributes: { again: { type: 'component', component: 'loop.again' } } },
};
const COMPONENTS: Record<string, any> = {
  'shared.seo': { attributes: { ogImage: { type: 'media' }, see: { type: 'relation', relation: 'oneToOne', target: 'api::article.article' } } },
  'block.item': { attributes: { name: { type: 'string' }, photo: { type: 'media' }, more: { type: 'component', component: 'shared.seo' } } },
  'block.hero': { attributes: { image: { type: 'media' }, picks: { type: 'relation', relation: 'manyToMany', target: 'api::article.article' } } },
  'block.text': { attributes: { body: { type: 'string' } } },
  'loop.again': { attributes: { photo: { type: 'media' }, again: { type: 'component', component: 'loop.again' } } },
};
const strapi: any = { getModel: (uid: string) => MODELS[uid], components: COMPONENTS };
const GALLERY = 'api::gallery.gallery';
const ARTICLE = 'api::article.article';

const read = (data: unknown, uid = GALLERY) => readLinks(strapi, uid, data);
const refused = (data: unknown, message: string, what: string, uid = GALLERY) =>
  assert.throws(() => read(data, uid), (e: any) => e.name === 'ForbiddenError' && e.message === message, `${what}: ${JSON.stringify(data)}`);
const refusedFile = (value: unknown, what = '') => refused({ coverImage: value }, NOT_LINKABLE, what || 'a file');
const refusedEntry = (value: unknown, what = '') => refused({ related: value }, NOT_LINKABLE_ENTRY, what || 'an entry');
const file = (value: unknown) => read({ coverImage: value });
const entry = (value: unknown) => read({ related: value });

// ---- a number is written one way ----------------------------------------------------------------------------------------------------------

test('a number is a number only when it is written the one way a whole number above zero is written', () => {
  for (const ok of [1, 5, 123456789, Number.MAX_SAFE_INTEGER, '1', '5', '123456789', String(Number.MAX_SAFE_INTEGER)]) assert.equal(plainId(ok), Number(ok), String(ok));
  const no: unknown[] = [
    0, -1, 1.5, NaN, Infinity, 2 ** 53, 2 ** 60,
    '0', '-1', '+5', '05', '0005', '0000000000000005', '5.0', '5e0', '5E0', '1e3', ' 5', '5 ', '5\n', '0x10', '0b1', '５', '', ' ', 'five', '5abc', '9007199254740993',
    true, false, null, undefined, {}, [], [5], { id: 5 },
  ];
  for (const v of no) assert.equal(plainId(v), undefined, JSON.stringify(v) ?? String(v));
});

// ---- a file ---------------------------------------------------------------------------------------------------------------------------------

test('a file is named by its number, however the field is given it, and what is written is that number', () => {
  const same = (given: unknown, written: unknown, files: number[]) => {
    const r = file(given);
    assert.deepEqual(r.data.coverImage, written, JSON.stringify(given));
    assert.deepEqual(r.files, files, JSON.stringify(given));
    assert.deepEqual(r.entries, []);
  };
  same(5, 5, [5]);
  same('5', 5, [5]);
  same({ id: 5 }, 5, [5]);
  same({ id: '5', documentId: 'x', name: 'globex.png', url: '/uploads/x.png', formats: { thumbnail: {} }, tenant: { id: 1 } }, 5, [5]);
  same([1, '2', { id: 3 }], [1, 2, 3], [1, 2, 3]);
  same({ set: [1, { id: 2 }] }, { set: [1, 2] }, [1, 2]);
  same({ set: 4 }, { set: [4] }, [4]);
  same({ connect: [{ id: 5, position: { end: true } }, 6] }, { connect: [{ id: 5, position: { end: true } }, 6] }, [5, 6]);
  same({ connect: { id: 7 } }, { connect: [7] }, [7]);
  same({ set: [1], connect: [2], disconnect: [3] }, { set: [1], connect: [2], disconnect: [3] }, [1, 2]);
  same({ disconnect: [3] }, { disconnect: [3] }, []);
  same({ connect: [1], options: { strict: true, other: 1 } }, { connect: [1], options: { strict: true } }, [1]);
  same([5, 5, '5', { id: 5 }], [5, 5, 5, 5], [5]);
  for (const nothing of [null, [], {}, { set: [] }, { connect: [] }, { disconnect: [] }]) same(nothing, nothing, []);
  same({ set: null }, { set: null }, []);
  same(undefined, undefined, []);
});

test('a file is a number: any other string, and any number that is not one, is refused, and so is a file named by anything else', () => {
  for (const v of ['+5', '05', '0000000000000005', '5.0', '5e0', ' 5', '5 ', '0x10', '1e3', '5abc', '0', '-1', '', 'f-globex', 'a document number', 0, -1, 1.5, NaN, Infinity, 2 ** 53, true, false]) {
    refusedFile(v, `${JSON.stringify(v)} given as it is`);
    refusedFile([1, v], `${JSON.stringify(v)} in a list`);
    refusedFile({ id: v }, `${JSON.stringify(v)} as the number of a record`);
    refusedFile({ set: [v] }, `${JSON.stringify(v)} in set`);
    refusedFile({ connect: [{ id: v }] }, `${JSON.stringify(v)} in connect`);
    refusedFile({ disconnect: [v] }, `${JSON.stringify(v)} in disconnect`);
    refusedFile({ connect: [{ id: 1, position: { before: v } }] }, `${JSON.stringify(v)} in a position`);
  }
  refusedFile({ documentId: 'f-globex' }, 'a record with a document number only');
  refusedFile({ connect: [{ documentId: 'f-globex' }] }, 'connect, by a document number');
  refusedFile({ name: 'x.png' }, 'a record with no number');
  refusedFile([{}], 'a record with nothing');
  refusedFile({ id: null }, 'a record whose number is null');
  refusedFile({ id: {} }, 'a record whose number is a record');
  refusedFile({ id: [5] }, 'a record whose number is a list');
});

test('a file is linked in the forms listed and in no other: nothing is read from a record keyed by position, a pivot, a type or a list in a list', () => {
  for (const v of [
    { 0: { id: 1 } }, { 0: 1 }, { 1: 5 }, { '0': { id: 5 } }, { foo: 1 }, { __pivot: { related_id: 5 } }, { id: 1, __pivot: { related_id: 5 } }, { id: 1, __type: 'x' },
    { set: [{ id: 1, __pivot: { file_id: 5 } }] }, { connect: [{ id: 1, __pivot: {} }] }, { connect: [{ id: 1, position: { __pivot: {} } }] }, { connect: [{ id: 1, position: { __type: 'x' } }] },
    [[1]], [[1], 2], { set: [[1]] }, { connect: [{ connect: [1] }] }, [{ set: [1] }], [{ connect: [1] }],
    { connect: [{ id: 1, position: 5 }] }, { connect: [{ id: 1, position: [] }] }, { connect: [{ id: 1, position: 'end' }] },
    { disconnect: [{ id: 1, __pivot: {} }] },
  ]) refusedFile(v);
});

test('a file in a list keeps the order it was given in, and a file given twice is named once', () => {
  const r = read({ images: [3, 1, 2, 1, 3] });
  assert.deepEqual(r.data.images, [3, 1, 2, 1, 3]);
  assert.deepEqual(r.files, [3, 1, 2]);
});

// ---- an entry -------------------------------------------------------------------------------------------------------------------------------

test('an entry is named by its number or by its document, however the relation is given it, and what is written is one of those', () => {
  const ref = (uid: string, id?: number, documentId?: string) => (id !== undefined ? { uid, id } : { uid, documentId });
  const same = (given: unknown, written: unknown, entries: unknown[]) => {
    const r = entry(given);
    assert.deepEqual(r.data.related, written, JSON.stringify(given));
    assert.deepEqual(r.entries, entries, JSON.stringify(given));
    assert.deepEqual(r.files, []);
  };
  same(5, 5, [ref(ARTICLE, 5)]);
  same('5', 5, [ref(ARTICLE, 5)]);
  same({ id: 5 }, 5, [ref(ARTICLE, 5)]);
  same('a1', { documentId: 'a1' }, [ref(ARTICLE, undefined, 'a1')]);
  same({ documentId: 'a1' }, { documentId: 'a1' }, [ref(ARTICLE, undefined, 'a1')]);
  same({ documentId: 'a1', locale: 'th', status: 'published', isTemporary: true, apiData: {} }, { documentId: 'a1', locale: 'th', status: 'published' }, [ref(ARTICLE, undefined, 'a1')]);
  same({ id: 5, documentId: 'a1', locale: 'en', name: 'x' }, { documentId: 'a1', locale: 'en' }, [ref(ARTICLE, undefined, 'a1')]);
  same({ id: 5, documentId: '' }, 5, [ref(ARTICLE, 5)]);
  same({ id: 5, documentId: null }, 5, [ref(ARTICLE, 5)]);
  same([1, 'a2', { id: 3 }, { documentId: 'a3' }], [1, { documentId: 'a2' }, 3, { documentId: 'a3' }], [ref(ARTICLE, 1), ref(ARTICLE, undefined, 'a2'), ref(ARTICLE, 3), ref(ARTICLE, undefined, 'a3')]);
  same({ set: [1, { id: 2 }] }, { set: [1, 2] }, [ref(ARTICLE, 1), ref(ARTICLE, 2)]);
  same({ connect: [{ documentId: 'a', locale: 'th' }, 'b'] }, { connect: [{ documentId: 'a', locale: 'th' }, { documentId: 'b' }] }, [ref(ARTICLE, undefined, 'a'), ref(ARTICLE, undefined, 'b')]);
  same({ connect: [{ id: 5, position: { end: true } }, { id: 6, position: { start: true } }] }, { connect: [{ id: 5, position: { end: true } }, { id: 6, position: { start: true } }] }, [ref(ARTICLE, 5), ref(ARTICLE, 6)]);
  same({ set: [1], connect: [2], disconnect: [3] }, { set: [1], connect: [2], disconnect: [3] }, [ref(ARTICLE, 1), ref(ARTICLE, 2)]);
  same({ disconnect: [{ id: 3, documentId: 'x' }, 'y'] }, { disconnect: [{ documentId: 'x' }, { documentId: 'y' }] }, []);
  for (const nothing of [null, [], {}, { set: [] }, { connect: [] }, { disconnect: [] }]) same(nothing, nothing, []);
});

test('an entry is a number or a document: a string that starts with a digit and is not a number written plainly is refused, whatever follows the digit', () => {
  for (const v of ['+5', '05', '0000000000000005', '5.0', '5e0', ' 5', '5 ', '0x10', '1e3', '5abc', '7x', '0', 0, -1, 1.5, NaN, Infinity, 2 ** 53, true, false]) {
    refusedEntry(v, `${JSON.stringify(v)} given as it is`);
    refusedEntry([1, v], `${JSON.stringify(v)} in a list`);
    refusedEntry({ id: v }, `${JSON.stringify(v)} as the number of a record`);
    refusedEntry({ set: [v] }, `${JSON.stringify(v)} in set`);
    refusedEntry({ connect: [{ id: v }] }, `${JSON.stringify(v)} in connect`);
    refusedEntry({ disconnect: [v] }, `${JSON.stringify(v)} in disconnect`);
    refusedEntry({ connect: [{ id: 1, position: { before: v } }] }, `${JSON.stringify(v)} in a position`);
    refusedEntry({ connect: [{ documentId: 'a', position: { after: v } }] }, `${JSON.stringify(v)} in a position of a document`);
  }
  for (const v of [{ documentId: 5 }, { documentId: ['a'] }, { documentId: {} }, { documentId: true }, { documentId: 'a'.repeat(256) }, { documentId: 'a', locale: 5 }, { documentId: 'a', status: {} }, { documentId: 'a', locale: 'x'.repeat(256) }]) {
    refusedEntry(v);
    refusedEntry({ connect: [v] });
  }
  refusedEntry('a'.repeat(256), 'a document number that is too long to be one');
  refusedEntry('', 'an empty string');
  refusedEntry({ name: 'x' }, 'a record that names nothing');
  refusedEntry({ id: 1, documentId: 'a', locale: 'th', status: ['x'] }, 'a status that is no text');
});

test('an entry is linked in the forms listed and in no other: nothing is read from a record keyed by position, a pivot, a type or a list in a list', () => {
  for (const v of [
    { 0: { id: 1 } }, { 0: 1 }, { 1: 5 }, { foo: 1 }, { __pivot: { inv_article_id: 5 } }, { id: 1, __pivot: { article_id: 5 } }, { documentId: 'a', __pivot: {} }, { id: 1, __type: 'x' },
    { set: [{ id: 1, __pivot: { inv_article_id: 5 } }] }, { connect: [{ id: 1, __pivot: {} }] }, { connect: [{ documentId: 'a', __pivot: {} }] },
    { connect: [{ id: 1, position: { __pivot: {} } }] }, { connect: [{ id: 1, position: { __type: 'x' } }] },
    [[1]], [[1], 2], { set: [[1]] }, { connect: [{ connect: [1] }] }, [{ set: [1] }], [{ connect: [1] }],
    { connect: [{ id: 1, position: 5 }] }, { connect: [{ id: 1, position: [] }] }, { connect: [{ id: 1, position: 'end' }] },
    { connect: [{ id: 1, position: { before: { documentId: 'a' } } }] }, { connect: [{ id: 1, position: { before: [1] } }] },
    { disconnect: [{ id: 1, __pivot: {} }] },
  ]) refusedEntry(v);
});

test('a position that names an entry names it: before and after are entries of the relation too', () => {
  const r = entry({ connect: [{ id: 5, position: { before: 6 } }, { documentId: 'a', position: { after: 'b', locale: 'th', status: 'draft' } }] });
  assert.deepEqual(r.entries, [{ uid: ARTICLE, id: 5 }, { uid: ARTICLE, id: 6 }, { uid: ARTICLE, documentId: 'a' }, { uid: ARTICLE, documentId: 'b' }]);
  assert.deepEqual(r.data.related, { connect: [{ id: 5, position: { before: 6 } }, { documentId: 'a', position: { after: 'b', locale: 'th', status: 'draft' } }] });
  const flags = entry({ connect: [{ id: 5, position: { start: true, end: true, before: null } }] });
  assert.deepEqual(flags.data.related, { connect: [{ id: 5, position: { start: true, end: true } }] }, 'start and end are flags');
  assert.deepEqual(flags.entries, [{ uid: ARTICLE, id: 5 }]);
  // a position of what is let go names nothing to link
  assert.deepEqual(entry({ disconnect: [{ id: 5, position: { before: 6 } }] }).entries, []);
});

test('a relation that can name any type, or no type, names nothing: what it is given is refused, and what lets go of links is not', () => {
  refused({ any: [{ id: 1 }] }, NOT_LINKABLE_ENTRY, 'a relation to any type');
  refused({ any: { connect: [{ id: 1, __type: 'api::page.page' }] } }, NOT_LINKABLE_ENTRY, 'with a type');
  refused({ any: 5 }, NOT_LINKABLE_ENTRY, 'a number');
  refused({ loose: [1] }, NOT_LINKABLE_ENTRY, 'a relation that has no target');
  assert.deepEqual(read({ any: [] }).data.any, [], 'a list that is empty');
  assert.deepEqual(read({ any: null }).data.any, null);
  assert.deepEqual(read({ any: { connect: [] } }).data.any, { connect: [] });
  assert.deepEqual(read({ loose: { set: [] } }).data.loose, { set: [] });
});

// ---- components and dynamic zones ---------------------------------------------------------------------------------------------------------

test('the links of a component, of a list of components and of a dynamic zone are read like the ones of the type itself', () => {
  const r = read({
    title: 'x',
    seo: { ogImage: '11', see: { documentId: 'a9' }, extra: 'kept' },
    items: [{ name: 'a', photo: { id: 12, name: 'x.png' }, more: { ogImage: 13, see: 14 } }, { name: 'b', photo: null }, { name: 'c' }],
    blocks: [{ __component: 'block.hero', image: 15, picks: { connect: [{ id: 16 }] } }, { __component: 'block.text', body: 'b' }],
    parent: 'a1',
  });
  assert.deepEqual(r.files.sort((a, b) => a - b), [11, 12, 13, 15]);
  assert.deepEqual(r.entries.map((e) => e.id ?? e.documentId).sort(), [14, 16, 'a1', 'a9'].sort());
  assert.deepEqual(r.data.seo, { ogImage: 11, see: { documentId: 'a9' }, extra: 'kept' });
  assert.deepEqual(r.data.items, [{ name: 'a', photo: 12, more: { ogImage: 13, see: 14 } }, { name: 'b', photo: null }, { name: 'c' }]);
  assert.deepEqual(r.data.blocks, [{ __component: 'block.hero', image: 15, picks: { connect: [16] } }, { __component: 'block.text', body: 'b' }]);
  assert.equal(r.data.title, 'x');
  assert.equal(r.data.parent && (r.data.parent as any).documentId, 'a1');
});

test('a component, a list of components or a dynamic zone is given as what it is, and a zone item says which component it is', () => {
  refused({ items: { 0: { name: 'a', photo: 1 } } }, NOT_ACCEPTED, 'a list of components given as a record keyed by position');
  refused({ items: { name: 'a', 0: { photo: 1 } } }, NOT_ACCEPTED, 'a record keyed by position beside an attribute of the component');
  refused({ items: { id: 3, photo: null } }, NOT_ACCEPTED, 'a record with a key that is no attribute of the component');
  refused({ items: { photo: null, extra: 1 } }, NOT_ACCEPTED, 'a record with an unknown key');
  refused({ items: 'x' }, NOT_ACCEPTED, 'a list of components given as text');
  refused({ items: 5 }, NOT_ACCEPTED, 'a list of components given as a number');
  refused({ items: [null] }, NOT_ACCEPTED, 'a null among components');
  refused({ items: [1] }, NOT_ACCEPTED, 'a number among components');
  refused({ items: ['x'] }, NOT_ACCEPTED, 'a string among components');
  refused({ items: [[{ photo: 1 }]] }, NOT_ACCEPTED, 'a list in a list');
  refused({ seo: [{ ogImage: 1 }] }, NOT_ACCEPTED, 'one component given as a list');
  refused({ seo: 5 }, NOT_ACCEPTED, 'one component given as a number');
  refused({ seo: 'x' }, NOT_ACCEPTED, 'one component given as text');
  refused({ blocks: { 0: { __component: 'block.hero', image: 1 } } }, NOT_ACCEPTED, 'a zone given as a record keyed by position');
  refused({ blocks: [{ image: 1 }] }, NOT_ACCEPTED, 'a zone item that does not say which component it is');
  refused({ blocks: [{ __component: 'block.unknown', image: 1 }] }, NOT_ACCEPTED, 'a zone item of a component the engine has no model of');
  refused({ blocks: [{ __component: 'shared.seo', ogImage: 1 }] }, NOT_ACCEPTED, 'a zone item of a component the zone does not list');
  refused({ blocks: [{ __component: ['block.hero'], image: 1 }] }, NOT_ACCEPTED, 'a zone item whose component is no text');
  refused({ blocks: [null] }, NOT_ACCEPTED, 'a null among the items of a zone');
  refused({ blocks: 'x' }, NOT_ACCEPTED, 'a zone given as text');
  assert.deepEqual(read({ seo: null, items: null, blocks: null }).data, { seo: null, items: null, blocks: null }, 'null takes a component away');
  assert.deepEqual(read({ items: [], blocks: [] }).data, { items: [], blocks: [] });
  // the answer for what a link in a component is given in is the one of its kind
  refused({ seo: { ogImage: '+1' } }, NOT_LINKABLE, 'a file in a component');
  refused({ seo: { see: '+1' } }, NOT_LINKABLE_ENTRY, 'an entry in a component');
  refused({ items: [{ more: { ogImage: { 0: 1 } } }] }, NOT_LINKABLE, 'a file in a component in a component');
  refused({ blocks: [{ __component: 'block.hero', picks: [{ id: 1, __pivot: {} }] }] }, NOT_LINKABLE_ENTRY, 'an entry in a zone item');
});

test("the record the content-manager's clone sends where it blanks a field inside a list of components is read as one row of the component, and no other record is", () => {
  const blanked = read({ items: { photo: null } });
  assert.deepEqual(blanked.data, { items: { photo: null } }, 'what the clone sends is kept as it is');
  assert.deepEqual(blanked.files, [], 'and names nothing');
  assert.deepEqual(read({ items: { more: { ogImage: null } } }).data, { items: { more: { ogImage: null } } }, 'down a component in it');
  assert.deepEqual(read({ items: {} }).data, { items: {} });
  // a file or an entry named in it is named, and read in the one form, as in a row of a list
  const named = read({ items: { photo: { id: 7, name: 'x.png', url: '/uploads/x.png' }, more: { ogImage: 8, see: { documentId: 'doc', locale: 'th' } } } });
  assert.deepEqual(named.data, { items: { photo: 7, more: { ogImage: 8, see: { documentId: 'doc', locale: 'th' } } } });
  assert.deepEqual(named.files, [7, 8]);
  assert.deepEqual(named.entries, [{ uid: ARTICLE, documentId: 'doc' }]);
  refused({ items: { photo: '+7' } }, NOT_LINKABLE, 'a number written another way in it');
  refused({ items: { photo: { id: 7, __pivot: { file_id: 9 } } } }, NOT_LINKABLE, 'a pivot in it');
  refused({ items: { more: { see: '+1' } } }, NOT_LINKABLE_ENTRY, 'an entry written another way, down a component in it');
  // a record keyed by position is how a row of the copied list is reached: it is not read, beside an attribute that is blanked either
  refused({ items: { 0: { photo: 1 }, photo: null } }, NOT_ACCEPTED, 'a position beside the attribute that is blanked');
});

test('a component that holds itself is read to a depth and no further', () => {
  let data: any = { photo: 1 };
  for (let i = 0; i < 5; i++) data = { photo: 1, again: data };
  assert.deepEqual(readLinks(strapi, 'api::loop.loop', { again: data }).files, [1]);
  for (let i = 0; i < 40; i++) data = { photo: 2, again: data };
  assert.throws(() => readLinks(strapi, 'api::loop.loop', { again: data }), (e: any) => e.message === NOT_ACCEPTED);
});

// ---- what is not a link, and what is not changed --------------------------------------------------------------------------------------------

test('a value that is no link is left as it is, and the data that was given is not changed', () => {
  const given = Object.freeze({
    title: '+5', unknown: { __pivot: { x: 1 }, 0: 1 }, __pivot: { related_id: 5 },
    coverImage: Object.freeze({ id: '7', name: 'x.png', formats: Object.freeze({ a: 1 }) }),
    images: Object.freeze([Object.freeze({ id: 8 }), '9']),
    seo: Object.freeze({ ogImage: Object.freeze({ id: 10 }), keep: Object.freeze([1, 2]) }),
  });
  const r = read(given);
  assert.deepEqual(r.data.coverImage, 7);
  assert.deepEqual(r.data.images, [8, 9]);
  assert.deepEqual(r.data.seo, { ogImage: 10, keep: [1, 2] });
  assert.equal(r.data.title, '+5');
  assert.deepEqual(r.data.unknown, { __pivot: { x: 1 }, 0: 1 }, 'a key that is no attribute of the type is no link, and is not read');
  assert.deepEqual(given.coverImage, { id: '7', name: 'x.png', formats: { a: 1 } }, 'the data that was given is as it was');
  assert.notEqual(r.data, given);
  const again = read(r.data);
  assert.deepEqual(again.data, r.data, 'what is written is read as it is');
  assert.deepEqual(again.files, r.files);
});

test('data that is no record, and a type the engine has no model of, are not read', () => {
  for (const data of [undefined, null, 5, 'x', [1], true]) assert.deepEqual(readLinks(strapi, GALLERY, data), { data, files: [], entries: [] });
  const unknown = { coverImage: 5, related: '+5' };
  assert.deepEqual(readLinks(strapi, 'api::nothing.nothing', unknown), { data: unknown, files: [], entries: [] });
  assert.deepEqual(read({}), { data: {}, files: [], entries: [] });
  assert.deepEqual(read({ title: 'x' }).data, { title: 'x' });
});

test('a write that has no value for a field, or undefined, names nothing of it', () => {
  const r = read({ coverImage: undefined, related: undefined, seo: undefined, items: undefined, blocks: undefined });
  assert.deepEqual([r.files, r.entries], [[], []]);
});

// ---- how many ---------------------------------------------------------------------------------------------------------------------------------

test('one write names at most a thousand files and a thousand entries, and a number given again is named once', () => {
  const many = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i);
  assert.equal(read({ images: many(MOST_NAMED) }).files.length, MOST_NAMED);
  refused({ images: many(MOST_NAMED + 1) }, NOT_LINKABLE, 'one more than a thousand files');
  refused({ images: many(600), coverImage: 5000, seo: { ogImage: 5001 }, items: many(400, 7000).map((id) => ({ photo: id })) }, NOT_LINKABLE, 'a thousand and one files across the fields and components of one write');
  assert.equal(read({ images: Array.from({ length: 5000 }, (_, i) => 1 + (i % 2)) }).files.length, 2, 'two numbers, a great many times');
  assert.equal(read({ related: many(MOST_NAMED) }).entries.length, MOST_NAMED);
  refused({ related: many(MOST_NAMED + 1) }, NOT_LINKABLE_ENTRY, 'one more than a thousand entries');
  refused({ related: many(1000), parent: 5000 }, NOT_LINKABLE_ENTRY, 'one more across two relations');
  assert.equal(read({ related: Array.from({ length: 5000 }, (_, i) => 'a' + (i % 3)) }).entries.length, 3);
  // what is let go of is not counted
  assert.equal(read({ related: { disconnect: many(MOST_NAMED * 2) }, images: { disconnect: many(MOST_NAMED * 2) } }).entries.length, 0);
  // files and entries are counted apart
  const both = read({ images: many(MOST_NAMED), related: many(MOST_NAMED) });
  assert.deepEqual([both.files.length, both.entries.length], [MOST_NAMED, MOST_NAMED]);
});

// ---- what is written is what is named ------------------------------------------------------------------------------------------------------

const namesNothing = (v: any): boolean =>
  v === null || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && v.id === undefined && v.documentId === undefined
    && ['set', 'connect', 'disconnect'].every((k) => v[k] === undefined || v[k] === null || (Array.isArray(v[k]) && v[k].length === 0)));

/** A reader of the one form, apart from the code under test: it reads only that form, and fails the test on anything else, so that what
 * it finds is what the data names to anything that reads the data as the form says. */
function readWritten(uid: string, data: any) {
  const files = new Set<number>();
  const entries = new Set<string>();
  const fail = (what: string, v: unknown): never => assert.fail(`not the form: ${what}: ${JSON.stringify(v)}`);
  const pos = (p: any, target: string, collect: boolean) => {
    for (const k of Object.keys(p)) if (!['start', 'end', 'before', 'after', 'locale', 'status'].includes(k)) fail('position key ' + k, p);
    if (collect) for (const k of ['before', 'after']) if (p[k] !== undefined) entries.add(typeof p[k] === 'number' ? `${target}#${p[k]}` : `${target}@${p[k]}`);
  };
  const one = (v: any, kind: 'file' | 'entry', target: string, collect: boolean) => {
    if (typeof v === 'number') { if (!Number.isSafeInteger(v) || v < 1) fail('number', v); if (collect) (kind === 'file' ? files.add(v) : entries.add(`${target}#${v}`)); return; }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return fail('element', v);
    const keys = Object.keys(v);
    if (typeof v.documentId === 'string' && kind === 'entry') {
      for (const k of keys) if (!['documentId', 'locale', 'status', 'position'].includes(k)) fail('record key ' + k, v);
      if (collect) entries.add(`${target}@${v.documentId}`);
    } else {
      for (const k of keys) if (!['id', 'position'].includes(k)) fail('record key ' + k, v);
      if (!Number.isSafeInteger(v.id) || v.id < 1) fail('record number', v);
      if (collect) (kind === 'file' ? files.add(v.id) : entries.add(`${target}#${v.id}`));
    }
    if (v.position !== undefined) pos(v.position, target, collect);
  };
  const value = (v: any, kind: 'file' | 'entry', target: string) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) return v.forEach((x) => one(x, kind, target, true));
    if (typeof v === 'object' && v.id === undefined && v.documentId === undefined) {
      for (const k of Object.keys(v)) if (!['set', 'connect', 'disconnect', 'options'].includes(k)) fail('container key ' + k, v);
      for (const k of ['set', 'connect', 'disconnect']) {
        if (v[k] === null || v[k] === undefined) continue;
        if (!Array.isArray(v[k])) fail('container list', v);
        v[k].forEach((x: any) => one(x, kind, target, k !== 'disconnect'));
      }
      return;
    }
    one(v, kind, target, true);
  };
  const row = (schema: any, r: any, depth: number) => {
    if (depth > 8) fail('depth', r);
    for (const [name, attr] of Object.entries<any>(schema.attributes)) {
      const v = r[name];
      if (v === undefined) continue;
      if (attr.type === 'media') value(v, 'file', '');
      else if (attr.type === 'relation') {
        if (attr.target && !String(attr.relation).startsWith('morph')) value(v, 'entry', attr.target);
        else if (!namesNothing(v)) fail('relation of no type', v);
      }
      else if (attr.type === 'component') {
        if (v === null) continue;
        if (attr.repeatable) {
          // a list, or the one record the content-manager's clone sends for a field inside a list, whose keys are the component's attributes
          if (Array.isArray(v)) v.forEach((x: any) => row(COMPONENTS[attr.component], x, depth + 1));
          else if (v && typeof v === 'object' && Object.keys(v).every((k) => k in COMPONENTS[attr.component].attributes)) row(COMPONENTS[attr.component], v, depth + 1);
          else fail('list of components', v);
        } else row(COMPONENTS[attr.component], v, depth + 1);
      }
      else if (attr.type === 'dynamiczone') { if (v === null) continue; if (!Array.isArray(v)) fail('zone', v); v.forEach((x: any) => { if (!attr.components.includes(x?.__component)) fail('zone item', x); row(COMPONENTS[x.__component], x, depth + 1); }); }
    }
  };
  row(MODELS[uid], data, 0);
  return { files: [...files], entries: [...entries] };
}

/** a small generator of values: the shapes a client may send, the odd ones and the hostile ones, from a seed so that a failure can be replayed */
function generator(seed: number) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const pick = <T>(list: T[]): T => list[Math.floor(next() * list.length)];
  const atoms: unknown[] = [1, 2, 3, 5, 99, '5', '07', '+5', '5.0', '5e0', '0000000000000005', ' 5', '5x', 'a1', 'g2', 'doc', '', 0, -3, 1.5, NaN, true, null, undefined, 2 ** 60];
  const keys = ['id', 'documentId', 'locale', 'status', 'position', 'set', 'connect', 'disconnect', 'options', '__pivot', '__type', '0', '1', 'before', 'after', 'start', 'end', 'name', 'strict'];
  const element = () => pick<unknown>([1, 2, '3', 'a1', { id: 4 }, { documentId: 'g2', locale: 'th' }, { id: 5, position: { end: true } }, { id: 6, documentId: 'g3', name: 'x' }]);
  const plausible = (): unknown => {
    const r = next();
    if (r < 0.25) return [element(), element()];
    if (r < 0.5) return { connect: [element()], disconnect: [element()] };
    if (r < 0.75) return { set: [element()] };
    return element();
  };
  const value = (depth: number): unknown => {
    const r = next();
    if (depth === 0 && r < 0.3) return plausible();
    if (depth > 3 || r < 0.35) return pick(atoms);
    if (r < 0.6) return Array.from({ length: Math.floor(next() * 4) }, () => value(depth + 1));
    const o: Record<string, unknown> = {};
    for (let i = Math.floor(next() * 4); i >= 0; i--) o[pick(keys)] = value(depth + 1);
    return o;
  };
  return { value, pick, next };
}

test('whatever a client sends, the data is refused or it is written in the one form, and what is written is exactly what is named', () => {
  let accepted = 0, rejected = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const g = generator(seed);
    const data: any = { title: 't' };
    const place = (target: any, field: string) => { target[field] = g.value(0); };
    place(data, g.pick(['coverImage', 'images']));
    place(data, g.pick(['related', 'parent', 'children']));
    if (g.next() < 0.25) data.seo = { ogImage: g.value(0), see: g.value(0) };
    if (g.next() < 0.25) data.items = [{ photo: g.value(0), more: { ogImage: g.value(0) } }];
    if (g.next() < 0.25) data.blocks = [{ __component: 'block.hero', image: g.value(0), picks: g.value(0) }];
    let out: ReturnType<typeof read>;
    try { out = read(data); } catch (e: any) { assert.equal(e.name, 'ForbiddenError', `seed ${seed}: ${e.message}`); rejected++; continue; }
    accepted++;
    const written = readWritten(GALLERY, out.data);
    assert.deepEqual([...written.files].sort(), [...out.files].sort(), `seed ${seed}: the files written are the files named: ${JSON.stringify(data)}`);
    const named = out.entries.map((e) => (e.id !== undefined ? `${e.uid}#${e.id}` : `${e.uid}@${e.documentId}`));
    assert.deepEqual([...written.entries].sort(), [...new Set(named)].sort(), `seed ${seed}: the entries written are the entries named: ${JSON.stringify(data)}`);
    const again = read(out.data);
    assert.deepEqual(again.data, out.data, `seed ${seed}: read again, it is as it is`);
    assert.deepEqual([again.files, again.entries], [out.files, out.entries], `seed ${seed}: and names the same`);
  }
  assert.ok(accepted > 150 && rejected > 150, `both kinds are tried: ${accepted} written, ${rejected} refused`);
});

// ---- the columns that hold who made an entry -------------------------------------------------------------------------------------------------

test('a key that is the name of a column that holds who made an entry is refused, whatever it holds and wherever it is, and no other key is', () => {
  for (const column of ['created_by_id', 'updated_by_id']) {
    for (const value of [5, '5', null, 0, { id: 5 }, [5], { connect: [{ id: 5 }] }]) {
      refused({ title: 'x', [column]: value }, NOT_WRITABLE, `${column} in the data`);
      refused({ items: [{ name: 'a', [column]: value }] }, NOT_WRITABLE, `${column} in a row of a repeatable component`);
      refused({ seo: { [column]: value } }, NOT_WRITABLE, `${column} in a component`);
      refused({ blocks: [{ __component: 'block.text', body: 'x', [column]: value }] }, NOT_WRITABLE, `${column} in a dynamic zone's item`);
    }
  }
  // the answer says nothing of what exists, and is not the answer for a file or an entry
  assert.notEqual(NOT_WRITABLE, NOT_LINKABLE);
  assert.notEqual(NOT_WRITABLE, NOT_LINKABLE_ENTRY);
  // a key that only looks like it is no column, and is passed on as it came
  const given = { title: 'x', created_by: 5, createdBy: 7, createdById: 9, 'created_by_id ': 1, CREATED_BY_ID: 2 };
  assert.deepEqual(read(given).data, given);
});
