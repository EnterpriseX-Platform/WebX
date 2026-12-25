// The engine's per-address counts keep only the keys that still count: the limiter (middlewares/rate-limit.ts) walks its keys for ones with
// no request in ten minutes at most once a minute, and the public routes' own counts (utils/window-count.ts) drop a key once its window has
// ended, at most once a window. The limiter's 429 says when the client is taken again.
// Run against the modules themselves, with time set by hand; nothing here reaches a network or Strapi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { windowCount } from '../src/utils/window-count';
import rateLimit, { isCounted } from '../src/middlewares/rate-limit';

test('a window count lets `limit` requests of a key through in its window, refuses the rest, and starts again when the window has ended', () => {
  const t0 = Date.now() + 1000;
  const c = windowCount(3, 60_000);
  assert.deepEqual([1, 2, 3, 4, 5].map((i) => c.allow('a', t0 + i)), [true, true, true, false, false]);
  assert.equal(c.allow('b', t0 + 10), true, 'another key has a count of its own');
  assert.equal(c.allow('a', t0 + 59_999), false, 'still the first window (it began at the first request)');
  assert.deepEqual([1, 2, 3, 4].map((i) => c.allow('a', t0 + 60_000 + i)), [true, true, true, false], 'a new window');
});

test('a window count drops the keys whose window has ended, at most once a window, however many keys a caller makes up', () => {
  const t0 = Date.now() + 1000, w = 60_000;
  const c = windowCount(5, w);
  for (let i = 0; i < 5000; i++) c.allow('made-up-' + i, t0);
  c.allow('late', t0 + w / 2);
  assert.equal(c.size(), 5001);
  c.allow('one more', t0 + w); // a window after the first keys: they are dropped, and 'late' (half a window old) is kept
  assert.equal(c.size(), 2, 'the 5,000 keys of the first window are gone');
  c.allow('again', t0 + w + w / 2); // half a window after that walk: no walk, although 'late' has ended its window by now
  assert.equal(c.size(), 3);
  c.allow('last', t0 + 2 * w); // a window after the last walk: 'late' and 'one more' have ended theirs
  assert.equal(c.size(), 2, 'only the keys of the last window are left');
});

