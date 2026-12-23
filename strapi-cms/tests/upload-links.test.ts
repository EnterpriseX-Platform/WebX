// The stock upload plugin's one way of linking a file to an entry as the file is made (src/utils/upload-links.ts).
//
// Its upload route takes `ref`, `refId` and `field` beside the files and links the new file to the entry they name. A file is linked to
// an entry in the entry, where the hook holds the link to the rule of src/utils/media-links.ts, so the plugin's upload service refuses a
// request that carries them, by whichever route it came, and makes the file for one that does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import uploadExtension from '../src/extensions/upload/strapi-server';
import { holdUploadLinks, namesAnEntry, LINK_ON_UPLOAD_REFUSED } from '../src/utils/upload-links';

const FILE = { filepath: '/tmp/x.png', originalFilename: 'x.png', mimetype: 'image/png', size: 4 };

/** a stand-in for the plugin's own service: what it is given, and what it answers */
function stockService() {
  const calls: { self: unknown; args: unknown[] }[] = [];
  const service: any = {
    other: () => 'untouched',
    async upload(this: unknown, ...args: unknown[]) { calls.push({ self: this, args }); return [{ id: 77, name: 'x.png' }]; },
  };
  return { service, calls };
}
const refusedAs = (e: any) => e?.name === 'ForbiddenError' && e.message === LINK_ON_UPLOAD_REFUSED;

test('a request names an entry by any of the three fields the plugin reads, and by no other', () => {
  for (const named of [{ ref: 'api::banner.banner', refId: 5, field: 'image' }, { ref: 'api::banner.banner' }, { refId: 5 }, { refId: '5' }, { field: 'image' }, { refId: 0 }]) {
    assert.equal(namesAnEntry({ fileInfo: { name: 'x' }, ...named }), true, JSON.stringify(named));
  }
  for (const none of [undefined, null, '', 5, [], {}, { fileInfo: { name: 'x' } }, { ref: '', refId: null, field: undefined }, { path: '/1' }, { reference: 'x' }]) {
    assert.equal(namesAnEntry(none), false, JSON.stringify(none));
  }
});

test('the upload service made by a factory refuses a request that names an entry, whoever makes it, and does not make the file', async () => {
  const { service, calls } = stockService();
  const plugin = holdUploadLinks({ services: { upload: () => service } });
  const held = plugin.services.upload({ strapi: {} });
  for (const data of [{ ref: 'api::banner.banner', refId: 168, field: 'image' }, { fileInfo: { name: 'x' }, refId: '168', ref: 'api::banner.banner', field: 'image' }, { ref: 'api::banner.banner' }]) {
    await assert.rejects(held.upload({ data, files: FILE }, { user: { id: 1, roles: [{ code: 'strapi-super-admin' }] } }), refusedAs, JSON.stringify(data));
    await assert.rejects(held.upload({ data, files: [FILE] }), refusedAs, 'with no account either (the content API\'s route)');
  }
  assert.deepEqual(calls, [], 'the plugin made nothing');
});

test('a request that names none is the plugin\'s own: the same arguments, the same answer, the same `this`', async () => {
  const { service, calls } = stockService();
  const held = holdUploadLinks({ services: { upload: () => service } }).services.upload({ strapi: {} });
  const input = { data: { fileInfo: { name: 'x.png', caption: 'c', folder: null } }, files: FILE };
  const opts = { user: { id: 9 } };
  assert.deepEqual(await held.upload(input, opts), [{ id: 77, name: 'x.png' }]);
  assert.deepEqual(await held.upload({ data: {}, files: FILE }), [{ id: 77, name: 'x.png' }], 'the forms that attach what a visitor sent');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].self, held);
  assert.deepEqual(calls[0].args, [input, opts]);
  assert.equal(held.other(), 'untouched', 'the rest of the service is as it was');
});

test('a service that is an object, and not made by a function, is held the same, and is held once however often the plugin is passed through', async () => {
  const { service, calls } = stockService();
  const plugin = { services: { upload: service } };
  holdUploadLinks(plugin);
  holdUploadLinks(plugin);
  await assert.rejects(service.upload({ data: { refId: 1, ref: 'a', field: 'b' }, files: FILE }), refusedAs);
  await service.upload({ data: {}, files: FILE });
  assert.equal(calls.length, 1, 'called once, not once for each time it was held');
  // and the factory form twice
  const again = stockService();
  const made = holdUploadLinks(holdUploadLinks({ services: { upload: () => again.service } }));
  const one = made.services.upload({ strapi: {} });
  await one.upload({ data: {}, files: FILE });
  assert.equal(again.calls.length, 1);
  // a definition that is passed through again is the one already held: its factory is not wrapped a second time
  const definition = holdUploadLinks({ services: { upload: () => stockService().service } });
  const heldFactory = definition.services.upload;
  holdUploadLinks(definition);
  assert.equal(definition.services.upload, heldFactory, 'the definition is held once');
  // a factory that gives back the very same service each time it is asked holds it once, not once for each time
  const shared = stockService();
  const make = holdUploadLinks({ services: { upload: () => shared.service } }).services.upload;
  const first = make({ strapi: {} }).upload;
  assert.equal(make({ strapi: {} }).upload, first, 'the same service is held once');
  await make({ strapi: {} }).upload({ data: {}, files: FILE });
  assert.equal(shared.calls.length, 1);
});

test('a plugin with no upload service, or no services, is left as it is', () => {
  const none: any = {};
  assert.equal(holdUploadLinks(none), none);
  const other: any = { services: { folder: () => ({}) } };
  assert.deepEqual(Object.keys(holdUploadLinks(other).services), ['folder']);
  assert.equal(holdUploadLinks(undefined), undefined);
  const noUpload: any = { services: { upload: () => ({ somethingElse: 1 }) } };
  assert.deepEqual(holdUploadLinks(noUpload).services.upload({}), { somethingElse: 1 });
});

test("the extension holds the plugin's real upload service as well as its routes", () => {
  const loaded = require('@strapi/upload/strapi-server');
  const make = loaded.default || loaded;
  const stock = typeof make === 'function' ? make() : make;
  const plugin = { ...stock, services: { ...stock.services }, routes: { ...stock.routes, admin: structuredClone(stock.routes.admin), viewConfiguration: structuredClone(stock.routes.viewConfiguration) } };
  assert.equal(typeof plugin.services.upload, 'function', "the plugin makes its upload service by a function: that is the form this holds");
  const held = uploadExtension(plugin);
  assert.notEqual(held.services.upload, stock.services.upload, 'the service is the held one');
  assert.equal(typeof held.services.upload, 'function');
  assert.ok(held.routes.admin.routes.some((r: any) => (r.config?.policies || []).some((p: any) => (typeof p === 'string' ? p : p?.name) === 'global::upload-scope')), 'and the routes are held as they were');
  assert.equal(typeof stock.services.upload, 'function', "the plugin's own module is untouched");
});
