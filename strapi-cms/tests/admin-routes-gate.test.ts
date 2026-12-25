// The routes behind global::admin-only (the console's, the dashboard's and the media library's: ten in all) with the engine's MFA gate on,
// which is its default.
//
// They are under /api/, which the gate leaves open, so the gate asks their requests for nothing; the policy asks the engine's own
// /admin/users/me whose token it is, and that call is a request of its own, to a path the gate does guard. So the policy asks the request
// itself for the evidence the gate asks of /admin/*, refuses a request that brought none, and sends on exactly what the request brought,
// the secret as it was sent or the one cookie, and no more.
//
// The requests here go to a real server that runs the engine's own gate, tenant middleware, policy and controllers
// (tests/support/gate-harness.ts), with a table of tokens behind /admin/users/me and the stand-in Strapi the other tests of the routes use.
import { INTERNAL_SECRET } from './support/gate-env';
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { policy as strapiPolicy } from '@strapi/utils';
import { signCookie, verifyCookie, gateEvidence, COOKIE_NAME, PASS_COOKIE_NAME, signPass } from '../src/utils/mfa';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { invalidateTenantCache } from '../src/middlewares/tenant';
import { fakeStrapi, asGlobal } from './support/fake-registry';
import { startFront, ROUTES, type Front } from './support/gate-harness';

const OPS = 1, ANN = 2, AVA = 3, GIL = 4;
const ACCOUNTS = { [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'] };
const EMAILS: Record<number, string> = { [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test' };
const TOKENS: Record<string, any> = {
  'tok-ops': { id: OPS, email: EMAILS[OPS], firstname: 'Ops' }, 'tok-ann': { id: ANN, email: EMAILS[ANN], firstname: 'Ann' },
  'tok-ava': { id: AVA, email: EMAILS[AVA], firstname: 'Ava' }, 'tok-gil': { id: GIL, email: EMAILS[GIL], firstname: 'Gil' },
  'tok-off': { id: 9, email: 'off@acme.test', firstname: 'Off', isActive: false }, 'tok-blocked': { id: 10, email: 'blocked@acme.test', blocked: true },
};
const TYPES = [
  'article', 'service', 'job', 'faq', 'download', 'ebook', 'gallery', 'banner', 'video', 'award', 'popup', 'poll', 'landing',
  'complaint', 'application', 'registration', 'contact-message', 'consent-log', 'audit-log',
];
const others = Object.fromEntries(TYPES.map((t) => [`api::${t}.${t}`, []]));

/** acme (number 3, listing Ann and Ava) and globex (number 40, listing Gil) */
function world() {
  const rows = [
    { id: 3, key: 'acme', name: 'ACME', active: true, engine: 'strapi', domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA]], analytics: { ga4PropertyId: '', gtag: 'G-ACME' }, customRoleAssignments: {}, brand: {}, contact: {} },
    { id: 40, key: 'globex', name: 'GLOBEX', active: true, engine: 'strapi', domains: ['globex.example'], adminEmails: [EMAILS[GIL]], analytics: { ga4PropertyId: '', gtag: 'G-GLOBEX' }, customRoleAssignments: {}, brand: {}, contact: {} },
  ];
  const files = [
    { id: 1, documentId: 'file-own', name: 'own.png', tenant: 3, createdBy: ANN },
    { id: 2, documentId: 'file-new', name: 'new.png', tenant: null, createdBy: ANN },
    { id: 3, documentId: 'file-globex', name: 'globex.png', tenant: 40, createdBy: GIL },
  ];
  return fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, others, files });
}
type World = ReturnType<typeof world>;
/** what was read or written of any record: nothing, where the controller did not run */
const touched = (f: World) => f.counts.length + f.queries.length + f.writes.length + f.fileWrites.length + f.removedFiles.length;

let front: Front;
before(async () => { front = await startFront(); });
after(async () => { await front.close(); });
beforeEach(() => { invalidateAdminTenants(); invalidateTenantCache(); });

const good = () => signCookie(Date.now() + 10 * 60_000);
const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });

