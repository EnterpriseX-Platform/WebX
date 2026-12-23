// A file that a service account uploads for a person is made in that person's workspace (src/utils/upload-placement.ts).
//
// Studio uploads with the shared service account, or a workspace's own, for a person signed in through webx-control, and every person calls
// through the same account, so the account an upload is recorded as says nothing about which workspace it is for. The upload service places
// the file as it makes it, in the workspace webx-control's token names, so that no file a person uploaded is left for anyone to take.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import uploadExtension from '../src/extensions/upload/strapi-server';
import { placeUploads } from '../src/utils/upload-placement';
import { LINK_ON_UPLOAD_REFUSED } from '../src/utils/upload-links';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { actingHeaders, actingToken, engineChecksActingTokens } from './support/acting-token';

const OPS = 1, ANN = 2, GIL = 4, ULA = 5, SCHED = 7, SVC = 8;
const ACCOUNTS = { [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [GIL]: ['strapi-editor'], [ULA]: ['strapi-author'], [SCHED]: ['strapi-super-admin'], [SVC]: ['strapi-editor'] };
const EMAILS: Record<number, string> = { [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [GIL]: 'gil@globex.test', [ULA]: 'ula@acme.test', [SCHED]: 'scheduler@webx.local', [SVC]: 'svc-acme@svc.webx.internal' };
const ACME = 3, GLOBEX = 40;
const FILE = { filepath: '/tmp/x.png', originalFilename: 'x.png', mimetype: 'image/png', size: 4 };

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

function world() {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[ULA]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  return fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, files: [] });
}
type World = ReturnType<typeof world>;

/** the plugin's own upload service, as far as this hold sees it: it makes a row for each file, as the account it is given, and answers the
 * rows it made (with no workspace on them, as the plugin's answer has none) */
function stockService(f: World, over: { files?: number } = {}) {
  const calls: { self: unknown; args: unknown[] }[] = [];
  const service: any = {
    other: () => 'untouched',
    async upload(this: unknown, ...args: unknown[]) {
      calls.push({ self: this, args });
      const made = [];
      for (let i = 0; i < (over.files ?? 1); i++) {
        const row = { id: 100 + f.files.length + 1, documentId: 'up-' + (f.files.length + 1), name: 'x.png', tenant: null as number | null, createdBy: (args[1] as any)?.user?.id ?? null };
        f.files.push(row);
        made.push({ id: row.id, documentId: row.documentId, name: row.name });
      }
      return made;
    },
    async remove(file: any) { f.removedFiles.push(file.documentId); f.files.splice(f.files.findIndex((x) => x.documentId === file.documentId), 1); },
  };
  return { service, calls };
}

/** one upload through the extension's hold, by `account`, in a request that carries `header` (none: no request at all) */
async function upload(f: World, svc: ReturnType<typeof stockService>, account: number | null, header: Record<string, string> | null, data: any = {}) {
  const plugin = uploadExtension({ routes: {}, services: { upload: () => svc.service } });
  const held = plugin.services.upload({ strapi: {} });
  f.setRequest(header === null ? null : adminCtx(account ?? SCHED, EMAILS[account ?? SCHED], { header }));
  const user = account === null ? undefined : { id: account, email: EMAILS[account] };
  return asGlobal(f.strapi, () => held.upload({ data, files: FILE }, user ? { user } : undefined));
}
const placedIn = (f: World, documentId: string) => f.files.find((x) => x.documentId === documentId)?.tenant;
const forPerson = (tenant: string, sub: string, role = 'editor', over: Record<string, unknown> = {}) => actingHeaders(tenant, role, { sub, ...over });

test('what the shared account uploads for a person on webx-control\'s token is placed in the workspace the token names, as it is made', async () => {
  for (const [tenant, id] of [['acme', ACME], ['globex', GLOBEX]] as const) {
    const f = world();
    const svc = stockService(f, { files: 2 });
    const answer = await upload(f, svc, SCHED, forPerson(tenant, EMAILS[ANN]));
    assert.deepEqual(answer, [{ id: 101, documentId: 'up-1', name: 'x.png' }, { id: 102, documentId: 'up-2', name: 'x.png' }], 'the plugin\'s own answer');
    assert.equal(placedIn(f, 'up-1'), id);
    assert.equal(placedIn(f, 'up-2'), id);
    assert.deepEqual(f.fileWrites, [{ documentId: 'up-1', data: { tenant: id } }, { documentId: 'up-2', data: { tenant: id } }]);
    // the file is still recorded as the shared account's: only its workspace is set
    assert.deepEqual(f.files.map((x) => x.createdBy), [SCHED, SCHED]);
  }
});

