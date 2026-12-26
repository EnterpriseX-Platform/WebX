// Which entries an entry may link (src/utils/relation-links.ts), asked by the hook of the workspace-scoped types (src/index.ts).
//
// A relation is a link from an entry to another entry, and an entry of a workspace-scoped type is one workspace's. An entry of a workspace
// links the entries of that workspace and the entries of a type no workspace holds; a write that sends back a link the entry has already
// makes no new one; a Super Admin and a request signed in with a full-access API token link what they choose. Any other entry, whichever shape the
// relation is given it in, in the type itself, in a component or in a dynamic zone, refuses the whole write before it reaches the document
// service, and with the same answer for an entry of another workspace as for a number that is no entry.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { assertRelationLinks, NOT_LINKABLE_ENTRY } from '../src/utils/relation-links';
import { readLinks, NOT_ACCEPTED, NOT_WRITABLE } from '../src/utils/link-values';
import { SCOPED } from '../src/index';
import { fakeStrapi, type FakeEntry } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const OPS = 1, ANN = 2, AVA = 3, GIL = 4, ROOT = 5, SCHED = 7;
const ACME = 3, GLOBEX = 40;
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = { [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ROOT]: ['strapi-super-admin'], [SCHED]: ['strapi-super-admin'] };
const EMAILS: Record<number, string> = { [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ROOT]: 'root@webx.test', [SCHED]: 'scheduler@webx.local' };

const link = (id: number, documentId: string) => ({ id, documentId });
// articles: 1, 2 and the draft and published copies 3 and 4 of one document are acme's; 10 and the copies 11 and 12 are globex's; 20 is nobody's;
// 13 to 16 are globex's too; 30 and 31 are two copies of one document that two workspaces hold; 60 and 61 are an article of acme's that
// already links globex's: its draft links 10, 13 (in its list of components), 14 (in its dynamic zone), 15 and 16, and its published copy
// links the copies of 'g2'
const ARTICLES = (): FakeEntry[] => [
  { id: 1, documentId: 'a1', tenant: ACME, related: [] },
  { id: 2, documentId: 'a2', tenant: ACME, related: [] },
  { id: 3, documentId: 'a3', tenant: ACME, related: [] },
  { id: 4, documentId: 'a3', tenant: ACME, related: [] },
  { id: 10, documentId: 'g1', tenant: GLOBEX, related: [] },
  { id: 11, documentId: 'g2', tenant: GLOBEX, related: [] },
  { id: 12, documentId: 'g2', tenant: GLOBEX, related: [] },
  { id: 20, documentId: 'nobody', tenant: null, related: [] },
  { id: 13, documentId: 'g3', tenant: GLOBEX, related: [] },
  { id: 14, documentId: 'g4', tenant: GLOBEX, related: [] },
  { id: 15, documentId: 'g5', tenant: GLOBEX, related: [] },
  { id: 16, documentId: 'g6', tenant: GLOBEX, related: [] },
  { id: 30, documentId: 'split', tenant: ACME, related: [] },
  { id: 31, documentId: 'split', tenant: GLOBEX, related: [] },
  { id: 60, documentId: 'old', tenant: ACME, related: [link(10, 'g1')], parent: link(10, 'g1'), picks: [{ id: 700, article: link(13, 'g3'), many: [link(15, 'g5')], deep: [{ to: link(16, 'g6') }] }], zone: [{ __component: 'scratch.pick', id: 701, article: link(14, 'g4') }] },
  { id: 61, documentId: 'old', tenant: ACME, related: [link(11, 'g2')], parent: null, picks: [], zone: [] },
];
const PAGES = (): FakeEntry[] => [{ id: 50, documentId: 'p1', tenant: ACME }, { id: 51, documentId: 'p2', tenant: GLOBEX }];
const MODELS = {
  'api::article.article': {
    attributes: {
      title: { type: 'string' },
      tenant: { type: 'relation', relation: 'manyToOne', target: 'api::tenant.tenant' },
      createdBy: { type: 'relation', relation: 'oneToOne', target: 'admin::user' },
      related: { type: 'relation', relation: 'manyToMany', target: 'api::article.article' },
      parent: { type: 'relation', relation: 'manyToOne', target: 'api::article.article', inversedBy: 'children' },
      children: { type: 'relation', relation: 'oneToMany', target: 'api::article.article', mappedBy: 'parent' },
      picks: { type: 'component', component: 'scratch.pick', repeatable: true },
      zone: { type: 'dynamiczone', components: ['scratch.pick', 'scratch.note'] },
      cover: { type: 'media' },
    },
  },
  'api::banner.banner': { attributes: { label: { type: 'string' }, tenant: { type: 'relation', target: 'api::tenant.tenant' }, page: { type: 'relation', relation: 'oneToOne', target: 'api::page.page' }, any: { type: 'relation', relation: 'morphToMany' } } },
  'api::page.page': { attributes: { title: { type: 'string' }, tenant: { type: 'relation', target: 'api::tenant.tenant' } } },
};
const COMPONENTS = {
  'scratch.pick': {
    attributes: {
      label: { type: 'string' },
      article: { type: 'relation', relation: 'oneToOne', target: 'api::article.article' },
      many: { type: 'relation', relation: 'manyToMany', target: 'api::article.article' },
      deep: { type: 'component', component: 'scratch.deep', repeatable: true },
    },
  },
  'scratch.deep': { attributes: { to: { type: 'relation', relation: 'oneToOne', target: 'api::article.article' } } },
  'scratch.note': { attributes: { text: { type: 'string' } } },
};

