// A block type that belongs to no workspace (src/index.ts, PLATFORM_WHEN_NO_WORKSPACE): an entry of the shared block library that Studio keeps
// on the platform's service account (webx-studio lib/cms/governance.ts, blockLibrary), or an operator's own. A workspace's people install a
// copy of one through Studio; none of them changes, removes, publishes, takes down or clones one by its document number, on their own
// session or on the shared account that acts for them, where for the other workspace-scoped types an entry no workspace holds is let
// through (tests/document-owner.test.ts), and an update would claim it for the writer's workspace. A Super Admin that no workspace lists,
// and the service account acting for nobody, act on it. A workspace's own block types stay its people's to change.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { LIBRARY_MARKS, PLATFORM_WHEN_NO_WORKSPACE, SCOPED } from '../src/index';
import { fakeStrapi, type FakeEntry } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const BT = 'api::block-type.block-type';
const ANN = 2, AVA = 3, GIL = 4, ROOT = 5, SCHED = 7;
const ACME = 3, GLOBEX = 40;
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const AUTHOR = { id: 21, name: 'Author', code: 'strapi-author' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = { [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ROOT]: ['strapi-super-admin'], [SCHED]: ['strapi-super-admin'] };
const EMAILS: Record<number, string> = { [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ROOT]: 'root@webx.test', [SCHED]: 'scheduler@webx.local' };
const MODELS = {
  [BT]: { attributes: { key: { type: 'string' }, name: { type: 'string' }, sharedFrom: { type: 'string' }, sharedKey: { type: 'string' }, tenant: { type: 'relation', relation: 'manyToOne', target: 'api::tenant.tenant' } } },
};

// acme's own block type, an entry of the library that acme shared, and an operator's own type that no workspace holds
const BLOCK_TYPES = (): FakeEntry[] => [
  { id: 1, documentId: 'acme-team', tenant: ACME, createdBy: ANN },
  { id: 2, documentId: 'library-team', tenant: null, createdBy: SCHED },
  { id: 3, documentId: 'operator-note', tenant: null, createdBy: ROOT },
];

/** acme lists Ann and Ava; globex lists Gil. */
function world() {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = { 'api::field-policy.field-policy': [], 'api::audit-log.audit-log': [], 'plugin::upload.file': [] };
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, models: MODELS, others, entries: { [BT]: BLOCK_TYPES() } });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (id: number, role: any, h: Record<string, string> = {}) => ({ state: { user: { id, email: EMAILS[id], roles: [role] } }, get: header(h) });
/** the shared account acting for `who` of `workspace` on webx-control's token */
const actingFor = (workspace: string, who: number, role = 'editor') => person(SCHED, SUPER, actingHeaders(workspace, role, { sub: EMAILS[who] }));

