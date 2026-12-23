// The media library's routes (src/api/media-meta) and whose a file is.
//
// A file belongs to one workspace or to none yet (an upload nobody has claimed, an attachment a visitor's form made). The people a
// workspace lists work with its files; a file that no workspace holds is touched only by the person who uploaded it, or by a Super Admin
// (utils/media-ownership.ts), and what a service account uploaded is a Super Admin's alone, whoever calls through it; and the people a
// workspace lists change, release and remove its files by one rule.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import media from '../src/api/media-meta/controllers/media-meta';
import { mayTouchUnclaimedFile } from '../src/utils/media-ownership';
import { personsOwnAccount } from '../src/utils/media-caller';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx, type FakeFile, type Options } from './support/fake-registry';
import { actingHeaders, actingToken, engineChecksActingTokens } from './support/acting-token';

const OPS = 1, ANN = 2, AVA = 3, GIL = 4, ULA = 5, ZED = 6, SCHED = 7, SVC = 8;
const ACCOUNTS = {
  [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ULA]: ['strapi-author'], [ZED]: ['strapi-author'],
  [SCHED]: ['strapi-super-admin'], [SVC]: ['strapi-editor'],
};
const EMAILS: Record<number, string> = {
  [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ULA]: 'ula@acme.test', [ZED]: 'zed@globex.test',
  [SCHED]: 'scheduler@webx.local', [SVC]: 'svc-acme@svc.webx.internal',
};
const ACME = 3, GLOBEX = 40;

/** acme lists Ann, Ava, Ula and the operator (a Super Admin who is on a roster); globex lists Gil and Zed */
function world(files: FakeFile[] = FILES(), over: Partial<Options> = {}) {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[ULA], EMAILS[OPS]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL], EMAILS[ZED]], customRoleAssignments: {} },
  ];
  return fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, files, ...over });
}
const FILES = (): FakeFile[] => [
  { id: 1, documentId: 'file-own', name: 'own.png', tenant: ACME, createdBy: ANN },
  { id: 2, documentId: 'file-ula', name: 'ula.png', tenant: null, createdBy: ULA },
  { id: 3, documentId: 'file-form', name: 'form.pdf', tenant: null, createdBy: null },
  { id: 4, documentId: 'file-globex', name: 'globex.png', tenant: GLOBEX, createdBy: GIL },
  { id: 5, documentId: 'file-gil', name: 'gil.png', tenant: null, createdBy: GIL },
  { id: 6, documentId: 'file-sched', name: 'sched.png', tenant: null, createdBy: SCHED },
  { id: 7, documentId: 'file-svc', name: 'svc.png', tenant: null, createdBy: SVC },
];
/** what a service account uploaded for acme's people, placed in acme as it was made (utils/upload-placement.ts) */
const PLACED: FakeFile[] = [
  { id: 8, documentId: 'file-placed', name: 'placed.png', tenant: ACME, createdBy: SCHED },
  { id: 9, documentId: 'file-placed-svc', name: 'placed-svc.png', tenant: ACME, createdBy: SVC },
];

beforeEach(() => invalidateAdminTenants());
let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

type World = ReturnType<typeof world>;
/** one call of a handler, by the account `who`, on a world of its own */
async function call(handler: 'update' | 'remove' | 'list', who: number, id: string | undefined, body: any = {}, f: World = world(), header: Record<string, string> = {}) {
  const ctx = adminCtx(who, EMAILS[who], { body, header });
  ctx.params = { id };
  await asGlobal(f.strapi, () => (media as any)[handler](ctx));
  return { ctx, f };
}
const refused = (r: { ctx: any; f: World }) => {
  assert.equal(r.ctx.status, 403, JSON.stringify(r.ctx.body));
  assert.deepEqual(r.f.fileWrites, [], 'nothing was written');
  assert.deepEqual(r.f.removedFiles, [], 'nothing was removed');
};
const claimedBy = (r: { ctx: any; f: World }, documentId: string, tenant: number | null) => {
  assert.equal(r.ctx.status, 200, JSON.stringify(r.ctx.body));
  assert.equal(r.f.fileWrites.length, 1);
  assert.equal(r.f.fileWrites[0].documentId, documentId);
  assert.equal(r.f.fileWrites[0].data.tenant, tenant);
};