/** acme lists Ann, Ava and the operator; globex lists Gil. */
function world(over: { articles?: FakeEntry[] } = {}) {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA], EMAILS[OPS]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = { 'api::field-policy.field-policy': [], 'api::audit-log.audit-log': [], 'plugin::upload.file': [] };
  const entries: Record<string, FakeEntry[]> = { 'api::article.article': over.articles ?? ARTICLES(), 'api::page.page': PAGES(), 'api::banner.banner': [{ id: 80, documentId: 'b1', tenant: ACME }] };
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, models: MODELS, components: COMPONENTS, others, entries });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (id: number, role: any, h: Record<string, string> = {}, state: Record<string, any> = {}) =>
  ({ state: { user: { id, email: EMAILS[id], roles: [role] }, ...state }, get: header(h) });
const ann = () => person(ANN, EDITOR);
const ops = () => person(OPS, SUPER);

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
  assert.equal(o.error.message, NOT_LINKABLE_ENTRY, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const allowed = (o: Outcome, what = '') => {
  assert.equal(o.error, null, `${what} is let through: ${o.error?.message}`);
  assert.equal(o.reached, true, what);
};
/** the reads the rule makes (the entries a write names, with their workspaces; the links an entry has), not the ones the hook makes for itself */
const ruleReads = (f: World, since = 0) => f.queries.slice(since).filter((q) => ['api::article.article', 'api::page.page', 'api::banner.banner'].includes(q.uid)
  && (Boolean(q.q.select) || (Boolean(q.q.populate) && Object.keys(q.q.populate).some((k) => k !== 'tenant'))));
/** the rule alone, for an Editor of acme (or what `who` says) */
const check = (f: World, data: unknown, documentId?: string, who: Partial<{ superAdmin: boolean }> = {}, uid = 'api::article.article') =>
  Promise.resolve()
    .then(() => assertRelationLinks(f.strapi, uid, readLinks(f.strapi, uid, data).entries, documentId, { tenantKey: 'acme', holdsWorkspace: (u) => SCOPED.has(u), isSuperAdmin: async () => who.superAdmin === true }))
    .then(() => null, (e: any) => e);

// (how a relation's value is read is tested in link-values.test.ts; the tests here ask the hook, which reads it and asks the rule about what it read)

// ---- the writer's own workspace's entries, and nobody else's -------------------------------------------------------------------------------

const SHAPES: [string, (id: number, doc: string) => unknown][] = [
  ['a number', (id) => [id]],
  ['a number as text', (id) => [String(id)]],
  ['a record with a number', (id) => [{ id }]],
  ['a document number', (_id, doc) => [doc]],
  ['a record with a document number', (_id, doc) => [{ documentId: doc }]],
  ['one record', (_id, doc) => ({ documentId: doc })],
  ['set with a number', (id) => ({ set: [{ id }] })],
  ['set with a document number', (_id, doc) => ({ set: [{ documentId: doc }] })],
  ['connect with a number', (id) => ({ connect: [{ id }] })],
  ['connect with a document number', (_id, doc) => ({ connect: [{ documentId: doc }] })],
  ['connect with a position', (id) => ({ connect: [{ id, position: { end: true } }] })],
];

test("an Editor links the entries her workspace holds, in every shape a relation is given, on a new entry and on an old one", async () => {
  const f = world();
  for (const [shape, make] of SHAPES) {
    allowed(await write(f, ann(), 'api::article.article', { title: 'x', related: make(1, 'a1') }), `acme's article as ${shape}`);
    allowed(await write(f, ann(), 'api::article.article', { related: make(2, 'a2') }, { documentId: 'a1' }), `acme's article as ${shape}, on an old one`);
    allowed(await write(f, ann(), 'api::article.article', { related: make(3, 'a3') }), `acme's article that has a draft and a published copy, as ${shape}`);
  }
  allowed(await write(f, ann(), 'api::article.article', { related: [1, 'a2', { id: 3 }, { documentId: 'a3' }] }), 'a list of several');
});

test("an Editor does not link another workspace's entry, one that nobody holds, one that two hold, or a number that is no entry, in any shape, on a new entry, an old one or a clone", async () => {
  for (const [what, id, doc] of [["globex's article", 10, 'g1'], ["globex's article, a copy of it", 12, 'g2'], ['an article that no workspace holds', 20, 'nobody'], ['a document that two workspaces hold copies of', 31, 'split'], ['an article that is not there', 999, 'not-there']] as const) {
    for (const [shape, make] of SHAPES) {
      const f = world();
      refused(await write(f, ann(), 'api::article.article', { title: 'x', related: make(id, doc) }), `${what} as ${shape}, on a new entry`);
      refused(await write(f, ann(), 'api::article.article', { related: make(id, doc) }, { documentId: 'a1' }), `${what} as ${shape}, on an entry that is there`);
      refused(await write(f, ann(), 'api::article.article', { related: make(id, doc) }, { action: 'clone', documentId: 'a1' }), `${what} as ${shape}, on a clone`);
    }
  }
});

test('the answer is the same for an entry of another workspace and for a number that is no entry: it is no way of learning which entries exist', async () => {
  const f = world();
  const foreign = await write(f, ann(), 'api::article.article', { related: [10] });
  const missing = await write(f, ann(), 'api::article.article', { related: [999] });
  const foreignDoc = await write(f, ann(), 'api::article.article', { related: ['g1'] });
  const missingDoc = await write(f, ann(), 'api::article.article', { related: ['nothing-here'] });
  for (const o of [missing, foreignDoc, missingDoc]) { assert.equal(o.error.message, foreign.error.message); assert.equal(o.error.name, foreign.error.name); assert.equal(o.error.status, foreign.error.status); }
});

test("one entry of another workspace among the writer's own refuses the whole write, in a list and in connect", async () => {
  const f = world();
  refused(await write(f, ann(), 'api::article.article', { related: [1, 2, 10] }), 'a list');
  refused(await write(f, ann(), 'api::article.article', { related: { connect: [{ id: 1 }, { documentId: 'g1' }] } }), 'connect');
  refused(await write(f, ann(), 'api::article.article', { related: { set: [{ id: 1 }], connect: [{ id: 10 }] } }), 'set with one and connect with another');
  refused(await write(f, ann(), 'api::article.article', { title: 'fine', related: [1], parent: 10 }), "a second relation of the same write");
});

test('a position that names another workspace\'s entry is held like a link to it', async () => {
  const f = world();
  refused(await write(f, ann(), 'api::article.article', { related: { connect: [{ id: 1, position: { before: 10 } }] } }), 'before a number');
  refused(await write(f, ann(), 'api::article.article', { related: { connect: [{ documentId: 'a1', position: { after: 'g1' } }] } }), 'after a document');
  allowed(await write(f, ann(), 'api::article.article', { related: { connect: [{ documentId: 'a1', position: { after: 'a2' } }] } }), "after acme's own");
});

test("a document that one workspace holds in full is that workspace's; one with a copy in another workspace is not", async () => {
  const f = world();
  allowed(await write(f, ann(), 'api::article.article', { related: ['a3'] }), 'draft and published copies, both acme\'s');
  refused(await write(f, ann(), 'api::article.article', { related: ['split'] }), 'one copy acme\'s and one globex\'s');
  refused(await write(f, ann(), 'api::article.article', { related: ['g2'] }), "both copies globex's");
});

test("an entry's number names its document too (Strapi 5.68.0 reads it as the entry of the same document that the write needs): the number of one's own copy of a document that another workspace holds a copy of is refused, as the document's number is", async () => {
  const f = world();
  for (const [shape, make] of SHAPES) {
    refused(await write(f, ann(), 'api::article.article', { related: make(30, 'split') }), `acme's copy of a document that globex holds a copy of, as ${shape}, on a new entry`);
    refused(await write(f, ann(), 'api::article.article', { related: make(30, 'split') }, { documentId: 'a1' }), `the same, as ${shape}, on an entry that is there`);
    refused(await write(f, ann(), 'api::article.article', { related: make(30, 'split') }, { action: 'clone', documentId: 'a1' }), `the same, as ${shape}, on a clone`);
    allowed(await write(f, ann(), 'api::article.article', { related: make(4, 'a3') }), `the published copy of a document that acme holds in full, as ${shape}`);
  }
  refused(await write(f, ann(), 'api::article.article', { related: [1, 30] }), 'in a list with its own');
  refused(await write(f, ann(), 'api::article.article', { related: { connect: [{ id: 1, position: { before: 30 } }] } }), 'as a position');
  refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'x', article: 30 }] }), 'in a component');
  refused(await write(f, ann(), 'api::article.article', { zone: [{ __component: 'scratch.pick', many: [1, 30] }] }), "in a dynamic zone's component");
  // an entry that links the document already may send its number again with the rest of the entry, and no other may link it
  const g = world({ articles: [...ARTICLES(), { id: 34, documentId: 'keeps', tenant: ACME, related: [link(30, 'split')] }] });
  allowed(await write(g, ann(), 'api::article.article', { related: [30] }, { documentId: 'keeps' }), 'the number of a copy of a document that the entry links already');
  refused(await write(g, ann(), 'api::article.article', { related: [30] }, { documentId: 'a1' }), 'an entry that does not link it');
  // the copies are read once, and only for the numbers that need them
  const h = world();
  h.setRequest(ann());
  let mark = h.queries.length;
  allowed(await write(h, ann(), 'api::article.article', { related: [1, 2, 3, 4] }), "four of acme's own");
  assert.deepEqual(ruleReads(h, mark).map((q) => q.q.where), [{ id: { $in: [1, 2, 3, 4] } }, { documentId: { $in: ['a1', 'a2', 'a3'] } }], 'the entries, then the copies of their documents, once each');
  mark = h.queries.length;
  refused(await write(h, ann(), 'api::article.article', { related: [10] }), "globex's");
  assert.deepEqual(ruleReads(h, mark).map((q) => q.q.where), [{ id: { $in: [10] } }], "a number that is not the workspace's is open already: the copies of its document are not read");
  mark = h.queries.length;
  allowed(await write(h, ann(), 'api::article.article', { related: ['a1', 'a3', { id: 1 }] }), 'a document and a number of the same document');
  assert.deepEqual(ruleReads(h, mark).map((q) => q.q.where), [{ id: { $in: [1] } }, { documentId: { $in: ['a1', 'a3'] } }], "what a document's number names is read once, and not again for the number");
});

