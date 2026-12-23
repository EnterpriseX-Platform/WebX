// What the address field of a form that writes to the person who filled it in is held to (a complaint, an application, a registration): one
// address and nothing else. The mail goes to the address as it is stored, so a field that holds several would send one mail to each, for the
// cost of one submission. It is refused where the entry is made (400), before a file is stored for it, and checked again where the mail is sent.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { errors } from '@strapi/utils';
import { isPlainAddress, addressRefusal, PLAIN_ADDRESS_REFUSED, LIMITS } from '../src/utils/email-message';
import { encryptFields } from '../src/utils/pii-crypto';
import complaint from '../src/api/complaint/content-types/complaint/lifecycles';
import application from '../src/api/application/content-types/application/lifecycles';
import registration from '../src/api/registration/content-types/registration/lifecycles';
import complaintController from '../src/api/complaint/controllers/complaint';
import applicationController from '../src/api/application/controllers/application';

const KEY = Buffer.alloc(32, 7).toString('base64');
let before: string | undefined;
let hereStrapi: unknown;
let mails: Array<Record<string, any>> = [];
let warned: string[] = [];
const hereNotify = process.env.COMPLAINT_NOTIFY_EMAIL;
beforeEach(() => {
  before = process.env.PII_ENCRYPTION_KEY;
  process.env.PII_ENCRYPTION_KEY = KEY;
  process.env.COMPLAINT_NOTIFY_EMAIL = 'desk@sink.test';
  hereStrapi = (global as any).strapi;
  mails = [];
  warned = [];
  (global as any).strapi = { plugin: () => ({ service: () => ({ send: async (o: Record<string, any>) => { mails.push(o); } }) }), log: { warn: (m: string) => { warned.push(m); }, error: () => {} } };
});
afterEach(() => {
  if (before === undefined) delete process.env.PII_ENCRYPTION_KEY; else process.env.PII_ENCRYPTION_KEY = before;
  if (hereNotify === undefined) delete process.env.COMPLAINT_NOTIFY_EMAIL; else process.env.COMPLAINT_NOTIFY_EMAIL = hereNotify;
  (global as any).strapi = hereStrapi;
});

const PLAIN = ['a@x.test', 'first.last+tag@sub.example.org', "o'brien@x.test", 'a_b-c@x-y.test', 'ผู้ใช้@ตัวอย่าง.ไทย', 'x@localhost'];
const NOT_PLAIN: Array<[string, unknown]> = [
  ['a comma', 'a@x.test,b@y.test'], ['a comma and a space', 'a@x.test, b@y.test'], ['a semicolon', 'a@x.test;b@y.test'], ['a space between two', 'a@x.test b@y.test'],
  ['a name with angle brackets', 'Ann <a@x.test>'], ['angle brackets only', '<a@x.test>'], ['a line break', 'a@x.test\nbcc: b@y.test'], ['a carriage return', 'a@x.test\rb@y.test'],
  ['a Unicode line separator', 'a@x.test\u2028b@y.test'], ['a quoted part', '"a b"@x.test'], ['a comment', 'a@x.test (Ann)'], ['a group', 'team: a@x.test;'],
  ['a square bracket', 'a@[10.0.0.1]'], ['a backslash', 'a\\b@x.test'], ['two at signs', 'a@b@x.test'], ['no at sign', 'a.b.c'], ['nothing before the at sign', '@x.test'],
  ['nothing after the at sign', 'a@'], ['more than the longest address', 'a'.repeat(LIMITS.ADDRESS - 6) + '@x.test'], ['a list', ['a@x.test', 'b@y.test']], ['a one-item list', ['a@x.test']],
  ['an object', { to: 'a@x.test' }], ['a number', 42], ['true', true],
];

test('one plain address is an address, and nothing else is', () => {
  for (const a of PLAIN) assert.equal(isPlainAddress(a), true, a);
  assert.equal(isPlainAddress('a'.repeat(LIMITS.ADDRESS - 7) + '@x.test'), true, 'the longest address is an address');
  for (const [what, v] of NOT_PLAIN) assert.equal(isPlainAddress(v), false, what);
  assert.equal(isPlainAddress(''), false);
  assert.equal(isPlainAddress(' a@x.test'), false, 'the check of a stored value does not trim');
});

test('a form may leave the address out or empty, and spaces around one address do not count', () => {
  for (const v of [undefined, null, '', '   ']) assert.equal(addressRefusal(v), null, JSON.stringify(v));
  for (const a of PLAIN) assert.equal(addressRefusal(' ' + a + ' '), null, a);
  for (const [what, v] of NOT_PLAIN) assert.equal(addressRefusal(v), PLAIN_ADDRESS_REFUSED, what);
});