test('the account that uploaded a file claims it, as Studio does straight after an upload, and puts its caption and tags on it', async () => {
  const r = await call('update', ULA, 'file-ula', { caption: 'A caption', tags: 'news' });
  claimedBy(r, 'file-ula', ACME);
  assert.equal(r.f.fileWrites[0].data.caption, 'A caption');
  assert.equal(r.f.fileWrites[0].data.tags, 'news');
  // and it is the workspace's now: the library lists it
  const list = await call('list', ULA, undefined, {}, r.f);
  assert.deepEqual(list.ctx.body.data.map((x: any) => x.documentId).sort(), ['file-own', 'file-ula']);
});

test('nobody else claims, changes or removes a file that no workspace holds: not a person of the same workspace, not another workspace, not an Editor', async () => {
  for (const who of [ANN, AVA, GIL, ZED]) {
    refused(await call('update', who, 'file-ula', {}));
    refused(await call('update', who, 'file-ula', { caption: 'mine' }));
    refused(await call('update', who, 'file-ula', { tenant: null }));
    refused(await call('remove', who, 'file-ula'));
  }
  // not the uploader of another file either
  refused(await call('update', ULA, 'file-gil', {}));
  refused(await call('remove', ULA, 'file-gil'));
});

test('a file no uploader is on record for (what a form made) is a Super Admin\'s alone', async () => {
  for (const who of [ANN, AVA, ULA, GIL, ZED]) {
    refused(await call('update', who, 'file-form', {}));
    refused(await call('remove', who, 'file-form'));
  }
  claimedBy(await call('update', OPS, 'file-form', { caption: 'checked' }), 'file-form', ACME);
  const gone = await call('remove', OPS, 'file-form');
  assert.equal(gone.ctx.status, 200);
  assert.deepEqual(gone.f.removedFiles, ['file-form']);
});

test('a Super Admin claims, changes or removes any file that no workspace holds, whoever uploaded it', async () => {
  claimedBy(await call('update', OPS, 'file-ula', {}), 'file-ula', ACME);
  claimedBy(await call('update', OPS, 'file-gil', {}), 'file-gil', ACME);
  const gone = await call('remove', OPS, 'file-gil');
  assert.equal(gone.ctx.status, 200);
  assert.deepEqual(gone.f.removedFiles, ['file-gil']);
});

test("a workspace's own files are its people's: any of them changes or removes one, and another workspace's people do neither", async () => {
  const ava = await call('update', AVA, 'file-own', { alternativeText: 'a picture' });
  claimedBy(ava, 'file-own', ACME);
  assert.equal(ava.f.fileWrites[0].data.alternativeText, 'a picture');
  const ula = await call('remove', ULA, 'file-own');
  assert.equal(ula.ctx.status, 200);
  assert.deepEqual(ula.f.removedFiles, ['file-own']);
  for (const who of [GIL, ZED, OPS]) {
    refused(await call('update', who, who === OPS ? 'file-globex' : 'file-own', { caption: 'x' }));
    refused(await call('remove', who, who === OPS ? 'file-globex' : 'file-own'));
  }
  refused(await call('update', ANN, 'file-globex', {}));
  refused(await call('remove', ANN, 'file-globex'));
});

test("a workspace's people release one of its files to no workspace as they remove one: any of them, an Author too, and no one else's", async () => {
  for (const who of [ANN, AVA, ULA, OPS]) claimedBy(await call('update', who, 'file-own', { tenant: null }), 'file-own', null);
  for (const who of [GIL, ZED]) refused(await call('update', who, 'file-own', { tenant: null }));
  // and the one rule is the removal's: whoever may remove it may release it, and the other way
  for (const who of [ANN, AVA, ULA, OPS]) assert.equal((await call('remove', who, 'file-own')).ctx.status, 200, `remove by ${EMAILS[who]}`);
  for (const who of [GIL, ZED]) refused(await call('remove', who, 'file-own'));
});

