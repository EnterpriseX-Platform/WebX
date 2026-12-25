// The address a request counts under and is logged under (utils/client-address.ts): the address the connection came from or, when TRUST_PROXY
// says that one or more reverse proxies of the operator's stand in front, the X-Forwarded-For entry the outermost of them added (that many
// places from the right), never one to its left, which the caller writes. Run against the module and the two middlewares that use it, with
// requests made by hand; the traffic log is run for real, in a folder of its own, to see what it writes. Nothing here reaches a network or Strapi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import rateLimit from '../src/middlewares/rate-limit';
import { addressFrom, addressText, clientAddress, countKey, entryAddress, limitKey, trustedProxies } from '../src/utils/client-address';

/** run `fn` with TRUST_PROXY set to `value` (not set at all when undefined), and put it back */
async function withProxy<T>(value: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const before = process.env.TRUST_PROXY;
  if (value === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before; }
}
/** a request from `peer` (the connection's address) that carries `forwarded` as X-Forwarded-For, in the request's `headers` or its `header` */
function reqOf(peer: string, forwarded?: string | string[], where: 'headers' | 'header' = 'headers') {
  const request: any = { ip: peer, socket: { remoteAddress: peer }, headers: {}, header: {} };
  if (forwarded !== undefined) request[where] = { 'x-forwarded-for': forwarded };
  return request;
}
const PEER = '10.0.0.5';

test('TRUST_PROXY: true is one proxy, a number is that many, and anything else is none', () => {
  for (const v of [undefined, null, '', ' ', 'false', 'FALSE', ' false ', '0', '00', '01', 'no', 'off', 'yes', 'on', '1x', 'x1', '-1', '1.5', '100', '999', 'truee', 'true1']) {
    assert.equal(trustedProxies(v), 0, JSON.stringify(v));
  }
  for (const v of ['true', 'TRUE', ' True ', '1', ' 1 ']) assert.equal(trustedProxies(v), 1, JSON.stringify(v));
  for (const n of [2, 3, 10, 99]) assert.equal(trustedProxies(String(n)), n);
});

test('an X-Forwarded-For entry is an address as a proxy writes it, bare, with a port or in brackets, or it is none', () => {
  const ok: [string, string][] = [
    ['203.0.113.7', '203.0.113.7'], [' 203.0.113.7 ', '203.0.113.7'], ['203.0.113.7:51234', '203.0.113.7'],
    ['2001:db8::7', '2001:db8::7'], ['2001:DB8::7', '2001:db8::7'], ['[2001:db8::7]', '2001:db8::7'], ['[2001:db8::7]:443', '2001:db8::7'],
    ['::1', '::1'], ['::ffff:203.0.113.7', '203.0.113.7'], ['[::ffff:203.0.113.7]:80', '203.0.113.7'],
    ['2001:0db8:0000:0000::0007', '2001:db8::7'], ['[2001:0DB8:0:0:0:0:0:7]:443', '2001:db8::7'], ['::ffff:cb00:7107', '203.0.113.7'],
    ['0:0:0:0:0:ffff:203.0.113.7', '203.0.113.7'], ['fe80::1%eth0', 'fe80::1'],
  ];
  for (const [entry, want] of ok) assert.equal(entryAddress(entry), want, entry);
  for (const entry of ['', ' ', 'unknown', '_hidden', 'localhost', '203.0.113', '203.0.113.256', '203.0.113.7.8', '203.0.113.7:abc', '203.0.113.7:1:2',
    '[2001:db8::7', '[2001:db8::7]x', '[203.0.113.7:80]', '<script>alert(1)</script>', '1.2.3.4 5.6.7.8', '0x7f.1', '::g', 'obfuscated']) {
    assert.equal(entryAddress(entry), null, JSON.stringify(entry));
  }
});

