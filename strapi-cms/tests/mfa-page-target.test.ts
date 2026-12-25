// The gate's code page (GET /api/mfa, and the page POST /api/mfa/verify answers with) carries the place to go on to in its address (?to=) and in
// a hidden field of its form, and a request can put anything there. The page takes it as a path of this site under /admin, or falls back to
// /admin, and writes it into the form as text: markup in it stays text, and nothing in it leaves the site or the panel. The redirect after a right
// code goes to the same place and no other. Run against the controller itself, with requests made by hand; nothing here reaches a network.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminTarget, escapeAttribute } from '../src/utils/admin-target';
import { totp } from '../src/utils/totp';

const OWN_KEY = 'E3HYL4LFHSMZ56GKQAK65UYJHPHHQZ2Z'; // a key of 20 random bytes, made for this test
(globalThis as any).strapi = { log: { warn: () => {}, info: () => {}, error: () => {} } };

function load(env: Record<string, string | undefined>): any {
  const keep = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const ids = ['../src/utils/mfa', '../src/utils/totp', '../src/api/security/controllers/security'].map((i) => require.resolve(i));
  const saved = ids.map((i) => require.cache[i]);
  ids.forEach((i) => delete require.cache[i]);
  try { return require('../src/api/security/controllers/security').default; }
  finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    ids.forEach((i, n) => { if (saved[n]) require.cache[i] = saved[n]; else delete require.cache[i]; });
  }
}

/** the markup a page of this kind could be made to carry: it closes the field and adds a tag that sends the browser to another site */
const MARKUP = '/admin"><meta/http-equiv=refresh/content="0;url=https:/evil.example"><x y="';
const PLAIN = [
  '/admin', '/admin/', '/admin?x=1', '/admin#/a', '/admin/content-manager', '/admin/plugins/upload?pageSize=10&sort=name:ASC',
  '/admin/content-manager/collection-types/api::article.article?page=1&pageSize=10&sort=title:ASC', "/admin/it's-a-name", '/admin/a...b', '/admin/.hidden',
  '/admin/settings/users/1?filters[$and][0][email][$contains]=a',
];

describe('the place the code page goes on to', () => {
  it('is a plain path of this site under /admin, as it was given', () => {
    for (const p of PLAIN) assert.equal(adminTarget(p), p);
  });

  it('is /admin for anything that is not one: another site, another path, a second slash, a backslash, a dot segment', () => {
    const refused = [
      'https://evil.example/admin', 'http:/evil.example', '//evil.example', '//admin', '/\\evil.example', 'javascript:alert(1)', 'data:text/html,x', 'evil.example/admin', 'admin',
      '/administrator', '/adminx', '/Admin', '/ADMIN/users', '/api/mfa', '/', '', ' /admin', '/admin//evil.example', '/admin/x//y', '/admin?u=http://evil.example',
      '/admin\\evil', '/admin/..\\x', '/admin/..', '/admin/../x', '/admin/./x', '/admin/%2e%2e/x', '/admin/.%2E/x', '/admin/%2E/', '/admin?a=/..#', '/admin/x/..?a=1',
    ];
    for (const p of refused) assert.equal(adminTarget(p), '/admin', JSON.stringify(p));
  });

  it('is /admin for a character a browser would not send as it is, markup, and what is not a text', () => {
    const refused = [
      '/admin\r\nSet-Cookie: gate=1', '/admin\n', '/admin\r', '/admin\t', '/admin\u0000', '/admin\u007f', '/admin x', '/admin\u00a0', '/admin/\u0e01', '/admin\u2028',
      MARKUP, '/admin<', '/admin>', '/admin"', '/admin/<script>alert(1)</script>', '/admin/' + 'a'.repeat(2048),
    ];
    for (const p of refused) assert.equal(adminTarget(p), '/admin', JSON.stringify(p).slice(0, 80));
    for (const p of [undefined, null, 5, true, {}, [], ['/admin/x'], ['/admin/x', '/admin/y'], { toString: () => '/admin/x' }]) assert.equal(adminTarget(p as any), '/admin', String(typeof p));
    assert.equal(adminTarget('/admin/' + 'a'.repeat(2040)), '/admin/' + 'a'.repeat(2040), 'a place as long as the page takes was refused');
  });

  it('is written into an attribute as text', () => {
    assert.equal(escapeAttribute('a&b<c>"d\'e'), 'a&amp;b&lt;c&gt;&quot;d&#39;e');
    assert.equal(escapeAttribute('/admin/x?a=1&b=2'), '/admin/x?a=1&amp;b=2');
    assert.equal(escapeAttribute('&amp;'), '&amp;amp;', 'what is already an entity is text too');
  });
});

