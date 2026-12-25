// The engine's second-factor gate takes a code only against a key the deployment set for itself (MFA_SECRET). With none set it takes no code
// at all, whatever the code is made from: no key is shared by installations, a key of no bytes makes codes that anyone can make, and so do the
// sample key that TOTP documentation publishes and the other keys anyone can write, which count as none. The
// engine's log says why, once at every start and again, at most once a minute, at a code it refuses for want of a key, and names no code; Studio's own server
// and the engine's own calls (the internal secret) go through without a code. Run against the modules themselves, loaded again for each
// setting of the environment; nothing here reaches a network or Strapi.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { totp, verifyTOTP, hasKey, isSampleKey } from '../src/utils/totp';

const OWN_KEY = 'E3HYL4LFHSMZ56GKQAK65UYJHPHHQZ2Z'; // a key of 20 random bytes, made for this test
const OWN_KEY_128 = 'H4GJBF3O4N5GY2EOZ7ZRVNANXY'; // a key of 16 random bytes (128 bits, 26 characters), made for this test
const EXAMPLE_KEY = 'JBSWY3DPEHPK3PXP'; // a public example key, the same in every checkout, which no installation should check a code against
// the same key as a person might write it into .env: case, spaces, padding, hyphens
// and with zero bytes after it (`A`s in base32), which make the same codes: a few, and more than SHA-1's block of 64 bytes
const EXAMPLE_KEY_WRITTEN = [EXAMPLE_KEY.toLowerCase(), 'JBSW Y3DP EHPK 3PXP', 'JBSWY3DPEHPK3PXP======', 'jbswy3dp-ehpk3pxp', ' JBSWY3DPEHPK3PXP ', 'JBSWY3DPEHPK3PXP\n', 'JBSWY3DPEHPK3PXPA',
  'JBSWY3DPEHPK3PXPAAAAAAAA', 'jbswy3dpehpk3pxpaaaaaaaaaaaaaaaa', EXAMPLE_KEY + 'A'.repeat(120)];
