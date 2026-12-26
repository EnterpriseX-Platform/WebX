// The email plugin's routes that send a message (src/extensions/email, utils/email-message.ts, policies/super-admin-only.ts).
//
// A message that a request has sent is who it is for, a subject and a body, each as text, and nothing else: no field that names a file on the
// engine's disk or an address to fetch, and none that says who the message is from or how it is sent. The admin panel's route is a Super
// Admin's; the content API's is the API tokens'. Both use the plugin's one send handler, which is held to that message.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { errors } from '@strapi/utils';
import emailExtension from '../src/extensions/email/strapi-server';
import { plainMessage, holdPlainMessages, ADDRESS_FIELDS, TEXT_FIELDS, LIMITS } from '../src/utils/email-message';
import { EMAIL_SUPER_ADMIN_ROUTES } from '../src/utils/super-admin-routes';
import pluginsConfig from '../config/plugins';

const here = (global as any).strapi;
/** what the plugin registers, as Strapi loads it, with the copies of what the extension changes (the module's own objects are shared by every test) */
function stockPlugin(): any {
  (global as any).strapi = { ee: { features: { isEnabled: () => false, list: () => [] }, isEE: false }, features: { isEnabled: () => false }, config: { get: (_k: string, d: unknown) => d, has: () => false } };
  try {
    const loaded = require('@strapi/email/strapi-server');
    const plugin = loaded.default || loaded;
    return { ...plugin, routes: { ...plugin.routes, admin: structuredClone(plugin.routes.admin) }, controllers: { ...plugin.controllers } };
  } finally { (global as any).strapi = here; }
}
const policiesOf = (route: any): any[] => route.config?.policies || [];
const nameOf = (p: any) => (typeof p === 'string' ? p : p?.name);
const keyOf = (r: any) => `${r.method} ${r.path}`;

// ---- what a message is made of

const GOOD = { to: 'ann@acme.test', subject: 'Hello', text: 'Body', html: '<p>Body</p>' };

test('a message is its recipients, a subject and a text or html body, each as text, and a request that has exactly that is accepted as it is', () => {
  assert.deepEqual(plainMessage(GOOD), { message: GOOD });
  const all = { to: ['ann@acme.test', 'ava@acme.test'], cc: 'cc@acme.test', bcc: ['bcc@acme.test'], replyTo: 'reply@acme.test', subject: 'S', text: 'T', html: '<b>H</b>' };
  assert.deepEqual(plainMessage(all), { message: all });
  assert.deepEqual([...ADDRESS_FIELDS, ...TEXT_FIELDS].sort(), ['bcc', 'cc', 'html', 'replyTo', 'subject', 'text', 'to']);
  assert.deepEqual(plainMessage({ to: 'a@b.c', cc: null, subject: undefined, text: 'x' }), { message: { to: 'a@b.c', text: 'x' } }, 'a field that is null or absent is not there');
});

test('a message that is for no one is refused: nothing in to, cc or bcc, an empty list, or only blank addresses', () => {
  const nobody: unknown[] = [
    {}, { subject: 'S', text: 'T' }, { to: [] }, { to: '' }, { to: ' ' }, { to: [' ', ''] }, { to: ',' }, { to: ' ; , ' }, { to: [], cc: [], bcc: [] },
    { to: null, cc: undefined, subject: 'S' }, { replyTo: 'a@b.c', subject: 'S', text: 'T' },
  ];
  for (const body of nobody) {
    const checked: any = plainMessage(body);
    assert.ok('refused' in checked, JSON.stringify(body));
    assert.match(checked.refused, /at least one address/, JSON.stringify(body));
  }
  for (const body of [{ cc: 'a@b.c' }, { bcc: ['a@b.c'] }, { to: [], cc: 'a@b.c' }, { to: ' a@b.c , ' }]) assert.ok('message' in plainMessage(body), JSON.stringify(body));
});