test("a file released to no workspace is not the people's who listed it: only its uploader, or a Super Admin, takes it back", async () => {
  const f = world();
  const released = await call('update', ANN, 'file-own', { tenant: null }, f);
  claimedBy(released, 'file-own', null);
  const ava = await call('update', AVA, 'file-own', {}, f);
  assert.equal(ava.ctx.status, 403);
  assert.equal(f.fileWrites.length, 1, 'her try wrote nothing');
  const back = await call('update', ANN, 'file-own', {}, f); // she uploaded it
  assert.equal(back.ctx.status, 200);
  assert.equal(f.files.find((x) => x.documentId === 'file-own')!.tenant, ACME);
});

test("the read asks for the uploader's number and address and nothing more of the account, and the answer does not carry the uploader", async () => {
  const r = await call('update', ULA, 'file-ula', { caption: 'x' });
  const asked = r.f.queries.filter((q) => q.q.populate);
  assert.ok(asked.length > 0);
  for (const q of asked) assert.deepEqual(q.q.populate.createdBy, { select: ['id', 'email'] });
  assert.equal(r.ctx.body.data.createdBy, undefined);
  const gone = await call('remove', OPS, 'file-gil');
  assert.equal(gone.ctx.status, 200);
});

test('the library lists a workspace\'s own files and no others: not a file no workspace holds, not another workspace\'s', async () => {
  const mine = await call('list', ANN, undefined);
  assert.deepEqual(mine.ctx.body.data.map((x: any) => x.documentId), ['file-own']);
  const theirs = await call('list', GIL, undefined);
  assert.deepEqual(theirs.ctx.body.data.map((x: any) => x.documentId), ['file-globex']);
});

test('a file that is not there is not found, whoever asks; an account the engine places nowhere is refused first', async () => {
  const nobody = adminCtx(99, 'nobody@x.test', { body: {} });
  nobody.params = { id: 'file-ula' };
  const f = world();
  await asGlobal(f.strapi, async () => { await media.update(nobody); });
  assert.equal(nobody.status, 403);
  assert.deepEqual(f.fileWrites, []);
  const r = await call('update', ULA, 'file-missing');
  assert.equal(r.ctx.status, 404);
  assert.equal((await call('remove', OPS, 'file-missing')).ctx.status, 404);
});

test('the uploader is told apart by the account\'s number: no uploader is not an account with no number, and the number is read as a string or a number', async () => {
  const f = world();
  const form = { documentId: 'file-form', createdBy: null };
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: undefined }, form)), false);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: null }, form)), false);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: ULA }, { createdBy: { id: String(ULA) } })), true);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: String(ULA) }, { createdBy: { id: ULA } })), true);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: ANN }, { createdBy: { id: ULA } })), false);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: ANN }, undefined)), false);
  // a service account's upload is no person's own, whoever asks, the account itself included: it is a Super Admin's alone
  const shared = { id: SCHED, email: EMAILS[SCHED] }, own = { id: SVC, email: EMAILS[SVC] };
  for (const [who, file] of [[{ id: SCHED }, { createdBy: shared }], [{ id: SVC }, { createdBy: own }], [{ id: ULA }, { createdBy: shared }], [null, { createdBy: own }]] as const) {
    assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, who, file, false)), false, JSON.stringify([who, file]));
    assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, who, file, true)), true, 'a Super Admin takes it');
  }
  // the one that is asked is the one that counts: no account is no uploader's, and is a Super Admin only as the caller says
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, null, { createdBy: { id: ULA, email: EMAILS[ULA] } }, false)), false);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, null, { createdBy: { id: ULA, email: EMAILS[ULA] } })), false);
  assert.equal(await asGlobal(f.strapi, () => mayTouchUnclaimedFile(f.strapi, { id: ULA }, { createdBy: { id: ULA, email: EMAILS[ULA] } }, false)), true);
});

// ---- a call made for a person on webx-control's token -----------------------------------------------------------------------------------

/** the shared account, or a workspace's own service account, calling for `sub` in `tenant` with the headers Studio sends */
const forPerson = (tenant: string, sub: string, role = 'editor', over: Record<string, unknown> = {}) => actingHeaders(tenant, role, { sub, ...over });
const withPlaced = (over: Partial<Options> = {}) => world([...FILES(), ...PLACED], over);

