// What a visitor's form does with a name, an address or a number that is shaped like what the engine writes for personal data (three base64
// parts joined by dots) without being it: it is text like any other, kept encrypted and read back as it was sent. Only a value that really
// decrypts under the key is the engine's own and is kept as it is, so a row sent back as it was stored is not sealed a second time.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { decryptPII, encryptFields, decryptFields, encryptPII, isCiphertext, looksEncrypted } from '../src/utils/pii-crypto';
import contactMessage from '../src/api/contact-message/content-types/contact-message/lifecycles';
import complaint from '../src/api/complaint/content-types/complaint/lifecycles';
import application from '../src/api/application/content-types/application/lifecycles';
import registration from '../src/api/registration/content-types/registration/lifecycles';

const KEY = Buffer.alloc(32, 7).toString('base64');
let before: string | undefined;
let hereStrapi: unknown;
let mails: Array<Record<string, any>> = [];
beforeEach(() => {
  before = process.env.PII_ENCRYPTION_KEY;
  process.env.PII_ENCRYPTION_KEY = KEY;
  // the form lifecycles send a notice to the person who filled the form in, through the email plugin's service
  hereStrapi = (global as any).strapi;
  mails = [];
  (global as any).strapi = { plugin: () => ({ service: () => ({ send: async (o: Record<string, any>) => { mails.push(o); } }) }), log: { warn: () => {}, error: () => {} } };
});
afterEach(() => {
  if (before === undefined) delete process.env.PII_ENCRYPTION_KEY; else process.env.PII_ENCRYPTION_KEY = before;
  (global as any).strapi = hereStrapi;
});

const LOOK_ALIKES = ["AAAA.AAAA.AAAA", "081.234.5678", "Dr.Jane.Smith", "a.b.c", "x+y/z=.p.q"];

test("every look-alike used here has the shape of the engine's own payload and none of them is one", () => {
  for (const v of LOOK_ALIKES) {
    assert.equal(looksEncrypted(v), true, v);
    assert.equal(isCiphertext(v), false, v);
  }
  assert.equal(isCiphertext(encryptPII("Plain Name")), true);
  assert.equal(isCiphertext("Plain Name"), false);
  assert.equal(isCiphertext(""), false);
  assert.equal(isCiphertext(null), false);
});

test("a value that only looks encrypted is encrypted like any other text and read back as it was", () => {
  for (const v of LOOK_ALIKES) {
    const doc: Record<string, any> = { name: v, email: "someone@sink.test" };
    encryptFields(doc, ["name", "email"]);
    assert.notEqual(doc.name, v, `${v} is stored sealed`);
    assert.equal(decryptPII(doc.name), v);
    decryptFields(doc, ["name", "email"]);
    assert.equal(doc.name, v, `${v} is read back as it was sent`);
    assert.equal(doc.email, "someone@sink.test");
  }
});

test("a value that really decrypts under the key is kept as it is, not sealed a second time", () => {
  const sealed = encryptPII("Plain Name");
  const doc: Record<string, any> = { name: sealed, phone: "" };
  encryptFields(doc, ["name", "phone"]);
  assert.equal(doc.name, sealed);
  assert.equal(doc.phone, "");
  decryptFields(doc, ["name", "phone"]);
  assert.equal(doc.name, "Plain Name");
});

test("a value shaped like a payload that another key sealed is no more the engine's own than a look-alike is", () => {
  process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  const foreign = encryptPII("Plain Name");
  process.env.PII_ENCRYPTION_KEY = KEY;
  assert.equal(isCiphertext(foreign), false);
  const doc: Record<string, any> = { name: foreign };
  encryptFields(doc, ["name"]);
  assert.notEqual(doc.name, foreign);
  decryptFields(doc, ["name"]);
  assert.equal(doc.name, foreign);
});