test('a message is for at most 100 addresses, an address is at most 320 characters, a subject 1,000 and a text or an html body 200,000: at the size it is sent, one past it is refused', () => {
  assert.deepEqual(LIMITS, { ADDRESSES: 100, ADDRESS: 320, SUBJECT: 1000, BODY: 200_000 });
  const many = (n: number) => Array.from({ length: n }, (_, i) => `r${i}@acme.test`);
  const accepted: unknown[] = [
    { to: many(100) }, { to: many(100).join(',') }, { to: many(40), cc: many(30).map((a) => 'c' + a), bcc: many(30).map((a) => 'b' + a) }, { to: many(100).join('; ') },
    { to: 'a'.repeat(320 - '@b.c'.length) + '@b.c' }, { to: 'a@b.c', replyTo: 'r'.repeat(320) }, { to: 'a@b.c', subject: 's'.repeat(1000) },
    { to: 'a@b.c', text: 't'.repeat(200_000) }, { to: 'a@b.c', html: 'h'.repeat(200_000) },
  ];
  for (const body of accepted) assert.ok('message' in plainMessage(body), JSON.stringify(body).slice(0, 80));
  const refused: Array<[unknown, RegExp]> = [
    [{ to: many(101) }, /at most 100 addresses/], [{ to: many(101).join(',') }, /at most 100 addresses/], [{ to: many(60), cc: many(41) }, /at most 100 addresses/],
    [{ to: many(50), cc: many(30), bcc: many(21) }, /at most 100 addresses/], [{ to: 'a'.repeat(321) }, /address is at most 320/], [{ to: 'a@b.c', replyTo: 'r'.repeat(321) }, /address is at most 320/],
    [{ to: ['a@b.c', 'x'.repeat(321)] }, /address is at most 320/], [{ to: 'a@b.c', subject: 's'.repeat(1001) }, /subject is at most 1000/],
    [{ to: 'a@b.c', text: 't'.repeat(200_001) }, /text body is at most 200000/], [{ to: 'a@b.c', html: 'h'.repeat(200_001) }, /html body is at most 200000/],
  ];
  for (const [body, why] of refused) {
    const checked: any = plainMessage(body);
    assert.ok('refused' in checked, JSON.stringify(body).slice(0, 80));
    assert.match(checked.refused, why);
    assert.ok(checked.refused.length < 200, 'the answer does not repeat what was sent');
  }
});

test('every other field is refused, whatever its value: nothing that names a file or an address, says who the message is from, or says how it is sent', () => {
  const others = [
    'from', 'sender', 'attachments', 'alternatives', 'raw', 'icalEvent', 'amp', 'watchHtml', 'headers', 'envelope', 'dkim', 'list', 'attachDataUrls',
    'auth', 'messageId', 'inReplyTo', 'references', 'date', 'xMailer', 'priority', 'encoding', 'textEncoding', 'normalizeHeaderKey', 'dsn',
    'disableFileAccess', 'disableUrlAccess', 'content', 'path', 'href', '__proto__', 'constructor', 'To', 'TO', ' to', 'subject ',
  ];
  for (const name of others) {
    for (const value of ['x', true, 1, null, {}, [], [{ path: '/x' }], { path: '/x' }, { href: 'http://127.0.0.1/x' }]) {
      // an own property named like this, as a JSON body makes it
      const body = JSON.parse(`{"to":"a@b.c","text":"t",${JSON.stringify(name)}:${JSON.stringify(value)}}`);
      const checked = plainMessage(body);
      assert.ok('refused' in checked, `${name} = ${JSON.stringify(value)} is not accepted`);
      assert.match((checked as any).refused, /not accepted/);
    }
  }
});

test('a field that is not text is refused: an object that names a file or an address, a number, a list where one text is meant, a list with something other than text in it', () => {
  const bad: Array<[string, unknown]> = [
    ['html', { path: '/x' }], ['html', { href: 'http://127.0.0.1/x' }], ['html', { content: 'x' }], ['text', { path: '/x' }], ['text', ['a']], ['subject', 5], ['subject', ['s']],
    ['replyTo', { name: 'n', address: 'a@b.c' }], ['replyTo', ['a@b.c']], ['to', { name: 'n', address: 'a@b.c' }], ['to', 7], ['to', ['a@b.c', { address: 'x@y.z' }]],
    ['cc', [['a@b.c']]], ['bcc', true], ['html', Buffer.from('x')], ['html', ['<p>x</p>']],
  ];
  for (const [name, value] of bad) {
    const checked = plainMessage({ ...GOOD, [name]: value });
    assert.ok('refused' in checked, `${name} = ${JSON.stringify(value)}`);
    assert.match((checked as any).refused, /not text/);
    assert.ok((checked as any).refused.includes(JSON.stringify(name)), 'it names the field');
  }
  for (const body of [null, undefined, 'a@b.c', 5, true, ['to'], [GOOD]]) assert.ok('refused' in plainMessage(body), `${JSON.stringify(body)} is no message`);
});

