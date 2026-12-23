// The limit on the gate's own code page (POST /api/mfa/verify): ten tries in ten minutes for each client address, whatever the request says
// about itself. The page's form names no e-mail, and the code belongs to no account, so a count that included an e-mail (as the sign-in's does,
// where the e-mail is the account being tried) gave a client that names another at each try a count of its own every time, and a request that
// named a service account's address was not counted at all. The sign-in's and the API's limits are as they were. Run against the middleware
// itself, with requests made by hand; nothing here reaches a network or Strapi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import rateLimit from '../src/middlewares/rate-limit';
import { isServiceAccount } from '../src/utils/service-accounts';

const limit = rateLimit({}, {});
async function post(path: string, ip: string, body?: any) {
  const request: any = { ip, header: {} };
  if (body !== undefined) request.body = body;
  const ctx: any = { method: 'POST', path, request, state: {}, set: () => {}, get: () => '', status: 404, body: undefined };
  let reached = false;
  await limit(ctx, async () => { reached = true; });
  return { reached, status: ctx.status as number };
}
/** the answers to `tries` posts in a row: whether each one went on to the route */
async function tries(path: string, ip: string, tries: number, body: (n: number) => any) {
  const seen: boolean[] = [];
  let last = 0;
  for (let n = 0; n < tries; n++) { const r = await post(path, ip, body(n)); seen.push(r.reached); if (!r.reached) last = r.status; }
  return { seen, last };
}
const TEN_THEN_NONE = [...Array(10).fill(true), false, false];

test('the code page counts a client by its address, and one that names another e-mail at each try has no count of its own', async () => {
  const r = await tries('/api/mfa/verify', '203.0.113.21', 12, (n) => ({ code: '000000', email: `new-${n}@nowhere.test`, to: '/admin' }));
  assert.deepEqual(r.seen, TEN_THEN_NONE, 'a different e-mail at each try was a different count each time');
  assert.equal(r.last, 429);
});

test('a request that names a service account\'s address is counted like any other', async () => {
  for (const [i, email] of ['scheduler@webx.local', 'svc-acme@svc.webx.internal', ' Scheduler@WebX.local '].entries()) {
    assert.equal(isServiceAccount(email), true, email + ' is a service account in this test\'s environment');
    const r = await tries('/api/mfa/verify', `203.0.113.${30 + i}`, 12, () => ({ code: '000000', email }));
    assert.deepEqual(r.seen, TEN_THEN_NONE, JSON.stringify(email) + ' was left out of the count');
    assert.equal(r.last, 429);
  }
});

test('the count does not depend on what the body holds, or on whether there is one', async () => {
  const bodies: [string, (n: number) => any][] = [
    ['no body', () => undefined], ['an empty body', () => ({})], ['null', () => null], ['an e-mail that is a list', (n) => ({ email: [`a${n}@nowhere.test`, 'b'] })],
    ['an e-mail that is an object', (n) => ({ email: { n } })], ['a text', () => 'code=000000'],
  ];
  for (const [i, [what, body]] of bodies.entries()) {
    const r = await tries('/api/mfa/verify', `203.0.113.${50 + i}`, 12, body);
    assert.deepEqual(r.seen, TEN_THEN_NONE, what);
  }
});

test('one address\'s tries do not use another\'s, and the spelling of the path does not make a count of its own', async () => {
  assert.deepEqual((await tries('/api/mfa/verify', '203.0.113.70', 12, () => ({}))).seen, TEN_THEN_NONE);
  assert.equal((await post('/api/mfa/verify', '203.0.113.71', {})).reached, true, 'another address was refused for the first one\'s tries');
  const mixed: boolean[] = [];
  for (let n = 0; n < 12; n++) mixed.push((await post(['/api/mfa/verify', '/api/mfa/verify/', '/API/MFA/Verify'][n % 3], '203.0.113.72', { email: `x${n}@nowhere.test` })).reached);
  assert.deepEqual(mixed, TEN_THEN_NONE);
});

test('the code page has a count of its own: the sign-in\'s and the API\'s are not used up by it, and do not use it up', async () => {
  const ip = '203.0.113.80';
  assert.deepEqual((await tries('/api/mfa/verify', ip, 12, () => ({}))).seen, TEN_THEN_NONE);
  assert.equal((await post('/admin/login', ip, { email: 'someone@nowhere.test' })).reached, true);
  assert.equal((await post('/api/complaints', ip, {})).reached, true);
  const other = '203.0.113.81';
  assert.deepEqual((await tries('/admin/login', other, 12, () => ({}))).seen, TEN_THEN_NONE, 'a sign-in that names no e-mail');
  assert.equal((await post('/api/mfa/verify', other, {})).reached, true, 'the code page was refused for the sign-in\'s tries');
});

test('the sign-in is as it was: counted by the address and the e-mail it names, which is the account being tried', async () => {
  const ip = '203.0.113.90';
  assert.deepEqual((await tries('/admin/login', ip, 12, () => ({ email: 'ann@nowhere.test' }))).seen, TEN_THEN_NONE);
  assert.equal((await post('/admin/login', ip, { email: 'bob@nowhere.test' })).reached, true, 'another account has its own count');
  assert.equal((await post('/admin/login', ip, { email: 'ANN@nowhere.test' })).reached, false, 'the same account in another spelling has the same count');
  assert.deepEqual((await tries('/admin/forgot-password', ip, 12, () => ({ email: 'carl@nowhere.test' }))).seen, TEN_THEN_NONE);
  // a service account's own sign-in is not counted: it is the engine's own caller, not a person
  assert.deepEqual((await tries('/admin/login', ip, 12, () => ({ email: 'scheduler@webx.local' }))).seen, Array(12).fill(true));
});
