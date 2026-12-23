// Which files an entry may link (src/utils/media-links.ts), asked by the hook of the workspace-scoped types (src/index.ts).
//
// A media field is a link from an entry to a file, and a file is one workspace's or no workspace's yet. An entry of a workspace links the
// files that workspace holds and the ones the person who writes it uploaded themselves; a write that sends back a link the entry has
// already makes no new one; a visitor's form links what it has just made; a Super Admin links what they choose. Any other file, whichever
// shape the field is given it in, refuses the whole write before it reaches the document service.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { assertFileLinks, markFilesMadeHere, filesMadeHere, signedInWithFullAccessToken, NOT_LINKABLE } from '../src/utils/media-links';
import { readLinks } from '../src/utils/link-values';
import { fakeStrapi, type FakeFile, type Options } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const OPS = 1, ANN = 2, AVA = 3, GIL = 4, ULA = 5, SCHED = 7;
const ACME = 3, GLOBEX = 40;
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const AUTHOR = { id: 21, name: 'Author', code: 'strapi-author' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = {
  [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ULA]: ['strapi-author'], [SCHED]: ['strapi-super-admin'],
};
const EMAILS: Record<number, string> = {
  [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ULA]: 'ula@acme.test', [SCHED]: 'scheduler@webx.local',
};

// 1 is acme's; 2 is Ann's own upload that nobody has claimed; 3 is Ula's; 4 is what a visitor's form attached (no uploader on record);
// 5 is globex's; 6 is a globex person's unclaimed upload; 7 is a file nobody holds, made by the request that links it (when it says so)
const FILES = (): FakeFile[] => [
  { id: 1, documentId: 'f-own', name: 'own.png', tenant: ACME, createdBy: ANN },
  { id: 2, documentId: 'f-ann', name: 'ann.png', tenant: null, createdBy: ANN },
  { id: 3, documentId: 'f-ula', name: 'ula.png', tenant: null, createdBy: ULA },
  { id: 4, documentId: 'f-form', name: 'form.pdf', tenant: null, createdBy: null },
  { id: 5, documentId: 'f-globex', name: 'globex.png', tenant: GLOBEX, createdBy: GIL },
  { id: 6, documentId: 'f-gil', name: 'gil.png', tenant: null, createdBy: GIL },
  { id: 7, documentId: 'f-made', name: 'made.png', tenant: null, createdBy: null },
];
const MODELS = {
  'api::banner.banner': { attributes: { label: { type: 'string' }, order: { type: 'integer' }, image: { type: 'media' }, tenant: { type: 'relation', target: 'api::tenant.tenant' } } },
  'api::gallery.gallery': { attributes: { title: { type: 'string' }, coverImage: { type: 'media' }, images: { type: 'media', multiple: true } } },
  'api::page.page': {
    attributes: {
      title: { type: 'string' }, seo: { type: 'component', component: 'shared.seo' },
      blocks: { type: 'dynamiczone', components: ['block.hero', 'block.team', 'block.text'] },
    },
  },
  'api::complaint.complaint': { attributes: { subject: { type: 'string' }, attachment: { type: 'media' } } },
  'api::article.article': { attributes: { title: { type: 'string' }, related: { type: 'relation', target: 'api::tenant.tenant' } } },
};
const COMPONENTS = {
  'shared.seo': { attributes: { ogImage: { type: 'media' } } },
  'block.hero': { attributes: { heading: { type: 'string' }, image: { type: 'media' } } },
  'block.text': { attributes: { body: { type: 'string' } } },
  'block.team': { attributes: { items: { type: 'component', component: 'block.team-item', repeatable: true } } },
  'block.team-item': { attributes: { name: { type: 'string' }, photo: { type: 'media' } } },
};

/** acme lists Ann, Ava, Ula and the operator (a Super Admin on a roster); globex lists Gil. `entries` is what each content type holds. */
function world(entries: Record<string, any[]> = {}, over: Partial<Options> = {}) {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[ULA], EMAILS[OPS]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = { 'api::field-policy.field-policy': [], 'api::audit-log.audit-log': [] };
  for (const uid of Object.keys(MODELS)) others[uid] = [];
  Object.assign(others, entries);
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, files: FILES(), models: MODELS, components: COMPONENTS, others, ...over });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
/** the request of an admin account (the roles it carries), or of the shared account that acts for someone on webx-control's token */
const person = (id: number, role: any, h: Record<string, string> = {}, state: Record<string, any> = {}) =>
  ({ state: { user: { id, email: EMAILS[id], roles: [role] }, ...state }, get: header(h) });
const ann = () => person(ANN, EDITOR);
const visitor = (state: Record<string, any> = {}) => ({ state: { tenantKey: 'acme', tenantId: ACME, ...state }, get: header() });