test('a refusal names what is not accepted without repeating more than a few names, or long ones, and nothing of the values', () => {
  const body: Record<string, unknown> = { ['x'.repeat(400)]: 'SECRET-VALUE', to: 'a@b.c' };
  for (let i = 0; i < 30; i++) body[`field${i}`] = 'SECRET-VALUE';
  const checked: any = plainMessage(body);
  assert.ok(checked.refused.length < 700, `short: ${checked.refused.length}`);
  assert.ok(!checked.refused.includes('SECRET-VALUE'));
  assert.ok(checked.refused.includes('and more'));
  assert.ok(checked.refused.includes(JSON.stringify(`${'x'.repeat(40)}…`)), 'a long name is cut');
  assert.ok(!checked.refused.includes('x'.repeat(41)));
});

// ---- the send handler of both routes

type Sent = Record<string, unknown>;
/** a Strapi stand-in for the controller, which reads the global: the plugin's service records what it is handed */
function mailWorld(over: { service?: (options: Sent) => Promise<void> } = {}) {
  const sent: Sent[] = [];
  const strapi = {
    plugin: (name: string) => {
      assert.equal(name, 'email');
      return { service: () => ({ send: async (options: Sent) => { sent.push(options); if (over.service) await over.service(options); } }) };
    },
  };
  return { sent, strapi };
}
async function send(body: unknown, handler: any, world = mailWorld()) {
  const ctx: any = { request: { body }, send: (x: unknown) => { ctx.body = x; }, body: undefined };
  const before = (global as any).strapi;
  (global as any).strapi = world.strapi;
  try { await handler.call({}, ctx); } finally { (global as any).strapi = before; }
  return { ctx, sent: world.sent };
}
const held = () => emailExtension(stockPlugin());

test('the plugin hands the provider the message made of the fields above, as a new object, and answers as it does', async () => {
  const plugin = held();
  const request = { ...GOOD, cc: ['x@acme.test'] };
  const r = await send(request, plugin.controllers.email.send);
  assert.deepEqual(r.sent, [{ ...request }]);
  assert.notEqual(r.sent[0], request, 'a new object, not the request\'s own');
  assert.deepEqual(r.ctx.body, {}, 'the answer is the plugin\'s own');
});