type Outcome = { error: any; reached: boolean; context: any };
async function run(f: World, request: any, action: string, documentId: string, data?: any): Promise<Outcome> {
  f.setRequest(request);
  const context: any = { uid: BT, action, params: { documentId, ...(data ? { data } : {}) } };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  return { error, reached, context };
}
const ACTIONS = ['update', 'delete', 'publish', 'unpublish', 'clone'];
const refusedAsNoWorkspace = (o: Outcome, what: string) => {
  assert.equal(o.error?.name, 'ForbiddenError', `${what} is refused: ${o.error?.message ?? 'it went through'}`);
  assert.match(o.error.message, /\(no workspace\)/, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const through = (o: Outcome, what: string) => {
  assert.equal(o.error, null, `${what} is let through: ${o.error?.message}`);
  assert.equal(o.reached, true, what);
};

test('the block types whose entries no workspace holds are the platform\'s, and they are workspace-scoped types', () => {
  assert.deepEqual([...PLATFORM_WHEN_NO_WORKSPACE], [BT]);
  for (const uid of PLATFORM_WHEN_NO_WORKSPACE) assert.ok(SCOPED.has(uid), uid);
});

test("a workspace's people act on no block type that no workspace holds, on their own session or on webx-control's token", async () => {
  for (const action of ACTIONS) {
    for (const id of ['library-team', 'operator-note']) {
      const f = world();
      refusedAsNoWorkspace(await run(f, person(ANN, EDITOR), action, id, { name: 'x' }), `${action} of ${id} by acme's Editor`);
      refusedAsNoWorkspace(await run(f, person(AVA, AUTHOR), action, id, { name: 'x' }), `${action} of ${id} by acme's Author`);
      refusedAsNoWorkspace(await run(f, person(GIL, EDITOR), action, id, { name: 'x' }), `${action} of ${id} by globex's Editor`);
      refusedAsNoWorkspace(await run(f, actingFor('acme', ANN), action, id, { name: 'x' }), `${action} of ${id}, for acme's Editor`);
      refusedAsNoWorkspace(await run(f, actingFor('globex', GIL), action, id, { name: 'x' }), `${action} of ${id}, for globex's Editor`);
    }
  }
});

test("an update does not claim an entry of the library for the writer's workspace", async () => {
  const f = world();
  const o = await run(f, person(ANN, EDITOR), 'update', 'library-team', { name: 'Taken', tenant: ACME });
  refusedAsNoWorkspace(o, 'the update');
  assert.equal(o.context.params.data.tenant, ACME, 'what was sent is as it was: the call went no further than the refusal');
});

test("a workspace's own block types are its people's to change, and another workspace's are refused", async () => {
  for (const action of ACTIONS) {
    const f = world();
    through(await run(f, person(ANN, EDITOR), action, 'acme-team', { name: 'x' }), `${action} of acme's type by acme's Editor`);
    through(await run(f, actingFor('acme', ANN), action, 'acme-team', { name: 'x' }), `${action} of acme's type, for acme's Editor`);
    const other = await run(f, person(GIL, EDITOR), action, 'acme-team', { name: 'x' });
    assert.equal(other.error?.name, 'ForbiddenError');
    assert.match(other.error.message, /cross-tenant/);
  }
});

test('a Super Admin that no workspace lists, and the service account acting for nobody, act on a block type no workspace holds', async () => {
  for (const action of ACTIONS) {
    const f = world();
    through(await run(f, person(ROOT, SUPER), action, 'library-team', { name: 'x' }), `${action} of the library's entry by a Super Admin`);
    through(await run(f, person(SCHED, SUPER), action, 'library-team', { name: 'x' }), `${action} of the library's entry by the service account`);
    through(await run(f, person(ROOT, SUPER), action, 'operator-note', { name: 'x' }), `${action} of the operator's own type by a Super Admin`);
  }
});

test("a workspace's people do not write the shared library's marks: their create, clone or update of a block type keeps everything else", async () => {
  assert.deepEqual(LIBRARY_MARKS, { [BT]: ['sharedFrom', 'sharedKey'] });
  const people: [any, string][] = [[person(ANN, EDITOR), "acme's Editor"], [person(AVA, AUTHOR), "acme's Author"], [actingFor('acme', ANN), "acme's Editor on webx-control's token"]];
  for (const [request, who] of people) {
    for (const [action, id] of [['create', undefined], ['clone', 'acme-team'], ['update', 'acme-team']] as const) {
      const o = await run(world(), request, action, id as any, { name: 'Team', template: '<p>t</p>', sharedFrom: 'globex', sharedKey: 'team' });
      through(o, `${action} by ${who}`);
      const data = o.context.params.data;
      assert.ok(!('sharedFrom' in data) && !('sharedKey' in data), `${action} by ${who}: the marks are dropped`);
      assert.equal(data.name, 'Team', `${action} by ${who}: the rest is kept`);
      assert.equal(data.template, '<p>t</p>');
      assert.equal(data.tenant, ACME, `${action} by ${who}: the entry is acme's`);
    }
  }
});

test("the platform's service account, acting for nobody, and a Super Admin that no workspace lists write the marks", async () => {
  for (const [request, who] of [[person(SCHED, SUPER), 'the service account'], [person(ROOT, SUPER), 'a Super Admin']] as const) {
    const o = await run(world(), request, 'create', undefined as any, { name: 'Team', sharedFrom: 'acme', sharedKey: 'team' });
    through(o, `a create by ${who}`);
    assert.equal(o.context.params.data.sharedFrom, 'acme', who);
    assert.equal(o.context.params.data.sharedKey, 'team', who);
  }
});