test("the relations of the type's two sides are held alike: the one that sets a parent and the one that sets children", async () => {
  const f = world();
  refused(await write(f, ann(), 'api::article.article', { parent: 'g1' }), 'parent (inversedBy)');
  refused(await write(f, ann(), 'api::article.article', { children: ['g1'] }), 'children (mappedBy), which sets the other entry\'s parent');
  refused(await write(f, ann(), 'api::article.article', { children: { connect: [{ id: 10 }] } }), 'children with connect');
  allowed(await write(f, ann(), 'api::article.article', { parent: 'a1', children: ['a2', { id: 3 }] }), "acme's own on both sides");
});

test("a relation to another type of a workspace is held in the same way: a banner's page", async () => {
  const f = world();
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', page: 50 }), "acme's page");
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', page: 51 }), "globex's page");
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', page: 'p2' }), "globex's page by its document");
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', page: { connect: [{ id: 51 }] } }, { documentId: 'b1' }), "globex's page, on an old banner");
});

// ---- the types that hold no workspace -----------------------------------------------------------------------------------------------------------

test("an entry of a type that no workspace holds is linked as it is: the workspace's own record, an admin account, and what the hook itself stamps", async () => {
  const f = world();
  f.setRequest(ann());
  const reads = () => f.queries.length;
  const before = reads();
  assert.equal(await check(f, { title: 'x', tenant: GLOBEX, createdBy: 99 }), null, "a write that names another workspace's record and any account links nothing this rule holds");
  assert.equal(await check(f, { tenant: { connect: [{ id: GLOBEX }] } }), null);
  assert.equal(reads(), before, 'and it reads nothing for them');
});

