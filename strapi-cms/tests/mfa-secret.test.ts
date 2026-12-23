// The engine's second-factor gate takes a code only against a key the deployment set for itself (MFA_SECRET). With none set it takes no code
// at all, whatever the code is made from: no key is shared by installations, a key of no bytes makes codes that anyone can make, and so does the
// sample key that TOTP documentation publishes, which counts as none. The
// engine's log says why, once at every start and again at each code it refuses for want of a key, and names no code; Studio's own server
// and the engine's own calls (the internal secret) go through as they did. Run against the modules themselves, loaded again for each
// setting of the environment; nothing here reaches a network or Strapi.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { totp, verifyTOTP, hasKey, isSampleKey } from '../src/utils/totp';

const OWN_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // a made-up base32 key
const EXAMPLE_KEY = 'JBSWY3DPEHPK3PXP'; // a public example key, the same in every checkout, which no installation should check a code against
// the same key as a person might write it into .env: case, spaces, padding, hyphens
const EXAMPLE_KEY_WRITTEN = [EXAMPLE_KEY.toLowerCase(), 'JBSW Y3DP EHPK 3PXP', 'JBSWY3DPEHPK3PXP======', 'jbswy3dp-ehpk3pxp', ' JBSWY3DPEHPK3PXP ', 'JBSWY3DPEHPK3PXP\n', 'JBSWY3DPEHPK3PXPA'];
const INTERNAL = 'an-internal-secret-made-for-this-test';
// Strapi's own global, which the controller logs through: what it was told to say, kept for the tests that read it
const logged: string[] = [];
(globalThis as any).strapi = { log: { warn: (message: string) => { logged.push(message); }, info: () => {}, error: () => {} } };
const NOT_SET = 'MFA_SECRET';
const SAYS_NOT_SET_IN_THE_ERROR = /<div class="err">[^<]*MFA_SECRET/; // the red box above the form, not the hint under it

function load(env: Record<string, string | undefined>): { mfa: any; controller: any; gate: any } {
  const keep = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const ids = ['../src/utils/mfa', '../src/utils/totp', '../src/api/security/controllers/security', '../src/middlewares/admin-mfa'].map((i) => require.resolve(i));
  const saved = ids.map((i) => require.cache[i]);
  ids.forEach((i) => delete require.cache[i]);
  try { return { mfa: require('../src/utils/mfa'), controller: require('../src/api/security/controllers/security').default, gate: require('../src/middlewares/admin-mfa').default }; }
  finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    ids.forEach((i, n) => { if (saved[n]) require.cache[i] = saved[n]; else delete require.cache[i]; });
  }
}

function request(body: any, query: any = {}) {
  const seen = { cookies: [] as any[], redirected: undefined as string | undefined };
  const ctx: any = { request: { body }, query, type: '', body: undefined, cookies: { set: (...a: any[]) => seen.cookies.push(a) }, redirect: (to: string) => { seen.redirected = to; } };
  return { ctx, seen };
}

