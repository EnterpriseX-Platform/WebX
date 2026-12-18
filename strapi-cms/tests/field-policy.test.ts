// Field policies hold the people of the workspace they are for, and the platform's hold every workspace (src/utils/field-policy.ts). The
// hook in src/index.ts strips what they hide or lock from every write, as Studio does first; it used to read one list of every workspace's
// rows (and the first 500 of it) and hold everyone to all of them, which let one workspace's administrators set what applied to another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedPolicies, controlPoliciesUrl, forbiddenFor, forbiddenFields, policiesFor, readAll, readControlPolicies, type PolicySlot } from '../src/utils/field-policy';

const ARTICLE = 'api::article.article';
const ROWS = [
  { role: 'Editor', contentType: ARTICLE, hidden: ['seo'], readonly: [], tenantKey: 'acme' },
  { role: 'Editor', contentType: ARTICLE, hidden: [], readonly: ['title'], tenantKey: 'globex' },
  { role: 'Author', contentType: ARTICLE, hidden: [], readonly: ['slug'] },
  { role: 'Viewer', contentType: ARTICLE, hidden: ['internal'], readonly: [], tenantKey: '' },
  { role: 'Editor', contentType: ARTICLE, hidden: ['note'], readonly: [], tenantKey: null },
  { role: 'Editor', contentType: 'api::page.page', hidden: ['other-type'], readonly: [], tenantKey: 'acme' },
];
const sorted = (s: Set<string>) => [...s].sort();

test("a workspace is held to its own rows and the platform's, never another workspace's", () => {
  assert.deepEqual(policiesFor(ROWS, 'acme').map((p) => p.hidden?.[0] ?? p.readonly?.[0]).sort(), ['internal', 'note', 'other-type', 'seo', 'slug']);
  assert.deepEqual(policiesFor(ROWS, 'globex').map((p) => p.hidden?.[0] ?? p.readonly?.[0]).sort(), ['internal', 'note', 'slug', 'title']);
  assert.deepEqual(policiesFor(ROWS, 'initech').map((p) => p.hidden?.[0] ?? p.readonly?.[0]).sort(), ['internal', 'note', 'slug'], 'a workspace with no rows of its own is held to the platform\'s');
});

test('people on no known workspace are held to every row, the most that can hold someone', () => {
  assert.equal(policiesFor(ROWS, null).length, ROWS.length);
  assert.equal(policiesFor(ROWS, undefined).length, ROWS.length);
  assert.equal(policiesFor(ROWS, '').length, ROWS.length);
});

test('what a role may not write is what the rows that hold the workspace hide and lock for it, in that content type', () => {
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', ARTICLE, ['Editor'])), ['note', 'seo'], "acme's Editor: its own hiding and the platform's, not globex's lock on `title`");
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'globex', ARTICLE, ['Editor'])), ['note', 'title'], "globex's Editor");
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', ARTICLE, ['Author'])), ['slug'], 'the platform\'s row for Authors holds every workspace');
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'globex', ARTICLE, ['Author'])), ['slug']);
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', ARTICLE, ['Viewer'])), ['internal'], 'a key left empty is no key');
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', ARTICLE, ['Author', 'Viewer'])), ['internal', 'slug'], 'more than one role');
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', 'api::page.page', ['Editor'])), ['other-type'], 'another content type');
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'globex', 'api::page.page', ['Editor'])), [], "acme's row for a page does not hold globex");
  assert.deepEqual(sorted(forbiddenFor(ROWS, 'acme', ARTICLE, ['Reviewer'])), [], 'a role no row names');
});

test('a row whose fields are not a list hides nothing, and does not break the others', () => {
  const odd = [{ role: 'Editor', contentType: ARTICLE, hidden: 'seo', readonly: null, tenantKey: 'acme' }, { role: 'Editor', contentType: ARTICLE, hidden: [1, 'slug', {}], tenantKey: 'acme' }];
  assert.deepEqual(sorted(forbiddenFields(odd, ARTICLE, ['Editor'])), ['slug']);
});

