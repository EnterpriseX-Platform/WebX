// C4 step 8: Strapi believes who is acting only from webx-control's signed token (src/utils/webx-token.ts), checks it as webx-control
// checks its own (webx-control/src/identity.rs, verify_token), and lets the person do what their base role allows
// (src/utils/acting-rules.ts, the catalogue in webx-control/src/roles.rs). Tokens here are signed with a key made for the test,
// exactly as webx-control signs them: EdDSA over base64url(header).base64url(claims), kid = the first 8 bytes of the public key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { actingConfig, createKeySet, createModeLookup, parseJwks, verifyActingToken, LEEWAY_SECS } from '../src/utils/webx-token';
import { actingAccess, contentActionOf, policyRoleName } from '../src/utils/acting-rules';
import { isServiceAccount, serviceAccounts, workspaceOfServiceAccount } from '../src/utils/service-accounts';
import { controlHolds } from '../src/utils/control-holds';
import { movedTarget } from '../src/middlewares/control-owns';

const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync('ed25519');
const JWK = PUB.export({ format: 'jwk' }) as { x: string };
const KID = Buffer.from(JWK.x, 'base64url').subarray(0, 8).toString('base64url');
const { privateKey: OTHER } = crypto.generateKeyPairSync('ed25519');
const SET = { keys: [{ kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid: KID, x: JWK.x }] };
const keyFor = createKeySet(async () => SET);

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mint(claims: Record<string, unknown>, o: { key?: crypto.KeyObject; kid?: string; alg?: string } = {}): string {
  const h = b64({ alg: o.alg ?? 'EdDSA', typ: 'JWT', kid: o.kid ?? KID });
  const c = b64(claims);
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), o.key ?? KEY).toString('base64url')}`;
}
const NOW = 1_800_000_000;
const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'webx-control', aud: 'engine', sub: 'Ann@ACME.local', uid: '12', sid: 'S1', tid: 'acme', role: 'editor', crole: null, sa: false,
  superAdmin: false, mfa: true, amr: ['pwd'], scope: 'full', tenants: [{ key: 'acme', role: 'editor' }], iat: NOW, nbf: NOW, exp: NOW + 60, jti: 'j1', ...over,
});
const why = async (token: string, now = NOW) => {
  const v = await verifyActingToken(token, keyFor, now);
  return v.ok ? 'ok' : (v as { why: string }).why;
};

test('a token webx-control made for a person: who, where, their roles', async () => {
  const v = await verifyActingToken(mint(claims({ crole: 'reviewer' })), keyFor, NOW);
  assert.ok(v.ok);
  assert.deepEqual((v as any).claims, { email: 'ann@acme.local', uid: '12', tenantKey: 'acme', role: 'editor', customRole: 'reviewer', superAdmin: false, sid: 'S1', job: null, exp: NOW + 60 });
});

test("a background job's token names the job and no session", async () => {
  const v = await verifyActingToken(mint(claims({ sid: null, purpose: 'job', job: 'job-7' })), keyFor, NOW);
  assert.ok(v.ok);
  assert.deepEqual([(v as any).claims.job, (v as any).claims.sid], ['job-7', null]);
  assert.equal(await why(mint(claims({ sid: null }))), 'neither a session nor a job');
  assert.equal(await why(mint(claims({ sid: null, purpose: 'job' }))), 'neither a session nor a job');
});

test('only a token webx-control signed for an engine, now', async () => {
  assert.equal(await why(mint(claims(), { key: OTHER })), 'bad signature', 'signed with another key under webx-control\'s key id');
  assert.equal(await why(mint(claims(), { key: OTHER, kid: 'unknown' })), 'unknown signing key');
  assert.equal(await why(mint(claims(), { alg: 'none' })), 'unsupported algorithm');
  assert.equal(await why(mint(claims(), { alg: 'HS256' })), 'unsupported algorithm');
  assert.equal(await why(mint(claims({ aud: 'webx-studio' }))), 'wrong audience', "Studio's own token is not an engine's");
  assert.equal(await why(mint(claims({ aud: ['engine'] }))), 'wrong audience');
  assert.equal(await why(mint(claims({ iss: 'someone-else' }))), 'wrong issuer');
  assert.equal(await why(mint(claims()), NOW + 60 + LEEWAY_SECS), 'expired');
  assert.equal(await why(mint(claims()), NOW + 60 + LEEWAY_SECS - 1), 'ok', 'within the leeway');
  assert.equal(await why(mint(claims({ nbf: NOW + 100 }))), 'not yet valid');
  for (const k of ['sub', 'uid', 'jti']) assert.equal(await why(mint(claims({ [k]: '' }))), 'not a token', k);
  assert.equal(await why(mint(claims({ tid: 'ACME' }))), 'no workspace');
  assert.equal(await why(mint(claims({ tid: null }))), 'no workspace');
  assert.equal(await why(mint(claims({ sa: 'true' }))), 'not a token');
  assert.equal(await why(mint(claims({ role: 7 }))), 'not a token');
  assert.equal(await why('a.b'), 'not a token');
  assert.equal(await why('x'.repeat(40_000)), 'not a token');
});

test('a token whose claims were changed after signing, or whose signature is spelled another way, is refused', async () => {
  const good = mint(claims());
  const [h, , s] = good.split('.');
  assert.equal(await why(`${h}.${b64(claims({ role: 'admin' }))}.${s}`), 'bad signature');
  assert.equal(await why(`${h}.${b64(claims({ tid: 'initech' }))}.${s}`), 'bad signature', 'another workspace');
  // the last character of a 64-byte signature carries unused bits: another spelling of the same bytes is not the same token
  const last = s[s.length - 1];
  const twin = s.slice(0, -1) + (last === 'A' ? 'B' : 'A');
  assert.notEqual(await why(`${h}.${good.split('.')[1]}.${twin}`), 'ok');
});

test("the key set is webx-control's, fetched again for a key it has not seen (at most once a minute) and kept a day when it cannot be reached", async () => {
  let clock = 0;
  let fetches = 0;
  let down = false;
  const keys = createKeySet(async () => { fetches++; if (down) throw new Error('down'); return SET; }, () => clock);
  assert.ok(await keys(KID));
  assert.equal(fetches, 1);
  assert.ok(await keys(KID));
  assert.equal(fetches, 1, 'kept');
  assert.equal(await keys('unknown'), null);
  assert.equal(fetches, 1, 'not again in the minute of the first fetch');
  clock += 61_000;
  assert.equal(await keys('unknown'), null);
  assert.equal(fetches, 2, 'asked again for a key id it has not seen, a minute on');
  assert.equal(await keys('unknown'), null);
  assert.equal(fetches, 2, 'but not again within the minute');
  clock += 6 * 60_000;
  down = true;
  assert.ok(await keys(KID), 'webx-control down: the keys it had still count');
  clock += 25 * 3_600_000;
  assert.equal(await keys(KID), null, 'nothing fresher than a day: nobody is believed');
});

test('a key set keeps only Ed25519 keys', () => {
  const keys = parseJwks({ keys: [SET.keys[0], { kty: 'RSA', kid: 'r', n: 'x', e: 'AQAB' }, { kty: 'OKP', crv: 'Ed25519', kid: 'short', x: 'AAAA' }, null] });
  assert.deepEqual([...keys.keys()], [KID]);
  assert.equal(parseJwks('nonsense').size, 0);
});

test("each workspace's mode is asked of webx-control and kept 30 seconds", async () => {
  let clock = 0;
  let asked = 0;
  const mode = createModeLookup(async (t) => { asked++; return t === 'acme' ? 'both' : 'legacy'; }, () => clock);
  assert.equal(await mode('acme'), 'both');
  assert.equal(await mode('acme'), 'both');
  assert.equal(asked, 1);
  clock += 31_000;
  await mode('acme');
  assert.equal(asked, 2);
  const failing = createModeLookup(async () => { throw new Error('down'); });
  await assert.rejects(failing('acme'), 'it cannot be asked: the caller refuses');
});

test('step 8 is on only with both the address and the engine credential', () => {
  assert.equal(actingConfig({}), null);
  assert.equal(actingConfig({ WEBX_CONTROL_URL: 'http://control:1400' }), null);
  assert.deepEqual(actingConfig({ WEBX_CONTROL_URL: 'http://control:1400/', WEBX_CONTROL_ENGINE_TOKEN: ' t ' }), { base: 'http://control:1400', engineToken: 't' });
});

test("what each base role may do with content when Strapi acts for the person (webx-control's catalogue)", () => {
  const row = (role: string | null, sa = false) => (['read', 'create', 'update', 'delete', 'publish'] as const).map((a) => actingAccess(role, sa, a)).join(' ');
  assert.equal(row('admin'), 'all all all all all');
  assert.equal(row('editor'), 'all all all all all');
  assert.equal(row('author'), 'own all own own none');
  assert.equal(row('viewer'), 'all none none none none');
  assert.equal(row('Lead Editor'), 'none none none none none', 'a role the catalogue does not know does nothing');
  assert.equal(row(null), 'none none none none none');
  assert.equal(row(null, true), 'all all all all all', 'a super admin acting in a workspace');
});

test('Document Service actions map to the catalogue, the unknown ones as a change', () => {
  assert.deepEqual(['findMany', 'findFirst', 'findOne', 'count'].map(contentActionOf), ['read', 'read', 'read', 'read']);
  assert.deepEqual(['create', 'clone', 'update', 'delete', 'publish', 'unpublish', 'discardDraft', 'somethingNew'].map(contentActionOf),
    ['create', 'create', 'update', 'delete', 'publish', 'publish', 'update', 'update']);
});

test('field policies are matched by the Strapi role a base role stands for', () => {
  assert.deepEqual(['admin', 'editor', 'author', 'viewer', 'other', null].map(policyRoleName), ['Editor', 'Editor', 'Author', 'Viewer', null, null]);
});

test("the service accounts: the scheduler's, and any named in WEBX_SERVICE_ACCOUNTS", () => {
  assert.deepEqual([...serviceAccounts({})], ['scheduler@webx.local']);
  const env = { STRAPI_SCHEDULER_EMAIL: 'Sched@Ops.local', WEBX_SERVICE_ACCOUNTS: ' svc-acme@ops.local, ,svc-initech@ops.local ' };
  assert.deepEqual([...serviceAccounts(env)].sort(), ['sched@ops.local', 'svc-acme@ops.local', 'svc-initech@ops.local']);
  assert.equal(isServiceAccount('SVC-ACME@ops.local', env), true);
  assert.equal(isServiceAccount('acme-editor@acme.local', env), false);
  assert.equal(isServiceAccount(undefined, env), false);
});

test("a workspace's own service account (C4 step 10): svc-<key> at the service domain, believed for that workspace only", () => {
  assert.equal(workspaceOfServiceAccount('svc-acme@svc.webx.internal', {}), 'acme');
  assert.equal(workspaceOfServiceAccount('SVC-ACME@SVC.WEBX.INTERNAL', {}), 'acme');
  assert.equal(workspaceOfServiceAccount('svc-acme@ops.local', {}), null, 'another domain is an ordinary account');
  assert.equal(workspaceOfServiceAccount('svc-acme@ops.local', { WEBX_SERVICE_ACCOUNT_DOMAIN: 'ops.local' }), 'acme');
  assert.equal(workspaceOfServiceAccount('svc-@svc.webx.internal', {}), null);
  assert.equal(workspaceOfServiceAccount('svc-Not A Key@svc.webx.internal', {}), null);
  assert.equal(workspaceOfServiceAccount('acme-editor@acme.local', {}), null);
  assert.equal(workspaceOfServiceAccount(undefined, {}), null);
  assert.equal(isServiceAccount('svc-initech@svc.webx.internal', {}), true, 'it may carry an acting token');
});

test("C3: what webx-control holds is named by the operator, one type at a time", () => {
  assert.equal(controlHolds('field-policy', {}), false);
  assert.equal(controlHolds('field-policy', { WEBX_CONTROL_HOLDS: 'menu-item, field-policy' }), true);
  assert.equal(controlHolds('field', { WEBX_CONTROL_HOLDS: 'field-policy' }), false, 'a whole name only');
});

test("C6: with WEBX_CONTROL_OWNS=1 Strapi's copies of what webx-control holds answer 410; content and the rest stay", () => {
  const on = { WEBX_CONTROL_OWNS: '1' };
  assert.equal(movedTarget('/api/audit-logs', {}), null, 'off: as before');
  assert.equal(movedTarget('/api/audit-logs', on), '/api/audit-logs');
  assert.equal(movedTarget('/api/complaints/track/ABC', on), '/api/complaints');
  assert.equal(movedTarget('/content-manager/collection-types/api::review.review/x', on), 'api::review.review');
  assert.equal(movedTarget('/content-manager/collection-types/api%3A%3Arelease.release', on), 'api::release.release');
  assert.equal(movedTarget('/api/captcha', on), '/api/captcha');
  assert.equal(movedTarget('/api/assist/ask', on), '/api/assist/');
  assert.equal(movedTarget('/api/search-stats/log', on), '/api/search-stats');
  for (const kept of ['/api/articles', '/api/faqs', '/api/tenants/keys', '/api/custom-roles', '/content-manager/collection-types/api::article.article', '/api/internal/health', '/admin/login', '/api/menu-items']) {
    assert.equal(movedTarget(kept, on), null, kept);
  }
  assert.equal(movedTarget('/api/menu-items', { ...on, WEBX_CONTROL_HOLDS: 'menu-item' }), '/api/menu-items', 'once held');
  assert.equal(movedTarget('/content-manager/collection-types/api::field-policy.field-policy', { ...on, WEBX_CONTROL_HOLDS: 'field-policy' }), 'api::field-policy.field-policy');
});