test("a relation that can name any type names nothing: a link given to one is refused, and so is a list that is not empty, whoever writes it", async () => {
  const f = world();
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', any: [{ __type: 'api::page.page', id: 50 }] }), 'a link of a type it says');
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', any: [{ id: 50 }] }), 'a link of no type');
  refused(await write(f, ann(), 'api::banner.banner', { label: 'x', any: { connect: [{ id: 50 }] } }), 'connect');
  refused(await write(f, ops(), 'api::banner.banner', { label: 'x', any: [{ __type: 'api::page.page', id: 50 }] }), 'a Super Admin that a workspace lists');
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', any: [] }), 'a list that is empty');
  allowed(await write(f, ann(), 'api::banner.banner', { label: 'x', any: null }), 'null');
  allowed(await write(f, person(ROOT, SUPER), 'api::banner.banner', { label: 'x', any: [{ id: 50 }] }), 'a Super Admin that no workspace lists is no workspace\'s writer, and is not asked');
});

// ---- what is let go, and what is there already ---------------------------------------------------------------------------------------------

test("letting go of an entry (disconnect) links nothing and is let alone, whichever workspace's entry it is", async () => {
  const f = world();
  allowed(await write(f, ann(), 'api::article.article', { related: { disconnect: [{ id: 10 }, { documentId: 'g1' }] } }, { documentId: 'old' }), 'disconnect');
  allowed(await write(f, ann(), 'api::article.article', { related: [] }, { documentId: 'old' }), 'an empty list');
  allowed(await write(f, ann(), 'api::article.article', { related: null, parent: null }, { documentId: 'old' }), 'null');
  assert.deepEqual(ruleReads(f), [], 'nothing is looked up for them');
  allowed(await write(f, ann(), 'api::article.article', { related: { disconnect: [{ id: 10 }], connect: [{ id: 1 }] } }, { documentId: 'old' }), 'one let go and one of its own linked');
  assert.deepEqual(ruleReads(f).map((q) => q.q.where), [{ id: { $in: [1] } }, { documentId: { $in: ['a1'] } }], "only the one that is linked is looked up, and then the copies of its document (an entry's number names its document too)");
});

test("an entry that links another workspace's entry already keeps the link when it is saved again, in any shape, and may not gain another", async () => {
  const f = world();
  const old = 'old';
  for (const [shape, make] of SHAPES) {
    allowed(await write(f, ann(), 'api::article.article', { title: 'again', related: make(10, 'g1') }, { documentId: old }), `its link to globex's article, sent again as ${shape}`);
  }
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1', 'a1'] }, { documentId: old }), 'with one of acme\'s own besides');
  allowed(await write(f, ann(), 'api::article.article', { related: ['g2'] }, { documentId: old }), "the link its published copy has (the other copy of the document links the other copy of 'g2')");
  allowed(await write(f, ann(), 'api::article.article', { related: [11] }, { documentId: old }), 'the same, by the number of the copy it links');
  refused(await write(f, ann(), 'api::article.article', { related: ['g1', 'split'] }, { documentId: old }), "and a second entry of another workspace's");
  allowed(await write(f, ann(), 'api::article.article', { related: [12] }, { documentId: old }), "the other copy of that document, by number: it is the document it links already");
  refused(await write(f, ann(), 'api::article.article', { related: [31] }, { documentId: old }), "a copy of a document it does not link");
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { documentId: 'a1' }), 'the same link on an entry that has none');
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }), 'the same link on a new entry');
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { action: 'clone', documentId: 'a1' }), 'the same link on a clone of an entry that has none');
});

test("what an entry links already is read from the copies of its document that are its workspace's or no workspace's, once, and only when a link needs it", async () => {
  const f = world();
  f.setRequest(ann());
  const before = f.queries.length;
  allowed(await write(f, ann(), 'api::article.article', { related: ['a1'] }, { documentId: 'old' }), "acme's own");
  const own = f.queries.slice(before).filter((q) => q.uid === 'api::article.article');
  assert.equal(own.filter((q) => q.q.where?.documentId === 'old' && q.q.populate?.related).length, 0, "an entry's links are not read when every link is its workspace's own");
  const mark = f.queries.length;
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { documentId: 'old' }), 'a link it has');
  const read = f.queries.slice(mark).filter((q) => q.uid === 'api::article.article' && q.q.where?.documentId === 'old' && q.q.populate?.related);
  assert.equal(read.length, 1, "the entry's links are read once, by the document (so every draft, published copy and locale of it), with the workspace each copy is in");
  const held = { select: ['id', 'documentId'] };
  const pick = { populate: { article: held, many: held, deep: { populate: { to: held } } } };
  assert.deepEqual(read[0].q.populate, { related: held, parent: held, children: held, picks: pick, zone: { on: { 'scratch.pick': pick } }, tenant: { select: ['key'] } }, 'by the relations the schema has to workspace-held types, in components and in the zone too (and nothing of the component that has none)');
});

test("a link a component or a dynamic zone's component has already is let alone in the same way, and no other is", async () => {
  const f = world();
  const same = { picks: [{ id: 700, label: 'x', article: 'g3', many: [15], deep: [{ to: 16 }] }], zone: [{ __component: 'scratch.pick', id: 701, article: { id: 14 } }] };
  allowed(await write(f, ann(), 'api::article.article', same, { documentId: 'old' }), 'the links in its list, in a component of it, and in its zone, sent again');
  allowed(await write(f, ann(), 'api::article.article', { picks: [{ label: 'x', article: { documentId: 'g3' } }] }, { documentId: 'old' }), 'one of them');
  allowed(await write(f, ann(), 'api::article.article', { zone: [{ __component: 'scratch.pick', many: ['g4'] }] }, { documentId: 'old' }), "the zone's link, in a list of its own");
  refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'x', article: 'g4' }], zone: [{ __component: 'scratch.pick', many: ['g3', 'split'] }] }, { documentId: 'a1' }), 'the same links on an entry that does not have them');
  refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'x', article: 'split' }] }, { documentId: 'old' }), 'a new one in the list');
  refused(await write(f, ann(), 'api::article.article', { zone: [{ __component: 'scratch.pick', many: ['g2', 'g1', 'split'] }] }, { documentId: 'old' }), 'a new one among old ones in the zone');
});