test('an address is written one way however it came: IPv6 in its short form, an IPv4 address in an IPv6 form as the IPv4 address', () => {
  const same: [string, string][] = [
    ['203.0.113.7', '203.0.113.7'], ['2001:db8::1', '2001:db8::1'], ['2001:0DB8:0:0:0:0:0:1', '2001:db8::1'], ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
    ['2001:db8:1:0:1:1:1:1', '2001:db8:1:0:1:1:1:1'], ['0:0:0:0:0:0:0:0', '::'], ['::0:1', '::1'], ['::ffff:1.2.3.4', '1.2.3.4'],
    ['::FFFF:0102:0304', '1.2.3.4'], ['0000:0000:0000:0000:0000:ffff:1.2.3.4', '1.2.3.4'], ['fe80::1%eth0', 'fe80::1'], ['64:ff9b::1.2.3.4', '64:ff9b::102:304'],
  ];
  for (const [text, want] of same) assert.equal(addressText(text), want, text);
  for (const none of ['', 'unknown', '1.2.3', '2001:db8::g', '[2001:db8::1]', '203.0.113.7:80']) assert.equal(addressText(none), null, JSON.stringify(none));
});

test('the per-address counts take an IPv4 address as it is and an IPv6 address by its /64, as Studio and webx-control do', () => {
  assert.equal(limitKey('203.0.113.7'), '203.0.113.7');
  assert.equal(limitKey('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(limitKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(limitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(limitKey('2001:0DB8:0001:0002:0:0:0:ffff'), '2001:db8:1:2::/64');
  assert.equal(limitKey('2001:db8:1:3::1'), '2001:db8:1:3::/64');
  assert.equal(limitKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(limitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  for (const none of ['', 'unknown', '?']) assert.equal(limitKey(none), none, JSON.stringify(none));
});

test('with TRUST_PROXY set, the connecting address it falls back on is written as an entry is', async () => {
  assert.equal(addressFrom('::ffff:10.0.0.5', undefined, 1), '10.0.0.5');
  assert.equal(addressFrom('::ffff:10.0.0.5', 'unknown', 1), '10.0.0.5');
  assert.equal(addressFrom('::ffff:10.0.0.5', 'unknown', 0), '::ffff:10.0.0.5', 'no proxy: the connecting address as it is');
  await withProxy('true', () => {
    assert.equal(countKey({ request: reqOf(PEER, '9.9.9.9, 2001:db8:1:2::77') }), '2001:db8:1:2::/64');
    assert.equal(countKey({ request: reqOf('2001:db8:9:9::5') }), '2001:db8:9:9::/64', 'no header: the connection\'s /64');
  });
  await withProxy(undefined, () => {
    assert.equal(clientAddress({ request: reqOf('2001:0db8:9:9::5') }), '2001:0db8:9:9::5', 'without TRUST_PROXY the address is the request\'s own ip, exactly');
    assert.equal(countKey({ request: reqOf('2001:0db8:9:9::5') }), '2001:db8:9:9::/64', 'and its count is by the /64 there too');
  });
});

test('one proxy in front: the last entry counts, whatever the caller wrote before it', () => {
  assert.equal(addressFrom(PEER, '203.0.113.7', 1), '203.0.113.7');
  assert.equal(addressFrom(PEER, '198.51.100.1, 203.0.113.7', 1), '203.0.113.7');
  assert.equal(addressFrom(PEER, '9.9.9.9, 8.8.8.8, 198.51.100.1, 203.0.113.7', 1), '203.0.113.7');
  for (const left of ['1.1.1.1', 'unknown', '<script>', '::1', '', ',,', '203.0.113.7:99']) {
    assert.equal(addressFrom(PEER, `${left}, 203.0.113.7`, 1), '203.0.113.7', JSON.stringify(left));
  }
  assert.equal(addressFrom(PEER, ['9.9.9.9', '203.0.113.7'], 1), '203.0.113.7', 'the header sent as two lines: the proxy\'s is the last');
});

test('more than one proxy in front: the entry the outer one added, that many places from the right', () => {
  assert.equal(addressFrom(PEER, '203.0.113.7, 10.1.1.1', 2), '203.0.113.7');
  assert.equal(addressFrom(PEER, '9.9.9.9, 203.0.113.7, 10.1.1.1', 2), '203.0.113.7');
  assert.equal(addressFrom(PEER, '1.1.1.1, 2.2.2.2, 3.3.3.3', 3), '1.1.1.1');
  assert.equal(addressFrom(PEER, '203.0.113.7', 2), PEER, 'the request did not pass through both proxies: too few entries');
  assert.equal(addressFrom(PEER, '9.9.9.9, 203.0.113.7', 3), PEER);
});

test('no proxy set, no header, an entry that is no address: the address the connection came from', () => {
  assert.equal(addressFrom(PEER, '203.0.113.7', 0), PEER);
  assert.equal(addressFrom(PEER, '203.0.113.7', NaN), PEER);
  for (const none of [undefined, null, '', ' ', ',', [] as string[]]) assert.equal(addressFrom(PEER, none, 1), PEER, JSON.stringify(none));
  assert.equal(addressFrom(PEER, 'unknown', 1), PEER);
  assert.equal(addressFrom(PEER, '203.0.113.7, unknown', 1), PEER, 'the entry that counts is the last, and it is no address');
});

test('without TRUST_PROXY the header is never read: the address is the one the connection came from', async () => {
  for (const setting of [undefined, '', 'false', '0', 'nonsense']) {
    await withProxy(setting, () => {
      assert.equal(clientAddress({ request: reqOf(PEER, '203.0.113.7') }), PEER, String(setting));
      assert.equal(clientAddress({ request: reqOf(PEER, '1.1.1.1, 203.0.113.7') }), PEER, String(setting));
    });
  }
  await withProxy(undefined, () => {
    assert.equal(clientAddress({ request: {} }), '');
    assert.equal(clientAddress({}), '');
    assert.equal(clientAddress(undefined), '');
  });
});

test('with TRUST_PROXY set the address is the entry the proxy added, wherever the request keeps its headers', async () => {
  await withProxy('true', () => {
    assert.equal(clientAddress({ request: reqOf(PEER, '9.9.9.9, 203.0.113.7') }), '203.0.113.7');
    assert.equal(clientAddress({ request: reqOf(PEER, '9.9.9.9, 203.0.113.7', 'header') }), '203.0.113.7');
    assert.equal(clientAddress({ request: reqOf(PEER, ['9.9.9.9', '203.0.113.7']) }), '203.0.113.7');
    assert.equal(clientAddress({ request: reqOf(PEER) }), PEER, 'a request that did not come through the proxy');
    assert.equal(clientAddress({ request: reqOf(PEER, 'unknown') }), PEER);
    assert.equal(clientAddress({ request: { ip: PEER } }), PEER, 'a request with no headers at all');
  });
  await withProxy('2', () => {
    assert.equal(clientAddress({ request: reqOf(PEER, '9.9.9.9, 203.0.113.7, 10.1.1.1') }), '203.0.113.7');
    assert.equal(clientAddress({ request: reqOf(PEER, '203.0.113.7') }), PEER);
  });
});

test('with TRUST_PROXY set the address the connection came from is the socket\'s, not what Koa made of the header', async () => {
  // Koa's own proxy option would make request.ip the first entry (by default); the socket's address is the connection's
  await withProxy('2', () => {
    const request: any = { ip: '9.9.9.9', socket: { remoteAddress: PEER }, headers: { 'x-forwarded-for': '9.9.9.9' } };
    assert.equal(clientAddress({ request }), PEER);
  });
});

const TEN_THEN_NONE = [...Array(10).fill(true), false, false];
const limit = rateLimit({}, {});
async function post(p: string, request: any) {
  const ctx: any = { method: 'POST', path: p, request, state: {}, set: () => {}, get: () => '', status: 404, body: undefined };
  let reached = false;
  await limit(ctx, async () => { reached = true; });
  return reached;
}

test('behind a proxy each client has a count of its own, and writing other entries before the proxy\'s gives no fresh one', async () => {
  await withProxy('true', async () => {
    const a = '198.51.100.41', b = '198.51.100.42';
    const first: boolean[] = [];
    for (let n = 0; n < 12; n++) first.push(await post('/api/mfa/verify', reqOf('10.0.0.5', `203.0.113.${n}, ${a}`)));
    assert.deepEqual(first, TEN_THEN_NONE, 'client a names another address of its own at each try');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.5', `203.0.113.99, ${b}`)), true, 'client b has its own count');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.5', a)), false, 'client a is still counted');
    // the other per-address limit, the API's 60 a minute
    const api: boolean[] = [];
    for (let n = 0; n < 62; n++) api.push(await post('/api/complaints', reqOf('10.0.0.5', `1.1.1.${n}, 198.51.100.43`)));
    assert.deepEqual(api, [...Array(60).fill(true), false, false]);
    assert.equal(await post('/api/complaints', reqOf('10.0.0.5', '198.51.100.44')), true, 'another client\'s first post');
  });
});

test('a request that brings X-Forwarded-For more than once is read as Node joins the lines, in order: the proxy\'s entry is still the last', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(clientAddress({ request: { ip: req.socket.remoteAddress, socket: req.socket, headers: req.headers, header: req.headers } }));
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  try {
    await withProxy('true', async () => {
      for (const lines of [['198.51.100.1', '203.0.113.9'], ['198.51.100.1, 198.51.100.2', '203.0.113.9'], ['203.0.113.9'], ['2001:db8::1', '198.51.100.1', '[2001:db8:7::9]:443']]) {
        await new Promise<void>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/' }, (res) => { res.resume(); res.on('end', () => resolve()); });
          req.setHeader('X-Forwarded-For', lines);
          req.on('error', reject);
          req.end();
        });
      }
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.deepEqual(seen, ['203.0.113.9', '203.0.113.9', '203.0.113.9', '2001:db8:7::9']);
});

test('behind a proxy an IPv6 client is counted by its /64: moving to another address of its own /64 gives no fresh count', async () => {
  await withProxy('true', async () => {
    const tries: boolean[] = [];
    for (let n = 1; n <= 12; n++) tries.push(await post('/api/mfa/verify', reqOf('10.0.0.5', `2001:db8:1:2::${n.toString(16)}`)));
    assert.deepEqual(tries, TEN_THEN_NONE, 'twelve wrong codes, each from another address of one /64');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.5', '2001:0db8:0001:0002:ffff:ffff:ffff:ffff')), false, 'the same /64, written out in full');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.5', '[2001:db8:1:2::99]:443')), false, 'the same /64, in brackets with a port');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.5', '2001:db8:1:3::1')), true, 'the next /64 has a count of its own');
    const api: boolean[] = [];
    for (let n = 1; n <= 62; n++) api.push(await post('/api/complaints', reqOf('10.0.0.5', `2001:db8:7:7::${n.toString(16)}`)));
    assert.deepEqual(api, [...Array(60).fill(true), false, false], 'the API\'s 60 a minute, from 62 addresses of one /64');
  });
});