const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('the key the gate checks a code against', () => {
  it('is the deployment\'s own, and none at all when it set none: the example key is not a default', () => {
    const none = load({ MFA_SECRET: undefined });
    assert.equal(none.mfa.MFA_SECRET, '');
    assert.equal(none.mfa.MFA_SECRET_SET, false);
    const own = load({ MFA_SECRET: OWN_KEY });
    assert.equal(own.mfa.MFA_SECRET, OWN_KEY);
    assert.equal(own.mfa.MFA_SECRET_SET, true);
    for (const junk of ['', ' ', '!!!', '====']) assert.equal(load({ MFA_SECRET: junk }).mfa.MFA_SECRET_SET, false, JSON.stringify(junk) + ' made a key');
  });

  it('is none when it is set to the sample key that TOTP documentation publishes, however it is written; any other key is one', () => {
    for (const written of [EXAMPLE_KEY, ...EXAMPLE_KEY_WRITTEN]) {
      assert.equal(isSampleKey(written), true, JSON.stringify(written));
      assert.equal(hasKey(written), false, JSON.stringify(written) + ' made a key');
      assert.equal(verifyTOTP(written, totp(written)), false, 'a code made from ' + JSON.stringify(written) + ' was taken');
      assert.equal(load({ MFA_SECRET: written }).mfa.MFA_SECRET_SET, false, 'the gate took ' + JSON.stringify(written) + ' for a key');
    }
    for (const other of [OWN_KEY, EXAMPLE_KEY + EXAMPLE_KEY, 'JBSWY3DPEHPK3PXQ', 'JBSWY3DPEHPK3PX', 'AJBSWY3DPEHPK3PXP']) {
      assert.equal(isSampleKey(other), false, other);
      assert.equal(hasKey(other), true, other + ' was refused as a key');
      assert.equal(load({ MFA_SECRET: other }).mfa.MFA_SECRET_SET, true, 'the gate refused ' + other);
    }
    assert.equal(isSampleKey(''), false);
  });

  it('is never one of no bytes: a code made from it is a code that anyone can make, so it is no code', () => {
    for (const secret of ['', ' ', '!!!', '====', '-']) {
      assert.equal(hasKey(secret), false, JSON.stringify(secret));
      assert.equal(verifyTOTP(secret, totp(secret)), false, 'a code made from ' + JSON.stringify(secret) + ' was taken');
    }
    assert.equal(hasKey(OWN_KEY), true);
    assert.equal(verifyTOTP(OWN_KEY, totp(OWN_KEY)), true);
    assert.equal(verifyTOTP(OWN_KEY, wrong(totp(OWN_KEY))), false);
    assert.equal(verifyTOTP(OWN_KEY, totp(EXAMPLE_KEY)), false);
  });

  it('is in no file of the engine but the one that refuses it', () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|js|json)$/.test(e.name) && fs.readFileSync(p, 'utf8').includes(EXAMPLE_KEY)) found.push(path.relative(path.join(__dirname, '..'), p).split(path.sep).join('/'));
      }
    };
    walk(path.join(__dirname, '..', 'src'));
    assert.deepEqual(found, ['src/utils/totp.ts'], 'the sample key is named where it is refused, and nowhere else (never as a value to fall back on)');
  });
});

describe('the sign-in at /api/mfa/verify', () => {
  it('refuses a code made from the public example key, with MFA_SECRET empty or unset', async () => {
    for (const env of [undefined, '']) {
      const { controller } = load({ MFA_SECRET: env, MFA_ENABLED: undefined });
      const { ctx, seen } = request({ code: totp(EXAMPLE_KEY), to: '/admin' });
      await controller.mfaVerify(ctx);
      assert.deepEqual(seen.cookies, [], 'the gate\'s cookie was set for a code of the public example key (MFA_SECRET ' + JSON.stringify(env) + ')');
      assert.equal(seen.redirected, undefined, 'it let the code of the public example key go on to the page');
      assert.match(String(ctx.body), SAYS_NOT_SET_IN_THE_ERROR);
    }
  });

  it('takes no code while no key is set: not one made from the example key, not one made from a key of no bytes', async () => {
    for (const env of [undefined, '', ' ', '!!!', EXAMPLE_KEY, ...EXAMPLE_KEY_WRITTEN]) {
      const { controller, mfa } = load({ MFA_SECRET: env });
      for (const key of [EXAMPLE_KEY, '', OWN_KEY]) {
        const { ctx, seen } = request({ code: totp(key), to: '/admin/content-manager' });
        await controller.mfaVerify(ctx);
        const what = `MFA_SECRET ${JSON.stringify(env)}, a code made from ${JSON.stringify(key)}`;
        assert.deepEqual(seen.cookies, [], 'the gate\'s cookie was set: ' + what);
        assert.equal(seen.redirected, undefined, 'it went on to the page: ' + what);
        assert.match(String(ctx.body), SAYS_NOT_SET_IN_THE_ERROR, 'it did not say why: ' + what);
        assert.equal(mfa.MFA_SECRET_SET, false);
      }
    }
  });

  it('takes a code made from the deployment\'s own key, sets the gate\'s cookie and goes on to the page asked, and no other', async () => {
    const { controller, mfa } = load({ MFA_SECRET: OWN_KEY });
    const good = request({ code: totp(OWN_KEY), to: '/admin/content-manager' });
    await controller.mfaVerify(good.ctx);
    assert.equal(good.seen.cookies.length, 1);
    assert.equal(good.seen.cookies[0][0], mfa.COOKIE_NAME);
    assert.equal(mfa.verifyCookie(good.seen.cookies[0][1]), true);
    assert.equal(good.seen.redirected, '/admin/content-manager');
    for (const code of [wrong(totp(OWN_KEY)), totp(EXAMPLE_KEY), '', '12345', 'abcdef']) {
      const bad = request({ code, to: '/admin' });
      await controller.mfaVerify(bad.ctx);
      assert.deepEqual(bad.seen.cookies, [], 'the cookie was set for ' + JSON.stringify(code));
      assert.equal(bad.seen.redirected, undefined);
      assert.doesNotMatch(String(bad.ctx.body), SAYS_NOT_SET_IN_THE_ERROR, 'a wrong code was answered as if no key were set');
    }
  });
});