test('the three public routes with a limit of their own count with a window count and keep no map of their own', () => {
  for (const rel of ['api/ab-event/controllers/ab-event.ts', 'api/search-stat/controllers/search-stat.ts', 'api/assist/controllers/assist.ts']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');
    assert.match(src, /= windowCount\(\d+, 60_000\)/, rel);
    assert.match(src, /\.allow\(countKey\(ctx\) \|\| ['"]\?['"]\)|\.allow\(ip\)/, rel + ' counts by countKey');
    assert.doesNotMatch(src, /new Map</, rel + ' keeps a map of its own');
  }
});

const limit = rateLimit({}, {});
async function call(method: string, p: string, forwarded?: string, body?: unknown) {
  const headers = forwarded === undefined ? {} : { 'x-forwarded-for': forwarded };
  const ctx: any = { method, path: p, request: { ip: '10.0.0.5', socket: { remoteAddress: '10.0.0.5' }, headers, header: headers, body }, state: {}, set: () => {}, status: 404, body: undefined };
  let passed = false;
  await limit(ctx, async () => { passed = true; });
  return passed;
}

test('the sign-in count keys an e-mail by its first 254 characters, the longest an address can be: a long one is never held whole', async () => {
  const long = 'a'.repeat(300_000) + '@example.org';
  assert.equal(await call('POST', '/admin/login', undefined, { email: long }), true);
  assert.equal(isCounted('login:10.0.0.5:' + 'a'.repeat(254)), true, 'the key holds the first 254 characters');
  assert.equal(isCounted('login:10.0.0.5:' + long), false, 'the key held the whole e-mail');
  // whatever follows the first 254 characters, it is the same count: ten in ten minutes, then 429
  for (let i = 2; i <= 10; i++) assert.equal(await call('POST', '/admin/login', undefined, { email: 'a'.repeat(254) + 'x'.repeat(i) }), true, 'try ' + i);
  assert.equal(await call('POST', '/admin/login', undefined, { email: 'a'.repeat(254) + 'another tail' }), false, 'an eleventh try with another tail was let through');
  // an address of usual length is its own count
  assert.equal(await call('POST', '/admin/login', undefined, { email: 'ann@acme.example' }), true);
  assert.equal(isCounted('login:10.0.0.5:ann@acme.example'), true);
});

test('the limiter drops a key with no request in ten minutes at its next walk, and walks its keys at most once a minute', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const before = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'true';
  try {
    await call('POST', '/api/complaints', '203.0.113.61'); // t0
    t.mock.timers.tick(11_000);
    await call('POST', '/api/complaints', '203.0.113.62'); // t0 + 11 s
    assert.ok(isCounted('api:203.0.113.61') && isCounted('api:203.0.113.62'));
    t.mock.timers.tick(590_000); // t0 + 10 min 1 s: a walk; .61 has had no request for ten minutes, .62 for under ten
    await call('GET', '/api/articles');
    assert.equal(isCounted('api:203.0.113.61'), false, 'a key with no request in ten minutes is dropped');
    assert.equal(isCounted('api:203.0.113.62'), true);
    t.mock.timers.tick(30_000); // half a minute after the walk: .62 has had none for ten minutes now, but there is no walk yet
    await call('GET', '/api/articles');
    assert.equal(isCounted('api:203.0.113.62'), true, 'it walked its keys again within a minute');
    t.mock.timers.tick(31_000); // a minute after the walk: the next walk drops it
    await call('GET', '/api/articles');
    assert.equal(isCounted('api:203.0.113.62'), false);
  } finally {
    if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before;
  }
});


test('the limiter\'s 429 says when a try is taken again: when the oldest of its window is out of it, ten minutes for the code page', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const before = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = 'true';
  const send = async (p: string, from: string) => {
    const headers = { 'x-forwarded-for': from };
    const answered: Record<string, string> = {};
    const ctx: any = { method: 'POST', path: p, request: { ip: '10.0.0.5', socket: { remoteAddress: '10.0.0.5' }, headers, header: headers, body: {} }, state: {}, set: (k: string, v: string) => { answered[k] = v; }, status: 404, body: undefined };
    let passed = false;
    await limit(ctx, async () => { passed = true; });
    return { passed, status: ctx.status, wait: answered['Retry-After'] };
  };
  try {
    for (let i = 1; i <= 10; i++) {
      assert.equal((await send('/api/mfa/verify', '203.0.113.71')).passed, true, 'try ' + i);
      t.mock.timers.tick(30_000);
    }
    // five minutes after the first of ten tries, the eleventh waits the other five
    let r = await send('/api/mfa/verify', '203.0.113.71');
    assert.equal(r.status, 429);
    assert.equal(r.wait, '300', 'Retry-After ' + r.wait + ': the first try is ten minutes old in five minutes');
    t.mock.timers.tick(299_000);
    r = await send('/api/mfa/verify', '203.0.113.71');
    assert.equal(r.status, 429);
    assert.equal(r.wait, '1');
    t.mock.timers.tick(1_000);
    assert.equal((await send('/api/mfa/verify', '203.0.113.71')).passed, true, 'a try was refused when the wait the 429 gave was over');
    // and that try is counted: the next, at once, waits for the second of the ten, thirty seconds on
    r = await send('/api/mfa/verify', '203.0.113.71');
    assert.equal(r.status, 429, 'a try at the window\'s edge was let through and not counted');
    assert.equal(r.wait, '30');
    // the forms' count, sixty in a minute: twenty seconds after the sixtieth, forty to go
    for (let i = 1; i <= 60; i++) assert.equal((await send('/api/complaints', '203.0.113.72')).passed, true, 'form ' + i);
    t.mock.timers.tick(20_000);
    r = await send('/api/complaints', '203.0.113.72');
    assert.equal(r.status, 429);
    assert.equal(r.wait, '40');
  } finally {
    if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before;
  }
});