test("the shared account that calls for a person on webx-control's token acts in the workspace the token names: the library lists and changes that workspace's files, whoever uploaded them", async () => {
  const f = withPlaced();
  const header = forPerson('acme', EMAILS[ANN]);
  // what was uploaded for acme's people and placed in acme as it was made: the workspace's own, which the claim straight after leaves as it is
  const claim = await call('update', SCHED, 'file-placed', { caption: 'Hello' }, f, header);
  claimedBy(claim, 'file-placed', ACME);
  assert.equal(claim.f.fileWrites[0].data.caption, 'Hello');
  const list = await call('list', SCHED, undefined, {}, f, header);
  assert.deepEqual(list.ctx.body.data.map((x: any) => x.documentId).sort(), ['file-own', 'file-placed', 'file-placed-svc']);
  const change = await call('update', SCHED, 'file-own', { alternativeText: 'a picture' }, f, header);
  assert.equal(change.ctx.status, 200);
  const gone = await call('remove', SCHED, 'file-own', undefined as any, f, header);
  assert.equal(gone.ctx.status, 200);
  assert.deepEqual(gone.f.removedFiles, ['file-own']);
  // the workspace is the token's: globex's people's token lists globex's files, and not acme's
  const globex = await call('list', SCHED, undefined, {}, withPlaced(), forPerson('globex', EMAILS[GIL]));
  assert.deepEqual(globex.ctx.body.data.map((x: any) => x.documentId), ['file-globex']);
  refused(await call('update', SCHED, 'file-own', {}, withPlaced(), forPerson('globex', EMAILS[GIL])));
  refused(await call('update', SCHED, 'file-globex', {}, withPlaced(), header));
  // and a file placed in acme is no one else's, whoever uploaded it
  for (const id of ['file-placed', 'file-placed-svc']) {
    refused(await call('update', SCHED, id, {}, withPlaced(), forPerson('globex', EMAILS[GIL])));
    refused(await call('remove', SCHED, id, undefined as any, withPlaced(), forPerson('globex', EMAILS[GIL])));
  }
});

test("a file a service account uploaded that no workspace holds is a Super Admin's alone: no person of any workspace claims, changes, releases or removes it, whichever account carries the call", async () => {
  // Ned has no engine account of his own; Ann and Ava have, and are acme's Editor and Author; Gil and Zed are globex's
  const people: [string, string, string][] = [
    ['acme', EMAILS[ANN], 'editor'], ['acme', EMAILS[AVA], 'author'], ['acme', 'ned@acme.test', 'editor'], ['acme', 'ned@acme.test', 'author'],
    ['globex', EMAILS[GIL], 'editor'], ['globex', EMAILS[ZED], 'author'],
  ];
  const carried: [number, string][] = [[SCHED, 'file-sched'], [SCHED, 'file-svc'], [SVC, 'file-svc'], [SVC, 'file-sched']];
  for (const [workspace, sub, role] of people) {
    const header = forPerson(workspace, sub, role);
    for (const [carrier, id] of carried) {
      // a workspace's own account carries a call for its own workspace's people only; another's token is no token for it (below)
      if (carrier === SVC && workspace !== 'acme') continue;
      const what = `${role} ${sub} of ${workspace} through ${EMAILS[carrier]}, ${id}`;
      for (const body of [{}, { caption: 'mine' }, { tenant: null }, { tenant: ACME }, { tenant: GLOBEX }]) {
        const r = await call('update', carrier, id, body, world(), header);
        assert.equal(r.ctx.status, 403, `${what}: update ${JSON.stringify(body)}`);
        assert.deepEqual(r.f.fileWrites, [], `${what}: nothing written`);
      }
      const gone = await call('remove', carrier, id, undefined as any, world(), header);
      assert.equal(gone.ctx.status, 403, `${what}: remove`);
      assert.deepEqual(gone.f.removedFiles, [], `${what}: nothing removed`);
    }
  }
});