describe('the page at /api/mfa', () => {
  const page = async (env: Record<string, string | undefined>) => {
    const { controller } = load(env);
    const { ctx } = request({}, { to: '/admin' });
    await controller.mfaPage(ctx);
    return String(ctx.body);
  };

  it('says the key is not set, and shows no key and no enrolment address, while none is set', async () => {
    for (const shown of ['true', 'false', undefined]) {
      for (const secret of [undefined, EXAMPLE_KEY, EXAMPLE_KEY.toLowerCase()]) {
        const html = await page({ MFA_SECRET: secret, MFA_SHOW_SECRET: shown });
        assert.match(html, new RegExp(NOT_SET));
        assert.doesNotMatch(html, /otpauth:\/\//);
        assert.ok(!html.toUpperCase().includes(EXAMPLE_KEY), 'the example key was on the page');
      }
    }
  });

  it('shows the enrolment key only when a key is set and the page is told to show it, as before', async () => {
    const shown = await page({ MFA_SECRET: OWN_KEY, MFA_SHOW_SECRET: 'true' });
    assert.ok(shown.includes(OWN_KEY) && shown.includes('otpauth://totp/'));
    const hidden = await page({ MFA_SECRET: OWN_KEY, MFA_SHOW_SECRET: 'false' });
    assert.ok(!hidden.includes(OWN_KEY) && !hidden.includes('otpauth://'));
    assert.doesNotMatch(hidden, new RegExp(NOT_SET));
  });
});

describe('the engine\'s log, while the gate is on and has no key', () => {
  it('says why once at every start, and nothing when a key is set or the gate is switched off', () => {
    const cases: [Record<string, string | undefined>, number][] = [
      [{ MFA_SECRET: undefined, MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: '', MFA_ENABLED: 'true' }, 1], [{ MFA_SECRET: '!!!', MFA_ENABLED: undefined }, 1],
      [{ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: EXAMPLE_KEY.toLowerCase(), MFA_ENABLED: 'true' }, 1],
      [{ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined }, 0], [{ MFA_SECRET: undefined, MFA_ENABLED: 'false' }, 0], [{ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: 'false' }, 0],
    ];
    for (const [env, expected] of cases) {
      const warned: string[] = [];
      load(env).mfa.noteMissingKey({ warn: (m: string) => warned.push(m) });
      assert.equal(warned.length, expected, JSON.stringify(env));
      for (const m of warned) assert.match(m, /MFA_SECRET is not set[\s\S]*MFA_ENABLED=false/);
    }
  });

  it('names the sample key among the reasons, so a deployment set to it learns why its codes are refused', async () => {
    const warned: string[] = [];
    load({ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: undefined }).mfa.noteMissingKey({ warn: (m: string) => warned.push(m) });
    const { controller } = load({ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: undefined });
    logged.length = 0;
    const code = totp(EXAMPLE_KEY);
    await controller.mfaVerify(request({ code, to: '/admin' }).ctx);
    assert.equal(warned.length, 1);
    assert.equal(logged.length, 1, 'one line for the code refused');
    for (const m of [...warned, ...logged]) {
      assert.match(m, /sample key/);
      assert.ok(!m.includes(code) && !m.includes(EXAMPLE_KEY), 'the log line held the code or the key');
    }
  });

  it('is asked at every start of the engine, before anything else of the start', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8').replace(/\r\n/g, '\n');
    const start = src.indexOf('async bootstrap(');
    assert.ok(start > 0);
    const body = src.slice(start);
    const call = body.indexOf('noteMissingKey(strapi.log)');
    assert.ok(call > 0, 'the start does not ask for the note');
    assert.ok(call < body.indexOf('warnIfTenantRelationMissingFromScoped(strapi)'), 'the note is not the first thing the start does');
  });

  it('says why again at each code refused for want of a key, and never what the code was', async () => {
    const { controller } = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });
    logged.length = 0;
    const codes = [totp(EXAMPLE_KEY), '123456', '654321'];
    for (const code of codes) await controller.mfaVerify(request({ code, to: '/admin' }).ctx);
    assert.equal(logged.length, codes.length, 'one line for each refused code');
    logged.forEach((m, i) => {
      assert.match(m, /code was refused/);
      assert.match(m, /MFA_SECRET is not set/);
      assert.ok(!m.includes(codes[i]), 'the log line held the code');
    });
  });

  it('keeps quiet about a wrong code where a key is set: that refusal is the code\'s, not the key\'s', async () => {
    const { controller } = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined });
    logged.length = 0;
    await controller.mfaVerify(request({ code: wrong(totp(OWN_KEY)), to: '/admin' }).ctx);
    assert.deepEqual(logged, []);
  });
});