test('a request with a field that is not a message is refused as a whole with a 400, and nothing is handed to the provider', async () => {
  const plugin = held();
  const bodies: unknown[] = [
    { ...GOOD, attachments: [{ filename: 'a.txt', path: '/etc/hostname' }] },
    { ...GOOD, attachments: [{ href: 'http://127.0.0.1:1/x' }] },
    { ...GOOD, raw: { path: '/etc/hostname' } }, { ...GOOD, raw: 'From: a@b.c\r\n\r\nx' },
    { ...GOOD, alternatives: [{ contentType: 'text/plain', path: '/etc/hostname' }] },
    { ...GOOD, icalEvent: { path: '/etc/hostname' } }, { ...GOOD, watchHtml: { path: '/etc/hostname' } }, { ...GOOD, amp: { path: '/etc/hostname' } },
    // the html that is an object, which a message with attachDataUrls reads as a file or an address
    { to: GOOD.to, subject: 'S', text: 'T', attachDataUrls: true, html: { path: '/etc/hostname' } },
    { to: GOOD.to, subject: 'S', text: 'T', attachDataUrls: true, html: { href: 'http://127.0.0.1:1/x' } },
    { to: GOOD.to, subject: 'S', attachDataUrls: true, html: { path: '/etc/hostname' } },
    { ...GOOD, html: { path: '/etc/hostname' } }, { ...GOOD, attachDataUrls: true },
    { ...GOOD, from: 'someone-else@acme.test' }, { ...GOOD, sender: 'x@acme.test' }, { ...GOOD, envelope: { from: 'x@acme.test', to: 'y@acme.test' } },
    { ...GOOD, headers: { 'X-Any': '1' } }, { ...GOOD, dkim: { domainName: 'x', keySelector: 'y', privateKey: 'z' } }, { ...GOOD, list: { unsubscribe: 'x@y.z' } },
    { ...GOOD, auth: { user: 'u', pass: 'p' } }, { ...GOOD, disableFileAccess: false, attachments: [{ path: '/etc/hostname' }] }, null, [], 'x',
    // for no one, and past a size
    { ...GOOD, to: [] }, { subject: 'S', text: 'T' }, { ...GOOD, to: Array.from({ length: 2000 }, (_, i) => `r${i}@acme.test`) }, { ...GOOD, to: Array.from({ length: 2000 }, (_, i) => `r${i}@acme.test`).join(',') },
    { ...GOOD, subject: 's'.repeat(200_000) }, { ...GOOD, text: 't'.repeat(900_000) }, { ...GOOD, html: 'h'.repeat(900_000) },
  ];
  for (const body of bodies) {
    const world = mailWorld();
    await assert.rejects(() => send(body, plugin.controllers.email.send, world), (e: any) => {
      assert.ok(e instanceof errors.ValidationError, `${JSON.stringify(body)}: ${e?.name}`);
      assert.equal(e.name, 'ValidationError');
      return true;
    }, JSON.stringify(body));
    assert.deepEqual(world.sent, [], `${JSON.stringify(body)}: nothing was handed to the provider`);
  }
});

test("the plugin's own answer to a provider that fails is as it was: its message for a refusal, and for any other failure what it says", async () => {
  const plugin = held();
  const stock = stockPlugin();
  for (const failure of [Object.assign(new Error('Recipient refused'), { statusCode: 400 }), new Error('connect ECONNREFUSED')]) {
    const fail = async () => { throw failure; };
    const wanted = await send(GOOD, stock.controllers.email.send, mailWorld({ service: fail })).catch((e) => e);
    const got = await send(GOOD, plugin.controllers.email.send, mailWorld({ service: fail })).catch((e) => e);
    assert.ok(wanted instanceof Error && got instanceof Error);
    assert.equal(got.constructor, wanted.constructor);
    assert.equal(got.message, wanted.message);
  }
});

test('both routes of the plugin use the one handler that is held: the admin panel\'s and the content API\'s', () => {
  const stock = stockPlugin();
  (global as any).strapi = { ee: { features: { isEnabled: () => false, list: () => [] }, isEE: false }, features: { isEnabled: () => false }, config: { get: (_k: string, d: unknown) => d, has: () => false }, contentAPI: {} };
  try {
    const content = stock.routes['content-api']();
    assert.deepEqual(content.routes.map((r: any) => `${r.method} ${r.path} ${r.handler}`), ['POST / email.send']);
  } finally { (global as any).strapi = here; }
  const send = stock.routes.admin.routes.find((r: any) => keyOf(r) === 'POST /');
  assert.equal(send.handler, 'email.send');
  assert.deepEqual(Object.keys(stock.controllers), ['email'], 'the plugin has one controller');
  assert.equal(typeof stock.controllers.email.send, 'function', 'the plugin has the handler this holds: a version of it that has not is the first thing an upgrade shows');
  const plugin = emailExtension(stockPlugin());
  assert.notEqual(plugin.controllers.email.send, stock.controllers.email.send, 'the handler is the held one');
  for (const name of ['test', 'getSettings', 'verify']) assert.equal(plugin.controllers.email[name], stock.controllers.email[name], `${name} is the plugin's own`);
  assert.deepEqual(Object.keys(plugin.controllers), ['email']);
});

test("Strapi reads the extension from the folder named for the plugin, and both of the plugin's holds are in it", () => {
  const file = path.join(__dirname, '..', 'src', 'extensions', 'email', 'strapi-server.ts');
  assert.ok(fs.existsSync(file), 'src/extensions/email/strapi-server');
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes('holdToSuperAdmin(plugin, EMAIL_SUPER_ADMIN_ROUTES)') && source.includes('holdPlainMessages('), 'the route and the handler');
});