test('the same for a workspace\'s own service account, for its own workspace only: another workspace\'s token, or none, is refused before anything is made', async () => {
  const f = world();
  const svc = stockService(f);
  await upload(f, svc, SVC, forPerson('acme', EMAILS[ANN]));
  assert.equal(placedIn(f, 'up-1'), ACME);
  for (const header of [forPerson('globex', EMAILS[GIL]), {}, { 'x-webx-acting-email': EMAILS[ANN], 'x-webx-acting-tenant': 'acme' }, { ...forPerson('acme', EMAILS[ANN]), 'x-webx-acting': 'not.a.token' }]) {
    const g = world();
    const s = stockService(g);
    await assert.rejects(upload(g, s, SVC, header), (e: any) => e?.name === 'ForbiddenError', JSON.stringify(header));
    assert.deepEqual(s.calls, [], 'the plugin made nothing');
    assert.deepEqual(g.files, [], 'and nothing is left');
  }
});

test('a call that names a person on anything that is not a good token is refused before anything is made, as the document hook refuses it', async () => {
  const good = forPerson('acme', EMAILS[ANN]);
  const soon = Math.floor(Date.now() / 1000);
  const bad: [string, Record<string, string>][] = [
    ['a token signed by another key', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { sub: EMAILS[ANN] }, 'other') }],
    ['an expired token', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { sub: EMAILS[ANN], iat: soon - 700, nbf: soon - 701, exp: soon - 600 }) }],
    ['text that is no token', { ...good, 'x-webx-acting': 'not.a.token' }],
    ['a token for a workspace the engine does not have', forPerson('nowhere', EMAILS[ANN])],
    ['headers that name another workspace', { ...good, 'x-webx-acting-tenant': 'globex' }],
    ['headers that name another person', { ...good, 'x-webx-acting-email': EMAILS[GIL] }],
    ['the old headers alone, which place no one here', { 'x-webx-acting-email': EMAILS[ANN], 'x-webx-acting-tenant': 'acme' }],
    ['a workspace named beside the token that is another', { ...good, 'x-tenant': 'globex' }],
  ];
  for (const [what, header] of bad) {
    const f = world();
    const svc = stockService(f);
    // the refusal says why the check refused: only a token that names a workspace the engine does not have is told so
    const unknownWorkspace = what.startsWith('a token for a workspace');
    await assert.rejects(upload(f, svc, SCHED, header), (e: any) => e?.name === 'ForbiddenError' && /workspace this engine does not have/.test(String(e.message)) === unknownWorkspace, what);
    assert.deepEqual(svc.calls, [], `${what}: the plugin made nothing`);
    assert.deepEqual(f.files, [], `${what}: nothing is left`);
  }
});

test('a call that names no one is the account\'s own (an operator\'s session): its file stays with no workspace, and is the plugin\'s answer', async () => {
  const f = world();
  const svc = stockService(f);
  assert.deepEqual(await upload(f, svc, SCHED, {}), [{ id: 101, documentId: 'up-1', name: 'x.png' }]);
  assert.equal(placedIn(f, 'up-1'), null);
  assert.deepEqual(f.fileWrites, []);
  // as is a request with no request context at all (the seed), or no account (a visitor's form)
  assert.deepEqual(await upload(f, svc, SCHED, null), [{ id: 102, documentId: 'up-2', name: 'x.png' }]);
  assert.deepEqual(await upload(f, svc, null, forPerson('acme', EMAILS[ANN])), [{ id: 103, documentId: 'up-3', name: 'x.png' }]);
  assert.deepEqual(f.fileWrites, []);
  assert.deepEqual(f.files.map((x) => x.tenant), [null, null, null]);
});