test('without TRUST_PROXY every client behind the proxy has the proxy\'s address, and what the header says changes nothing', async () => {
  await withProxy(undefined, async () => {
    const seen: boolean[] = [];
    for (let n = 0; n < 12; n++) seen.push(await post('/api/mfa/verify', reqOf('10.0.0.77', `198.51.100.${n}`)));
    assert.deepEqual(seen, TEN_THEN_NONE, 'a different address in the header at each try');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.77', '198.51.100.200')), false, 'every client behind that proxy shares the count');
    assert.equal(await post('/api/mfa/verify', reqOf('10.0.0.78')), true, 'a connection from another address has its own');
  });
});

test('the traffic log records the same address the limits count', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webx-traffic-'));
  const here = process.cwd();
  let trafficLog: any;
  try {
    process.chdir(dir); // the log's folder is made from the working folder when the module is loaded
    trafficLog = (await import('../src/middlewares/traffic-log')).default;
  } finally { process.chdir(here); }
  const log = trafficLog({}, {});
  const run = async (request: any, path_: string) => {
    request.headers = { ...request.headers, 'user-agent': 'test' };
    const ctx: any = { originalUrl: path_, url: path_, method: 'GET', status: 200, request, state: {} };
    await log(ctx, async () => {});
  };
  try {
    await withProxy(undefined, () => run(reqOf(PEER, '1.1.1.1, 203.0.113.7'), '/api/a'));
    await withProxy('true', async () => {
      await run(reqOf(PEER, '1.1.1.1, 203.0.113.7'), '/api/b');
      await run(reqOf(PEER), '/api/c');
      await run(reqOf(PEER, 'unknown'), '/api/d');
      await run(reqOf(PEER, '1.1.1.1, 203.0.113.8'), '/api/e');
    });
    const file = path.join(dir, 'logs', 'traffic-' + new Date().toISOString().slice(0, 10) + '.log');
    let rows: any[] = [];
    for (let i = 0; i < 150 && rows.length < 5; i++) {
      rows = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
      if (rows.length < 5) await new Promise((r) => setTimeout(r, 20));
    }
    const ipOf = (p: string) => rows.find((r) => r.path === p)?.ip;
    assert.equal(rows.length, 5, 'the log has a line for each request');
    assert.equal(ipOf('/api/a'), PEER, 'TRUST_PROXY not set: the header is not read');
    assert.equal(ipOf('/api/b'), '203.0.113.7', 'the entry the proxy added, not the caller\'s');
    assert.equal(ipOf('/api/c'), PEER, 'no header: the connection\'s address');
    assert.equal(ipOf('/api/d'), PEER, 'an entry that is no address: the connection\'s address');
    assert.equal(ipOf('/api/e'), '203.0.113.8');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the folder is a temporary one */ }
  }
});

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(path.join(dir, e.name)) : /\.[cm]?[tj]s$/.test(e.name) ? [path.join(dir, e.name)] : []));
}
/** The names an address is read by (Koa's request.ip and request.ips, Node's socket.remoteAddress and its kin), the forwarding headers and
 * the setting that says which entry to believe: as a property read, a name taken apart from an object, or a string (ctx['ip'],
 * Reflect.get(ctx, 'ip'), ctx.get('X-Forwarded-For'), env('TRUST_PROXY')). */