for (const [name, lifecycles, data] of [
  ["a contact message", contactMessage, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["a complaint", complaint, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["an application", application, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["a registration", registration, { email: "v@sink.test", firstname: "AAAA.AAAA.AAAA", lastname: "Dr.Jane.Smith", phone: "081.234.5678" }],
] as const) {
  test(`${name} with a look-alike in a personal-data field is made, stored sealed and read back as it was sent`, async () => {
    const sent: Record<string, any> = { ...data };
    const event: any = { params: { data: sent } };
    await (lifecycles as any).beforeCreate(event);
    for (const [k, v] of Object.entries(data)) assert.notEqual(sent[k], v, `${k} is stored sealed`);
    const stored = { ...sent };
    // what the database hands back, read by an editor or by the form's own notice
    const read = { ...stored };
    await (lifecycles as any).afterCreate({ result: read });
    for (const [k, v] of Object.entries(data)) assert.equal(read[k], v, `${k} is read back as it was sent`);
    // a form that writes to the person who filled it in writes to the address as sent, not to what the database holds
    for (const m of mails) assert.equal(m.to, (data as any).email, "the notice goes to the address as it was sent");
    const list = [{ ...stored }, { ...stored }];
    await (lifecycles as any).afterFindMany({ result: list });
    for (const row of list) for (const [k, v] of Object.entries(data)) assert.equal(row[k], v);
  });
}

// The order Strapi runs the lifecycles in (node_modules/@strapi/database/dist/entity-manager): create() and update() read the row back inside the
// call, so afterFindOne has opened it by the time the very same object is handed to afterCreate / afterUpdate. A row is opened once.
async function strapiCreate(lifecycles: any, sent: Record<string, any>) {
  const event: any = { params: { data: { ...sent } } };
  await lifecycles.beforeCreate(event);
  const stored = { ...event.params.data };
  const result = { ...stored };
  await lifecycles.afterFindOne({ params: {}, result });
  await lifecycles.afterCreate({ params: event.params, result });
  return { stored, result };
}
async function strapiUpdate(lifecycles: any, stored: Record<string, any>, changes: Record<string, any>) {
  const event: any = { params: { data: { ...changes } } };
  await lifecycles.beforeUpdate(event);
  const after = { ...stored, ...event.params.data };
  const result = { ...after };
  await lifecycles.afterFindOne({ params: {}, result });
  await lifecycles.afterUpdate({ params: event.params, result });
  return { stored: after, result };
}

for (const [name, lifecycles, data] of [
  ["a contact message", contactMessage, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["a complaint", complaint, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["an application", application, { name: "AAAA.AAAA.AAAA", email: "v@sink.test", phone: "081.234.5678" }],
  ["a registration", registration, { email: "v@sink.test", firstname: "AAAA.AAAA.AAAA", lastname: "Dr.Jane.Smith", phone: "081.234.5678" }],
] as const) {
  test(`${name} with a look-alike is made as Strapi makes a row (read back inside create, then afterCreate on the same object) and read back as sent`, async () => {
    const { stored, result } = await strapiCreate(lifecycles, data);
    for (const [k, v] of Object.entries(data)) {
      assert.notEqual(stored[k], v, `${k} is stored sealed`);
      assert.equal(result[k], v, `${k} comes back as it was sent`);
    }
  });

  test(`${name} is changed to a look-alike as Strapi changes a row, and read back as sent`, async () => {
    const first = await strapiCreate(lifecycles, { ...data, name: "Plain Name", firstname: "Plain", email: "plain@sink.test", lastname: "Plain" });
    const { stored, result } = await strapiUpdate(lifecycles, first.stored, data);
    for (const [k, v] of Object.entries(data)) {
      assert.notEqual(stored[k], v, `${k} is stored sealed`);
      assert.equal(result[k], v, `${k} comes back as it was sent`);
    }
  });

  test(`${name} with plain values is made and changed the same way, as before`, async () => {
    const plain = { ...data, name: "Plain Name", firstname: "Plain", lastname: "Name", email: "plain@sink.test", phone: "0800000000" };
    const { result } = await strapiCreate(lifecycles, plain);
    for (const [k, v] of Object.entries(plain)) assert.equal(result[k], v, k);
  });
}

test("a row is opened once: a second pass over the same object leaves it as it is, and a row sealed again can be opened again", () => {
  const sealed = encryptPII("AAAA.AAAA.AAAA");
  const row: Record<string, any> = { name: sealed };
  decryptFields(row, ["name"]);
  assert.equal(row.name, "AAAA.AAAA.AAAA");
  decryptFields(row, ["name"]); // the text that is now there is not a payload, even though it is shaped like one
  assert.equal(row.name, "AAAA.AAAA.AAAA");
  encryptFields(row, ["name"]);
  assert.notEqual(row.name, "AAAA.AAAA.AAAA");
  decryptFields(row, ["name"]);
  assert.equal(row.name, "AAAA.AAAA.AAAA");
  // another object with the same sealed text is another row
  const other: Record<string, any> = { name: sealed };
  decryptFields(other, ["name"]);
  assert.equal(other.name, "AAAA.AAAA.AAAA");
});

test("a value of a row that really is sealed by another key is still an error when the row is opened, as it always was", () => {
  process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  const foreign = encryptPII("Plain Name");
  process.env.PII_ENCRYPTION_KEY = KEY;
  assert.throws(() => decryptFields({ name: foreign }, ["name"]));
});