test('a table is read to its end, a page at a time, and a short page ends it', async () => {
  const table = Array.from({ length: 1203 }, (_, i) => ({ i }));
  const asked: [number, number][] = [];
  const rows = await readAll(async (offset, limit) => { asked.push([offset, limit]); return table.slice(offset, offset + limit); });
  assert.equal(rows.length, 1203);
  assert.deepEqual(asked, [[0, 500], [500, 500], [1000, 500]]);
  // exactly a page long: one more is asked for, and it is empty
  asked.length = 0;
  assert.equal((await readAll(async (offset, limit) => { asked.push([offset, limit]); return table.slice(0, 500).slice(offset, offset + limit); })).length, 500);
  assert.deepEqual(asked, [[0, 500], [500, 500]]);
  // none
  assert.deepEqual(await readAll(async () => []), []);
});

test('a table that never ends is not read forever', async () => {
  let reads = 0;
  const rows = await readAll(async () => { reads++; return [{}, {}]; }, 2, 7);
  assert.equal(reads, 7);
  assert.equal(rows.length, 14);
});

// ---- the hook's read of the rows webx-control keeps (src/index.ts getFieldPolicies asks these)

const CONTROL = { base: 'http://control:1400', engineToken: 'engine-secret' };
const LONG = 'acme-digital-services-department-office'; // 39 characters: what the public sign-up makes of a long name (it keeps 40)
const answer = (status: number, body: unknown = {}) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('a workspace is asked for by its key as it is written, whatever letters it has', () => {
  assert.equal(controlPoliciesUrl(CONTROL.base, null), 'http://control:1400/engine/field-policies');
  assert.equal(controlPoliciesUrl(CONTROL.base, ''), 'http://control:1400/engine/field-policies', 'no key names none');
  assert.equal(controlPoliciesUrl(CONTROL.base, 'acme'), 'http://control:1400/engine/field-policies?tenant=acme');
  assert.equal(controlPoliciesUrl(CONTROL.base, LONG), `http://control:1400/engine/field-policies?tenant=${LONG}`);
  assert.equal(controlPoliciesUrl(CONTROL.base, 'สำนักงาน'), `http://control:1400/engine/field-policies?tenant=${encodeURIComponent('สำนักงาน')}`);
  assert.match(controlPoliciesUrl(CONTROL.base, 'สำนักงาน'), /\?tenant=%E0%B8%AA/, 'Thai letters go as UTF-8');
  assert.equal(controlPoliciesUrl(CONTROL.base, 'a b&c=d/e?f#g+h'), 'http://control:1400/engine/field-policies?tenant=a%20b%26c%3Dd%2Fe%3Ff%23g%2Bh', 'nothing in a key can end its value or start another');
});

test("webx-control is asked with the engines' credential, and its answer is the list", async () => {
  const asked: [string, string][] = [];
  const rows = [{ role: 'Editor', contentType: 'api::article.article', hidden: ['seo'] }];
  const list = await readControlPolicies(CONTROL, LONG, async (url, init) => {
    asked.push([url, init.headers.Authorization]);
    return { ok: true, status: 200, json: async () => ({ data: rows }) };
  });
  assert.deepEqual(asked, [[`http://control:1400/engine/field-policies?tenant=${LONG}`, 'Bearer engine-secret']]);
  assert.deepEqual(list, rows);
  // an answer with no list in it is no rows
  assert.deepEqual(await readControlPolicies(CONTROL, 'acme', answer(200, {})), []);
  assert.deepEqual(await readControlPolicies(CONTROL, 'acme', answer(200, { data: 'x' })), []);
});

test('an answer that is not a 2xx is an error, so that it is not taken for a list with nothing in it', async () => {
  for (const status of [400, 401, 404, 500, 503]) {
    await assert.rejects(readControlPolicies(CONTROL, LONG, answer(status, { data: [{ role: 'Editor' }] })), new RegExp(`answered ${status}`), String(status));
  }
});

