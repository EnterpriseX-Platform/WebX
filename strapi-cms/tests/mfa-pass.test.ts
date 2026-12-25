// A browser that passed the engine's second-factor gate keeps a pass for ninety days (utils/mfa.ts): a cookie of its own, sent only to the
// code page and signed with a key made from the gate cookie's secret and the gate's key, under a label of its own. With a good pass the page
// takes the browser's codes whatever other clients sent: its wrong codes count toward neither the ceiling of all clients nor the ten tries
// of its address, and each pass has five wrong codes in ten minutes of its own. A code gives a new pass once. Run against the modules
// themselves, with a mock clock; nothing here reaches a network or Strapi.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { totp } from '../src/utils/totp';

const KEY = 'E3HYL4LFHSMZ56GKQAK65UYJHPHHQZ2Z'; // the tests' key of 20 random bytes (tests/mfa-secret.test.ts), made for them
const COOKIE_SECRET = 'a-cookie-secret-made-for-this-test';
const DAY = 24 * 3600 * 1000;
const STEP = 30 * 1000; // the time step of a code
// a key of random bytes, made at each run, in base32
const b32 = (buf: Buffer) => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let s = '', v = 0, n = 0; for (const x of buf) { v = (v << 8) | x; n += 8; while (n >= 5) { s += a[(v >>> (n - 5)) & 31]; n -= 5; } } return s; };
// Strapi's own global, which the controller logs through: what it was told to say, kept for the tests that read it
const logged: string[] = [];
(globalThis as any).strapi = { log: { warn: (message: string) => { logged.push(message); }, info: () => {}, error: () => {} } };

function load(env: Record<string, string | undefined> = {}): { mfa: any; controller: any; limiter: any } {
  const all: Record<string, string | undefined> = { MFA_SECRET: KEY, MFA_ENABLED: undefined, MFA_COOKIE_SECRET: COOKIE_SECRET, TRUST_PROXY: undefined, ...env };
  const keep = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(all)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const ids = ['../src/utils/mfa', '../src/utils/totp', '../src/utils/client-address', '../src/api/security/controllers/security', '../src/middlewares/rate-limit']
    .map((i) => require.resolve(i));
  const saved = ids.map((i) => require.cache[i]);
  ids.forEach((i) => delete require.cache[i]);
  try {
    return { mfa: require('../src/utils/mfa'), controller: require('../src/api/security/controllers/security').default, limiter: require('../src/middlewares/rate-limit').default({}, {}) };
  } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    ids.forEach((i, n) => { if (saved[n]) require.cache[i] = saved[n]; else delete require.cache[i]; });
  }
}

// a code sent to the code page as the page's form sends it, with the pass the browser holds for the page, if any
async function send(controller: any, code: string, pass?: string) {
  const seen = { cookies: [] as any[], redirected: undefined as string | undefined, headers: {} as Record<string, string> };
  const ctx: any = {
    request: { body: { code, to: '/admin' }, header: pass === undefined ? {} : { cookie: 'webx_mfa_pass=' + pass } },
    query: {}, type: '', body: undefined, status: undefined,
    cookies: { set: (...a: any[]) => seen.cookies.push(a) },
    redirect: (to: string) => { seen.redirected = to; },
    set: (name: string, value: string) => { seen.headers[name] = value; },
  };
  await controller.mfaVerify(ctx);
  return { ctx, seen };
}
const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
const names = (r: { seen: { cookies: any[] } }) => r.seen.cookies.map((c: any[]) => c[0]);
// the pass a browser is given at a right code: the clock moves on to the next time step first, since a code gives a new pass once
async function passFor(t: any, controller: any): Promise<string> {
  t.mock.timers.tick(STEP);
  const r = await send(controller, totp(KEY));
  assert.equal(r.seen.redirected, '/admin');
  const given = r.seen.cookies.find((c: any[]) => c[0] === 'webx_mfa_pass');
  assert.ok(given, 'a right code gave no pass');
  return given[1];
}
// thirty wrong codes from browsers with no pass: the page is closed to them
async function close(mfa: any, controller: any) {
  for (let i = 0; i < mfa.MAX_WRONG_CODES; i++) await send(controller, wrong(totp(KEY)));
  assert.equal(mfa.codePageOpen(), false);
}

