// The email plugin's service, which the engine's own mail goes through (a form's notice to the person who filled it in or to its
// administrators) and the mails of the users-permissions plugin (the panel's password recovery is not one: it is `sendTemplatedEmail`, which
// calls the provider itself). Its `send` is held
// to the same message as the routes' (utils/email-message.ts): who it is for, a subject and a text or html body, each as text, for someone and
// within sizes; and it may also say who the message is from. Nothing that names a file or an address to fetch, or says how a message is sent,
// reaches the provider from any caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errors } from '@strapi/utils';
import emailExtension from '../src/extensions/email/strapi-server';
import { holdServiceSends, plainMessage, SERVICE_TEXT_FIELDS, TEXT_FIELDS } from '../src/utils/email-message';
import complaint from '../src/api/complaint/content-types/complaint/lifecycles';
import application from '../src/api/application/content-types/application/lifecycles';
import registration from '../src/api/registration/content-types/registration/lifecycles';

type Sent = Record<string, unknown>;
const here = (global as any).strapi;

/** what the plugin registers, as Strapi loads it (the module's own objects are shared by every test) */
function stockPlugin(): any {
  (global as any).strapi = { ee: { features: { isEnabled: () => false, list: () => [] }, isEE: false }, features: { isEnabled: () => false }, config: { get: (_k: string, d: unknown) => d, has: () => false } };
  try {
    const loaded = require('@strapi/email/strapi-server');
    const plugin = loaded.default || loaded;
    return { ...plugin, routes: { ...plugin.routes, admin: structuredClone(plugin.routes.admin) }, controllers: { ...plugin.controllers }, services: { ...plugin.services } };
  } finally { (global as any).strapi = here; }
}

/** a Strapi stand-in with a provider that records what it is handed, and the held service made as Strapi makes it */
function world() {
  const provider: Sent[] = [];
  const warnings: string[] = [];
  const strapi: any = {
    log: { warn: (m: string) => warnings.push(m), error: (m: string) => warnings.push(m) },
    config: { get: () => undefined },
  };
  const plugin = emailExtension(stockPlugin());
  const service = plugin.services.email({ strapi });
  strapi.plugin = (name: string) => {
    assert.equal(name, 'email');
    return { service: () => service, provider: { send: async (options: Sent) => { provider.push(options); return {}; } } };
  };
  return { provider, warnings, strapi, service, plugin };
}
async function within<T>(w: { strapi: unknown }, fn: () => Promise<T>): Promise<T> {
  const before = (global as any).strapi;
  (global as any).strapi = w.strapi;
  try { return await fn(); } finally { (global as any).strapi = before; }
}

test('the service takes what the engine and Strapi send: who it is for, who it is from, who to answer, a subject and a text and an html body', async () => {
  const w = world();
  const strapisOwn = { to: 'admin@acme.test', from: 'Acme <no-reply@acme.test>', replyTo: 'help@acme.test', subject: 'Reset your password', text: 'Open the link', html: '<p>Open the link</p>' };
  const enginesOwn = { to: 'ann@acme.test', subject: 'Received', text: 'Thank you' };
  const lists = { to: ['ann@acme.test', 'ava@acme.test'], cc: 'cc@acme.test', bcc: ['bcc@acme.test'], subject: 'S', text: 'T' };
  for (const message of [strapisOwn, enginesOwn, lists]) await within(w, () => w.service.send(message));
  assert.deepEqual(w.provider, [strapisOwn, enginesOwn, lists]);
  assert.notEqual(w.provider[0], strapisOwn, 'a new object, not the caller\'s own');
  // an option that is absent or undefined is not there, as Strapi's own mails leave a sender that is not set
  await within(w, () => w.service.send({ to: 'x@acme.test', from: undefined, replyTo: undefined, subject: 'S', text: 'T', html: undefined }));
  assert.deepEqual(w.provider[3], { to: 'x@acme.test', subject: 'S', text: 'T' });
  assert.deepEqual([...SERVICE_TEXT_FIELDS].sort(), [...TEXT_FIELDS, 'from'].sort());
  assert.ok('refused' in plainMessage({ to: 'a@b.c', from: 'x@y.z' }), 'a request does not say who the message is from');
});

test('a message that names a file or an address to fetch, or says how it is sent, is refused by the service, and nothing is handed to the provider', async () => {
  const w = world();
  const good = { to: 'ann@acme.test', subject: 'S', text: 'T' };
  const bodies: unknown[] = [
    { ...good, attachments: [{ path: '/etc/hostname' }] }, { ...good, attachments: [{ href: 'http://127.0.0.1:1/x' }] }, { ...good, raw: { path: '/etc/hostname' } },
    { ...good, raw: 'From: a@b.c\r\n\r\nx' }, { ...good, alternatives: [{ contentType: 'text/plain', path: '/etc/hostname' }] }, { ...good, icalEvent: { path: '/etc/hostname' } },
    { to: good.to, subject: 'S', attachDataUrls: true, html: { path: '/etc/hostname' } }, { ...good, html: { href: 'http://127.0.0.1:1/x' } }, { ...good, text: { path: '/etc/hostname' } },
    { ...good, attachDataUrls: true }, { ...good, sender: 'x@acme.test' }, { ...good, envelope: { from: 'x@acme.test', to: 'y@acme.test' } }, { ...good, headers: { 'X-Any': '1' } },
    { ...good, dkim: { domainName: 'x', keySelector: 'y', privateKey: 'z' } }, { ...good, list: { unsubscribe: 'x@y.z' } }, { ...good, auth: { user: 'u', pass: 'p' } },
    { ...good, from: { name: 'n', address: 'a@b.c' } }, { ...good, replyTo: ['a@b.c'] }, { ...good, to: { name: 'n', address: 'a@b.c' } },
    // for no one, and past a size
    { subject: 'S', text: 'T' }, { ...good, to: [] }, { ...good, to: Array.from({ length: 2000 }, (_, i) => `r${i}@acme.test`) }, { ...good, subject: 's'.repeat(200_000) },
    { ...good, text: 't'.repeat(900_000) }, { ...good, from: 'f'.repeat(400) }, null, [], 'x', undefined,
  ];
  for (const body of bodies) {
    await assert.rejects(() => within(w, () => w.service.send(body)), (e: any) => e instanceof errors.ValidationError, JSON.stringify(body)?.slice(0, 100));
  }
  assert.deepEqual(w.provider, [], 'nothing reached the provider');
});