test("what is no person's own is a Super Admin's alone through a carrier as it is without one: the uploader's own engine account is the only other account that counts", async () => {
  // Ula has an engine account of her own, and uploaded `file-ula` with it: a call made for her is hers, a call made for Ann is not
  claimedBy(await call('update', SCHED, 'file-ula', { caption: 'hers' }, world(), forPerson('acme', EMAILS[ULA], 'author')), 'file-ula', ACME);
  const gone = await call('remove', SCHED, 'file-ula', undefined as any, world(), forPerson('acme', EMAILS[ULA], 'author'));
  assert.equal(gone.ctx.status, 200);
  assert.deepEqual(gone.f.removedFiles, ['file-ula']);
  for (const who of [EMAILS[ANN], EMAILS[AVA], 'ned@acme.test', EMAILS[GIL]]) {
    refused(await call('update', SCHED, 'file-ula', {}, world(), forPerson('acme', who)));
    refused(await call('remove', SCHED, 'file-ula', undefined as any, world(), forPerson('acme', who)));
  }
  // an account that is not active is no one's: the person's own uploads are not theirs through it
  refused(await call('update', SCHED, 'file-ula', {}, world(FILES(), { inactive: [ULA] }), forPerson('acme', EMAILS[ULA], 'author')));
  // what a form made, and what no one is on record for, is a Super Admin's alone
  for (const who of [EMAILS[ANN], EMAILS[ULA], 'ned@acme.test']) refused(await call('update', SCHED, 'file-form', {}, world(), forPerson('acme', who)));
  // the carrier's own address is no one's either: it is not the person's account, whatever the token says the person is called
  refused(await call('update', SCHED, 'file-sched', {}, world(), forPerson('acme', EMAILS[SCHED])));
  refused(await call('update', SVC, 'file-svc', {}, world(), forPerson('acme', EMAILS[SVC])));
});

test("the person is a Super Admin only when the token says so: then they take what they choose, as they would on their own", async () => {
  const header = forPerson('acme', EMAILS[ANN]);
  for (const id of ['file-sched', 'file-svc', 'file-ula', 'file-gil', 'file-form']) {
    refused(await call('update', SCHED, id, {}, world(), header));
    refused(await call('remove', SCHED, id, undefined as any, world(), header));
  }
  const asSuper = forPerson('acme', EMAILS[OPS], 'super-admin', { sa: true });
  for (const id of ['file-sched', 'file-svc', 'file-ula', 'file-form']) claimedBy(await call('update', SCHED, id, {}, world(), asSuper), id, ACME);
  claimedBy(await call('update', SVC, 'file-svc', {}, world(), asSuper), 'file-svc', ACME);
  const gone = await call('remove', SCHED, 'file-sched', undefined as any, world(), asSuper);
  assert.equal(gone.ctx.status, 200);
  assert.deepEqual(gone.f.removedFiles, ['file-sched']);
  // whether or not they have an engine account of their own: the token's word is the person's role
  claimedBy(await call('update', SCHED, 'file-ula', {}, world(), forPerson('acme', 'ned@acme.test', 'super-admin', { sa: true })), 'file-ula', ACME);
  // and the same person acting as an Editor is not one
  refused(await call('update', SCHED, 'file-ula', {}, world(), forPerson('acme', EMAILS[OPS], 'editor', { sa: false })));
  refused(await call('update', SCHED, 'file-sched', {}, world(), forPerson('acme', EMAILS[OPS], 'editor', { sa: false })));
});

