// The entry a call names by its document number (src/index.ts, the hook of the workspace-scoped types).
//
// An update, a delete, a publish, an unpublish and a clone each name an entry: the one they change, remove, make public or take down, or
// the one a clone is made of. That entry is the workspace's of the person who asks, or no workspace's; another workspace's is refused, for a
// person and for the shared account that acts for them on webx-control's token, before the call reaches the document service. A Super
// Admin that no workspace lists acts on every workspace. A clone is a new entry of the workspace of the person who makes it, whatever the
// data it is sent says about the workspace.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, type FakeEntry } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const ANN = 2, AVA = 3, GIL = 4, ROOT = 5, SCHED = 7;
const ACME = 3, GLOBEX = 40;
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = { [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ROOT]: ['strapi-super-admin'], [SCHED]: ['strapi-super-admin'] };
const EMAILS: Record<number, string> = { [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ROOT]: 'root@webx.test', [SCHED]: 'scheduler@webx.local' };
const MODELS = { 'api::article.article': { attributes: { title: { type: 'string' }, tenant: { type: 'relation', relation: 'manyToOne', target: 'api::tenant.tenant' } } } };

// acme's article, globex's, one no workspace holds, and one document that both hold a row of (the first is acme's)
const ARTICLES = (): FakeEntry[] => [
  { id: 1, documentId: 'a1', tenant: ACME, createdBy: ANN },
  { id: 2, documentId: 'a2', tenant: ACME, createdBy: AVA },
  { id: 10, documentId: 'g1', tenant: GLOBEX, createdBy: GIL },
  { id: 20, documentId: 'nobody', tenant: null },
  { id: 30, documentId: 'split', tenant: ACME },
  { id: 31, documentId: 'split', tenant: GLOBEX },
];

/** acme lists Ann and Ava; globex lists Gil. */
function world() {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = { 'api::field-policy.field-policy': [], 'api::audit-log.audit-log': [], 'plugin::upload.file': [] };
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, models: MODELS, others, entries: { 'api::article.article': ARTICLES() } });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (id: number, role: any, h: Record<string, string> = {}) => ({ state: { user: { id, email: EMAILS[id], roles: [role] } }, get: header(h) });
const ann = () => person(ANN, EDITOR);
/** the shared account acting for `who` of `workspace` on webx-control's token */
const actingFor = (workspace: string, who: number, role = 'editor') => person(SCHED, SUPER, actingHeaders(workspace, role, { sub: EMAILS[who] }));

type Outcome = { error: any; reached: boolean; context: any };
async function run(f: World, request: any, action: string, documentId: string, data?: any): Promise<Outcome> {
  f.setRequest(request);
  const context: any = { uid: 'api::article.article', action, params: { documentId, ...(data ? { data } : {}) } };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  return { error, reached, context };
}
const ACTIONS = ['update', 'delete', 'publish', 'unpublish', 'clone'];
const refusedAsOtherWorkspace = (o: Outcome, what: string) => {
  assert.equal(o.error?.name, 'ForbiddenError', `${what} is refused: ${o.error?.message ?? 'it went through'}`);
  assert.match(o.error.message, /cross-tenant/, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const through = (o: Outcome, what: string) => {
  assert.equal(o.error, null, `${what} is let through: ${o.error?.message}`);
  assert.equal(o.reached, true, what);
};

test("an update, a delete, a publish, an unpublish and a clone name an entry of the writer's workspace, or of no workspace: another workspace's is refused", async () => {
  for (const action of ACTIONS) {
    const f = world();
    refusedAsOtherWorkspace(await run(f, ann(), action, 'g1', { title: 'x' }), `${action} of globex's article by acme's Editor`);
    refusedAsOtherWorkspace(await run(f, person(GIL, EDITOR), action, 'a1', { title: 'x' }), `${action} of acme's article by globex's Editor`);
    through(await run(f, ann(), action, 'a1', { title: 'x' }), `${action} of acme's article by acme's Editor`);
    through(await run(f, ann(), action, 'nobody', { title: 'x' }), `${action} of an article no workspace holds`);
  }
});

test("a call made for a person on webx-control's token names an entry of that person's workspace, or of no workspace, as the person's own does", async () => {
  for (const action of ACTIONS) {
    const f = world();
    refusedAsOtherWorkspace(await run(f, actingFor('acme', ANN), action, 'g1', { title: 'x' }), `${action} of globex's article, for acme's Editor`);
    refusedAsOtherWorkspace(await run(f, actingFor('globex', GIL), action, 'a1', { title: 'x' }), `${action} of acme's article, for globex's Editor`);
    through(await run(f, actingFor('acme', ANN), action, 'a1', { title: 'x' }), `${action} of acme's article, for acme's Editor`);
    through(await run(f, actingFor('acme', ANN), action, 'nobody', { title: 'x' }), `${action} of an article no workspace holds, for acme's Editor`);
  }
});

test("a Super Admin that no workspace lists, and a request that is no workspace's, act on every workspace's entries", async () => {
  for (const action of ACTIONS) {
    const f = world();
    through(await run(f, person(ROOT, SUPER), action, 'g1', { title: 'x' }), `${action} of globex's article by a Super Admin`);
    through(await run(f, person(ROOT, SUPER), action, 'a1', { title: 'x' }), `${action} of acme's article by a Super Admin`);
  }
});

test("the entry a document is, when two workspaces hold a row of it, is the first row there is: the rule is the one of an update", async () => {
  for (const action of ACTIONS) {
    const f = world();
    through(await run(f, ann(), action, 'split', { title: 'x' }), `${action} by the workspace that holds the first row`);
    refusedAsOtherWorkspace(await run(f, person(GIL, EDITOR), action, 'split', { title: 'x' }), `${action} by the other workspace`);
  }
});

test("a clone is a new entry of the workspace of the person who makes it, whatever the data it is sent says about the workspace, and the entry it copies is read for it", async () => {
  const f = world();
  const o = await run(f, ann(), 'clone', 'a1', { title: 'copy', tenant: GLOBEX, id: 99, documentId: 'g1' });
  through(o, 'a clone of acme\'s article');
  assert.equal(o.context.params.data.tenant, ACME, 'the clone is acme\'s');
  assert.equal(o.context.params.data.title, 'copy');
  assert.ok(!('id' in o.context.params.data) && !('documentId' in o.context.params.data), "a number is Strapi's to give, not the request's");
  assert.equal(o.context.params.documentId, 'a1', 'and it is the entry the clone is made of that the call names');
  assert.ok(f.queries.some((q) => q.uid === 'api::article.article' && q.q.where?.documentId === 'a1' && q.q.populate?.tenant), 'the workspace of the entry it copies is read');
  // an update says the same of its data, and a delete has no data to say it of
  const u = await run(f, ann(), 'update', 'a1', { title: 'x', tenant: GLOBEX });
  assert.equal(u.context.params.data.tenant, ACME);
  const d = await run(f, ann(), 'delete', 'a1');
  assert.equal(d.context.params.data, undefined);
});