/** the ten routes, as a person of acme (Ann, an Editor) asks them, and what each answers her */
type Case = { name: string; method: string; path: string; body?: any; check: (r: Awaited<ReturnType<Front['request']>>, f: World) => void };
const TEN: Case[] = [
  { name: 'analytics summary', method: 'GET', path: '/api/analytics/summary', check: (r) => assert.equal(r.json.scope, 'acme') },
  { name: 'analytics report', method: 'GET', path: '/api/analytics/report?month=2026-11', check: (r) => assert.match(r.headers.get('content-disposition') || '', /monthly-report-acme-2026-11\.xlsx/) },
  { name: 'console context', method: 'GET', path: '/api/console/context', check: (r) => assert.deepEqual(r.json.tenants.map((t: any) => t.key), ['acme']) },
  { name: 'console branding', method: 'PUT', path: '/api/console/branding', body: { brand: { primaryColor: '#123456' } }, check: (r, f) => { assert.equal(r.json.ok, true); assert.deepEqual(f.writes.map((w) => w.id), [3]); } },
  { name: 'console export', method: 'GET', path: '/api/console/export?type=complaint', check: (r) => assert.match(r.headers.get('content-type') || '', /spreadsheetml/) },
  { name: 'console users (read)', method: 'GET', path: '/api/console/users', check: (r) => assert.equal(r.json.tenant.key, 'acme') },
  { name: 'console users (write)', method: 'PUT', path: '/api/console/users', body: { adminEmails: [EMAILS[ANN], EMAILS[AVA]] }, check: (r) => assert.equal(r.json.ok, true) },
  { name: 'media list', method: 'GET', path: '/api/media-meta', check: (r) => assert.deepEqual(r.json.data.map((x: any) => x.documentId), ['file-own']) },
  { name: 'media update (a claim)', method: 'PUT', path: '/api/media-meta/file-new', body: {}, check: (r, f) => assert.deepEqual(f.fileWrites, [{ documentId: 'file-new', data: { tenant: 3 } }]) },
  { name: 'media remove', method: 'DELETE', path: '/api/media-meta/file-own', check: (r, f) => assert.deepEqual(f.removedFiles, ['file-own']) },
];

/** one request of the ten, from a caller who brings `headers`, on a world of its own: how it was answered, and what the policy asked the engine */
async function ask(c: Case, headers: Record<string, string>) {
  const f = world();
  front.serve(f.strapi, TOKENS);
  return asGlobal(f.strapi, async () => ({ f, r: await front.request(c.method, c.path, { headers, body: c.body }), loopbacks: front.loopbacks }));
}

test('the ten routes are the ones behind the policy: no more, and none of them without it', () => {
  const guarded = ROUTES.filter((r) => (r.config?.policies || []).includes('global::admin-only')).map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(guarded, [
    'DELETE /api/media-meta/:id', 'GET /api/analytics/report', 'GET /api/analytics/summary', 'GET /api/console/context', 'GET /api/console/export',
    'GET /api/console/users', 'GET /api/media-meta', 'PUT /api/console/branding', 'PUT /api/console/users', 'PUT /api/media-meta/:id',
  ]);
  // and the cases below name each of them
  assert.deepEqual(TEN.map((c) => `${c.method} ${c.path.split('?')[0].replace(/\/file-[a-z]+$/, '/:id')}`).sort(), guarded);
  // every route of the three APIs that names a policy names this one, and each of the public routes of the console (the sign-in bridge) names none
  for (const r of ROUTES) for (const p of r.config?.policies || []) assert.equal(p, 'global::admin-only', `${r.method} ${r.path}`);
});