describe('the pass of a browser that passed the gate', () => {
  it('is given at a right code, with the gate\'s cookie: for ninety days, to the code page only, out of reach of scripts and of other sites', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load();
    const r = await send(controller, totp(KEY));
    assert.deepEqual(names(r), [mfa.COOKIE_NAME, 'webx_mfa_pass']);
    const [, value, options] = r.seen.cookies[1];
    assert.deepEqual({ path: options.path, httpOnly: options.httpOnly, sameSite: options.sameSite, maxAge: options.maxAge },
      { path: '/api/mfa', httpOnly: true, sameSite: 'strict', maxAge: 90 * DAY });
    assert.match(value, /^\d{13}\.[0-9a-f]{32}\.[0-9a-f]{32}$/);
    assert.equal(Number(value.split('.')[0]), Date.now() + 90 * DAY, 'it runs out in ninety days');
    assert.ok(mfa.verifyPass(value));
    assert.equal((await send(controller, wrong(totp(KEY)))).seen.cookies.length, 0, 'a wrong code gave a cookie');
    const other = await passFor(t, controller);
    assert.notEqual(other.split('.')[1], value.split('.')[1], 'two browsers were given the same pass');
  });

  it('lets its browser in while the page is closed to everyone else, and its wrong codes leave the page as it is', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load();
    const pass = await passFor(t, controller);
    await close(mfa, controller);
    assert.equal((await send(controller, totp(KEY))).ctx.status, 429, 'a right code with no pass was taken while the page was closed');
    logged.length = 0;
    const code = wrong(totp(KEY));
    const bad = await send(controller, code, pass);
    assert.equal(bad.ctx.status, undefined, 'a wrong code with a pass was answered 429: the closing held the pass');
    assert.match(String(bad.ctx.body), /รหัสไม่ถูกต้อง/);
    assert.equal(bad.seen.cookies.length, 0, 'a wrong code with a pass gave a cookie: the pass was given again without a right code');
    const id = pass.split('.')[1];
    assert.equal(logged.length, 1, 'one line for the wrong code: ' + logged.join(' | '));
    assert.ok(logged[0].includes('with the pass ' + id.slice(0, 8) + ': 1 of the 5 that one pass may send in ten minutes'), logged[0]);
    assert.ok(!logged[0].includes(id) && !logged[0].includes(code), 'the log names the whole pass or the code');
    assert.equal(mfa.codePageOpen(), false);
    const good = await send(controller, totp(KEY), pass);
    assert.equal(good.seen.redirected, '/admin', 'a right code with a pass was refused while the page was closed');
    assert.equal(mfa.verifyCookie(good.seen.cookies[0][1]), true);
  });

  it('keeps its wrong codes out of the thirty of all clients: six passes, five wrong codes each, and the page stays open', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load();
    const passes: string[] = [];
    for (let i = 0; i < 6; i++) passes.push(await passFor(t, controller));
    for (const pass of passes) for (let i = 0; i < 5; i++) assert.equal((await send(controller, wrong(totp(KEY)), pass)).ctx.status, undefined);
    assert.equal(mfa.codePageOpen(), true, 'the wrong codes of passes closed the page');
    assert.equal((await send(controller, totp(KEY))).seen.redirected, '/admin', 'a right code with no pass was refused');
  });

  it('has five wrong codes in ten minutes of its own: past them its browser waits, right code or not, and another pass does not', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load();
    assert.equal(mfa.MAX_PASS_WRONG_CODES, 5);
    const one = await passFor(t, controller), two = await passFor(t, controller);
    for (let i = 1; i <= 5; i++) {
      assert.equal((await send(controller, wrong(totp(KEY)), one)).ctx.status, undefined, 'wrong code ' + i);
      t.mock.timers.tick(60 * 1000);
    }
    const sixth = await send(controller, totp(KEY), one);
    assert.equal(sixth.ctx.status, 429, 'a pass sent a sixth code in ten minutes');
    assert.equal(sixth.seen.cookies.length, 0);
    assert.match(String(sixth.ctx.body), /ยังไม่รับรหัสจากเครื่องนี้/);
    assert.equal(sixth.seen.headers['Retry-After'], '300', 'Retry-After ' + sixth.seen.headers['Retry-After'] + ': its first wrong code is ten minutes old in five minutes');
    assert.equal((await send(controller, totp(KEY), two)).seen.redirected, '/admin', 'another pass was held by the first one\'s count');
    t.mock.timers.tick(5 * 60 * 1000 - 1000);
    assert.equal((await send(controller, totp(KEY), one)).ctx.status, 429, 'a second before its oldest wrong code is ten minutes old');
    t.mock.timers.tick(1000);
    // its oldest wrong code is ten minutes old: one more is taken, and the window slides on from the second
    assert.equal((await send(controller, wrong(totp(KEY)), one)).ctx.status, undefined, 'its oldest wrong code was ten minutes old and the pass still waited');
    const next = await send(controller, totp(KEY), one);
    assert.equal(next.ctx.status, 429, 'the window did not slide: a pass sent a sixth code in ten minutes');
    assert.equal(next.seen.headers['Retry-After'], '60', 'Retry-After ' + next.seen.headers['Retry-After'] + ': its second wrong code is ten minutes old in a minute');
    t.mock.timers.tick(60 * 1000);
    assert.equal((await send(controller, totp(KEY), one)).seen.redirected, '/admin');
  });

  it('is given again at a right code with the same id, ninety days from then, so that its count goes on', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { controller } = load();
    const first = await passFor(t, controller);
    for (let i = 0; i < 3; i++) await send(controller, wrong(totp(KEY)), first);
    t.mock.timers.tick(60 * 1000);
    const r = await send(controller, totp(KEY), first);
    const again = r.seen.cookies.find((c: any[]) => c[0] === 'webx_mfa_pass')[1];
    assert.equal(again.split('.')[1], first.split('.')[1], 'the pass was given a new id');
    assert.equal(Number(again.split('.')[0]), Date.now() + 90 * DAY);
    for (let i = 0; i < 2; i++) assert.equal((await send(controller, wrong(totp(KEY)), again)).ctx.status, undefined);
    assert.equal((await send(controller, totp(KEY), again)).ctx.status, 429, 'the pass given again started a count of its own');
    assert.equal((await send(controller, totp(KEY), first)).ctx.status, 429, 'the earlier cookie of the same pass had a count of its own');
  });

  it('is given once for each code, to the first browser that brings it: the same code again passes the gate with no pass, while a browser with its pass is given it again', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 60_000_000 * STEP + 5_000 }); // five seconds into a time step
    const { mfa, controller } = load();
    const code = totp(KEY);
    const first = await send(controller, code);
    assert.deepEqual(names(first), [mfa.COOKIE_NAME, 'webx_mfa_pass']);
    const pass = first.seen.cookies[1][1];
    for (let i = 0; i < 3; i++) {
      const again = await send(controller, code);
      assert.equal(again.seen.redirected, '/admin', 'the same code again did not pass the gate');
      assert.deepEqual(names(again), [mfa.COOKIE_NAME], 'the same code gave a second pass');
    }
    // the code is still taken in the next time step, and gives no pass there either
    t.mock.timers.tick(STEP);
    assert.deepEqual(names(await send(controller, code)), [mfa.COOKIE_NAME], 'the code gave a second pass in the next step');
    // a browser that brings its pass is given it again, with that code too
    const renewed = await send(controller, code, pass);
    assert.deepEqual(names(renewed), [mfa.COOKIE_NAME, 'webx_mfa_pass'], 'a browser with its pass was not given it again');
    assert.equal(renewed.seen.cookies[1][1].split('.')[1], pass.split('.')[1]);
    // the next step's own code gives one new pass
    const next = await send(controller, totp(KEY));
    assert.deepEqual(names(next), [mfa.COOKIE_NAME, 'webx_mfa_pass'], 'the next code gave no pass');
    assert.notEqual(next.seen.cookies[1][1].split('.')[1], pass.split('.')[1]);
    assert.deepEqual(names(await send(controller, totp(KEY))), [mfa.COOKIE_NAME], 'the next code gave a second pass');
    // a code that a browser with its pass brings first is given to no one else as a new pass
    t.mock.timers.tick(STEP);
    const fresh = totp(KEY);
    const own = await send(controller, fresh, pass);
    assert.deepEqual(names(own), [mfa.COOKIE_NAME, 'webx_mfa_pass'], 'a browser with its pass was not given it again');
    assert.equal(own.seen.cookies[1][1].split('.')[1], pass.split('.')[1]);
    assert.deepEqual(names(await send(controller, fresh)), [mfa.COOKIE_NAME], 'a code that a browser with its pass brought first gave a new pass after it');
  });

  it('remembers a time step only while its code is taken', (t) => {
    const s = 60_000_000;
    t.mock.timers.enable({ apis: ['Date'], now: s * STEP });
    const { mfa } = load();
    assert.equal(mfa.newPassFor(s), true);
    assert.equal(mfa.newPassFor(s), false);
    t.mock.timers.tick(STEP); // the next step, in which the code of step s is still taken
    assert.equal(mfa.newPassFor(s), false, 'a step was forgotten while its code is still taken');
    assert.equal(mfa.newPassFor(s + 2), true); // the code of the step after next is taken already
    t.mock.timers.tick(STEP - 1); // the last millisecond in which the code of step s is taken
    assert.equal(mfa.newPassFor(s), false, 'a step was forgotten before its code stopped being taken');
    t.mock.timers.tick(1); // no code of step s is taken now
    assert.equal(mfa.newPassFor(s + 3), true);
    assert.equal(mfa.stepsRemembered(), 2, 'a step was kept after its code stopped being taken');
    for (let i = 4; i < 100; i++) { t.mock.timers.tick(STEP); mfa.newPassFor(s + i); }
    assert.ok(mfa.stepsRemembered() <= 3, 'the record grew with the steps: ' + mfa.stepsRemembered());
  });

  it('is void once the gate\'s key changes, and kept when the same key is written another way', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa } = load();
    const pass = mfa.signPass(Date.now() + DAY);
    const id = pass.split('.')[1];
    assert.equal(mfa.verifyPass(pass), id);
    assert.equal(load({ MFA_SECRET: b32(crypto.randomBytes(20)) }).mfa.verifyPass(pass), null, 'a pass outlived a change of the key');
    assert.equal(load({ MFA_SECRET: KEY + 'AAAAAAAA' }).mfa.verifyPass(pass), null, 'a pass outlived the key with zero bytes after it');
    assert.equal(load({ MFA_COOKIE_SECRET: 'another-cookie-secret' }).mfa.verifyPass(pass), null, 'a pass outlived a change of the cookie secret');
    const written = KEY.toLowerCase().replace(/(.{4})/g, '$1 ').trim() + '====';
    assert.equal(load({ MFA_SECRET: written }).mfa.verifyPass(pass), id, 'the same key in lower case, with spaces and padding, voided the pass');
  });

  it('is taken only as the gate wrote it: a changed, made-up, run-out or foreign one is no pass, and a pass is no gate cookie', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa, controller } = load();
    const pass = await passFor(t, controller);
    const [exp, id, sig] = pass.split('.');
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === '0' ? '1' : '0') + s.slice(i + 1);
    const elsewhere = load({ MFA_COOKIE_SECRET: 'another-engine' }).mfa;
    const otherKey = load({ MFA_SECRET: b32(crypto.randomBytes(20)) }).mfa;
    const notPasses: Record<string, string> = {
      'its signature changed': [exp, id, flip(sig, 31)].join('.'),
      'its id changed': [exp, flip(id, 0), sig].join('.'),
      'its time changed': [String(Number(exp) + 1), id, sig].join('.'),
      'more after it': pass + '.x',
      'its signature in upper case': [exp, id, sig.toUpperCase()].join('.'),
      'a character short': pass.slice(0, -1),
      'run out': mfa.signPass(Date.now() - 1),
      'another engine\'s': elsewhere.signPass(Date.now() + DAY),
      'made under another key': otherKey.signPass(Date.now() + DAY),
      'the gate\'s cookie': mfa.signCookie(Date.now() + 3600 * 1000),
      'an id of other characters': mfa.signPass(Date.now() + DAY, 'z'.repeat(32)),
      'empty': '',
    };
    for (const [what, value] of Object.entries(notPasses)) assert.equal(mfa.verifyPass(value), null, what + ' was taken for a pass');
    await close(mfa, controller);
    for (const [what, value] of Object.entries(notPasses)) {
      assert.equal((await send(controller, totp(KEY), value)).ctx.status, 429, what + ' let a browser past the closed page');
    }
    assert.equal(mfa.verifyCookie(pass), false, 'a pass was taken for the gate\'s cookie');
    assert.equal(mfa.gateEvidence({ request: { header: { cookie: 'webx_mfa=' + pass } } }), null, 'a pass under the gate cookie\'s name was evidence for the gate');
    assert.equal(mfa.gateEvidence({ request: { header: { cookie: 'webx_mfa_pass=' + pass } } }), null, 'a pass was evidence for the gate');
    assert.equal((await send(controller, totp(KEY), pass)).seen.redirected, '/admin', 'the pass itself');
  });

  it('is forgotten by the count once it has had no wrong code for ten minutes, at most once a minute', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { mfa } = load();
    for (let i = 0; i < 100; i++) mfa.countPassWrongCode(i.toString(16).padStart(32, '0'));
    assert.equal(mfa.passesCounted(), 100);
    t.mock.timers.tick(10 * 60 * 1000 - 1);
    mfa.passWait('f'.repeat(32));
    assert.equal(mfa.passesCounted(), 100, 'a pass was forgotten before ten minutes');
    t.mock.timers.tick(1);
    mfa.passWait('f'.repeat(32));
    assert.equal(mfa.passesCounted(), 100, 'the count was walked twice within a minute');
    t.mock.timers.tick(60 * 1000);
    mfa.passWait('f'.repeat(32));
    assert.equal(mfa.passesCounted(), 0, 'passes with no wrong code for ten minutes were kept');
  });
});