test("the service's other functions are the plugin's own, and its send is held once, however the plugin makes the service and however often the extension is applied", async () => {
  const stock = stockPlugin();
  const plain = stock.services.email({});
  const w = world();
  assert.equal(w.service.sendTemplatedEmail, plain.sendTemplatedEmail);
  assert.equal(w.service.getProviderSettings, plain.getProviderSettings);
  assert.notEqual(w.service.send, plain.send, 'the send is the held one');
  assert.deepEqual(Object.keys(w.service).sort(), Object.keys(plain).sort());
  // once: the plugin passed through again makes the same service function, and a service made by it is not wrapped twice
  const again = emailExtension(w.plugin);
  assert.equal(again.services.email, w.plugin.services.email);
  const first = w.service.send;
  assert.equal(holdServiceSends(w.plugin).services.email({}).send === first, false, 'a new service of the same function, held once');
  let calls = 0;
  const probe = { send: async () => { calls++; } };
  const object = { services: { email: probe } };
  holdServiceSends(object);
  holdServiceSends(object);
  await assert.rejects(() => object.services.email.send({ to: [] } as any), errors.ValidationError);
  await object.services.email.send({ to: 'a@b.c' } as any);
  assert.equal(calls, 1, 'a plugin that gives the service as an object is held once too, and what is not refused reaches the service');
  assert.deepEqual(holdServiceSends({}), {});
  assert.deepEqual(holdServiceSends({ services: {} }), { services: {} });
  const noSend = { services: { email: () => ({ other: 1 }) } };
  assert.deepEqual(holdServiceSends(noSend).services.email({}), { other: 1 }, 'a service with no send is left as it is');
});

test("a failure of the provider is the caller's own, as it was: the service passes it on", async () => {
  const w = world();
  const failure = Object.assign(new Error('Recipient refused'), { statusCode: 400 });
  w.strapi.plugin = () => ({ service: () => w.service, provider: { send: async () => { throw failure; } } });
  await assert.rejects(() => within(w, () => w.service.send({ to: 'a@b.c', subject: 'S', text: 'T' })), (e: any) => e === failure);
});

// ---- the mails the engine sends itself still go

const KEY = Buffer.alloc(32, 7).toString('base64');
async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test("a complaint's two mails (the desk's notice and the visitor's acknowledgement) are sent, with a subject, a name and an address as long as the form lets them be", async () => {
  const w = world();
  const result = { ref: 'REF-CMP-2569-123456', type: 'other', subject: 'ข'.repeat(255), name: 'N'.repeat(255), email: 'visitor@acme.test', anonymous: false };
  await withEnv({ COMPLAINT_NOTIFY_EMAIL: 'desk@acme.test', PII_ENCRYPTION_KEY: KEY }, () => within(w, () => (complaint as any).afterCreate({ result })));
  assert.equal(w.warnings.length, 0, w.warnings.join('; '));
  assert.deepEqual(w.provider.map((m) => m.to), ['desk@acme.test', 'visitor@acme.test']);
  for (const m of w.provider) { assert.equal(typeof m.subject, 'string'); assert.equal(typeof m.text, 'string'); assert.deepEqual(Object.keys(m).sort(), ['subject', 'text', 'to']); }
  assert.ok(String(w.provider[0].text).includes(result.ref));
});

test("an application's confirmation and a registration's welcome are sent", async () => {
  const w = world();
  await withEnv({ PII_ENCRYPTION_KEY: KEY }, async () => {
    await within(w, () => (application as any).afterCreate({ result: { ref: 'REF-APP-2569-123456', position: 'Clerk', email: 'applicant@acme.test', name: 'N'.repeat(255) } }));
    await within(w, () => (registration as any).afterCreate({ result: { username: 'u'.repeat(60), email: 'new@acme.test' } }));
  });
  assert.equal(w.warnings.length, 0, w.warnings.join('; '));
  assert.deepEqual(w.provider.map((m) => m.to), ['applicant@acme.test', 'new@acme.test']);
  for (const m of w.provider) assert.deepEqual(Object.keys(m).sort(), ['subject', 'text', 'to']);
});

test("a visitor's form whose mail is past a size is stored and answered as ever: the mail is not sent and a warning says so", async () => {
  const w = world();
  const result = { ref: 'REF-CMP-2569-123457', type: 'other', subject: 'x'.repeat(2_000_000), name: 'Visitor', email: 'visitor@acme.test', anonymous: false };
  await withEnv({ COMPLAINT_NOTIFY_EMAIL: 'desk@acme.test', PII_ENCRYPTION_KEY: KEY }, () => within(w, () => (complaint as any).afterCreate({ result })));
  assert.deepEqual(w.provider, [], 'neither mail was sent');
  assert.equal(w.warnings.length, 2, 'each says it was not sent');
  assert.match(w.warnings[0], /not sent/);
});