const SHORT_KEY = 'SOIKY76UCV5UMVLN'; // a key of 10 random bytes (80 bits, 16 characters), as many guides make them: shorter than RFC 4226 allows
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
    for (const other of [OWN_KEY, EXAMPLE_KEY + EXAMPLE_KEY, 'JBSWY3DPEHPK3PXQ', 'JBSWY3DPEHPK3PX', 'AJBSWY3DPEHPK3PXP']) assert.equal(isSampleKey(other), false, other);
    for (const other of [OWN_KEY, OWN_KEY_128]) {
      assert.equal(hasKey(other), true, other + ' was refused as a key');
      assert.equal(load({ MFA_SECRET: other }).mfa.MFA_SECRET_SET, true, 'the gate refused ' + other);
    }
    assert.equal(isSampleKey(''), false);
  });

  it('is never shorter than 128 bits, not counting the zero bytes at its end, which make the same codes', () => {
    // 26 base32 characters are 16 bytes, 128 bits; 25 are 15
    assert.equal(hasKey(OWN_KEY_128), true);
    for (const short of [SHORT_KEY, OWN_KEY_128.slice(0, 25), 'JBSWY3DPEHPK3PXQ', 'AJBSWY3DPEHPK3PXP', 'MFRGGZDF']) {
      assert.equal(hasKey(short), false, short + ' is shorter than 128 bits');
      assert.equal(verifyTOTP(short, totp(short)), false, 'a code made from ' + short + ' was taken');
    }
    // zero bytes at the end make the same codes, and do not make a key longer
    assert.equal(totp(OWN_KEY + 'AAAAAAAA'), totp(OWN_KEY));
    assert.equal(hasKey(OWN_KEY + 'AAAAAAAA'), true, 'a key of its own with zero bytes after it is still that key');
    assert.equal(totp(SHORT_KEY + 'AAAAAAAAAAAAAAAA'), totp(SHORT_KEY));
    for (const padded of [SHORT_KEY + 'AAAAAAAAAAAAAAAA', SHORT_KEY + 'A'.repeat(120)]) assert.equal(hasKey(padded), false, 'a short key padded with zero bytes');
  });

  it('is never one of zero bytes only, however many: its codes are the codes of a key of none, or of a key anyone can write', () => {
    assert.equal(totp('A'.repeat(32)), totp(''), 'twenty zero bytes make the codes of an empty key');
    for (const zeros of ['A'.repeat(32), 'A'.repeat(52), 'a'.repeat(104), 'A'.repeat(200), 'AAAA AAAA AAAA AAAA AAAA AAAA AAAA AAAA']) {
      assert.equal(hasKey(zeros), false, zeros.length + ' characters of A');
      assert.equal(verifyTOTP(zeros, totp(zeros)), false);
      assert.equal(verifyTOTP(zeros, totp('')), false);
      assert.equal(load({ MFA_SECRET: zeros }).mfa.MFA_SECRET_SET, false);
    }
  });

  it('is no key anyone can write: a printed key anywhere, a part of itself twice, the order of the alphabet or of a keyboard\'s rows, bytes in steps, few different bytes', () => {
    const b32 = (buf: Buffer) => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let s = '', v = 0, n = 0; for (const x of buf) { v = (v << 8) | x; n += 8; while (n >= 5) { s += a[(v >>> (n - 5)) & 31]; n -= 5; } } return n > 0 ? s + a[(v << (5 - n)) & 31] : s; };
    const digits = (n: number) => Buffer.from('1234567890'.repeat(7).slice(0, n));
    // RFC 6238 prints this code for its key of 20 bytes at 59 seconds: the key the standards test with is the one below
    assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000, 30, 8), '94287082');
    const written = [
      'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', b32(digits(32)), b32(digits(64)), b32(digits(16)), b32(digits(26)), // the standards' key, whole or cut
      '7'.repeat(32), 'B'.repeat(32), 'AB'.repeat(16), '2345'.repeat(8), // one byte, or a run of a few, over and over
      EXAMPLE_KEY + EXAMPLE_KEY, EXAMPLE_KEY + EXAMPLE_KEY.slice(0, 10), // the sample key twice, or once and a part
      SHORT_KEY + SHORT_KEY, // a key of 80 random bits written twice: 160 bits long, 80 of them its own
      'A'.repeat(25) + '7', 'A'.repeat(20) + 'H4GJBF', // fewer than eight different bytes
      // a printed key with more after it or before it, starting on a byte or inside one
      b32(Buffer.concat([digits(20), Buffer.from([0x5a])])), b32(Buffer.concat([Buffer.from('password'), digits(10)])),
      EXAMPLE_KEY + 'H4GJBF3O4N', EXAMPLE_KEY + 'H4GJBF3O4N5GY2EO', 'XY' + EXAMPLE_KEY + 'H4GJBF3O4N5GY2EO', 'H4G' + 'GEZDGNBVGY3TQOJQ' + 'BF3O4N5GY2EO',
      // a key followed by a part of itself, starting on a byte or inside one
      SHORT_KEY + SHORT_KEY.slice(0, 10), OWN_KEY_128.slice(0, 17) + OWN_KEY_128.slice(0, 9), OWN_KEY.slice(0, 22) + OWN_KEY.slice(5, 15),
      // characters in the order of the base32 alphabet or of a keyboard's rows, forwards or backwards, whole or inside a key
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'QWERTYUIOPASDFGHJKLZXCVBNM', 'MNBVCXZLKJHGFDSAPOIUYTREWQ', '765432ZYXWVUTSRQPONMLKJIHG',
      'H4GJBF3O4N' + 'KLMNOPQRS' + 'Z7ZRVNANXY',
      // bytes that step up or down by one amount, or one byte eight times among others
      b32(Buffer.from(Array.from({ length: 16 }, (_, i) => i))), b32(Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1))), b32(Buffer.from('abcdefghijklmnop')),
      b32(Buffer.from(Array.from({ length: 16 }, (_, i) => 200 - 3 * i))), b32(Buffer.concat([Buffer.from('k7#Qz'), Buffer.alloc(8, 0x41), Buffer.from('m2!Rx9')])),
    ];
    // each of them is long enough: a pattern is what refuses it, not its length
    const bytesOf = (s: string) => { let bits = ''; for (const c of s.toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'); const b = (bits.match(/.{8}/g) || []).map((x) => parseInt(x, 2)); while (b.length && b[b.length - 1] === 0) b.pop(); return b.length; };
    for (const secret of written.slice(-20)) assert.ok(bytesOf(secret) >= 16, secret + ' is too short to test a pattern');
    for (const secret of written) {
      assert.equal(hasKey(secret), false, secret + ' is a key anyone can write');
      assert.equal(verifyTOTP(secret, totp(secret)), false, 'a code made from ' + secret + ' was taken');
      assert.equal(load({ MFA_SECRET: secret }).mfa.MFA_SECRET_SET, false, 'the gate took ' + secret + ' for a key');
    }
    // and random bytes are none of these: two thousand keys of 16 and of 20 random bytes are all keys
    for (let i = 0; i < 2000; i++) {
      const bytes = crypto.randomBytes(i % 2 ? 20 : 16);
      bytes[bytes.length - 1] |= 1; // a zero byte at its end would make a key of 16 bytes a key of 15
      assert.equal(hasKey(b32(bytes)), true, b32(bytes));
    }
    // the rules read a key as base32 does: case, spaces, padding and zero bytes after it change nothing
    for (const own of [OWN_KEY, OWN_KEY_128]) {
      for (const written of [own.toLowerCase(), own.replace(/(.{4})/g, '$1 '), own + '====', own + 'A'.repeat(40)]) assert.equal(hasKey(written), true, JSON.stringify(written));
    }
    // the shortest run of each kind that counts, and one shorter, which a key of its own may hold; each starting inside a character
    const r11 = Buffer.from([0x9c, 0x21, 0x7e, 0x55, 0x13, 0xa7, 0x40, 0x88, 0xd2, 0x6b, 0xf1]);
    const steps = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => 10 * (i + 1)));
    for (const [secret, taken] of [
      [b32(Buffer.concat([r11.subarray(0, 3), Buffer.from('Hello!'), Buffer.from([0xde, 0xad, 0xbe, 0xef]), r11.subarray(3, 8)])), false], // the sample key's bytes
      [b32(Buffer.concat([r11, r11.subarray(0, 6)])), false], [b32(Buffer.concat([r11, r11.subarray(0, 5)])), true], // six bytes twice; five
      [b32(Buffer.concat([r11.subarray(0, 5), steps(8), r11.subarray(5)])), false], [b32(Buffer.concat([r11.subarray(0, 5), steps(7), r11.subarray(5)])), true], // eight bytes in steps; seven
      ['H4GJBF3O4N' + 'KLMNOPQRS' + 'Z7ZRVNANXY', false], ['H4GJBF3O4N' + 'KLMNOPQR' + 'Z7ZRVNANXY', true], // nine characters in order; eight
      [OWN_KEY_128.slice(0, 17) + OWN_KEY_128.slice(0, 9), false], [OWN_KEY_128.slice(0, 18) + OWN_KEY_128.slice(0, 8), true], // nine characters twice; eight
      [b32(Buffer.from([0x9c, 0x21, 0x7e, 0x55, 0x13, 0xa7, 0x40, 0x7e, 0x13, 0x55, 0x7e, 0x9c, 0x7e, 0x7e, 0xa7, 0x7e])), false], // seven different bytes, and no run
      [b32(Buffer.from([0x9c, 0x21, 0x7e, 0x55, 0x13, 0xa7, 0x40, 0x88, 0x9c, 0x9c, 0x9c, 0x9c, 0x21, 0x9c, 0x9c, 0x9c])), true], // eight
    ] as [string, boolean][]) assert.equal(hasKey(secret), taken, secret + (taken ? ' was refused' : ' was taken'));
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
    for (const env of [undefined, '', ' ', '!!!', EXAMPLE_KEY, ...EXAMPLE_KEY_WRITTEN, SHORT_KEY, 'A'.repeat(32)]) {
      const { controller, mfa } = load({ MFA_SECRET: env });
      for (const key of [EXAMPLE_KEY, '', OWN_KEY, ...(env ? [env] : [])]) {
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
    assert.deepEqual(good.seen.cookies.map((c: any[]) => c[0]), [mfa.COOKIE_NAME, mfa.PASS_COOKIE_NAME], 'the gate\'s cookie and the pass');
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

  it('shows the enrolment key only when a key is set and the page is told to show it with MFA_SHOW_SECRET=true, whatever NODE_ENV says', async () => {
    for (const nodeEnv of [undefined, 'development', 'production', 'test']) {
      const shown = await page({ MFA_SECRET: OWN_KEY, MFA_SHOW_SECRET: 'true', NODE_ENV: nodeEnv });
      assert.ok(shown.includes(OWN_KEY) && shown.includes('otpauth://totp/'), 'NODE_ENV ' + nodeEnv);
      for (const told of ['false', undefined, '', '1', 'yes', 'TRUE']) {
        const hidden = await page({ MFA_SECRET: OWN_KEY, MFA_SHOW_SECRET: told, NODE_ENV: nodeEnv });
        assert.ok(!hidden.includes(OWN_KEY) && !hidden.includes('otpauth://'), 'the key was on the page with MFA_SHOW_SECRET ' + JSON.stringify(told) + ' and NODE_ENV ' + nodeEnv);
        assert.doesNotMatch(hidden, new RegExp(NOT_SET));
      }
    }
  });
});