describe('the limiter, with a pass', () => {
  // a POST from one address as the limiter sees it (TRUST_PROXY unset: the address of the connection)
  async function post(limiter: any, cookie?: string, path = '/api/mfa/verify') {
    const header: Record<string, string> = cookie === undefined ? {} : { cookie };
    const ctx: any = { method: 'POST', path, request: { ip: '198.51.100.7', socket: { remoteAddress: '198.51.100.7' }, headers: header, header, body: {} },
      state: {}, set: () => {}, status: 404, body: undefined };
    let passed = false;
    await limiter(ctx, async () => { passed = true; });
    return { passed, status: ctx.status };
  }

  it('counts a browser that brings a good pass by its pass at the code page and not by its address, so that others at its address do not keep it out', async () => {
    const { mfa, limiter } = load();
    const pass = mfa.signPass(Date.now() + DAY);
    for (let i = 1; i <= 10; i++) assert.equal((await post(limiter)).passed, true, 'try ' + i + ' with no pass');
    assert.equal((await post(limiter)).status, 429, 'an eleventh try with no pass was let through');
    const made = pass.slice(0, -1) + (pass.endsWith('0') ? '1' : '0');
    assert.equal((await post(limiter, 'webx_mfa_pass=' + made)).status, 429, 'a made-up pass was let through');
    assert.equal((await post(limiter, 'webx_mfa_pass=' + mfa.signCookie(Date.now() + 3600 * 1000))).status, 429, 'the gate\'s cookie was taken for a pass');
    for (let i = 1; i <= 20; i++) assert.equal((await post(limiter, 'webx_mfa_pass=' + pass)).passed, true, 'try ' + i + ' with a pass was held by its address');
  });

  it('leaves a request that brings a pass to every other limit: the panel\'s sign-in and the public routes', async () => {
    const { mfa, limiter } = load();
    const cookie = 'webx_mfa_pass=' + mfa.signPass(Date.now() + DAY);
    for (let i = 1; i <= 10; i++) assert.equal((await post(limiter, cookie, '/admin/login')).passed, true, 'sign-in ' + i);
    assert.equal((await post(limiter, cookie, '/admin/login')).status, 429, 'a pass took the panel\'s sign-in out of its count');
    for (let i = 1; i <= 60; i++) assert.equal((await post(limiter, cookie, '/api/complaints')).passed, true, 'form ' + i);
    assert.equal((await post(limiter, cookie, '/api/complaints')).status, 429, 'a pass took the public routes out of their count');
  });
});