describe('the page at /api/mfa', () => {
  const hidden = (html: string) => {
    const fields = [...html.matchAll(/<input type="hidden" name="to" value="([^"]*)">/g)];
    assert.equal(fields.length, 1, 'the form has one hidden field for the place to go on to');
    return fields[0][1];
  };
  const shows = async (controller: any, to: unknown) => {
    const ctx: any = { query: { to }, type: '', body: undefined };
    await controller.mfaPage(ctx);
    return String(ctx.body);
  };
  const keyed = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined, MFA_SHOW_SECRET: 'false' });
  const keyless = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });

  it('writes a plain place into the form as it is given, with an & as an entity', async () => {
    for (const controller of [keyed, keyless]) {
      for (const p of PLAIN) assert.equal(hidden(await shows(controller, p)), escapeAttribute(p), p);
    }
    assert.equal(hidden(await shows(keyed, '/admin/x?a=1&b=2')), '/admin/x?a=1&amp;b=2');
  });

  it('writes /admin and no markup when the place holds markup, whether or not the gate has a key', async () => {
    for (const controller of [keyed, keyless]) {
      for (const to of [MARKUP, '/admin"><script>alert(1)</script>', '/admin"onfocus="alert(1)', '"><img/src=x/onerror=alert(1)>', '/admin\r\n<meta http-equiv=refresh content="0;url=https://evil.example">']) {
        const html = await shows(controller, to);
        assert.equal(hidden(html), '/admin', JSON.stringify(to));
        assert.ok(!/http-equiv|<script|<img|onfocus|onerror|evil\.example/i.test(html), 'the page carried what the place held: ' + JSON.stringify(to));
        assert.equal([...html.matchAll(/<input /g)].length, 2, 'the page has the form\'s two fields and no more');
        assert.equal([...html.matchAll(/<meta /g)].length, 2, 'the page has its own two meta tags and no more');
      }
    }
  });

  it('writes /admin when the address brings the place twice or not at all', async () => {
    assert.equal(hidden(await shows(keyed, ['/admin/a', '/admin/b'])), '/admin');
    assert.equal(hidden(await shows(keyed, undefined)), '/admin');
  });
});

describe('the sign-in at /api/mfa/verify', () => {
  const verify = async (controller: any, body: any) => {
    const seen = { cookies: [] as any[], redirected: undefined as string | undefined };
    const ctx: any = { request: { body }, query: {}, type: '', body: undefined, cookies: { set: (...a: any[]) => seen.cookies.push(a) }, redirect: (to: string) => { seen.redirected = to; } };
    await controller.mfaVerify(ctx);
    return { ctx, seen };
  };
  const keyed = load({ MFA_SECRET: OWN_KEY, MFA_ENABLED: undefined, MFA_SHOW_SECRET: 'false' });
  const keyless = load({ MFA_SECRET: undefined, MFA_ENABLED: undefined });

  it('goes on to a plain place under /admin after a right code, and to /admin after any other', async () => {
    for (const p of PLAIN) {
      const { seen } = await verify(keyed, { code: totp(OWN_KEY), to: p });
      assert.equal(seen.cookies.filter((c: any[]) => c[0] === 'webx_mfa').length, 1, 'the gate\'s cookie');
      assert.equal(seen.redirected, p);
    }
    for (const to of ['https://evil.example/admin', '//evil.example', '/\\evil.example', '/administrator', '/admin//evil.example', '/admin/../api', MARKUP, '/admin\r\nSet-Cookie: x=1', '/admin\u0000', undefined, ['/admin/x']]) {
      const { seen } = await verify(keyed, { code: totp(OWN_KEY), to });
      assert.equal(seen.cookies.filter((c: any[]) => c[0] === 'webx_mfa').length, 1, 'the gate\'s cookie was not set for a right code');
      assert.equal(seen.redirected, '/admin', 'went on to ' + JSON.stringify(to));
    }
  });

  it('answers a wrong code, and any code while no key is set, with a page that writes the place as text', async () => {
    for (const [controller, code] of [[keyed, '000000'], [keyless, totp(OWN_KEY)]] as [any, string][]) {
      const { ctx, seen } = await verify(controller, { code, to: MARKUP });
      assert.deepEqual(seen.cookies, []);
      assert.equal(seen.redirected, undefined);
      const html = String(ctx.body);
      assert.ok(!/http-equiv|evil\.example/i.test(html), 'the page carried the place\'s markup');
      assert.match(html, /<input type="hidden" name="to" value="\/admin">/);
    }
    const { ctx } = await verify(keyed, { code: '000000', to: '/admin/x?a=1&b=2' });
    assert.match(String(ctx.body), /<input type="hidden" name="to" value="\/admin\/x\?a=1&amp;b=2">/);
  });
});