const ADDRESS_NAMES = /^(ip|ips|remoteaddress|remotefamily|remoteport)$/i;
const HEADER_WORDS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip', 'x-cluster-client-ip', 'fastly-client-ip',
  'x-original-forwarded-for', 'fly-client-ip', 'x-vercel-forwarded-for', 'cloudfront-viewer-address', 'x-envoy-external-address', 'x-azure-clientip', 'trust_proxy'];
const HEADER_NAMES = new RegExp('^(' + HEADER_WORDS.join('|') + ')$', 'i');
/** A header's name, or remoteAddress, inside a regular expression */
const NAMED_INSIDE = new RegExp(HEADER_WORDS.join('|') + '|remoteaddress', 'i');
/** Packages that work a client's address out of a request, and limiters that count by the address the connection came from */
const ADDRESS_PACKAGES = /^(request-ip|proxy-addr|@fastify\/proxy-addr|forwarded-for|ipware|real-ip|koa2-ratelimit|koa-ratelimit|express-rate-limit)$/i;
/** Strapi's own route middlewares that limit by the address the connection came from */
const STRAPI_LIMITERS = /^(admin::rateLimit|plugin::users-permissions\.rateLimit)$/;
/** A dotted path (lodash's get, and its kin) that ends in an address's or a header's name: 'request.ip', 'req.headers.x-real-ip' */
const isAddressPath = (s: string): boolean => s.includes('.') && (ADDRESS_NAMES.test(s.split('.').pop() as string) || HEADER_NAMES.test(s.split('.').pop() as string));
/** socket and connection name other things too (strapi.db.connection): they count only on a request, its context or its response */
const ON_A_REQUEST = /(^|[^\w$])(ctx|req|request|res|response)([^\w$]|$)/;
/** Where the source reads a client's address for itself, or the setting that says which to believe, as TypeScript parses it: what a comment,
 * or a string that only holds two slashes, says is nothing. */