describe('the engine\'s log, while the gate is on and has no key', () => {
  it('says why once at every start, and nothing when a key is set or the gate is switched off', () => {
    const cases: [Record<string, string | undefined>, number][] = [
      [{ MFA_SECRET: undefined, MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: '', MFA_ENABLED: 'true' }, 1], [{ MFA_SECRET: '!!!', MFA_ENABLED: undefined }, 1],
      [{ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: EXAMPLE_KEY.toLowerCase(), MFA_ENABLED: 'true' }, 1],
      [{ MFA_SECRET: SHORT_KEY, MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: 'JBSWY3DPEHPK3PXPAAAAAAAA', MFA_ENABLED: undefined }, 1], [{ MFA_SECRET: 'A'.repeat(32), MFA_ENABLED: undefined }, 1],
      [{ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined }, 0], [{ MFA_SECRET: undefined, MFA_ENABLED: 'false' }, 0], [{ MFA_SECRET: EXAMPLE_KEY, MFA_ENABLED: 'false' }, 0],
    ];
    for (const [env, expected] of cases) {
      const warned: string[] = [];
      load(env).mfa.noteMissingKey({ warn: (m: string) => warned.push(m) });
      assert.equal(warned.length, expected, JSON.stringify(env));
      for (const m of warned) assert.match(m, /MFA_SECRET is not set[\s\S]*MFA_ENABLED=false/);
    }
  });

  it('names the length among the reasons, so a deployment set to a short key learns why its codes are refused, and never the key', async () => {
    const warned: string[] = [];
    load({ MFA_SECRET: SHORT_KEY, MFA_ENABLED: undefined }).mfa.noteMissingKey({ warn: (m: string) => warned.push(m) });
    const { controller } = load({ MFA_SECRET: SHORT_KEY, MFA_ENABLED: undefined });
    logged.length = 0;
    const code = totp(SHORT_KEY);
    await controller.mfaVerify(request({ code, to: '/admin' }).ctx);
    assert.equal(warned.length, 1);
    assert.equal(logged.length, 1, 'one line for the code refused');
    for (const m of [...warned, ...logged]) {
      assert.match(m, /shorter than 128 bits/);
      assert.ok(!m.includes(code) && !m.includes(SHORT_KEY), 'the log line held the code or the key');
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

  it('says why again at a code refused for want of a key, at most once a minute however many come, and never what the code was', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { controller } = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });
    logged.length = 0;
    const codes = [totp(EXAMPLE_KEY), '123456', '654321', '111111'];
    for (let i = 0; i < 600; i++) {
      const r = request({ code: codes[i % 3], to: '/admin' });
      await controller.mfaVerify(r.ctx);
      assert.match(String(r.ctx.body), SAYS_NOT_SET_IN_THE_ERROR, 'the page says why at each code');
      t.mock.timers.tick(99); // six hundred codes in 59.4 seconds
    }
    assert.equal(logged.length, 1, 'one line for the codes of a minute');
    t.mock.timers.tick(60 * 1000 - 600 * 99);
    await controller.mfaVerify(request({ code: codes[3], to: '/admin' }).ctx);
    assert.equal(logged.length, 2, 'a line again a minute after the last');
    for (const m of logged) {
      assert.match(m, /code was refused/);
      assert.match(m, /MFA_SECRET is not set/);
      for (const code of codes) assert.ok(!m.includes(code), 'the log line held the code');
    }
  });

  it('says nothing of the key about a wrong code where a key is set: that refusal is the code\'s, and its line counts it and names the client, never the code', async () => {
    const { controller } = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined });
    logged.length = 0;
    const code = wrong(totp(OWN_KEY));
    const r = request({ code, to: '/admin' });
    r.ctx.request.ip = '203.0.113.9';
    await controller.mfaVerify(r.ctx);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[mfa\] a wrong code at the code page from 203\.0\.113\.9: 1 of the 30 /);
    assert.doesNotMatch(logged[0], /MFA_SECRET/);
    assert.ok(!logged[0].includes(code), 'the log line held the code');
    // an IPv6 client is named by the /64 it is counted under
    const v6 = request({ code, to: '/admin' });
    v6.ctx.request.ip = '2001:db8:7:1::99';
    await controller.mfaVerify(v6.ctx);
    assert.match(logged[1], /^\[mfa\] a wrong code at the code page from 2001:db8:7:1::\/64: 2 of the 30 /);
  });
});