// ---- components and dynamic zones ----------------------------------------------------------------------------------------------------------

test("an entry of another workspace is refused in a component, a list of components, a component inside one and a dynamic zone's component, in every shape", async () => {
  for (const [shape, make] of SHAPES) {
    const f = world();
    refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'a', article: make(10, 'g1')[0] ?? make(10, 'g1') }] }), `a component's relation, as ${shape}`);
    refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'a', many: make(10, 'g1') }] }), `a component's list, as ${shape}`);
    refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'ok', many: make(1, 'a1') }, { label: 'a', many: make(10, 'g1') }] }, { documentId: 'a1' }), `the second component of a list, as ${shape}`);
    refused(await write(f, ann(), 'api::article.article', { picks: [{ label: 'a', deep: [{ to: make(10, 'g1')[0] ?? make(10, 'g1') }] }] }), `a component in a component, as ${shape}`);
    refused(await write(f, ann(), 'api::article.article', { zone: [{ __component: 'scratch.note', text: 'fine' }, { __component: 'scratch.pick', many: make(10, 'g1') }] }), `a dynamic zone's component, as ${shape}`);
    allowed(await write(f, ann(), 'api::article.article', { picks: [{ label: 'a', many: make(1, 'a1'), deep: [{ to: 2 }] }], zone: [{ __component: 'scratch.pick', many: make(2, 'a2') }] }), `acme's own in all of them, as ${shape}`);
  }
});

// ---- who may link what they choose ---------------------------------------------------------------------------------------------------------

test("a Super Admin links what they choose, and is asked about only when a link needs it", async () => {
  const f = world();
  allowed(await write(f, ops(), 'api::article.article', { related: [10, 'g2'], parent: 'split' }), "a Super Admin placed in no workspace: the hook asks nothing of a write that is no workspace's");
  let asked = 0;
  const who = (superAdmin: boolean) => ({ tenantKey: 'acme', holdsWorkspace: (u: string) => SCOPED.has(u), isSuperAdmin: async () => { asked++; return superAdmin; } });
  const named = (data: unknown) => readLinks(f.strapi, 'api::article.article', data).entries;
  await assertRelationLinks(f.strapi, 'api::article.article', named({ related: [1, 'a2'] }), undefined, who(false));
  assert.equal(asked, 0, "not asked for an entry of the workspace's own");
  await assertRelationLinks(f.strapi, 'api::article.article', named({ related: [10] }), undefined, who(true));
  assert.equal(asked, 1, 'asked once for a link that is not');
  await assert.rejects(assertRelationLinks(f.strapi, 'api::article.article', named({ related: [10, 'g2', 'split'] }), undefined, who(false)), { message: NOT_LINKABLE_ENTRY });
  assert.equal(asked, 2, 'once for the write, whatever number of links it has');
});

test("a Super Admin that no workspace lists acts on every workspace: the rule is not asked, and nothing is read for it", async () => {
  const f = world();
  const root = () => person(ROOT, SUPER);
  const before = f.queries.length;
  allowed(await write(f, root(), 'api::article.article', { related: [10, 'g2', 'split', 999], parent: 'g1', picks: [{ many: [31] }] }), 'every shape');
  allowed(await write(f, root(), 'api::article.article', { related: ['g1'] }, { documentId: 'a1' }), 'on an old entry');
  assert.deepEqual(ruleReads(f, before), [], 'no entry was looked up');
});

test('a request that signed in with a full-access API token links what it chooses; a token that is not one, and any other sign-in, does not', async () => {
  const f = world();
  const asToken = (strategy: string, type?: string) =>
    ({ state: { tenantKey: 'acme', tenantId: ACME, auth: { strategy: { name: strategy }, ...(type ? { credentials: { type } } : {}) } }, get: header() });
  allowed(await write(f, asToken('content-api-token', 'full-access'), 'api::article.article', { related: [10] }), 'a full-access token');
  allowed(await write(f, asToken('content-api-token', 'full-access'), 'api::article.article', { related: ['g1'], parent: 'g2' }, { documentId: 'a1' }), 'a full-access token, on an old entry');
  refused(await write(f, asToken('content-api-token', 'read-only'), 'api::article.article', { related: [10] }), 'a read-only token');
  refused(await write(f, asToken('content-api-token', 'custom'), 'api::article.article', { related: [10] }), 'a token that lists what it may do');
  refused(await write(f, asToken('content-api-token'), 'api::article.article', { related: [10] }), 'a token that says nothing of what it may do');
  refused(await write(f, asToken('admin-token', 'full-access'), 'api::article.article', { related: [10] }), 'an admin API token');
  refused(await write(f, asToken('users-permissions'), 'api::article.article', { related: [10] }), 'a visitor with a login');
  refused(await write(f, asToken('admin'), 'api::article.article', { related: [10] }), "an admin account's session");
  refused(await write(f, { state: { tenantKey: 'acme', tenantId: ACME }, get: header() }, 'api::article.article', { related: [10] }), 'a request that signed in with nothing');
  refused(await write(f, asToken('content-api-token', 'full-access'), 'api::article.article', { related: ['+10'] }), 'a number written another way, by a full-access token');
});

