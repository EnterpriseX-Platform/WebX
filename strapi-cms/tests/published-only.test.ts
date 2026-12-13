// Visitors read published content only (src/utils/published-only.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishedOnly } from '../src/utils/published-only';

const signedIn = (strategy: string, credentials: unknown = null) => ({ state: { auth: { strategy: { name: strategy }, credentials } } });

const VISITORS: Array<[string, unknown]> = [
  ['someone not signed in', signedIn('users-permissions')],
  ['a signed-up member', signedIn('users-permissions', { id: 7 })],
  ['a route with no sign-in at all (search, sitemap, llms.txt)', { state: {} }],
  ['a way of signing in this does not know', signedIn('something-new')],
];

for (const [who, request] of VISITORS) {
  test(`${who} gets published content, whatever is asked for`, () => {
    for (const action of ['findMany', 'findFirst', 'findOne', 'count']) {
      assert.equal(publishedOnly(action, { status: 'draft' }, request).status, 'published', action);
      assert.equal(publishedOnly(action, {}, request).status, 'published', `${action}, naming no status`);
      assert.equal(publishedOnly(action, undefined, request).status, 'published', `${action}, with no parameters`);
    }
  });
}

test('the rest of what was asked is kept, apart from the filter that tells which entries have unpublished changes', () => {
  const out = publishedOnly('findOne', { documentId: 'abc', locale: 'en', status: 'draft', publicationFilter: 'modified' }, signedIn('users-permissions'));
  assert.deepEqual(out, { documentId: 'abc', locale: 'en', status: 'published' });
});

for (const strategy of ['admin', 'admin-token', 'content-api-token']) {
  test(`a request signed in with ${strategy} reads what it asks for`, () => {
    const params = { status: 'draft' };
    assert.equal(publishedOnly('findMany', params, signedIn(strategy)), params);
  });
}

test('seeds, cron and lifecycle hooks, which answer no request, read what they ask for', () => {
  const params = {};
  assert.equal(publishedOnly('findMany', params, undefined), params);
});

test('writing is left alone', () => {
  for (const action of ['create', 'update', 'delete', 'publish', 'unpublish']) {
    const params = { data: { title: 'x' } };
    assert.equal(publishedOnly(action, params, signedIn('users-permissions')), params, action);
  }
});