type Outcome = { error: any; reached: boolean; context: any };
async function write(f: World, request: any, uid: string, data: any, over: { action?: string; documentId?: string } = {}): Promise<Outcome> {
  f.setRequest(request);
  const context: any = { uid, action: over.action ?? (over.documentId ? 'update' : 'create'), params: { ...(over.documentId ? { documentId: over.documentId } : {}), data } };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  return { error, reached, context };
}
const refused = (o: Outcome, what = '') => {
  assert.equal(o.error?.name, 'ForbiddenError', `${what} is refused: ${o.error?.message ?? 'it went through'}`);
  assert.equal(o.error.message, NOT_LINKABLE, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const allowed = (o: Outcome, what = '') => {
  assert.equal(o.error, null, `${what} is let through: ${o.error?.message}`);
  assert.equal(o.reached, true, what);
};

// (how a field's value is read is tested in link-values.test.ts; the tests here ask the hook, which reads it and asks the rule about what it read)

// ---- the writer's own files, and nobody else's -----------------------------------------------------------------------------------------------

const SHAPES: [string, (id: number) => unknown][] = [
  ['a number', (id) => id],
  ['a string', (id) => String(id)],
  ['a file as the panel sends it back', (id) => ({ id, documentId: 'whatever', name: 'x.png', url: '/uploads/x.png', mime: 'image/png', tenant: { id: 1 } })],
  ['a list', (id) => [id]],
  ['set', (id) => ({ set: [{ id }] })],
  ['connect', (id) => ({ connect: [{ id }] })],
];

test("an Editor links the files her workspace holds and the ones she uploaded herself, in each form a link is written in: a number, text, a file as the panel sends it back, a list, set and connect", async () => {
  const f = world();
  for (const [shape, make] of SHAPES) {
    allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', image: make(1) }), `acme's file as ${shape}`);
    allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', image: make(2) }), `her own unclaimed upload as ${shape}`);
  }
});

test("an Editor does not link another workspace's file, a colleague's unclaimed upload, a visitor form's attachment or a number that is no file, in any of those forms, on a new entry, an old one or a clone", async () => {
  const entries = { 'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' }, image: null }] };
  for (const [what, id] of [["globex's file", 5], ["a globex person's unclaimed upload", 6], ["a colleague's unclaimed upload", 3], ["a form's attachment", 4], ['a file that is not there', 999]] as const) {
    for (const [shape, make] of SHAPES) {
      const f = world(entries);
      refused(await write(f, ann(), 'api::banner.banner', { label: 'x', image: make(id) }), `${what} as ${shape}, on a new entry`);
      refused(await write(f, ann(), 'api::banner.banner', { label: 'x', image: make(id) }, { documentId: 'b1' }), `${what} as ${shape}, on an entry that is there`);
      refused(await write(f, ann(), 'api::banner.banner', { label: 'x', image: make(id) }, { action: 'clone', documentId: 'b1' }), `${what} as ${shape}, on a clone`);
    }
  }
});

test('the answer is the same for a file of another workspace and for a number that is no file: it is no way of finding out which files exist', async () => {
  const f = world();
  const foreign = await write(f, ann(), 'api::banner.banner', { image: 5 });
  const missing = await write(f, ann(), 'api::banner.banner', { image: 999 });
  assert.equal(foreign.error.message, missing.error.message);
  assert.equal(foreign.error.name, missing.error.name);
});

test("a file is linked by its number: a document number, or any text that is no number written the plain way, links nothing and is refused", async () => {
  const f = world();
  for (const [what, value] of [['a string', 'f-globex'], ['a record', { documentId: 'f-globex' }], ['connect', { connect: [{ documentId: 'f-globex' }] }], ['in a list', ['f-own', 'f-globex']], ["the workspace's own file", 'f-own'], ['a document that is not there', 'a document that is not there']] as const) {
    refused(await write(f, ann(), 'api::banner.banner', { image: value }), what);
  }
  allowed(await write(f, ann(), 'api::banner.banner', { image: 1 }), "the workspace's own, by its number");
  allowed(await write(f, ann(), 'api::banner.banner', { image: { id: 2, documentId: 'f-ann' } }), 'her own upload, as the panel sends it back: the number is what is read');
});

test('a list that names one file the writer may not link is refused whole', async () => {
  const f = world();
  allowed(await write(f, ann(), 'api::gallery.gallery', { title: 't', coverImage: 1, images: [1, 2] }));
  refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', images: [1, 5, 2] }), 'one of three');
  refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', coverImage: 1, images: [1, 2, 4] }), 'a form attachment among her own');
  refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', coverImage: 5, images: [1] }), 'in the other field');
});

test('an Author is held to the same: the workspace holds her files too, and the files she uploaded are hers alone', async () => {
  const f = world();
  const ula = () => person(ULA, AUTHOR);
  allowed(await write(f, ula(), 'api::banner.banner', { image: 1 }), "the workspace's file");
  allowed(await write(f, ula(), 'api::banner.banner', { image: 3 }), 'her own upload');
  refused(await write(f, ula(), 'api::banner.banner', { image: 2 }), "Ann's unclaimed upload");
  refused(await write(f, person(AVA, AUTHOR), 'api::banner.banner', { image: 3 }), "Ula's, by Ava");
  refused(await write(f, ula(), 'api::banner.banner', { image: 5 }), "another workspace's");
});

test("a person of another workspace gets nothing of acme's either: the rule is the writer's workspace's, whoever the file is", async () => {
  const f = world();
  const gil = () => person(GIL, EDITOR);
  allowed(await write(f, gil(), 'api::banner.banner', { image: 5 }), "globex's own");
  allowed(await write(f, gil(), 'api::banner.banner', { image: 6 }), 'his own upload');
  refused(await write(f, gil(), 'api::banner.banner', { image: 1 }), "acme's file");
  refused(await write(f, gil(), 'api::banner.banner', { image: 2 }), "Ann's unclaimed upload");
});

test('a link in a component, in a component inside one, or in a dynamic zone is held like one in the type itself', async () => {
  const f = world();
  const page = (extra: any) => ({ title: 'p', ...extra });
  allowed(await write(f, ann(), 'api::page.page', page({ seo: { ogImage: 1 }, blocks: [{ __component: 'block.hero', image: 2 }, { __component: 'block.team', items: [{ photo: 1 }, { photo: 2 }] }, { __component: 'block.text', body: 'x' }] })));
  refused(await write(f, ann(), 'api::page.page', page({ seo: { ogImage: 5 } })), 'in a component');
  refused(await write(f, ann(), 'api::page.page', page({ blocks: [{ __component: 'block.text', body: 'x' }, { __component: 'block.hero', image: { id: 3 } }] })), "in a block of the zone: a colleague's upload");
  refused(await write(f, ann(), 'api::page.page', page({ blocks: [{ __component: 'block.team', items: [{ photo: 1 }, { photo: 4 }] }] })), 'in a component of a block of the zone');
});

test('a link the entry has already is not made by the write that sends it again: the entry is saved with the rest of its fields', async () => {
  const entries = {
    'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' }, image: { id: 4 } }],
    'api::page.page': [{
      id: 20, documentId: 'p1', tenant: { key: 'acme' }, seo: { ogImage: { id: 5 } },
      blocks: [{ __component: 'block.hero', image: { id: 3 } }, { __component: 'block.team', items: [{ photo: { id: 4 } }] }, { __component: 'block.text' }],
    }],
    'api::gallery.gallery': [{ id: 30, documentId: 'g1', tenant: { key: 'acme' }, coverImage: { id: 4 }, images: [{ id: 3 }, { id: 4 }] }],
  };
  const f = world(entries);
  // the form's attachment, sent back with the entry as the panel sends a file
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'new label', image: { id: 4, name: 'form.pdf', url: '/uploads/form.pdf' } }, { documentId: 'b1' }), 'the same file');
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'new label', image: 4 }, { documentId: 'b1' }), 'the same number');
  // it is not a licence for another file
  refused(await write(f, ann(), 'api::banner.banner', { image: 3 }, { documentId: 'b1' }), 'another unclaimed file');
  refused(await write(f, ann(), 'api::banner.banner', { image: [4, 3] }, { documentId: 'b1' }), 'the same and another');
  // through components and the zone: the entry names globex's file in its seo, and Ula's upload in a block
  allowed(await write(f, ann(), 'api::page.page', { title: 't', seo: { ogImage: 5 }, blocks: [{ __component: 'block.hero', image: 3 }, { __component: 'block.team', items: [{ photo: 4 }] }] }, { documentId: 'p1' }), 'all three again');
  refused(await write(f, ann(), 'api::page.page', { title: 't', seo: { ogImage: 6 } }, { documentId: 'p1' }), 'another in place of the one it has');
  allowed(await write(f, ann(), 'api::page.page', { title: 't', blocks: [{ __component: 'block.hero', image: 4 }] }, { documentId: 'p1' }), 'a file the entry links in another field is no new link: the entry has it already');
  // a list: the files it has are let alone and a new one is not
  allowed(await write(f, ann(), 'api::gallery.gallery', { images: [3, 4] }, { documentId: 'g1' }), 'the list it has');
  refused(await write(f, ann(), 'api::gallery.gallery', { images: [3, 4, 6] }, { documentId: 'g1' }), 'the list and one more');
  // and a new entry has none
  refused(await write(f, ann(), 'api::banner.banner', { label: 'copy', image: { id: 4 } }), 'the same file on an entry that is new');
});

test("the entry's own links are read from its media fields, its components' and its dynamic zones' components', in the database layer's own populate", async () => {
  const entries = { 'api::page.page': [{ id: 20, documentId: 'p1', tenant: { key: 'acme' }, seo: { ogImage: null }, blocks: [] }] };
  const f = world(entries);
  refused(await write(f, ann(), 'api::page.page', { title: 't', seo: { ogImage: 4 } }, { documentId: 'p1' }));
  const read = f.queries.filter((q) => q.uid === 'api::page.page' && q.q.populate?.seo).map((q) => q.q);
  assert.equal(read.length, 1, 'read once');
  assert.deepEqual(read[0].where, { documentId: 'p1' }, 'all copies of the document: drafts, published, locales');
  assert.deepEqual(read[0].populate, {
    seo: { populate: { ogImage: true } },
    blocks: { on: { 'block.hero': { populate: { image: true } }, 'block.team': { populate: { items: { populate: { photo: true } } } } } },
  }, 'a component or a block with no media in it is not read');
  const g = world({ 'api::gallery.gallery': [{ id: 30, documentId: 'g1', tenant: { key: 'acme' } }] });
  refused(await write(g, ann(), 'api::gallery.gallery', { images: [4] }, { documentId: 'g1' }));
  assert.deepEqual(g.queries.find((q) => q.uid === 'api::gallery.gallery' && q.q.populate?.images)!.q.populate, { coverImage: true, images: true });
  // a type with no media in it has nothing to read
  const none = world({ 'api::article.article': [{ id: 1, documentId: 'a1', tenant: { key: 'acme' } }] });
  allowed(await write(none, ann(), 'api::article.article', { title: 'x' }, { documentId: 'a1' }));
});

test('a link is let alone only on the entry that has it: the same number on another entry is a new link', async () => {
  const entries = { 'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' }, image: { id: 4 } }] };
  const f = world(entries);
  const reads = () => f.queries.filter((q) => q.uid === 'api::banner.banner').map((q) => q.q);
  allowed(await write(f, ann(), 'api::banner.banner', { image: 4 }, { documentId: 'b1' }));
  assert.deepEqual(reads().filter((q) => q.where?.documentId === 'b1' && q.populate?.image === true).length, 1, "the entry's own links are read by its document number");
  // a clone of it, onto a new document, links nothing yet
  refused(await write(f, ann(), 'api::banner.banner', { image: 4 }), 'a new document');
});

// ---- who is not held to it, and who is held to more -----------------------------------------------------------------------------------------

test('a Super Admin acts on every workspace and links what they choose: the scheduler on no roster, an operator on a roster, and a call made for one on the token', async () => {
  const f = world();
  const sched = () => person(SCHED, SUPER);
  const ops = () => person(OPS, SUPER);
  for (const id of [1, 2, 3, 4, 5, 6, 999]) {
    allowed(await write(f, sched(), 'api::banner.banner', { image: id }), `the scheduler: ${id}`);
    allowed(await write(f, ops(), 'api::banner.banner', { image: id }), `an operator in acme: ${id}`);
  }
  // for a person who is a Super Admin by webx-control's token
  const asSuper = person(SCHED, SUPER, actingHeaders('acme', 'super-admin', { sa: true, sub: EMAILS[OPS] }));
  allowed(await write(f, asSuper, 'api::banner.banner', { image: 5 }), "a call for a Super Admin, another workspace's file");
});

test("a call made for someone on webx-control's token is held as that person is: their workspace's files and the files of their own engine account", async () => {
  const f = world();
  const forAnn = () => person(SCHED, SUPER, actingHeaders('acme', 'editor', { sub: EMAILS[ANN] }));
  allowed(await write(f, forAnn(), 'api::banner.banner', { image: 1 }), "the workspace's file");
  allowed(await write(f, forAnn(), 'api::banner.banner', { image: 2 }), 'the upload of the person it is for');
  refused(await write(f, forAnn(), 'api::banner.banner', { image: 3 }), "a colleague's unclaimed upload");
  refused(await write(f, forAnn(), 'api::banner.banner', { image: 4 }), "a form's attachment");
  refused(await write(f, forAnn(), 'api::banner.banner', { image: 5 }), "another workspace's file: the shared account is a Super Admin, the person is not");
  // an operator who is a Super Admin in the engine, and is signed in through webx-control as an Editor of acme: what the token says is what they are here
  const opsAsEditor = () => person(SCHED, SUPER, actingHeaders('acme', 'editor', { sa: false, sub: EMAILS[OPS] }));
  allowed(await write(f, opsAsEditor(), 'api::banner.banner', { image: 1 }), "the workspace's file");
  refused(await write(f, opsAsEditor(), 'api::banner.banner', { image: 5 }), "another workspace's file: the person's own engine account is a Super Admin's, the token says an Editor");
  // a person with no engine account of their own has uploaded nothing
  const nobody = () => person(SCHED, SUPER, actingHeaders('acme', 'editor', { sub: 'new.person@acme.test' }));
  allowed(await write(f, nobody(), 'api::banner.banner', { image: 1 }), "the workspace's file");
  refused(await write(f, nobody(), 'api::banner.banner', { image: 2 }), "someone's unclaimed upload");
  refused(await write(f, nobody(), 'api::banner.banner', { image: 4 }), "a form's attachment, which has no uploader on record either");
  // the headers name a workspace the token does not
  const wrong = await write(f, person(SCHED, SUPER, { ...actingHeaders('globex', 'editor', { sub: EMAILS[GIL] }) }), 'api::banner.banner', { image: 1 });
  refused(wrong, "acme's file in globex");
});

test("a file's uploader is the writer's own only where the token's address is the writer's: a service account's, an operator the token says is an Editor, and another workspace's person are no one's address to link by", async () => {
  const SVC_GLOBEX = 9;
  const accounts = { ...ACCOUNTS, [SVC_GLOBEX]: ['strapi-editor'] };
  const emails = { ...EMAILS, [SVC_GLOBEX]: 'svc-globex@svc.webx.internal' };
  // files that no workspace holds, uploaded by: the shared account, globex's own service account, and the operator
  const files: FakeFile[] = [
    ...FILES(),
    { id: 8, documentId: 'f-sched', name: 'sched.png', tenant: null, createdBy: SCHED },
    { id: 9, documentId: 'f-svc-globex', name: 'svc-globex.png', tenant: null, createdBy: SVC_GLOBEX },
    { id: 10, documentId: 'f-ops', name: 'ops.png', tenant: null, createdBy: OPS },
  ];
  const f = world({}, { accounts, emails, files });
  const named = (sub: string, over: Record<string, unknown> = {}, tenant = 'acme') => person(SCHED, SUPER, actingHeaders(tenant, 'editor', { sub, ...over }));
  // a person of acme whose address is a service account's links what that account uploaded: no
  refused(await write(f, named(EMAILS[SCHED]), 'api::banner.banner', { image: 8 }), "the shared account's upload, by a token that names the shared account");
  refused(await write(f, named('svc-globex@svc.webx.internal'), 'api::banner.banner', { image: 9 }), "globex's own service account's upload, by a token that names it");
  // another workspace's person, by address: Gil's unclaimed upload is Gil's to link, in globex
  refused(await write(f, named(EMAILS[GIL]), 'api::banner.banner', { image: 6 }), "Gil's unclaimed upload, by a token of acme that names Gil");
  allowed(await write(f, named(EMAILS[GIL], {}, 'globex'), 'api::banner.banner', { image: 6 }), "Gil's unclaimed upload, by his own token in globex");
  // the operator's address, on a token that says an Editor: the account is a Super Admin's, and the person is not one
  refused(await write(f, named(EMAILS[OPS], { sa: false }), 'api::banner.banner', { image: 10 }), "the operator's upload, by a token that says an Editor");
  allowed(await write(f, named(EMAILS[OPS], { sa: true }), 'api::banner.banner', { image: 10 }), "the operator's upload, by a token that says a Super Admin");
  // the person's own, as before: Ann's unclaimed upload, by Ann's token; and not by a colleague's
  allowed(await write(f, named(EMAILS[ANN]), 'api::banner.banner', { image: 2 }), "Ann's unclaimed upload, by her token");
  refused(await write(f, named(EMAILS[AVA]), 'api::banner.banner', { image: 2 }), "Ann's unclaimed upload, by a colleague's token");
  // a person taken off their workspace's roster has uploads that are no longer theirs to link there
  const off = world({}, { accounts, emails, files });
  off.rows.find((r: any) => r.key === 'acme')!.adminEmails = [EMAILS[AVA], EMAILS[ULA], EMAILS[OPS]];
  invalidateAdminTenants();
  refused(await write(off, named(EMAILS[ANN]), 'api::banner.banner', { image: 2 }), "Ann's unclaimed upload, once acme's roster no longer lists her");
});

test("a visitor's form links the file it has just made, and no other: not a workspace's file, not a file another request made", async () => {
  const f = world();
  const made = visitor();
  markFilesMadeHere(made, [7]);
  allowed(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: 7 }), 'what the form made');
  refused(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: 4 }), "a form's earlier attachment");
  refused(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: 1 }), "the workspace's file");
  refused(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: 5 }), "another workspace's file");
  refused(await write(f, visitor(), 'api::complaint.complaint', { subject: 's', attachment: 7 }), 'a file that no request says it made');
  refused(await write(f, visitor(), 'api::complaint.complaint', { subject: 's', attachment: 1 }), "a visitor does not link the workspace's files");
  // what a request says it made is the request's own state: nothing in the data or the headers says it
  refused(await write(f, visitor(), 'api::complaint.complaint', { subject: 's', attachment: 7, filesMadeHere: [7] }), 'the data names it');
  const sneaky: any = { state: { tenantKey: 'acme', tenantId: ACME }, get: header({ 'x-files-made-here': '7' }) };
  refused(await write(f, sneaky, 'api::complaint.complaint', { subject: 's', attachment: 7 }), 'a header names it');
});

test('a site login that is no admin account is a visitor to this rule: it links what its request made and no more', async () => {
  const f = world();
  const login: any = { state: { user: { id: 90, email: 'v@x.test', role: { type: 'authenticated' } }, tenantKey: 'acme', tenantId: ACME }, get: header() };
  refused(await write(f, login, 'api::complaint.complaint', { subject: 's', attachment: 1 }), "the workspace's file");
  markFilesMadeHere(login, [7]);
  allowed(await write(f, login, 'api::complaint.complaint', { subject: 's', attachment: 7 }), 'its own');
});

test('a request that signed in with a full-access API token links what it chooses; a token that is not one, and any other sign-in, does not', async () => {
  const f = world();
  const signedInWith = (name: string, type?: string, state: Record<string, any> = {}) =>
    ({ state: { tenantKey: 'acme', tenantId: ACME, auth: { strategy: { name }, ...(type ? { credentials: { type } } : {}) }, ...state }, get: header() });
  for (const id of [1, 3, 4, 5, 999]) allowed(await write(f, signedInWith('content-api-token', 'full-access'), 'api::banner.banner', { image: id }), `a full-access token: ${id}`);
  assert.equal(signedInWithFullAccessToken(signedInWith('content-api-token', 'full-access')), true);
  for (const [name, type] of [['content-api-token', 'read-only'], ['content-api-token', 'custom'], ['content-api-token', undefined], ['content-api-token', 'Full-Access'], ['content-api-token', 'full-access '], ['admin-token', 'full-access'], ['admin-token', undefined],
    ['users-permissions', 'full-access'], ['admin', undefined], ['api-token', 'full-access'], ['', 'full-access'], [undefined, 'full-access']] as const) {
    assert.equal(signedInWithFullAccessToken(signedInWith(name as any, type)), false, `${name} ${type}`);
    refused(await write(f, signedInWith(name as any, type), 'api::banner.banner', { image: 5 }), `signed in by ${String(name)} ${String(type)}`);
  }
  assert.equal(signedInWithFullAccessToken({ state: {} }), false);
  assert.equal(signedInWithFullAccessToken({ state: { auth: { strategy: { name: 'content-api-token' } } } }), false, 'a token that says nothing of what it may do');
  assert.equal(signedInWithFullAccessToken({ state: { auth: { strategy: { name: 'content-api-token' }, credentials: null } } }), false);
  assert.equal(signedInWithFullAccessToken(undefined), false);
  // an admin account that has an API token's name on its request is still an account: the rule is the account's own
  refused(await write(f, { ...ann(), state: { ...ann().state, auth: { strategy: { name: 'admin' } } } }, 'api::banner.banner', { image: 5 }), "an Editor's own session");
  // a full-access token links what it chooses, but is read like any other write: a value in a form that is not accepted is refused for it too
  refused(await write(f, signedInWith('content-api-token', 'full-access'), 'api::banner.banner', { image: '+5' }), 'a number written another way, by a full-access token');
});

test('markFilesMadeHere keeps the numbers of the files a request made, and the hook reads no others', () => {
  const ctx: any = { state: {} };
  markFilesMadeHere(ctx, [3, null, undefined, '4', 5.5, 6]);
  markFilesMadeHere(ctx, [8]);
  assert.deepEqual([...filesMadeHere({ state: ctx.state })].sort(), [3, 6, 8]);
  assert.deepEqual([...filesMadeHere(undefined)], []);
  assert.deepEqual([...filesMadeHere({ state: { filesMadeHere: 'x' } })], []);
  assert.deepEqual([...filesMadeHere({ state: { filesMadeHere: [1, '2', {}] } })], [1]);
  markFilesMadeHere(null, [1]);
  markFilesMadeHere({}, [1]);
});

// ---- what is not asked ---------------------------------------------------------------------------------------------------------------------

test('a write that names no file asks nothing of the media library, and the fields that are no media field are not read as files', async () => {
  const f = world();
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', order: 5, image: null }));
  allowed(await write(f, ann(), 'api::gallery.gallery', { title: 'x', images: [] }));
  allowed(await write(f, ann(), 'api::gallery.gallery', { title: '5', coverImage: null, images: { disconnect: [{ id: 5 }] } }), 'taking a link away is no link');
  allowed(await write(f, ann(), 'api::article.article', { title: 'x', related: { connect: [{ id: 5 }] } }), 'a relation is no media field');
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', order: 5 }, { documentId: 'b1' }));
  assert.equal(f.queries.filter((q) => q.uid === 'plugin::upload.file').length, 0, 'no question to the files');
});

test('only the writes that make a link are asked: a read, a publish, a delete carry no data of the writer', async () => {
  const entries = { 'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' } }] };
  const f = world(entries);
  for (const action of ['findMany', 'findOne', 'publish', 'unpublish', 'delete', 'count']) {
    allowed(await write(f, ann(), 'api::banner.banner', { image: 5 }, { action, documentId: 'b1' }), action);
  }
  assert.equal(f.queries.filter((q) => q.uid === 'plugin::upload.file').length, 0);
});

test("the files are read once for the whole write, a large list is read in parts, and a write names at most a thousand of them", async () => {
  const f = world();
  const files = f.files;
  for (let id = 100; id < 1300; id++) files.push({ id, documentId: 'f' + id, name: id + '.png', tenant: ACME, createdBy: ANN });
  const ids = Array.from({ length: 1000 }, (_, i) => 100 + i);
  allowed(await write(f, ann(), 'api::gallery.gallery', { title: 't', images: ids }), "a long list of the workspace's own");
  const asked = f.queries.filter((q) => q.uid === 'plugin::upload.file');
  assert.deepEqual(asked.map((q) => q.q.where.id.$in.length), [500, 500], 'in parts of 500');
  refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', images: [...ids.slice(1), 5] }), 'one foreign file at the end of a long list');
  const before = f.queries.length;
  refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', images: [...ids, 1100] }), 'one more than a thousand');
  assert.equal(f.queries.length, before, 'refused before the files are looked up');
  // a file given again and again is one
  allowed(await write(f, ann(), 'api::gallery.gallery', { title: 't', images: Array.from({ length: 5000 }, (_, i) => 1 + (i % 2) * 99) }), 'two files, many times');
});

test('the rule is asked of the writes of the workspace-scoped types only, and by the workspace the hook found', async () => {
  const f = world();
  // a type that is no workspace's and none of the platform's records (a type of Strapi's own) is not this rule's: it goes straight on
  f.setRequest(ann());
  let reached = false;
  await f.hook({ uid: 'plugin::upload.file', action: 'create', params: { data: { image: 5 } } }, async () => { reached = true; return {}; });
  assert.equal(reached, true);
});

test('assertFileLinks, asked directly: a visitor without a workspace file and a person without an account', async () => {
  const f = world();
  const who = (over: any = {}) => ({ tenantKey: 'acme', person: true, account: { id: ANN }, isSuperAdmin: async () => false, madeHere: new Set<number>(), ...over });
  await assertFileLinks(f.strapi, 'api::banner.banner', [1], undefined, who());
  await assertFileLinks(f.strapi, 'api::banner.banner', [2], undefined, who());
  await assert.rejects(assertFileLinks(f.strapi, 'api::banner.banner', [2], undefined, who({ account: null })), /this workspace holds it/);
  await assert.rejects(assertFileLinks(f.strapi, 'api::banner.banner', [2], undefined, who({ account: { id: AVA } })), /this workspace holds it/);
  await assert.rejects(assertFileLinks(f.strapi, 'api::banner.banner', [1], undefined, who({ person: false })), /this workspace holds it/);
  await assertFileLinks(f.strapi, 'api::banner.banner', [5], undefined, who({ isSuperAdmin: async () => true }));
  let asked = 0;
  await assertFileLinks(f.strapi, 'api::banner.banner', [1], undefined, who({ isSuperAdmin: async () => { asked++; return false; } }));
  assert.equal(asked, 0, 'whether the writer is a Super Admin is asked only of a link that would be refused');
  await assertFileLinks(f.strapi, 'api::banner.banner', [], undefined, who({ isSuperAdmin: async () => { throw new Error('asked'); } }));
});

test("assertFileLinks, asked directly: a file that a service account uploaded is no writer's own, even when the writer's account is that account", async () => {
  const files: FakeFile[] = [...FILES(), { id: 8, documentId: 'f-sched', name: 'sched.png', tenant: null, createdBy: SCHED }];
  const f = world({}, { files });
  const who = (over: any = {}) => ({ tenantKey: 'acme', person: true, account: { id: SCHED }, isSuperAdmin: async () => false, madeHere: new Set<number>(), ...over });
  // the uploader is the writer's own account, and it is a service account (which carries every person's call): the file is no one's own
  await assert.rejects(assertFileLinks(f.strapi, 'api::banner.banner', [8], undefined, who()), /this workspace holds it/);
  // the same shape with a person's account: their own upload is theirs
  await assertFileLinks(f.strapi, 'api::banner.banner', [2], undefined, who({ account: { id: ANN } }));
  await assert.rejects(assertFileLinks(f.strapi, 'api::banner.banner', [8], undefined, who({ account: { id: ANN } })), /this workspace holds it/);
});

// ---- a write is read the way the database layer reads it ------------------------------------------------------------------------------------

test('a number written in any way but the plain one is no number: the hook refuses it where the database layer would take it for one', async () => {
  const f = world();
  for (const text of ['+1', '01', '0000000000000001', '1.0', '1e0', '1E0', ' 1', '1 ', '0x1', '1abc']) {
    for (const [shape, make] of [['as it is', (v: string) => v], ['in a list', (v: string) => [v]], ['of a record', (v: string) => ({ id: v })], ['in set', (v: string) => ({ set: [v] })], ['in connect', (v: string) => ({ connect: [{ id: v }] })]] as const) {
      refused(await write(f, ann(), 'api::banner.banner', { image: make(text) }), `${JSON.stringify(text)} ${shape}: the workspace's own file 1, written another way`);
    }
  }
  // a visitor's form: the file its request made, written another way
  const made = visitor();
  markFilesMadeHere(made, [7]);
  allowed(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: 7 }), 'what the form made');
  for (const text of ['0000000000000007', '+7', '7.0', '7e0']) refused(await write(f, made, 'api::complaint.complaint', { subject: 's', attachment: text }), `a number written another way: ${text}`);
  const other = visitor();
  for (const text of ['0000000000001234', '+4', '4.0']) refused(await write(f, other, 'api::complaint.complaint', { subject: 's', attachment: text }), `a file the request did not make, by a number written another way: ${text}`);
});