for (const [name, lifecycles, data] of [
  ['a complaint', complaint, { name: 'Ann', phone: '0800000000' }],
  ['an application', application, { name: 'Ann', phone: '0800000000' }],
  ['a registration', registration, { firstname: 'Ann', lastname: 'Lee', phone: '0800000000' }],
] as const) {
  test(`${name} whose address is not one plain address is refused where it is made (400), and nothing is sent`, async () => {
    for (const [what, v] of NOT_PLAIN) {
      const event: any = { params: { data: { ...data, email: v } } };
      await assert.rejects((lifecycles as any).beforeCreate(event), (e: any) => e instanceof errors.ValidationError && e.message === PLAIN_ADDRESS_REFUSED, what);
    }
    assert.deepEqual(mails, []);
  });

  test(`${name} with one address, left out, empty or spaced is made, the address stored trimmed`, async () => {
    for (const [sent, kept] of [['a@x.test', 'a@x.test'], ['  a@x.test ', 'a@x.test']] as const) {
      const event: any = { params: { data: { ...data, email: sent } } };
      await (lifecycles as any).beforeCreate(event);
      assert.notEqual(event.params.data.email, sent.trim(), 'it is stored sealed');
      const row = { ...event.params.data };
      await (lifecycles as any).afterFindOne({ params: {}, result: row });
      assert.equal(row.email, kept);
    }
    for (const v of [undefined, null, '']) {
      const event: any = { params: { data: { ...data, ...(v === undefined ? {} : { email: v }) } } };
      await (lifecycles as any).beforeCreate(event);
    }
  });

  test(`${name} made as Strapi makes a row sends its mail to the one address, and to no one else`, async () => {
    const event: any = { params: { data: { ...data, email: 'ann@x.test' } } };
    await (lifecycles as any).beforeCreate(event);
    const result = { ...event.params.data };
    await (lifecycles as any).afterFindOne({ params: {}, result });
    await (lifecycles as any).afterCreate({ params: event.params, result });
    const toVisitor = mails.filter((m) => m.to !== 'desk@sink.test');
    assert.equal(toVisitor.length, 1, 'one mail to the person who filled the form in');
    assert.equal(toVisitor[0].to, 'ann@x.test', 'to the address, as a single address');
    assert.equal(mails.filter((m) => m.to === 'desk@sink.test').length, name === 'a complaint' ? 1 : 0, 'and the notice to the desk where the form has one');
    for (const m of mails) assert.equal(typeof m.to, 'string');
  });

  test(`${name} that holds something else where the mail would go (made another way) sends nothing to it, and says so`, async () => {
    for (const [what, v] of NOT_PLAIN.filter(([, x]) => typeof x === 'string')) {
      mails = []; warned = [];
      // a row that holds it sealed, as the database would hand it back (written by something that does not go through beforeCreate)
      const result: Record<string, any> = { ...data, email: v, ref: 'REF-1', username: 'u1' };
      encryptFields(result, ['email']);
      await (lifecycles as any).afterCreate({ params: {}, result });
      assert.deepEqual(mails.filter((m) => m.to !== 'desk@sink.test'), [], what);
      for (const m of mails) assert.equal(m.to, 'desk@sink.test', what);
      assert.ok(warned.some((w) => /not one plain address/.test(w)), what + ': it says so');
    }
  });
}

test('a complaint with an address that is not one is refused by the form before a file is stored for it, and one that is made is made', async () => {
  let uploads = 0;
  const created: any[] = [];
  const strapi: any = {
    contentType: (uid: string) => ({ uid, kind: 'collectionType', attributes: {} }),
    plugin: () => ({ service: () => ({ upload: async () => { uploads += 1; return [{ id: 41 }]; } }) }),
    documents: () => ({ create: async (p: any) => { created.push(p); return { ref: 'REF-1' }; } }),
  };
  for (const [name, controller, extra, file] of [
    ['complaint', complaintController, { type: 'other', subject: 's', detail: 'd', anonymous: false, name: 'Ann' }, 'files.attachment'],
    ['application', applicationController, { jobId: 'j1', position: 'p', name: 'Ann' }, 'files.resume'],
  ] as const) {
    const ctl: any = (controller as any)({ strapi });
    for (const [what, v] of NOT_PLAIN.filter(([, x]) => typeof x === 'string' || Array.isArray(x))) {
      const ctx: any = { state: {}, request: { body: { data: JSON.stringify({ ...extra, email: v }) }, files: { [file]: { size: 12, originalFilename: 'a.png' } } }, status: 200, body: undefined };
      await ctl.submit(ctx);
      assert.equal(ctx.status, 400, `${name}: ${what}`);
      assert.equal(ctx.body.error.message, PLAIN_ADDRESS_REFUSED);
    }
    assert.equal(uploads, 0, `${name}: no file was stored for an entry that was refused`);
    assert.equal(created.length, 0, `${name}: no entry was made`);
    const ok: any = { state: {}, request: { body: { data: JSON.stringify({ ...extra, email: 'ann@x.test' }) }, files: { [file]: { size: 12, originalFilename: 'a.png' } } }, status: 200, body: undefined };
    await ctl.submit(ok);
    assert.equal(ok.status, 200);
    assert.equal(created.at(-1).data.email, 'ann@x.test');
    assert.equal(uploads, 1);
    uploads = 0; created.length = 0;
  }
  // an anonymous complaint holds no address, whatever the request said
  const anon: any = { state: {}, request: { body: { data: JSON.stringify({ type: 'other', subject: 's', detail: 'd', anonymous: true, email: 'a@x.test, b@y.test' }) }, files: {} }, status: 200, body: undefined };
  await (complaintController as any)({ strapi }).submit(anon);
  assert.equal(anon.status, 200);
  assert.equal(created.at(-1).data.email, '');
});