test("the shared account that acts for someone on webx-control's token links as that person does, and as a Super Admin only when webx-control says they are one", async () => {
  const f = world();
  const forAnn = () => person(SCHED, SUPER, actingHeaders('acme', 'editor', { sub: EMAILS[ANN] }));
  allowed(await write(f, forAnn(), 'api::article.article', { related: [1] }), "acme's own");
  refused(await write(f, forAnn(), 'api::article.article', { related: [10] }), "globex's article, for an Editor");
  refused(await write(f, forAnn(), 'api::article.article', { related: { connect: [{ documentId: 'g1' }] } }, { documentId: 'a1' }), "globex's article, on an old one");
  allowed(await write(f, person(SCHED, SUPER, actingHeaders('acme', 'super-admin', { sa: true, sub: EMAILS[OPS] })), 'api::article.article', { related: [10] }), "globex's article, for a Super Admin the token says is one");
  refused(await write(f, person(SCHED, SUPER, actingHeaders('acme', 'editor', { sa: false, sub: EMAILS[OPS] })), 'api::article.article', { related: [10] }), "globex's article, for the same Super Admin when the token says they act as an Editor");
});

test('a writer in the other workspace is held to theirs: globex\'s Editor links globex\'s entries and not acme\'s', async () => {
  const f = world();
  const gil = () => person(GIL, EDITOR);
  allowed(await write(f, gil(), 'api::article.article', { related: ['g1', 11] }), "globex's own");
  refused(await write(f, gil(), 'api::article.article', { related: [1] }), "acme's");
  refused(await write(f, gil(), 'api::article.article', { related: ['a3'] }), "acme's, by document");
});

// ---- where the rule is asked ---------------------------------------------------------------------------------------------------------------

test("a clone, a new entry and an update are made in the workspace of the person who makes them, whatever workspace the data names: the workspace is a relation, and the hook says it", async () => {
  const f = world();
  for (const named of [GLOBEX, ACME, { connect: [{ id: GLOBEX }] }, { set: [GLOBEX] }, 'globex', null, undefined]) {
    for (const [what, over] of [['a clone', { action: 'clone', documentId: 'a1' }], ['a new entry', {}], ['an update', { documentId: 'a1' }]] as const) {
      const o = await write(f, ann(), 'api::article.article', { title: 'x', tenant: named }, over);
      allowed(o, `${what} naming ${JSON.stringify(named)}`);
      assert.equal(o.context.params.data.tenant, ACME, `${what} naming ${JSON.stringify(named)} is made in the workspace of the person who makes it`);
    }
  }
  const root = await write(f, person(ROOT, SUPER), 'api::article.article', { title: 'x', tenant: GLOBEX }, { action: 'clone', documentId: 'a1' });
  allowed(root, 'a Super Admin that no workspace lists');
  assert.equal(root.context.params.data.tenant, GLOBEX, 'names the workspace they choose');
});

test("a clone made by the content-manager is let through: the fields its person may not create are blanked (null, an empty set, and a record inside a list of components), the creator is set, and nothing is linked", async () => {
  const f = world();
  const sent = {
    locale: 'th', createdBy: ANN, updatedBy: ANN, title: null, cover: null, zone: null,
    related: { set: [] }, parent: { set: [] },
    picks: { article: { set: [] }, many: { set: [] }, label: null, deep: { to: { set: [] } } },
  };
  const o = await write(f, ann(), 'api::article.article', sent, { action: 'clone', documentId: 'a1' });
  allowed(o, 'a clone that blanks the fields it may not create');
  assert.deepEqual(o.context.params.data.picks, sent.picks, 'what it blanks is passed on as it was sent');
  assert.equal(o.context.params.data.tenant, ACME);
  // the same record where it links an entry is read as any link is
  refused(await write(f, ann(), 'api::article.article', { ...sent, picks: { article: 'g1' } }, { action: 'clone', documentId: 'a1' }), "another workspace's entry in the record");
  const byPosition = await write(f, ann(), 'api::article.article', { ...sent, picks: { 0: { article: 'a1' } } }, { action: 'clone', documentId: 'a1' });
  assert.equal(byPosition.error?.name, 'ForbiddenError', 'a record keyed by position is refused, whose entry is its own');
  assert.equal(byPosition.error?.message, NOT_ACCEPTED);
  assert.equal(byPosition.reached, false);
});

test("a write names no entry and no document of its own: the number of a new entry, of a clone and of an entry that is updated is Strapi's", async () => {
  const f = world();
  for (const named of [{ documentId: 'g1' }, { id: 10 }, { documentId: 'g1', id: 10 }, { documentId: 'brand-new' }, { id: '10' }]) {
    for (const [what, over] of [['a clone', { action: 'clone', documentId: 'a1' }], ['a new entry', {}], ['an update', { documentId: 'a1' }]] as const) {
      const o = await write(f, ann(), 'api::article.article', { title: 'x', ...named }, over);
      allowed(o, `${what} naming ${JSON.stringify(named)}`);
      assert.equal(o.context.params.data.documentId, undefined, `${what} naming ${JSON.stringify(named)}: no document's number is passed on`);
      assert.equal(o.context.params.data.id, undefined, `${what} naming ${JSON.stringify(named)}: no entry's number is passed on`);
      assert.equal(o.context.params.data.title, 'x', 'the rest of the data is');
      assert.equal(o.context.params.data.tenant, ACME);
    }
  }
  const root = await write(f, person(ROOT, SUPER), 'api::article.article', { title: 'x', documentId: 'g1' }, {});
  assert.equal(root.context.params.data.documentId, 'g1', 'a Super Admin that no workspace lists chooses what they choose');
});