test('a value that the database layer reads in a way the rule does not is refused: a pivot, a type, a record keyed by position, a list in a list', async () => {
  const f = world();
  for (const [what, value] of [
    ['a pivot', { id: 1, __pivot: { file_id: 5 } }], ['a pivot in connect', { connect: [{ id: 1, __pivot: { file_id: 5 } }] }], ['a pivot alone', { __pivot: { file_id: 5 } }], ['a type', { id: 1, __type: 'plugin::upload.file' }],
    ['a record keyed by position', { 0: { id: 5 } }], ['a list in a list', [[5]]], ['a record that names nothing', { name: 'x.png' }],
  ] as const) refused(await write(f, ann(), 'api::banner.banner', { image: value }), what);
  for (const [what, data] of [
    ['a list as a record keyed by position', { images: { 0: { id: 5 }, 1: 2 } }], ['a pivot in a list', { images: [{ id: 1, __pivot: { related_id: 3 } }] }],
  ] as const) refused(await write(f, ann(), 'api::gallery.gallery', { title: 't', ...data }), what);
  // a component, a list of components or a zone item that is not what it is meant to be is refused whole, with its own answer
  const refusedShape = (o: Outcome, what: string) => { assert.equal(o.error?.name, 'ForbiddenError', what); assert.equal(o.reached, false, what); };
  refusedShape(await write(f, ann(), 'api::page.page', { title: 'p', blocks: { 0: { __component: 'block.hero', image: 5 } } }), 'a zone as a record keyed by position');
  refusedShape(await write(f, ann(), 'api::page.page', { title: 'p', blocks: [{ image: 5 }] }), 'a zone item that does not say what it is');
  refusedShape(await write(f, ann(), 'api::page.page', { title: 'p', blocks: [{ __component: 'block.team', items: { 0: { photo: 5 } } }] }), 'a list of components as a record keyed by position');
  refusedShape(await write(f, ann(), 'api::page.page', { title: 'p', seo: [{ ogImage: 5 }] }), 'a component as a list');
  // and what the panel sends is what is accepted: a file as it was read, with the rest of its columns
  const o = await write(f, ann(), 'api::banner.banner', { label: 'x', image: { id: 1, documentId: 'f-own', name: 'own.png', url: '/uploads/own.png', mime: 'image/png', formats: { thumbnail: { url: '/x' } }, tenant: { id: 1 } } });
  allowed(o, 'a file as the panel sends it back');
  assert.equal(o.context.params.data.image, 1, 'and what goes on to the document service is its number');
});