describe('with no key set, the gate is as it was for everything but a code', () => {
  // read by the engine at each call, not when its module loads
  before(() => { process.env.WEBX_INTERNAL_SECRET = INTERNAL; });
  after(() => { delete process.env.WEBX_INTERNAL_SECRET; });
  const ask = async (path: string, headers: Record<string, string> = {}, method = 'GET') => {
    const { gate } = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });
    const seen = { next: false, redirected: undefined as string | undefined };
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])); // Koa's own: names in lower case
    const ctx: any = {
      path, method, headers: lower, request: { header: lower },
      cookies: { get: () => undefined }, redirect: (to: string) => { seen.redirected = to; }, status: 200, body: undefined,
    };
    await gate({}, {})(ctx, async () => { seen.next = true; });
    return { ctx, seen };
  };

  it('lets Studio\'s own server through on the internal secret: a call of the panel\'s API, and a service account\'s call that carries it', async () => {
    for (const [path, method] of [['/admin/login', 'POST'], ['/admin/users/me', 'GET'], ['/content-manager/collection-types/api::article.article', 'GET'], ['/upload/files', 'GET']]) {
      const { seen } = await ask(path, { 'X-Internal-Secret': INTERNAL, Authorization: 'Bearer a-service-account-token' }, method);
      assert.equal(seen.next, true, method + ' ' + path);
      assert.equal(seen.redirected, undefined);
    }
  });

  it('turns away a call with no evidence, and one that has a token and not the secret: 401 for the API, the page for a browser', async () => {
    for (const headers of [{}, { Authorization: 'Bearer a-service-account-token' }, { 'X-Internal-Secret': 'not-the-secret', Authorization: 'Bearer a-token' }]) {
      const api = await ask('/admin/users/me', headers);
      assert.equal(api.seen.next, false, JSON.stringify(headers));
      assert.equal(api.ctx.status, 401);
      const page = await ask('/admin/content-manager', { ...headers, Accept: 'text/html' });
      assert.equal(page.seen.next, false);
      assert.match(String(page.seen.redirected), /^\/api\/mfa\?to=/);
    }
  });

  it('leaves /api/ and /uploads/ to the routes themselves, as before', async () => {
    for (const path of ['/api/mfa', '/api/articles', '/uploads/a.png']) assert.equal((await ask(path)).seen.next, true, path);
  });

  it('says to the routes under /api/ that ask for evidence what it still takes: the secret, and no code', () => {
    const { mfa } = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });
    const ctx = (headers: Record<string, string>) => ({ request: { header: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) } });
    assert.deepEqual(mfa.gateEvidence(ctx({ 'X-Internal-Secret': INTERNAL })), { by: 'secret', headers: { 'X-Internal-Secret': INTERNAL } });
    assert.equal(mfa.gateEvidence(ctx({})), null);
    assert.equal(mfa.gateEvidence(ctx({ Authorization: 'Bearer a-token' })), null);
  });
});