test("the address on a token is a person's own engine account only where the account is theirs: not another workspace's person's, not a Super Admin's unless the token says so, not one no workspace lists, and not a service account's", async () => {
  const ORPHAN = 9, SVC_GLOBEX = 10;
  const accounts = { ...ACCOUNTS, [ORPHAN]: ['strapi-editor'], [SVC_GLOBEX]: ['strapi-editor'] };
  const emails = { ...EMAILS, [ORPHAN]: 'orphan@old.test', [SVC_GLOBEX]: 'svc-globex@svc.webx.internal' };
  // uploads that no workspace holds, made by: an operator, an account that no roster lists, and globex's own service account
  const more: FakeFile[] = [
    { id: 11, documentId: 'file-ops', name: 'ops.png', tenant: null, createdBy: OPS },
    { id: 12, documentId: 'file-orphan', name: 'orphan.png', tenant: null, createdBy: ORPHAN },
    { id: 13, documentId: 'file-svc-globex', name: 'svc-globex.png', tenant: null, createdBy: SVC_GLOBEX },
  ];
  const make = () => world([...FILES(), ...more], { accounts, emails });
  // acme's token that names globex's person by address: Gil's upload is not taken, changed or removed, by a person of acme who is called that
  for (const id of ['file-gil']) {
    refused(await call('update', SCHED, id, { caption: 'taken' }, make(), forPerson('acme', EMAILS[GIL])));
    refused(await call('update', SCHED, id, { tenant: ACME }, make(), forPerson('acme', EMAILS[GIL])));
    refused(await call('remove', SCHED, id, undefined as any, make(), forPerson('acme', EMAILS[GIL])));
  }
  // the operator's address, on a token that says an Editor (the account is a Super Admin's, the person is not): what the operator uploaded is not theirs
  for (const id of ['file-ops']) {
    refused(await call('update', SCHED, id, { tenant: ACME }, make(), forPerson('acme', EMAILS[OPS], 'editor', { sa: false })));
    refused(await call('remove', SCHED, id, undefined as any, make(), forPerson('acme', EMAILS[OPS], 'editor', { sa: false })));
  }
  // and the same address on a token that says the person is a Super Admin: they take it, as a Super Admin takes any
  claimedBy(await call('update', SCHED, 'file-ops', { tenant: ACME }, make(), forPerson('acme', EMAILS[OPS], 'super-admin', { sa: true })), 'file-ops', ACME);
  // an account that no workspace lists, with an upload of its own: a person of acme who is called that is not that account's owner
  refused(await call('update', SCHED, 'file-orphan', { tenant: ACME }, make(), forPerson('acme', 'orphan@old.test')));
  refused(await call('remove', SCHED, 'file-orphan', undefined as any, make(), forPerson('acme', 'orphan@old.test')));
  // a service account's address, as the person: the shared one, a workspace's own, and one that is not the carrier's workspace's
  for (const [carrier, sub, id] of [[SCHED, EMAILS[SCHED], 'file-sched'], [SCHED, 'svc-globex@svc.webx.internal', 'file-svc-globex'], [SCHED, EMAILS[SVC], 'file-svc'], [SVC, 'svc-globex@svc.webx.internal', 'file-svc-globex']] as const) {
    refused(await call('update', carrier, id, { tenant: ACME }, make(), forPerson('acme', sub)));
    refused(await call('remove', carrier, id, undefined as any, make(), forPerson('acme', sub)));
  }
  // the person's own account, with their own upload, is theirs as before: Ula is listed by acme and uploaded `file-ula`; Gil is listed by globex and uploaded `file-gil`
  claimedBy(await call('update', SCHED, 'file-ula', { tenant: ACME }, make(), forPerson('acme', EMAILS[ULA], 'author')), 'file-ula', ACME);
  claimedBy(await call('update', SCHED, 'file-gil', { tenant: GLOBEX }, make(), forPerson('globex', EMAILS[GIL])), 'file-gil', GLOBEX);
  // a person taken off the roster of their workspace is no one's owner there any more
  const off = fakeStrapi([
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[OPS]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL], EMAILS[ZED]], customRoleAssignments: {} },
  ], { accounts, emails, files: [...FILES(), ...more] });
  refused(await call('update', SCHED, 'file-ula', { tenant: ACME }, off, forPerson('acme', EMAILS[ULA], 'author')));
});