test("what goes on to the document service is the form the rule was asked about: a number, a list of numbers, set, connect", async () => {
  const f = world();
  const sent = async (data: any, uid = 'api::banner.banner') => (await write(f, ann(), uid, data)).context.params.data;
  assert.equal((await sent({ image: '1' })).image, 1);
  assert.deepEqual((await sent({ title: 't', images: ['1', { id: 2, name: 'x' }] }, 'api::gallery.gallery')).images, [1, 2]);
  assert.deepEqual((await sent({ title: 't', images: { connect: [{ id: 1, position: { end: true }, isTemporary: true }], disconnect: [{ id: 5 }] } }, 'api::gallery.gallery')).images, { connect: [{ id: 1, position: { end: true } }], disconnect: [5] });
  assert.deepEqual((await sent({ title: 'p', seo: { ogImage: { id: 1 } }, blocks: [{ __component: 'block.hero', image: '2' }] }, 'api::page.page')), { title: 'p', seo: { ogImage: 1 }, blocks: [{ __component: 'block.hero', image: 2 }], tenant: ACME });
});

test("a clone is read as a write: the shapes a merge into the entry it copies would turn into links are refused", async () => {
  const entries = { 'api::gallery.gallery': [{ id: 30, documentId: 'g1', tenant: { key: 'acme' }, coverImage: { id: 1 }, images: [{ id: 1 }, { id: 2 }] }] };
  const f = world(entries);
  const clone = (data: any) => write(f, ann(), 'api::gallery.gallery', data, { action: 'clone', documentId: 'g1' });
  for (const [what, data] of [
    ['a record keyed by position', { images: { 0: { id: 5 } } }], ['a record keyed by position, by number', { images: { 1: 5 } }], ['a pivot', { coverImage: { id: 1, __pivot: { related_id: 3 } } }],
    ['a pivot alone', { coverImage: { __pivot: { file_id: 5 } } }], ['a number written another way', { images: ['0000000000000005'] }],
  ] as const) refused(await clone({ title: 't', ...data }), what);
  allowed(await clone({ title: 't', images: [1, 2] }), "the files it already has, as it has them");
  refused(await clone({ title: 't', images: [1, 5] }), "another workspace's file");
});