describe('with no key set, the gate works as with a key for everything but a code', () => {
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

  it('leaves /api/ and /uploads/ to the routes themselves', async () => {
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

describe('the wrong codes the code page takes from all clients together', () => {
  // each client has ten tries in ten minutes of its own (middlewares/rate-limit.ts); a caller with many addresses has many clients' worth
  async function send(controller: any, code: string) {
    const r = request({ code, to: '/admin' });
    const headers: Record<string, string> = {};
    r.ctx.set = (name: string, value: string) => { headers[name] = value; };
    await controller.mfaVerify(r.ctx);
    return { ...r, headers };
  }

  it('are thirty in ten minutes: past them no code is taken, right or wrong, the log says so once, and no line names a code', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined });
    assert.equal(mfa.MAX_WRONG_CODES, 30);
    logged.length = 0;
    const sent: string[] = [];
    for (let i = 1; i <= 30; i++) {
      const code = wrong(totp(OWN_KEY));
      sent.push(code);
      const r = await send(controller, code);
      assert.equal(r.ctx.status, undefined, 'wrong code ' + i + ' was answered with the page');
      assert.deepEqual(r.seen.cookies, []);
      t.mock.timers.tick(1000);
    }
    for (const code of [totp(OWN_KEY), wrong(totp(OWN_KEY)), totp(OWN_KEY)]) {
      sent.push(code);
      const r = await send(controller, code);
      assert.equal(r.ctx.status, 429, 'a code was taken past thirty wrong ones');
      assert.deepEqual(r.seen.cookies, [], 'the gate\'s cookie was set past thirty wrong codes');
      assert.equal(r.seen.redirected, undefined);
      assert.match(String(r.ctx.body), /ยังไม่รับรหัส/);
      const wait = Number(r.headers['Retry-After']);
      assert.ok(wait > 560 && wait <= 600, 'Retry-After ' + r.headers['Retry-After'] + ': when the oldest wrong code is ten minutes old');
    }
    assert.equal(logged.filter((l) => /a wrong code at the code page/.test(l)).length, 30, 'one line for each wrong code');
    assert.equal(logged.filter((l) => /takes no code until/.test(l)).length, 1, 'one line for the closing');
    for (const code of sent) assert.ok(!logged.some((l) => l.includes(code)), 'the log names a code');
    // ten minutes after the first wrong code it is open again, and a right code is taken
    t.mock.timers.tick(10 * 60 * 1000 - 30 * 1000);
    const later = await send(controller, totp(OWN_KEY));
    assert.equal(later.seen.redirected, '/admin', 'a right code was refused once the oldest wrong code was ten minutes old');
    assert.equal(later.seen.cookies.length, 2, 'the gate\'s cookie and the pass');
  });

  it('count only wrong codes: right ones, however many, never close the page', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { controller } = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined });
    for (let i = 0; i < 29; i++) await send(controller, wrong(totp(OWN_KEY)));
    for (let i = 0; i < 100; i++) {
      const r = await send(controller, totp(OWN_KEY));
      assert.equal(r.seen.redirected, '/admin', 'right code ' + (i + 1) + ' was refused');
    }
  });

  it('are counted in a window that slides: the page opens again as the oldest wrong codes turn ten minutes old', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined });
    for (let i = 0; i < 29; i++) await send(controller, wrong(totp(OWN_KEY)));
    t.mock.timers.tick(5 * 60 * 1000);
    await send(controller, wrong(totp(OWN_KEY))); // the thirtieth, five minutes after the others
    assert.equal(mfa.codePageOpen(), false);
    t.mock.timers.tick(5 * 60 * 1000 - 1000); // a second before the first twenty-nine are ten minutes old
    assert.equal((await send(controller, totp(OWN_KEY))).ctx.status, 429);
    t.mock.timers.tick(1000);
    assert.equal(mfa.codePageOpen(), true, 'the twenty-nine are ten minutes old: one wrong code is left in the window');
    assert.equal((await send(controller, totp(OWN_KEY))).seen.redirected, '/admin');
  });
});