test("personsOwnAccount, asked directly: a service account is no one's own, though a roster lists its address or the token says the person is a Super Admin", async () => {
  const SVC_GLOBEX = 10;
  const accounts = { ...ACCOUNTS, [SVC_GLOBEX]: ['strapi-editor'] };
  const emails = { ...EMAILS, [SVC_GLOBEX]: 'svc-globex@svc.webx.internal' };
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[ULA], EMAILS[OPS], EMAILS[SCHED]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL], EMAILS[ZED], emails[SVC_GLOBEX]], customRoleAssignments: {} },
  ];
  const f = fakeStrapi(rows, { accounts, emails, files: FILES() });
  const own = async (email: string, tenantKey: string, superAdmin: boolean) => (await personsOwnAccount(f.strapi, { email, tenantKey, superAdmin }))?.id ?? null;
  // a roster that lists a service account's address does not make the account a person's: the shared one, and a workspace's own
  assert.equal(await own(emails[SVC_GLOBEX], 'globex', false), null);
  assert.equal(await own(emails[SVC_GLOBEX], 'globex', true), null);
  assert.equal(await own(EMAILS[SCHED], 'acme', false), null);
  // the shared account holds the Super Admin role, and a token that says the person is one does not make the account theirs
  assert.equal(await own(EMAILS[SCHED], 'acme', true), null);
  // the people it is for: where a roster lists them, or where the token says they are a Super Admin
  assert.equal(await own(EMAILS[ULA], 'acme', false), ULA);
  assert.equal(await own(EMAILS[GIL], 'globex', false), GIL);
  assert.equal(await own(EMAILS[OPS], 'acme', true), OPS);
  // and not otherwise: a Super Admin the token does not call one, another workspace's person, an address with no account
  assert.equal(await own(EMAILS[OPS], 'acme', false), null);
  assert.equal(await own(EMAILS[GIL], 'acme', false), null);
  assert.equal(await own('nobody@old.test', 'acme', false), null);
});

test("a person that two workspaces list is the owner of their own account in each of them, on a token for either, and in none that does not list them", async () => {
  // Gil is listed by globex (the newer roster: the workspace a session of his own is placed in) and by acme (the older)
  const both = () => {
    const rows = [
      { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[ULA], EMAILS[OPS], EMAILS[GIL]], customRoleAssignments: {} },
      { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL], EMAILS[ZED]], customRoleAssignments: {} },
    ];
    return fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, files: FILES() });
  };
  const own = async (tenantKey: string) => (await personsOwnAccount(both().strapi, { email: EMAILS[GIL], tenantKey, superAdmin: false }))?.id ?? null;
  assert.equal(await own('globex'), GIL);
  assert.equal(await own('acme'), GIL, 'the older roster that lists him');
  assert.equal(await own('initech'), null, 'a workspace that is not there');
  // what he uploaded is his to claim, into whichever of the two workspaces the call is made for
  claimedBy(await call('update', SCHED, 'file-gil', { tenant: GLOBEX }, both(), forPerson('globex', EMAILS[GIL])), 'file-gil', GLOBEX);
  claimedBy(await call('update', SCHED, 'file-gil', { tenant: ACME }, both(), forPerson('acme', EMAILS[GIL])), 'file-gil', ACME);
  // and still not by one of acme's other people, who are no one's owner of his account
  refused(await call('update', SCHED, 'file-gil', { tenant: ACME }, both(), forPerson('acme', EMAILS[ANN])));
  // a person taken off the older roster is the owner there no more, while the newer one still lists him
  const off = fakeStrapi([
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[ULA], EMAILS[OPS]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL], EMAILS[ZED]], customRoleAssignments: {} },
  ], { accounts: ACCOUNTS, emails: EMAILS, files: FILES() });
  refused(await call('update', SCHED, 'file-gil', { tenant: ACME }, off, forPerson('acme', EMAILS[GIL])));
  claimedBy(await call('update', SCHED, 'file-gil', { tenant: GLOBEX }, off, forPerson('globex', EMAILS[GIL])), 'file-gil', GLOBEX);
});

test("a file a workspace released to no workspace, which a service account uploaded, is no one's of that workspace or another to take: a Super Admin's alone", async () => {
  for (const [carrier, id] of [[SCHED, 'file-placed'], [SVC, 'file-placed-svc']] as const) {
    const f = withPlaced();
    const ann = forPerson('acme', EMAILS[ANN]);
    // acme's people release it, as they remove a file of their own
    claimedBy(await call('update', carrier, id, { tenant: null }, f, ann), id, null);
    // and then it is the workspace's no more: nor is it its Editor's or its Author's to take back, nor another workspace's to take
    for (const header of [ann, forPerson('acme', EMAILS[AVA], 'author'), forPerson('acme', 'ned@acme.test'), forPerson('globex', EMAILS[GIL]), forPerson('globex', EMAILS[ZED], 'author')]) {
      if (carrier === SVC && header['x-webx-acting-tenant'] !== 'acme') continue;
      for (const body of [{}, { caption: 'mine' }, { tenant: null }]) {
        const r = await call('update', carrier, id, body, f, header);
        assert.equal(r.ctx.status, 403, `${id} by ${header['x-webx-acting-email']}: ${JSON.stringify(body)}`);
      }
      assert.equal((await call('remove', carrier, id, undefined as any, f, header)).ctx.status, 403, `${id} by ${header['x-webx-acting-email']}: remove`);
    }
    assert.equal(f.fileWrites.length, 1, 'only the release was written');
    assert.deepEqual(f.removedFiles, []);
    // a Super Admin takes it, into the workspace they act in (a workspace's own account acts in its own)
    const workspace = carrier === SVC ? 'acme' : 'globex';
    const taken = await call('update', carrier, id, {}, f, forPerson(workspace, EMAILS[OPS], 'super-admin', { sa: true }));
    assert.equal(taken.ctx.status, 200, JSON.stringify(taken.ctx.body));
    assert.equal(f.fileWrites.length, 2);
    assert.equal(f.fileWrites[1].data.tenant, carrier === SVC ? ACME : GLOBEX);
  }
});