test('the gate takes its cookie only as it wrote it: a made-up one of any length or alphabet is refused, never thrown on', () => {
  const ok = good();
  const [time, sig] = ok.split('.');
  for (const made of [ok + '.x', ok + '.', time + '.' + sig.toUpperCase(), time + '.' + sig.slice(0, -1), time + '.' + sig + 'f', (Number(time) + 1) + '.' + sig,
    time + '.', '.' + sig, time + '.' + 'é'.repeat(32), time + '.' + 'é'.repeat(16), sig, time]) {
    assert.equal(verifyCookie(made), false, made);
  }
  assert.equal(verifyCookie(ok), true);
  // and the signature is compared by sameSecret, which hashes both sides, never by an operator or a comparison of its own
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'mfa.ts'), 'utf8');
  const body = src.slice(src.indexOf('export function verifyCookie'), src.indexOf('\n}', src.indexOf('export function verifyCookie')));
  assert.match(body, /return sameSecret\(parts\[1\], good\);/);
  assert.doesNotMatch(body.replace(/\/\/.*$/gm, ''), /[!=]==?\s*good\b|\bgood\s*[!=]==?|timingSafeEqual/);
});

test("the stand-in is true to Koa and Strapi where the policy depends on it: its context has the header and not the cookie reader, and the cookie is read as Koa reads it", async (t) => {
  let Koa: any;
  try { Koa = require('koa'); } catch { return t.skip('Koa is not in this install'); }
  const app = new Koa();
  app.keys = ['a-key-of-the-test'];
  const answers: any[] = [];
  app.use(async (ctx: any) => {
    const pc: any = strapiPolicy.createPolicyContext('koa', ctx);
    const own = gateEvidence(pc);
    answers.push({
      cookies: pc.cookies, get: pc.get, path: pc.path, method: pc.method, query: pc.query,
      header: pc.request.header.cookie, secret: pc.request.header['x-internal-secret'],
      koaCookie: ctx.cookies.get(COOKIE_NAME), koaGood: verifyCookie(ctx.cookies.get(COOKIE_NAME)), evidence: own,
    });
    ctx.body = 'ok';
  });
  const server = http.createServer(app.callback());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const ok = good(), forged = Date.now() + 60_000 + '.' + 'f'.repeat(32), expired = signCookie(Date.now() - 1000);
  const headers = [
    `${COOKIE_NAME}=${ok}`, `a=1; ${COOKIE_NAME}=${ok}; b=2`, `${COOKIE_NAME}=${ok}; ${COOKIE_NAME}=${forged}`, `${COOKIE_NAME}=${forged}; ${COOKIE_NAME}=${ok}`,
    `${COOKIE_NAME}="${ok}"`, `x${COOKIE_NAME}=${ok}`, `${COOKIE_NAME}.sig=abc; ${COOKIE_NAME}=${ok}`, `${COOKIE_NAME}=${forged}`, `${COOKIE_NAME}=${expired}`, `${COOKIE_NAME}=`, 'a=1', '',
  ];
  try {
    for (const cookie of headers) {
      await new Promise<void>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, headers: cookie ? { Cookie: cookie } : {} }, (res) => { res.resume(); res.on('end', () => resolve()); });
        req.on('error', reject);
        req.end();
      });
    }
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  assert.equal(answers.length, headers.length);
  answers.forEach((a, i) => {
    // what Strapi hands a policy has the request's header, and none of Koa's accessors
    assert.equal(a.cookies, undefined);
    assert.equal(a.get, undefined);
    assert.equal(a.path, undefined);
    assert.equal(a.method, undefined);
    assert.equal(a.query, undefined);
    assert.equal(a.header, headers[i] || undefined);
    // and the cookie the evidence is made of is the one Koa reads
    assert.equal(Boolean(a.evidence), a.koaGood, headers[i]);
    if (a.evidence) assert.deepEqual(a.evidence, { by: 'cookie', headers: { Cookie: `${COOKIE_NAME}=${a.koaCookie}` } });
  });
});