test('it is asked for the writes that give a relation (create, update, clone) of the types a workspace holds, and for no read, publish or removal', async () => {
  const f = world();
  const data = { related: [10] };
  refused(await write(f, ann(), 'api::article.article', data), 'create');
  refused(await write(f, ann(), 'api::article.article', data, { documentId: 'a1' }), 'update');
  refused(await write(f, ann(), 'api::article.article', data, { action: 'clone', documentId: 'a1' }), 'clone');
  for (const action of ['findMany', 'findOne', 'count', 'publish', 'unpublish', 'delete']) {
    f.setRequest(ann());
    const context: any = { uid: 'api::article.article', action, params: { documentId: 'a1', data } };
    let reached = false;
    const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
    assert.notEqual(error?.message, NOT_LINKABLE_ENTRY, `${action} is no write of links`);
    void reached;
  }
  const noData = await write(f, ann(), 'api::article.article', undefined, { documentId: 'a1' });
  assert.notEqual(noData.error?.message, NOT_LINKABLE_ENTRY, 'a write that sets nothing links nothing');
});

test("the engine's own work, which has no request (a seed, a job at start), links what it chooses", async () => {
  const f = world();
  f.setRequest(null);
  const context: any = { uid: 'api::article.article', action: 'update', params: { documentId: 'a1', data: { related: [10, 'g2'] } } };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  assert.equal(error, null);
  assert.equal(reached, true);
});

test("a write that links a file and an entry is refused for the one that is not the workspace's, whichever it is", async () => {
  const f = world();
  const own = await write(f, ann(), 'api::article.article', { cover: 5, related: [1] });
  assert.notEqual(own.error?.message, NOT_LINKABLE_ENTRY, 'the entry is the workspace\'s own');
  refused(await write(f, ann(), 'api::article.article', { related: [10] }), 'the entry');
});

test("a long list of links is read in parts, a number given again is read once, and a write names at most a thousand entries", async () => {
  const f = world();
  const many = Array.from({ length: 1200 }, (_, i) => (i % 2 ? 1 : 2));
  f.setRequest(ann());
  const before = f.queries.length;
  assert.equal(await check(f, { related: many }), null);
  const reads = f.queries.slice(before).filter((q) => q.uid === 'api::article.article');
  assert.equal(reads.length, 2, 'two distinct numbers are one read of their entries and one of the copies of their documents');
  const wide = Array.from({ length: 1000 }, (_, i) => 100000 + i);
  const o = await check(f, { related: wide });
  assert.equal(o?.message, NOT_LINKABLE_ENTRY, 'numbers that are no entries');
  const chunked = f.queries.filter((q) => q.uid === 'api::article.article' && q.q.where?.id?.$in?.length === 500);
  assert.equal(chunked.length, 2, 'in chunks of 500');
  const mark = f.queries.length;
  const over = await check(f, { related: [...wide, 100000 + 1000] });
  assert.equal(over?.message, NOT_LINKABLE_ENTRY, 'one more than a thousand');
  assert.equal(f.queries.length, mark, 'is refused before any entry is looked up');
});

// ---- a write is read the way the document service and the database layer read it ---------------------------------------------------------------

const SPOKEN: [string, (v: any) => unknown][] = [
  ['as it is', (v) => v], ['in a list', (v) => [v]], ['of a record', (v) => ({ id: v })], ['in set', (v) => ({ set: [v] })], ['in connect', (v) => ({ connect: [{ id: v }] })],
  ['as a position', (v) => ({ connect: [{ id: 1, position: { before: v } }] })],
];

test('a number written in any way but the plain one is no number: the hook refuses it where the database layer would take it for one', async () => {
  const f = world();
  for (const text of ['+1', '01', '0000000000000001', '1.0', '1e0', '1E0', ' 1', '1 ', '0x1', '1abc', '2x']) {
    for (const [how, make] of SPOKEN) refused(await write(f, ann(), 'api::article.article', { related: make(text) }), `${JSON.stringify(text)} ${how}: acme's own article, written another way`);
    refused(await write(f, ann(), 'api::article.article', { picks: [{ many: [text] }] }), `${JSON.stringify(text)} in a component`);
    refused(await write(f, ann(), 'api::article.article', { zone: [{ __component: 'scratch.pick', article: text }] }), `${JSON.stringify(text)} in a zone`);
  }
  for (const text of ['0000000000000010', '+10', '10.0', '1e1']) refused(await write(f, ann(), 'api::article.article', { related: [text] }), `another workspace's article, written another way: ${text}`);
});

test('a pivot, a type, a record keyed by position and a list in a list are no way to link: the write is refused whole, on a new entry, an old one and a clone', async () => {
  const hostile: [string, any][] = [
    ['a pivot that names the other end', { related: [{ id: 1, __pivot: { inv_article_id: 10 } }] }],
    ['a pivot in connect', { related: { connect: [{ id: 1, __pivot: { inv_article_id: 10 } }] } }],
    ['a pivot in set', { related: { set: [{ id: 1, __pivot: { article_id: 10 } }] } }],
    ['a pivot on a document', { related: [{ documentId: 'a1', __pivot: { inv_article_id: 10 } }] }],
    ['a pivot that names the entry itself', { parent: { id: 1, __pivot: { inv_article_id: 10 } } }],
    ['a pivot on its own', { related: { __pivot: { inv_article_id: 10 } } }],
    ['a pivot in a position', { related: { connect: [{ id: 1, position: { __pivot: { inv_article_id: 10 } } }] } }],
    ['a type', { related: [{ id: 1, __type: 'api::article.article' }] }],
    ['a pivot in a component', { picks: [{ many: [{ id: 1, __pivot: { inv_article_id: 10 } }] }] }],
    ['a pivot in a zone item', { zone: [{ __component: 'scratch.pick', article: { id: 1, __pivot: { inv_article_id: 10 } } }] }],
    ['a pivot in a component in a component', { picks: [{ deep: [{ to: { id: 1, __pivot: { inv_article_id: 10 } } }] }] }],
    ['a list as a record keyed by position', { related: { 0: { id: 10 } } }],
    ['a list as a record keyed by position, by number', { related: { 1: 10 } }],
    ['a list in a list', { related: [[10]] }],
    ['a container in a list', { related: [{ connect: [10] }] }],
    ['a record that names nothing', { related: [{ name: 'x' }] }],
  ];
  for (const [what, data] of hostile) {
    const f = world();
    refused(await write(f, ann(), 'api::article.article', data), `${what}, on a new entry`);
    refused(await write(f, ann(), 'api::article.article', data, { documentId: 'a1' }), `${what}, on an old one`);
    refused(await write(f, ann(), 'api::article.article', data, { action: 'clone', documentId: 'a1' }), `${what}, on a clone`);
    refused(await write(f, ann(), 'api::article.article', data, { documentId: 'old' }), `${what}, on an entry that links another workspace's already`);
  }
  // a component or a zone that is not what it is meant to be is refused whole, with its own answer
  const refusedShape = (o: Outcome, what: string) => { assert.equal(o.error?.name, 'ForbiddenError', what); assert.equal(o.reached, false, what); };
  refusedShape(await write(world(), ann(), 'api::article.article', { picks: { 0: { many: [1] } } }), 'a list of components as a record keyed by position');
  refusedShape(await write(world(), ann(), 'api::article.article', { zone: [{ many: [1] }] }), 'a zone item that does not say what it is');
  refusedShape(await write(world(), ann(), 'api::article.article', { zone: { 0: { __component: 'scratch.pick', many: [1] } } }), 'a zone as a record keyed by position');
});