function addressReads(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const found: string[] = [];
  const at = (n: ts.Node, what: string) => found.push(`${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${what}`);
  // an expression without what only tells TypeScript about it: (ctx.req as any)! is ctx.req
  const bare = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)
      ? bare(e.expression) : e;
  const declaredFrom = (n: ts.Node): string => {
    let p: ts.Node | undefined = n;
    while (p && !ts.isVariableDeclaration(p) && !ts.isParameter(p)) p = p.parent;
    return p && (ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.initializer ? bare(p.initializer).getText(sf) : '';
  };
  // what each name of the file is first set to (const r = ctx.req), so that r.socket is seen to be the request's
  const setTo = new Map<string, string>();
  const names = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !setTo.has(n.name.text)) setTo.set(n.name.text, bare(n.initializer).getText(sf));
    ts.forEachChild(n, names);
  };
  names(sf);
  // a string made of strings: 'x-forwarded-' + 'for', `x-forwarded-${'for'}`
  const joined = (n: ts.Node): string | null => {
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isParenthesizedExpression(n)) return joined(n.expression);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = joined(n.left), b = joined(n.right);
      return a === null || b === null ? null : a + b;
    }
    if (ts.isTemplateExpression(n)) {
      let s = n.head.text;
      for (const span of n.templateSpans) {
        const v = joined(span.expression);
        if (v === null) return null;
        s += v + span.literal.text;
      }
      return s;
    }
    return null;
  };
  // the names a binding is taken apart under: ({ req: { socket } }) gives 'req'
  const boundUnder = (n: ts.Node): string => {
    const under: string[] = [];
    for (let p = n.parent; p && (ts.isObjectBindingPattern(p) || ts.isArrayBindingPattern(p) || ts.isBindingElement(p)); p = p.parent) {
      if (ts.isBindingElement(p)) {
        const k = p.propertyName ?? p.name;
        if (ts.isIdentifier(k) || ts.isStringLiteral(k)) under.push(k.text);
      }
    }
    return under.join(' ');
  };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n)) {
      const name = n.name.text;
      const e = bare(n.expression), of = e.getText(sf);
      if (ADDRESS_NAMES.test(name) || HEADER_NAMES.test(name)) at(n, n.getText(sf));
      else if (/^(socket|connection)$/.test(name) && (ON_A_REQUEST.test(of) || (ts.isIdentifier(e) && ON_A_REQUEST.test(setTo.get(of) ?? '')))) at(n, n.getText(sf));
    } else if (ts.isBindingElement(n)) {
      const key = n.propertyName ?? n.name;
      const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : '';
      if (ADDRESS_NAMES.test(name) || HEADER_NAMES.test(name)) at(n, 'takes ' + name + ' apart');
      else if (/^(socket|connection)$/.test(name) && [declaredFrom(n), setTo.get(declaredFrom(n)) ?? '', boundUnder(n)].some((s) => ON_A_REQUEST.test(s))) at(n, 'takes ' + name + ' apart');
    } else if (ts.isStringLiteralLike(n) && (ADDRESS_NAMES.test(n.text) || HEADER_NAMES.test(n.text) || ADDRESS_PACKAGES.test(n.text) || STRAPI_LIMITERS.test(n.text) || isAddressPath(n.text))) at(n, JSON.stringify(n.text));
    else if (ts.isRegularExpressionLiteral(n) && NAMED_INSIDE.test(n.text)) at(n, n.text);
    else if (ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      const s = joined(n);
      if (s !== null && (ADDRESS_NAMES.test(s) || HEADER_NAMES.test(s))) at(n, JSON.stringify(s));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

test('the walk below finds each way of reading an address, and none in a comment or a string that only holds two slashes', () => {
  const reads = (text: string) => addressReads('x.ts', text).length > 0;
  for (const text of [
    'const a = ctx.request.ip;', 'const a = ctx.ip;', 'const a = ctx.request.ips[0];', "const a = ctx.request['ip'];", 'const a = ctx.request["ips"];',
    'const { ip } = ctx.request;', 'const { ip: a, path } = request;', 'const a = ctx.req.socket.remoteAddress;', 'const a = ctx.req.connection;',
    "const a = ctx.get('X-Forwarded-For');", "const a = ctx.request.headers['x-real-ip'];", "const a = ctx.get('forwarded');", 'const a = ctx.request.header.forwarded;',
    "const a = ctx.get('cf-connecting-ip');", "const a = ctx.get('True-Client-IP');", "const a = ctx.get('x-client-ip');", 'const a = process.env.TRUST_PROXY;',
    "const u = 'http://x'; const a = ctx.request.ip;", 'const u = `//${x}`; const a = ctx.ip;', 'const r = /\\/\\//; const a = ctx.ip;',
    'const { ip } = ctx;', 'const { ips } = ctx;', 'const { request: { ip } } = ctx;', 'const { req: { socket: { remoteAddress } } } = ctx;',
    'const { request: { ips: [first] } } = ctx;', 'const r = ctx.request; const a = r.ip;', "const a = Reflect.get(ctx, 'ip');",
    "const a = Reflect.get(ctx.request, 'ips');", 'const { socket } = ctx.req;', 'const { connection: c } = request;', 'const s = ctx.req.socket;',
    'export default async ({ request: { ip } }, next) => next();', "const a = ctx.request.header['X-Forwarded-For'];", 'const a = `x-real-ip`;',
    "const a = env('TRUST_PROXY');", "const a = process.env['TRUST_PROXY'];", 'const a = ctx.req.connection.remoteAddress;',
    "const a = _.get(ctx, 'request.ip');", "const a = get(ctx, 'request.headers.x-forwarded-for');", "const a = get(ctx, 'req.socket.remoteAddress');",
    "import requestIp from 'request-ip'; const a = requestIp.getClientIp(ctx.req);", "import proxyaddr from 'proxy-addr'; const a = proxyaddr(ctx.req, () => true);",
    "const proxyaddr = require('proxy-addr');", 'const r = ctx.req; const s = r.socket;', 'const q = ctx.request; const { socket } = q.req; const c = q.connection;',
    'const h = ctx.req.rawHeaders.find((x) => /^x-forwarded-for$/i.test(x));', "const [, v] = Object.entries(ctx.headers).find(([k]) => /forwarded/.test(k)) || [];",
    'const a = ctx.get(`x-forwarded-${"for"}`);', "const a = ctx.get('x-forwarded-' + 'for');", "const a = ctx.get(('x-real' + '-') + 'ip');", "const a = ctx['i' + 'p'];",
    "const a = ctx.get('X-Original-Forwarded-For');", "const a = ctx.get('Fly-Client-IP');", "const a = ctx.get('X-Vercel-Forwarded-For');",
    "const a = ctx.get('CloudFront-Viewer-Address');", "const a = ctx.get('X-Envoy-External-Address');", "const a = ctx.get('X-Azure-ClientIP');",
    'const r = ctx.req; const { socket } = r;', 'export default ({ req: { socket } }: any) => socket;', 'const f = ({ request: { req: { connection } } }: any) => connection;',
    "const route = { config: { middlewares: ['plugin::users-permissions.rateLimit'] } };", "const mw = ['admin::rateLimit'];", "import RateLimit from 'koa2-ratelimit';",
    'const r = ctx.req as any; const { socket } = r;', 'const r = ctx.req; const s = (r as any)!.socket;',
  ]) assert.ok(reads(text), text);
  for (const text of ['// ctx.request.ip', '/* X-Forwarded-For */ const a = 1;', "const u = 'http://x'; // remoteAddress", 'const ship = 1; const zip = 2;', 'const tips = [];',
    'const row = { ip: a, path: b };', 'const out = { ip };', "const k = strapi.db.connection; const { connection } = strapi.db;", "const t = 'a tip';", 'const ipv6 = true;'])
    assert.ok(!reads(text), text);
});

test('one file works the address out: no other in src/ or config/ reads the connection\'s address, a forwarding header or TRUST_PROXY', () => {
  const root = path.join(__dirname, '..');
  const found = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'config'))]
    .filter((f) => addressReads(f, fs.readFileSync(f, 'utf8')).length > 0)
    .map((f) => path.relative(root, f).split(path.sep).join('/'));
  assert.deepEqual(found, ['src/utils/client-address.ts']);
});

test('the server\'s config sets no Koa proxy, with TRUST_PROXY set or not: Koa\'s own takes the first entry by default, and it also believes X-Forwarded-Host and X-Forwarded-Proto', async () => {
  const config = (await import('../config/server')).default as (a: { env: any }) => any;
  const env: any = (name: string, fallback?: unknown) => process.env[name] ?? fallback;
  env.int = (name: string, fallback?: number) => (process.env[name] ? parseInt(String(process.env[name]), 10) : fallback);
  env.bool = (name: string, fallback?: boolean) => (process.env[name] ? process.env[name] === 'true' : fallback);
  env.array = (name: string, fallback?: string[]) => (process.env[name] ? String(process.env[name]).split(',') : fallback);
  for (const value of [undefined, 'true', '2', 'false']) {
    await withProxy(value, () => {
      const cfg = config({ env });
      assert.ok(cfg && typeof cfg === 'object');
      const proxy = cfg.proxy;
      assert.ok(proxy === undefined || (typeof proxy === 'object' && proxy !== null && !('koa' in proxy)), `TRUST_PROXY=${value}: proxy is ${JSON.stringify(proxy)}`);
    });
  }
});