test('the evidence the policy asks is the one the gate lets through: the same answer for every way the secret and the cookie can come', async () => {
  const f = world();
  front.serve(f.strapi, TOKENS);
  const secrets: [string, string | string[] | undefined][] = [['none', undefined], ['good', INTERNAL_SECRET], ['wrong', INTERNAL_SECRET + 'x'], ['short', INTERNAL_SECRET.slice(0, -1)], ['empty', ''], ['twice', [INTERNAL_SECRET, INTERNAL_SECRET]]];
  const cookies: [string, string | undefined][] = [
    ['none', undefined], ['good', `${COOKIE_NAME}=${good()}`], ['forged', `${COOKIE_NAME}=${Date.now() + 60_000}.${'f'.repeat(32)}`],
    ['expired', `${COOKIE_NAME}=${signCookie(Date.now() - 1000)}`], ['another name', `other=${good()}`], ['twice, the bad one first', `${COOKIE_NAME}=1.2; ${COOKIE_NAME}=${good()}`],
    // a pass of the code page (utils/mfa.ts) is no evidence of the gate, under its own name or the gate cookie's
    ['a pass', `${PASS_COOKIE_NAME}=${signPass(Date.now() + 86_400_000)}`], ['a pass under the gate cookie\'s name', `${COOKIE_NAME}=${signPass(Date.now() + 86_400_000)}`],
  ];
  const noCookie: Record<string, boolean> = {}; // what the gate does with each secret and no cookie
  for (const [s, secret] of secrets) for (const [c, cookie] of cookies) {
    const headers: Record<string, string | string[]> = { Authorization: 'Bearer tok-ann' };
    if (secret !== undefined) headers['X-Internal-Secret'] = secret;
    if (cookie) headers.Cookie = cookie;
    // /admin/users/me is behind the gate alone, and answers 200 to a token it knows
    const gateLetsIn = (await front.raw('GET', '/admin/users/me', headers)).status === 200;
    if (c === 'none') noCookie[s] = gateLetsIn;
    // the request's own header, as the policy reads it: lower-cased, a repeated one joined as node joins it
    const asRead: Record<string, string> = { authorization: 'Bearer tok-ann' };
    if (secret !== undefined) asRead['x-internal-secret'] = Array.isArray(secret) ? secret.join(', ') : secret;
    if (cookie) asRead.cookie = cookie;
    assert.equal(Boolean(gateEvidence({ request: { header: asRead } })), gateLetsIn, `secret ${s}, cookie ${c}`);
    // a pass adds nothing to what the request brought
    if (c.startsWith('a pass')) assert.equal(gateLetsIn, noCookie[s], `${c} changed what the gate did (secret ${s})`);
  }
});

for (const [who, headers, passes] of [
  ['a request Studio made for the person: the token and the internal secret', () => ({ ...bearer('tok-ann'), 'X-Internal-Secret': INTERNAL_SECRET }), true],
  ['a direct caller with a good cookie of the gate', () => ({ ...bearer('tok-ann'), Cookie: `${COOKIE_NAME}=${good()}` }), true],
] as [string, () => Record<string, string>, boolean][]) {
  test(`${who}: every one of the ten answers, as the person it is for, and the policy sent on what the request brought`, async () => {
    for (const c of TEN) {
      const { f, r, loopbacks } = await ask(c, headers());
      assert.equal(r.status, 200, `${c.name}: ${JSON.stringify(r.json)}`);
      c.check(r, f);
      assert.equal(loopbacks.length, 1, `${c.name}: the policy asked the engine whose token it is, once`);
      assert.equal(loopbacks[0].status, 200, c.name);
      assert.ok(passes);
    }
  });
}