test('the handler is held once, however many times the extension is applied, and a plugin without it is returned as it is', () => {
  const plugin = held();
  const first = plugin.controllers.email.send;
  assert.equal(emailExtension(plugin).controllers.email.send, first);
  assert.equal(holdPlainMessages(plugin).controllers.email.send, first);
  assert.deepEqual(holdPlainMessages({}), {});
  assert.deepEqual(holdPlainMessages({ controllers: {} }), { controllers: {} });
  assert.deepEqual(holdPlainMessages({ controllers: { email: {} } }), { controllers: { email: {} } });
});

// ---- the real provider, as config/plugins.ts sets it, with a transport that sends nothing

const env: any = (_key: string, fallback?: unknown) => fallback;
env.int = (_key: string, fallback?: number) => fallback;
env.bool = (_key: string, fallback?: boolean) => fallback;
const emailConfig: any = (pluginsConfig({ env } as any) as any).email.config;

test('the mail provider is set to refuse a file or an address in the content of a message', () => {
  assert.equal(emailConfig.provider, 'nodemailer');
  assert.equal(emailConfig.providerOptions.disableFileAccess, true);
  assert.equal(emailConfig.providerOptions.disableUrlAccess, true);
});

let dir: string;
let marker: string;
const MARK = 'ENGINE_SECRET_MARKER=acme-globex-0123456789';
const URL_MARK = 'URL_BODY_MARKER=fetched-0123456789';
const requests: string[] = [];
let server: http.Server;
let address: string;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-send-'));
  marker = path.join(dir, 'marker.txt');
  fs.writeFileSync(marker, `${MARK}\n`);
  server = http.createServer((req, res) => { requests.push(String(req.url)); res.end(`${URL_MARK}\n`); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as any).port}/probe`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { requests.length = 0; });

/** the real provider with the options the engine's config gives it, on the transport that builds the message in memory and sends nothing */
function realProvider() {
  const provider = require('@strapi/provider-email-nodemailer');
  const { init } = provider.default || provider;
  const messages: string[] = [];
  const instance = init({ ...emailConfig.providerOptions, streamTransport: true, buffer: true, newline: 'unix' }, emailConfig.settings);
  const service = async (options: Sent) => { messages.push((await instance.send(options)).message.toString('utf8')); };
  return { messages, world: { sent: [] as Sent[], strapi: { plugin: () => ({ service: () => ({ send: service }) }) } }, instance };
}
const carries = (messages: string[], text: string) => messages.some((m) => m.includes(text) || m.includes(Buffer.from(text).toString('base64').slice(0, 30)) || m.includes(Buffer.from(`${text}\n`).toString('base64').slice(0, 30)));

test('a message sent through the held handler is built by the real provider with the fields it has, and from the engine\'s own sender', async () => {
  const plugin = held();
  const real = realProvider();
  await send({ to: ['ann@acme.test', 'ava@acme.test'], cc: 'cc@acme.test', subject: 'Hello there', text: 'The body', html: '<p>The body</p>', replyTo: 'reply@acme.test' }, plugin.controllers.email.send, real.world);
  assert.equal(real.messages.length, 1);
  const mail = real.messages[0];
  assert.match(mail, /^Subject: Hello there$/m);
  assert.match(mail, /^From: no-reply@localhost$/m, "the engine's default sender");
  assert.match(mail, /^To: ann@acme\.test, ava@acme\.test$/m);
  assert.match(mail, /^Cc: cc@acme\.test$/m);
  assert.match(mail, /^Reply-To: reply@acme\.test$/m);
  assert.ok(mail.includes('The body') && mail.includes('<p>The body</p>'));
});

test('no body that names a file or an address makes the real provider read the file or fetch the address, through the held handler', async () => {
  const plugin = held();
  const bodies: Array<[string, Sent]> = [
    ['attachments[].path', { ...GOOD, attachments: [{ filename: 'a.txt', path: marker }] }],
    ['attachments[].href', { ...GOOD, attachments: [{ filename: 'a.txt', href: address }] }],
    ['raw', { to: GOOD.to, raw: { path: marker } }],
    ['alternatives', { ...GOOD, alternatives: [{ contentType: 'text/plain', path: marker }] }],
    ['icalEvent', { ...GOOD, icalEvent: { method: 'request', path: marker } }],
    ['html path', { ...GOOD, html: { path: marker } }],
    ['attachDataUrls + html path', { to: GOOD.to, subject: 'S', text: 'T', attachDataUrls: true, html: { path: marker } }],
    ['attachDataUrls + html path to an address', { to: GOOD.to, subject: 'S', text: 'T', attachDataUrls: true, html: { path: address } }],
    ['attachDataUrls + html href', { to: GOOD.to, subject: 'S', text: 'T', attachDataUrls: true, html: { href: address } }],
    ['attachDataUrls + the attachments', { ...GOOD, attachDataUrls: true, attachments: [{ path: marker }] }],
  ];
  for (const [what, body] of bodies) {
    const real = realProvider();
    await assert.rejects(() => send(body, plugin.controllers.email.send, real.world), errors.ValidationError, what);
    assert.deepEqual(real.messages, [], `${what}: no message was built`);
    assert.deepEqual(requests, [], `${what}: no address was fetched`);
  }
});

test('the provider, as the config sets it, refuses a file or an address in the content of a message it is handed, and fetches none', async () => {
  const bodies: Sent[] = [
    { ...GOOD, attachments: [{ filename: 'a.txt', path: marker }] },
    { ...GOOD, attachments: [{ filename: 'a.txt', href: address }] },
    { ...GOOD, html: { path: marker } }, { ...GOOD, html: { href: address } }, { ...GOOD, text: { path: marker } },
    { ...GOOD, alternatives: [{ contentType: 'text/plain', path: marker }] },
  ];
  for (const body of bodies) {
    const real = realProvider();
    await assert.rejects(() => real.instance.send(body), (e: any) => ['EFILEACCESS', 'EURLACCESS'].includes(e?.code), JSON.stringify(body));
    assert.deepEqual(requests, [], 'no address was fetched');
  }
});

test('what the provider builds from the engine\'s own mail (a recipient, a subject, a text) is not touched', async () => {
  const real = realProvider();
  const info = await real.instance.send({ to: 'admin@acme.test', subject: 'New complaint', text: 'A complaint was filed.' });
  const mail = info.message.toString('utf8');
  assert.match(mail, /^Subject: New complaint$/m);
  assert.ok(mail.includes('A complaint was filed.'));
  assert.ok(!carries([mail], MARK));
});

// ---- the route's list

test("the admin panel's send route has the policy after the plugin's own, once; the plugin's other routes are as it has them", () => {
  const stock = stockPlugin().routes.admin.routes;
  const plugin = emailExtension(stockPlugin());
  const after = plugin.routes.admin.routes;
  assert.equal(after.length, stock.length);
  for (const [i, route] of after.entries()) {
    const key = keyOf(route);
    if (EMAIL_SUPER_ADMIN_ROUTES.includes(key)) {
      assert.deepEqual(policiesOf(route), [...policiesOf(stock[i]), 'global::super-admin-only'], key);
      // Strapi 5.68.0 keeps the route to the permission that reads the mail settings (a Super Admin holds it), as it does the plugin's other routes; the policy stays, after it
      assert.deepEqual(policiesOf(stock[i]).map(nameOf), ['admin::isAuthenticatedAdmin', 'admin::hasPermissions'], 'the plugin has its check that the request is an admin\'s and a permission');
      assert.deepEqual(policiesOf(stock[i])[1].config.actions, ['plugin::email.settings.read']);
    } else {
      assert.deepEqual(route, stock[i], `${key} is as the plugin has it`);
    }
    assert.equal(route.handler, stock[i].handler);
  }
  assert.deepEqual(EMAIL_SUPER_ADMIN_ROUTES, ['POST /']);
  const again = emailExtension(plugin);
  for (const route of again.routes.admin.routes) assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::super-admin-only').length <= 1, keyOf(route));
});