test("a workspace's own service account is placed by the token too, for its own workspace only, and by nothing else", async () => {
  const header = forPerson('acme', EMAILS[ANN]);
  claimedBy(await call('update', SVC, 'file-placed-svc', { caption: 'c' }, withPlaced(), header), 'file-placed-svc', ACME);
  const list = await call('list', SVC, undefined, {}, withPlaced(), header);
  assert.deepEqual(list.ctx.body.data.map((x: any) => x.documentId).sort(), ['file-own', 'file-placed', 'file-placed-svc']);
  // a token for another workspace is no token for this account
  refused(await call('update', SVC, 'file-placed-svc', {}, withPlaced(), forPerson('globex', EMAILS[GIL])));
  refused(await call('list', SVC, undefined, {}, world(), forPerson('globex', EMAILS[GIL])));
  // it is not a Super Admin, whatever it was given
  refused(await call('update', SVC, 'file-ula', {}, world(), header));
  refused(await call('update', SVC, 'file-svc', {}, world(), header));
  // and it acts for no one without a token
  refused(await call('update', SVC, 'file-placed-svc', {}, withPlaced()));
  refused(await call('list', SVC, undefined, {}, world()));
});

test("a token that is not good, or none, or one beside headers that say something else, places a service account nowhere", async () => {
  const good = forPerson('acme', EMAILS[ANN]);
  const bad: [string, Record<string, string>][] = [
    ['no token', { 'x-webx-acting-email': EMAILS[ANN], 'x-webx-acting-tenant': 'acme' }],
    ['nothing', {}],
    ['a token signed by another key', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { sub: EMAILS[ANN] }, 'other') }],
    ['an expired token', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { sub: EMAILS[ANN], iat: Math.floor(Date.now() / 1000) - 700, nbf: Math.floor(Date.now() / 1000) - 701, exp: Math.floor(Date.now() / 1000) - 600 }) }],
    ['a token for a workspace the engine does not have', forPerson('nowhere', EMAILS[ANN])],
    ['headers that name another workspace', { ...good, 'x-webx-acting-tenant': 'globex' }],
    ['headers that name another person', { ...good, 'x-webx-acting-email': EMAILS[GIL] }],
    ['text that is no token', { ...good, 'x-webx-acting': 'not.a.token' }],
  ];
  for (const [what, header] of bad) {
    for (const who of [SCHED, SVC]) {
      const id = who === SCHED ? 'file-placed' : 'file-placed-svc';
      const r = await call('update', who, id, {}, withPlaced(), header);
      assert.equal(r.ctx.status, 403, `${what}, by ${EMAILS[who]}`);
      assert.deepEqual(r.f.fileWrites, [], `${what}, by ${EMAILS[who]}: nothing was written`);
      assert.equal((await call('list', who, undefined, {}, withPlaced(), header)).ctx.status, 403, `${what}: the list`);
    }
  }
  // the headers are no placement for an account that is no service account: the roster is
  claimedBy(await call('update', ULA, 'file-ula', {}, world(), forPerson('globex', EMAILS[GIL])), 'file-ula', ACME);
  refused(await call('update', ANN, 'file-ula', {}, world(), good));
});