for (const [who, headers] of [
  ['a direct caller with only a token (a stolen one, an account and its password)', () => bearer('tok-ann')],
  ['a direct caller with a forged cookie', () => ({ ...bearer('tok-ann'), Cookie: `${COOKIE_NAME}=${Date.now() + 60_000}.${'f'.repeat(32)}` })],
  ['a direct caller with a cookie of the gate that has run out', () => ({ ...bearer('tok-ann'), Cookie: `${COOKIE_NAME}=${signCookie(Date.now() - 1000)}` })],
  ['a direct caller with a cookie signed with another secret', () => ({ ...bearer('tok-ann'), Cookie: `${COOKIE_NAME}=${Date.now() + 60_000}.${require('crypto').createHmac('sha256', 'another').update(String(Date.now() + 60_000)).digest('hex').slice(0, 32)}` })],
  ['a caller with a secret that is not the internal secret', () => ({ ...bearer('tok-ann'), 'X-Internal-Secret': INTERNAL_SECRET + 'x' })],
  ['a caller with a part of the secret, and one with it empty', () => ({ ...bearer('tok-ann'), 'X-Internal-Secret': INTERNAL_SECRET.slice(0, 10) })],
] as [string, () => Record<string, string>][]) {
  test(`${who} is refused by every one of the ten: nothing is read or written, and the engine is not asked about the token`, async () => {
    for (const c of TEN) {
      const { f, r, loopbacks } = await ask(c, headers());
      assert.equal(r.status, 403, `${c.name}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json?.error?.name, 'PolicyError', c.name);
      assert.equal(touched(f), 0, `${c.name}: nothing was read or written`);
      assert.equal(loopbacks.length, 0, `${c.name}: the policy refused before it asked`);
    }
  });
}

test('a secret that the request brought twice is not the secret, and evidence with no token is no way in', async () => {
  const f = world();
  front.serve(f.strapi, TOKENS);
  await asGlobal(f.strapi, async () => {
    const twice = await front.raw('GET', '/api/console/context', { Authorization: 'Bearer tok-ann', 'X-Internal-Secret': [INTERNAL_SECRET, INTERNAL_SECRET] });
    assert.equal(twice.status, 403);
    const noToken = await front.request('GET', '/api/console/context', { headers: { 'X-Internal-Secret': INTERNAL_SECRET } });
    assert.equal(noToken.status, 403);
    const notBearer = await front.request('GET', '/api/console/context', { headers: { Authorization: 'Basic abc', 'X-Internal-Secret': INTERNAL_SECRET } });
    assert.equal(notBearer.status, 403);
    assert.equal(front.loopbacks.length, 0, 'none of them reached the engine');
    assert.equal(touched(f), 0);
  });
});

test('the call to /admin/users/me carries what the request brought and nothing else: the secret as it was sent, or the one cookie, and never the secret the engine holds for a request that did not bring it', async () => {
  const f = world();
  front.serve(f.strapi, TOKENS);
  await asGlobal(f.strapi, async () => {
    const withSecret = await front.request('GET', '/api/console/context', {
      headers: { ...bearer('tok-ann'), 'X-Internal-Secret': INTERNAL_SECRET, Cookie: 'session=abc; other=1', 'X-WebX-Acting-Email': 'x@y.test', 'X-WebX-Acting': 'a-token', 'X-Tenant': 'globex' },
    });
    assert.equal(withSecret.status, 200);
    const [a] = front.loopbacks;
    assert.equal(a.headers['x-internal-secret'], INTERNAL_SECRET);
    assert.equal(a.headers.authorization, 'Bearer tok-ann');
    for (const name of ['cookie', 'x-webx-acting-email', 'x-webx-acting', 'x-tenant']) assert.equal(a.headers[name], undefined, `${name} stays with the request`);

    const cookie = good();
    const withCookie = await front.request('GET', '/api/console/context', {
      headers: { ...bearer('tok-ann'), Cookie: `session=abc; ${COOKIE_NAME}=${cookie}; ${COOKIE_NAME}.sig=zzz; other=1`, 'X-Tenant': 'globex' },
    });
    assert.equal(withCookie.status, 200);
    const b = front.loopbacks[1];
    assert.equal(b.headers.cookie, `${COOKIE_NAME}=${cookie}`, 'the one cookie, and not the others beside it');
    assert.equal(b.headers['x-internal-secret'], undefined, 'the engine holds a secret and did not put it in a call for a request that never brought it');
    assert.equal(b.headers['x-tenant'], undefined);
    assert.ok(process.env.WEBX_INTERNAL_SECRET, 'the engine does hold one here');
  });
});

test('the token still decides: a token the engine does not know, an account that is off or blocked, are refused with the best of evidence', async () => {
  for (const token of ['tok-nobody', 'tok-off', 'tok-blocked']) {
    for (const evidence of [{ 'X-Internal-Secret': INTERNAL_SECRET }, { Cookie: `${COOKIE_NAME}=${good()}` }]) {
      const { f, r, loopbacks } = await ask(TEN[2], { ...bearer(token), ...evidence });
      assert.equal(r.status, 403, token);
      assert.equal(touched(f), 0, token);
      assert.equal(loopbacks.length, 1, `${token}: the engine was asked, and said what it said`);
    }
  }
});

test('what a request gains from the secret: nothing the routes would not give it without the secret; the person is placed by the account and the roster, never by what the request names', async () => {
  const studio = (token: string) => ({ ...bearer(token), 'X-Internal-Secret': INTERNAL_SECRET });
  const f = world();
  front.serve(f.strapi, TOKENS);
  await asGlobal(f.strapi, async () => {
    // Ann names globex, and is acme's: the counts, the branding, the export and the people are acme's
    const summary = await front.request('GET', '/api/analytics/summary?tenant=globex', { headers: studio('tok-ann') });
    assert.equal(summary.json.scope, 'acme');
    const branding = await front.request('PUT', '/api/console/branding?tenant=globex', { headers: studio('tok-ann'), body: { brand: { primaryColor: '#abcdef' } } });
    assert.equal(branding.json.tenant, 'acme');
    assert.deepEqual(f.writes.map((w) => w.id), [3]);
    const users = await front.request('GET', '/api/console/users?tenant=globex', { headers: studio('tok-ann') });
    assert.equal(users.json.tenant.key, 'acme');
    // Ava is an Author: she does not change the branding or the people, whoever sends her request
    const authorBranding = await front.request('PUT', '/api/console/branding', { headers: studio('tok-ava'), body: { brand: { primaryColor: '#000000' } } });
    assert.equal(authorBranding.status, 403);
    const authorUsers = await front.request('PUT', '/api/console/users', { headers: studio('tok-ava'), body: { adminEmails: [EMAILS[AVA]] } });
    assert.equal(authorUsers.status, 403);
    assert.deepEqual(f.writes.map((w) => w.id), [3], 'and nothing more was written');
    // an operator names the workspace, as through every other route
    const ops = await front.request('GET', '/api/analytics/summary?tenant=globex', { headers: studio('tok-ops') });
    assert.equal(ops.json.scope, 'globex');
    // an account no workspace lists is placed nowhere
    const nobody = await front.request('GET', '/api/analytics/summary', { headers: { ...bearer('tok-off'), 'X-Internal-Secret': INTERNAL_SECRET } });
    assert.equal(nobody.status, 403);
  });
});

test('with the gate off the routes ask for no evidence, as they always did; with it on, the same request is refused', async () => {
  const load = (env: Record<string, string>) => {
    const keep = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const ids = ['../src/utils/mfa', '../src/policies/admin-only'].map((i) => require.resolve(i));
    const saved = ids.map((i) => require.cache[i]);
    ids.forEach((i) => delete require.cache[i]);
    try { return { mfa: require('../src/utils/mfa'), policy: require('../src/policies/admin-only').default }; }
    finally {
      for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      ids.forEach((i, n) => { if (saved[n]) require.cache[i] = saved[n]; else delete require.cache[i]; });
    }
  };
  const realFetch = globalThis.fetch;
  const asked: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => { asked.push({ url: String(url), headers: init.headers }); return new Response(JSON.stringify({ data: { id: ANN, email: EMAILS[ANN] } }), { status: 200 }); }) as any;
  try {
    const request = () => ({ request: { header: { authorization: 'Bearer tok-ann' } }, state: {} as any });
    const off = load({ MFA_ENABLED: 'false' });
    const ctxOff = request();
    assert.equal(await off.policy(ctxOff, {}, { strapi: { config: { get: () => 1337 } } }), true);
    assert.deepEqual(Object.keys(asked[0].headers).sort(), ['Accept', 'Authorization'], 'it sent on a token and nothing else');
    assert.equal(ctxOff.state.adminUser.id, ANN);
    assert.deepEqual(off.mfa.gateEvidence({ request: { header: {} } }), { by: 'off', headers: {} });
    const on = load({ MFA_ENABLED: 'true' });
    asked.length = 0;
    assert.equal(await on.policy(request(), {}, { strapi: { config: { get: () => 1337 } } }), false);
    assert.equal(asked.length, 0, 'and with the gate on it did not ask');
  } finally { globalThis.fetch = realFetch; }
});