test('an account that is a person\'s own is the plugin\'s own, whatever its request carries: its upload is its own, and Studio claims it as that person', async () => {
  const f = world();
  const svc = stockService(f);
  await upload(f, svc, ULA, forPerson('globex', EMAILS[GIL]));
  await upload(f, svc, OPS, {});
  await upload(f, svc, ANN, { 'x-webx-acting': 'not.a.token' });
  assert.deepEqual(f.files.map((x) => [x.createdBy, x.tenant]), [[ULA, null], [OPS, null], [ANN, null]]);
  assert.deepEqual(f.fileWrites, []);
});

test('the plugin is called with the arguments it was given, as the same service, and the rest of the service is left as it is', async () => {
  const f = world();
  const svc = stockService(f);
  const plugin = placeUploads({ services: { upload: () => svc.service } });
  const held = plugin.services.upload({ strapi: {} });
  const input = { data: { fileInfo: { name: 'x.png', caption: 'c', folder: null } }, files: FILE };
  const opts = { user: { id: SCHED, email: EMAILS[SCHED] }, other: true };
  f.setRequest(adminCtx(SCHED, EMAILS[SCHED], { header: forPerson('acme', EMAILS[ANN]) }));
  await asGlobal(f.strapi, () => held.upload(input, opts));
  assert.equal(svc.calls.length, 1);
  assert.equal(svc.calls[0].self, held);
  assert.deepEqual(svc.calls[0].args, [input, opts]);
  assert.equal(held.other(), 'untouched');
  // held once, however often the plugin is passed through, and whichever way the plugin gives the service
  placeUploads(plugin);
  await asGlobal(f.strapi, () => held.upload(input, opts));
  assert.equal(svc.calls.length, 2);
  assert.equal(f.fileWrites.length, 2, 'placed once for each file, not once for each time it was held');
  const object = stockService(f);
  const asObject = { services: { upload: object.service } };
  placeUploads(placeUploads(asObject));
  await asGlobal(f.strapi, () => object.service.upload(input, opts));
  assert.equal(object.calls.length, 1);
  assert.equal(f.fileWrites.length, 3);
  // and a definition that is passed through again is the one already held: its factory is not wrapped a second time
  const definition = placeUploads({ services: { upload: () => stockService(f).service } });
  const heldFactory = definition.services.upload;
  placeUploads(definition);
  assert.equal(definition.services.upload, heldFactory, 'the definition is held once');
  assert.deepEqual(placeUploads({}), {});
  assert.deepEqual(placeUploads({ services: {} }), { services: {} });
});

test('a file that cannot be placed is not left behind: what the call made is removed, and the call fails with what failed', async () => {
  const f = world();
  const svc = stockService(f, { files: 2 });
  const real = f.strapi.db.query;
  f.strapi.db.query = (uid: string) => (uid === 'plugin::upload.file' ? { ...real(uid), update: async () => { throw new Error('the database is gone'); } } : real(uid));
  await assert.rejects(upload(f, svc, SCHED, forPerson('acme', EMAILS[ANN])), /the database is gone/);
  assert.deepEqual(f.removedFiles, ['up-1', 'up-2']);
  assert.deepEqual(f.files, []);
  // and when the removal fails as well, it is the first failure that is told
  const g = world();
  const s = stockService(g);
  s.service.remove = async () => { throw new Error('the disk is gone'); };
  const realG = g.strapi.db.query;
  g.strapi.db.query = (uid: string) => (uid === 'plugin::upload.file' ? { ...realG(uid), update: async () => { throw new Error('the database is gone'); } } : realG(uid));
  await assert.rejects(upload(g, s, SCHED, forPerson('acme', EMAILS[ANN])), /the database is gone/);
});

test('a request that links the file to an entry is refused first, whoever makes it and whatever its token is: the plugin makes nothing', async () => {
  for (const header of [forPerson('acme', EMAILS[ANN]), { 'x-webx-acting': 'not.a.token', 'x-webx-acting-email': EMAILS[ANN], 'x-webx-acting-tenant': 'acme' }, {}]) {
    const f = world();
    const svc = stockService(f);
    await assert.rejects(upload(f, svc, SCHED, header, { ref: 'api::banner.banner', refId: 5, field: 'image' }), (e: any) => e?.name === 'ForbiddenError' && e.message === LINK_ON_UPLOAD_REFUSED);
    assert.deepEqual(svc.calls, []);
  }
});
