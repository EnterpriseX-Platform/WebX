// Which tenant a public request is for (src/middlewares/tenant.ts), and decision D9: a request that names a
// tenant gets that tenant or nothing; only one that names none falls back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTenant } from '../src/middlewares/tenant';
import { defaultTenant, refPrefix } from '../src/utils/default-tenant';

const list = [
  { id: 1, key: 'acme', domains: ['www.acme.example'] },
  { id: 2, key: 'initech', domains: ['www.initech.example'] },
];

test('a named tenant that exists is that tenant, whatever the Host says', () => {
  assert.equal(pickTenant(list, 'initech', 'www.acme.example').tenant?.key, 'initech');
});

test('a named tenant that does not exist is unknown: no tenant, not the default and not the Host one (D9)', () => {
  assert.deepEqual(pickTenant(list, 'initechh', ''), { tenant: null, unknown: 'initechh' });
  assert.deepEqual(pickTenant(list, 'initechh', 'www.acme.example'), { tenant: null, unknown: 'initechh' });
  assert.deepEqual(pickTenant([], 'acme', ''), { tenant: null, unknown: 'acme' }, 'with no tenants at all, a named one is unknown too');
});

test('a request that names no tenant falls back: the Host that matches a domain, then the default tenant', () => {
  assert.equal(pickTenant(list, '', 'www.initech.example').tenant?.key, 'initech');
  assert.equal(pickTenant(list, '', 'unknown.example').tenant?.key, 'acme');
  assert.equal(pickTenant(list, '', '').tenant?.key, 'acme');
  assert.equal(pickTenant([list[1]], '', '').tenant?.key, 'initech', 'the only active tenant is the default one');
  assert.deepEqual(pickTenant([], '', ''), { tenant: null }, 'no tenants and none named: nothing, and nothing unknown');
});

test('the default tenant is the one the deployment names when it exists, else the first created', () => {
  assert.equal(defaultTenant(list, '')?.key, 'acme', 'the lowest id');
  assert.equal(defaultTenant([list[1], list[0]], '')?.key, 'acme', 'whatever order the list is in');
  assert.equal(defaultTenant(list, 'initech')?.key, 'initech', 'WEBX_DEFAULT_TENANT');
  assert.equal(defaultTenant(list, 'nosuch')?.key, 'acme', 'a name no tenant has: the first created');
  assert.equal(defaultTenant([], 'initech'), null);
  assert.equal(defaultTenant([{ key: 'b' }, { key: 'a' }], '')?.key, 'b', 'a list without ids keeps its order');
});

test('a reference number starts with the prefix the deployment names when one can carry it, else REF', () => {
  const before = process.env.WEBX_REF_PREFIX;
  try {
    delete process.env.WEBX_REF_PREFIX;
    assert.equal(refPrefix(), 'REF');
    for (const [set, want] of [[' abc ', 'ABC'], ['X1', 'X1'], ['1X', 'REF'], ['A-B', 'REF'], ['A', 'REF'], ['TOOLONGPREFIX1', 'REF'], ['', 'REF']]) {
      process.env.WEBX_REF_PREFIX = set;
      assert.equal(refPrefix(), want, JSON.stringify(set));
    }
  } finally {
    if (before === undefined) delete process.env.WEBX_REF_PREFIX; else process.env.WEBX_REF_PREFIX = before;
  }
});