test("a write that is not an update or a clone does not take the links of an entry it is not made on", async () => {
  const entries = { 'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' }, image: { id: 4 } }] };
  const f = world(entries);
  // an entry that is new has no links of its own, whatever document number the call carries
  const readLinksOf = () => f.queries.filter((q) => q.uid === 'api::banner.banner' && q.q.where?.documentId === 'b1' && q.q.populate?.image).length;
  refused(await write(f, ann(), 'api::banner.banner', { image: 4 }, { action: 'create', documentId: 'b1' }), 'create');
  assert.equal(readLinksOf(), 0, 'the links of an entry that is not there are not read');
  allowed(await write(f, ann(), 'api::banner.banner', { image: 4 }, { action: 'update', documentId: 'b1' }), 'update');
  allowed(await write(f, ann(), 'api::banner.banner', { image: 4 }, { action: 'clone', documentId: 'b1' }), 'clone of the entry that links it');
  assert.equal(readLinksOf(), 2, 'its links are read for the update and the clone only');
});

test("a document that two workspaces hold rows of: the files its other workspace's row links are not links the writer's entry has", async () => {
  // acme's row of 'b1' links file 1 (acme's); globex's row of it links file 5 (globex's). The writer's entry is the row that is acme's.
  const two = { 'api::banner.banner': [{ id: 10, documentId: 'b1', tenant: { key: 'acme' }, image: { id: 1 } }, { id: 11, documentId: 'b1', tenant: { key: 'globex' }, image: { id: 5 } }] };
  for (const action of ['update', 'clone']) {
    const f = world(two);
    allowed(await write(f, ann(), 'api::banner.banner', { image: 1 }, { action, documentId: 'b1' }), `${action}: the link acme's row has`);
    refused(await write(f, ann(), 'api::banner.banner', { image: 5 }, { action, documentId: 'b1' }), `${action}: the link that only globex's row has`);
  }
  // a row that no workspace holds is the writer's to let alone, as an entry that no workspace holds is anyone's to change
  const none = { 'api::banner.banner': [{ id: 12, documentId: 'b2', tenant: null, image: { id: 4 } }] };
  allowed(await write(world(none), ann(), 'api::banner.banner', { image: 4 }, { documentId: 'b2' }), 'the link a row no workspace holds has');
  // and an entry of one workspace is as it was: every link it has is its own
  const one = { 'api::banner.banner': [{ id: 13, documentId: 'b3', tenant: { key: 'acme' }, image: { id: 4 } }] };
  allowed(await write(world(one), ann(), 'api::banner.banner', { image: 4 }, { documentId: 'b3' }), 'the link a row of its own workspace has');
});