test('a read that fails keeps the last list and says so; at the very start none applies, and that is said as well', async () => {
  const cache = new Map<string, PolicySlot>();
  const said: string[] = [];
  const warn = (m: string) => { said.push(m); };
  const good = [{ role: 'Editor', contentType: 'x', hidden: ['a'] }];
  const refused = async () => { throw new Error("webx-control's field policies answered 400"); };
  // at the very start there is no list to keep: [], and a line that says it
  assert.deepEqual(await cachedPolicies(cache, LONG, 1000, refused, warn), []);
  assert.equal(said.length, 1);
  assert.match(said[0], new RegExp(LONG));
  assert.match(said[0], /answered 400/);
  assert.match(said[0], /none have been read yet/);
  // within the TTL it is not asked again; after it, it is, and a good answer is kept and says nothing
  assert.deepEqual(await cachedPolicies(cache, LONG, 1000 + 14_999, async () => good, warn), [], 'still the fresh [] of the failed read');
  assert.deepEqual(await cachedPolicies(cache, LONG, 1000 + 15_001, async () => good, warn), good);
  assert.equal(said.length, 1);
  // a failure after that keeps what was read, and says how much
  assert.deepEqual(await cachedPolicies(cache, LONG, 1000 + 30_002, async () => { throw new Error('connection refused'); }, warn), good);
  assert.equal(said.length, 2);
  assert.match(said[1], /connection refused/);
  assert.match(said[1], /the 1 row\(s\) read at 1970-01-01T00:00:16\.001Z go on applying/);
});

test("a webx-control that refuses a workspace's key is said, not taken for a workspace with no policy", async () => {
  // what webx-control answered until it was fixed: 400 for a key outside 2 to 32 characters of a-z, 0-9 and -
  const strict = async (url: string, init: any) => {
    const key = decodeURIComponent(url.split('tenant=')[1] ?? '');
    return key && !/^[a-z0-9-]{2,32}$/.test(key) ? answer(400)() : answer(200, { data: [{ role: 'Editor' }] })();
  };
  const said: string[] = [];
  const cache = new Map<string, PolicySlot>();
  for (const key of ['acme', LONG, 'สำนักงาน']) await cachedPolicies(cache, key, 0, () => readControlPolicies(CONTROL, key, strict), (m) => said.push(m));
  assert.equal(said.length, 2, 'the two it refuses');
  assert.ok(said[0].includes(LONG) && said[0].includes('answered 400'));
  assert.deepEqual(cache.get('acme')?.list, [{ role: 'Editor' }]);
});

test('each workspace has a list of its own, read again only when it is older than the TTL', async () => {
  const cache = new Map<string, PolicySlot>();
  const reads: string[] = [];
  const read = (who: string) => async () => { reads.push(who); return [{ role: who }]; };
  const warn = () => { throw new Error('nothing to say'); };
  assert.deepEqual(await cachedPolicies(cache, 'acme', 0, read('acme'), warn), [{ role: 'acme' }]);
  assert.deepEqual(await cachedPolicies(cache, 'globex', 0, read('globex'), warn), [{ role: 'globex' }]);
  assert.deepEqual(await cachedPolicies(cache, '', 0, read('all'), warn), [{ role: 'all' }]);
  assert.deepEqual(await cachedPolicies(cache, 'acme', 15_000, read('again'), warn), [{ role: 'acme' }], 'exactly the TTL is not older');
  assert.deepEqual(reads, ['acme', 'globex', 'all']);
  assert.deepEqual(await cachedPolicies(cache, 'acme', 15_001, read('again'), warn), [{ role: 'again' }]);
});

test('a cache that has grown past its limit is emptied before the next list is kept', async () => {
  const cache = new Map<string, PolicySlot>();
  for (let i = 0; i < 4; i++) await cachedPolicies(cache, 'w' + i, 0, async () => [], () => {}, { most: 3 });
  assert.deepEqual([...cache.keys()], ['w0', 'w1', 'w2', 'w3']);
  await cachedPolicies(cache, 'w4', 0, async () => [], () => {}, { most: 3 });
  assert.deepEqual([...cache.keys()], ['w4']);
});