test("what goes on to the document service is the form the rule was asked about: a number, a document, a list of them, set, connect", async () => {
  const f = world();
  const sent = async (data: any) => (await write(f, ann(), 'api::article.article', data)).context.params.data;
  assert.deepEqual((await sent({ related: ['1', { id: 2, documentId: 'a2', locale: 'th', name: 'x', isTemporary: true }, 'a3'] })).related, [1, { documentId: 'a2', locale: 'th' }, { documentId: 'a3' }]);
  assert.deepEqual((await sent({ related: { connect: [{ id: 1, documentId: 'a1', position: { end: true }, apiData: {} }], disconnect: [{ id: 10, documentId: 'g1' }] } })).related, { connect: [{ documentId: 'a1', position: { end: true } }], disconnect: [{ documentId: 'g1' }] });
  assert.deepEqual((await sent({ parent: { documentId: 'a1' } })).parent, { documentId: 'a1' });
  assert.deepEqual((await sent({ picks: [{ label: 'x', many: ['2'], deep: [{ to: 'a2' }] }] })).picks, [{ label: 'x', many: [2], deep: [{ to: { documentId: 'a2' } }] }]);
  assert.deepEqual((await sent({ title: 'x', related: [] })), { title: 'x', related: [], tenant: ACME });
});

test("a write that is not an update or a clone does not take the links of an entry it is not made on", async () => {
  const f = world();
  const readOfLinks = () => f.queries.filter((q) => q.uid === 'api::article.article' && q.q.where?.documentId === 'old' && q.q.populate?.related).length;
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { action: 'create', documentId: 'old' }), 'create');
  assert.equal(readOfLinks(), 0, 'the links of an entry that is not there are not read');
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { action: 'update', documentId: 'old' }), 'update');
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { action: 'clone', documentId: 'old' }), 'clone of the entry that links it');
  assert.equal(readOfLinks(), 2, 'its links are read for the update and the clone only');
});

test("a write names no one who made an entry: a column that holds who made it is refused whoever writes, on a create, an update and a clone", async () => {
  const f = world();
  const author = person(AVA, { id: 21, name: 'Author', code: 'strapi-author' });
  const asks: [string, any, Record<string, any>][] = [
    ['an Editor creating', ann(), {}], ['an Editor updating', ann(), { documentId: 'a1' }], ['an Editor cloning', ann(), { action: 'clone', documentId: 'a1' }],
    ['an Author creating', author, {}], ['a Super Admin a workspace lists, creating', ops(), {}], ['a Super Admin a workspace lists, updating', ops(), { documentId: 'a1' }],
  ];
  for (const [who, request, over] of asks) {
    for (const column of ['created_by_id', 'updated_by_id']) {
      for (const value of [GIL, String(GIL), null]) {
        const o = await write(f, request, 'api::article.article', { title: 'x', [column]: value }, over);
        assert.equal(o.error?.name, 'ForbiddenError', `${who}, ${column} = ${JSON.stringify(value)} is refused: ${o.error?.message ?? 'it went through'}`);
        assert.equal(o.error.message, NOT_WRITABLE, `${who}, ${column}`);
        assert.equal(o.reached, false, `${who}, ${column}: nothing went on to the document service`);
      }
    }
  }
  // the same write that names no column is let through, and so is one that names the creator as the content-manager does (an attribute)
  allowed(await write(f, ann(), 'api::article.article', { title: 'x' }, { documentId: 'a1' }), 'a write that names no column');
  allowed(await write(f, ann(), 'api::article.article', { title: 'x', createdBy: ANN }, {}), 'a create that names the creator by its attribute');
});

test("a document that two workspaces hold rows of: the entries its other workspace's row links are not links the writer's entry has", async () => {
  // acme's row of 'split' links nothing; globex's row of it links g1. 'unheld' is a row no workspace holds, and 'mine' a row of acme's: each links g1.
  const rows = [
    ...ARTICLES().map((r) => (r.id === 31 ? { ...r, related: [link(10, 'g1')] } : r)),
    { id: 32, documentId: 'unheld', tenant: null, related: [link(10, 'g1')] },
    { id: 33, documentId: 'mine', tenant: ACME, related: [link(10, 'g1')] },
  ];
  const f = world({ articles: rows });
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { documentId: 'split' }), "the link is in globex's row of the document, and not in acme's");
  refused(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { action: 'clone', documentId: 'split' }), 'on a clone of it');
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { documentId: 'mine' }), "acme's own row links it: the link is its own");
  allowed(await write(f, ann(), 'api::article.article', { related: ['g1'] }, { documentId: 'unheld' }), 'a row no workspace holds is anyone\'s to let alone');
});
