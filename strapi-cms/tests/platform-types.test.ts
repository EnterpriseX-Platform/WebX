// The platform's own record types (src/utils/platform-types.ts) and a person's own session (src/index.ts, the hook).
//
// The types outside the hook's scoped set are no workspace's content: the workspaces' own records, the field policies and custom roles that
// hold a workspace's people, the audit trail, the sign-in records, the agent's queue, the search index, the page versions and templates, the
// payment ledger and the A/B counters. A person's own session (an engine account that is neither a service account nor a Super Admin: what the
// admin panel's sessions carry, and Studio's calls made with a person's own token) changes none of them; it reads the rows of its own workspace
// of a type that has a workspace and holds no secret, and nothing of any other. The shared account, a Super Admin, an API token, a visitor and
// the engine's own work are not held by this, and a workspace's own service account is refused all of them. Every type in the table is asked,
// every action, as each kind of caller.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { PLATFORM_TYPES } from '../src/utils/platform-types';
import { fakeStrapi } from './support/fake-registry';

beforeEach(() => invalidateAdminTenants());

const ANN = 2, AVA = 3, GIL = 4, ROOT = 5, SCHED = 7, NOBODY = 8, SVC = 9;
const ACME = 3, GLOBEX = 40;
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const AUTHOR = { id: 21, name: 'Author', code: 'strapi-author' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = { [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [ROOT]: ['strapi-super-admin'], [SCHED]: ['strapi-super-admin'], [NOBODY]: ['strapi-editor'], [SVC]: ['strapi-editor'] };
const EMAILS: Record<number, string> = {
  [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [ROOT]: 'root@webx.test', [SCHED]: 'scheduler@webx.local',
  [NOBODY]: 'nobody@elsewhere.test', [SVC]: 'svc-acme@svc.webx.internal',
};

const UIDS = Object.keys(PLATFORM_TYPES);
const WRITES = ['create', 'update', 'delete', 'publish', 'unpublish', 'clone', 'discardDraft'];
const READS = ['findMany', 'findFirst', 'findOne', 'count'];

/** a row of acme's, one of globex's and one that no workspace holds, of a type: by the field the type names its workspace with */
function rowsOf(uid: string) {
  const field = PLATFORM_TYPES[uid].workspace;
  const own = (documentId: string, key: string | null) => ({ documentId, ...(field === 'key' ? { key } : field === 'tenantKey' ? { tenantKey: key } : {}) });
  return [own('acme-1', 'acme'), own('globex-1', 'globex'), own('nobody-1', null)];
}

/** acme lists Ann and Ava; globex lists Gil. Every type of the table holds three rows. */
function world() {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = {};
  for (const uid of UIDS) if (uid !== 'api::tenant.tenant') others[uid] = rowsOf(uid);
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, models: {}, others });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (id: number, role: any, h: Record<string, string> = {}) => ({ state: { user: { id, email: EMAILS[id], roles: [role] } }, get: header(h) });
const WHO: Record<string, any> = {
  "acme's Editor": () => person(ANN, EDITOR),
  "acme's Author": () => person(AVA, AUTHOR),
  "globex's Editor": () => person(GIL, EDITOR),
};
const NOT_PERSONS: Record<string, any> = {
  'a Super Admin': () => person(ROOT, SUPER),
  'the shared account': () => person(SCHED, SUPER),
  // acting headers on the shared account: the acting identity is not looked at for these types, which keep the rules they had
  'the shared account acting for acme\'s Editor': () => person(SCHED, SUPER, { 'x-webx-acting-email': EMAILS[ANN], 'x-webx-acting-tenant': 'acme' }),
  'an API token (no account)': () => ({ state: {}, get: header() }),
  'a visitor (an account that is not an admin\'s)': () => ({ state: { user: { id: 99, email: 'visitor@x.test', role: { type: 'authenticated' } } }, get: header() }),
  'the engine\'s own work (no request)': () => null,
};

type Outcome = { error: any; reached: boolean; context: any };
async function run(f: World, request: any, uid: string, action: string, params: any = {}): Promise<Outcome> {
  f.setRequest(request);
  const context: any = { uid, action, params: JSON.parse(JSON.stringify(params)) };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  return { error, reached, context };
}
const refused = (o: Outcome, what: string, message?: RegExp) => {
  assert.equal(o.error?.name, 'ForbiddenError', `${what}: refused (${o.error?.message ?? 'it went through'})`);
  if (message) assert.match(o.error.message, message, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const through = (o: Outcome, what: string) => {
  assert.equal(o.error, null, `${what}: let through (${o.error?.message})`);
  assert.equal(o.reached, true, what);
};
const paramsFor = (action: string) => (action === 'findOne' || action === 'create' ? { documentId: 'acme-1', data: { x: 1 } } : action === 'findMany' || action === 'findFirst' || action === 'count' ? {} : { documentId: 'acme-1', data: { x: 1 } });

test('there is a type for every kind of answer, so the cases below mean what they say', () => {
  const kinds = new Set(Object.values(PLATFORM_TYPES).map((t) => `${t.workspace}/${t.withheld}`));
  for (const kind of ['tenantKey/false', 'tenantKey/true', 'none/true', 'key/true']) assert.ok(kinds.has(kind), kind);
});

test('a person\'s own session changes none of the platform\'s record types: no create, update, delete, publish, unpublish, clone or discard, of any row', async () => {
  const f = world();
  for (const uid of UIDS) for (const action of WRITES) for (const [who, make] of Object.entries(WHO)) {
    for (const documentId of ['acme-1', 'globex-1', 'nobody-1']) {
      refused(await run(f, make(), uid, action, { documentId, data: { x: 1 } }), `${who}: ${action} of ${documentId} of ${uid}`, /the platform's own record/);
    }
  }
});

test('an account that no workspace lists is no better off: it changes none of them, and reads none of them', async () => {
  const f = world();
  for (const uid of UIDS) {
    for (const action of WRITES) refused(await run(f, person(NOBODY, EDITOR), uid, action, { documentId: 'acme-1' }), `${action} of ${uid}`);
    for (const action of READS) refused(await run(f, person(NOBODY, EDITOR), uid, action, {}), `${action} of ${uid}`, /belongs to no workspace/);
  }
});

test('a person\'s own session reads the rows of its own workspace, of a type that has a workspace and holds no secret', async () => {
  const f = world();
  const readable = UIDS.filter((uid) => !PLATFORM_TYPES[uid].withheld);
  assert.ok(readable.length >= 5, 'the table has types to read');
  for (const uid of readable) {
    const field = PLATFORM_TYPES[uid].workspace;
    for (const [who, make, key] of [["acme's Editor", WHO["acme's Editor"], 'acme'], ["acme's Author", WHO["acme's Author"], 'acme'], ["globex's Editor", WHO["globex's Editor"], 'globex']] as const) {
      for (const action of ['findMany', 'findFirst', 'count']) {
        const o = await run(f, make(), uid, action, {});
        through(o, `${who}: ${action} of ${uid}`);
        assert.deepEqual(o.context.params.filters, { [field]: key }, `${who}: ${action} of ${uid} is narrowed to ${key}'s rows`);
        // a filter of its own is kept, and the workspace is asked beside it
        const o2 = await run(f, make(), uid, action, { filters: { documentId: 'acme-1' } });
        assert.deepEqual(o2.context.params.filters, { $and: [{ documentId: 'acme-1' }, { [field]: key }] }, `${who}: ${action} of ${uid} keeps its filter and adds the workspace`);
        // and a filter that names another workspace's rows does not widen it
        const o3 = await run(f, make(), uid, action, { filters: { [field]: 'globex' } });
        assert.deepEqual(o3.context.params.filters, { $and: [{ [field]: 'globex' }, { [field]: key }] }, `${who}: ${action} of ${uid} asked for another workspace's rows is still narrowed`);
      }
    }
    // a row by its document number: its own workspace's is read; another's, and one that no workspace holds, are refused
    through(await run(f, WHO["acme's Editor"](), uid, 'findOne', { documentId: 'acme-1' }), `acme's Editor: acme's row of ${uid}`);
    refused(await run(f, WHO["acme's Editor"](), uid, 'findOne', { documentId: 'globex-1' }), `acme's Editor: globex's row of ${uid}`, /does not read it/);
    refused(await run(f, WHO["acme's Editor"](), uid, 'findOne', { documentId: 'nobody-1' }), `acme's Editor: a row no workspace holds of ${uid}`, /does not read it/);
    refused(await run(f, WHO["globex's Editor"](), uid, 'findOne', { documentId: 'acme-1' }), `globex's Editor: acme's row of ${uid}`, /does not read it/);
    // a row that is not there is no one's: the call goes on, and what answers is the route's "not found"
    through(await run(f, WHO["acme's Editor"](), uid, 'findOne', { documentId: 'gone' }), `acme's Editor: a row of ${uid} that is not there`);
  }
});

test('a person\'s own session reads nothing of a type that holds a secret, one person\'s own words, or rows that no workspace holds', async () => {
  const f = world();
  const withheld = UIDS.filter((uid) => PLATFORM_TYPES[uid].withheld);
  for (const named of ['api::tenant.tenant', 'api::mfa-enrollment.mfa-enrollment', 'api::sso-credential.sso-credential', 'api::stripe-webhook-event.stripe-webhook-event', 'api::agent-thread.agent-thread', 'api::agent-job.agent-job', 'api::agent-schedule.agent-schedule', 'api::ab-event.ab-event']) {
    assert.ok(withheld.includes(named), `${named} is withheld`);
  }
  for (const uid of withheld) for (const action of READS) for (const [who, make] of Object.entries(WHO)) {
    refused(await run(f, make(), uid, action, paramsFor(action)), `${who}: ${action} of ${uid}`, /does not read it/);
  }
});

test('a type of this engine that has no answer is refused to a person\'s own session altogether, and Strapi\'s own types are left to their own permissions', async () => {
  const f = world();
  for (const action of [...WRITES, ...READS]) refused(await run(f, WHO["acme's Editor"](), 'api::something-new.something-new', action, {}), `${action} of a type nobody answered for`);
  for (const uid of ['plugin::users-permissions.user', 'plugin::upload.file', 'admin::user']) {
    for (const action of [...WRITES, ...READS]) through(await run(f, WHO["acme's Editor"](), uid, action, { documentId: 'x' }), `${action} of ${uid}`);
  }
});

test('the shared account, a Super Admin, an API token, a visitor and the engine\'s own work are not held by it: every action goes on, unchanged', async () => {
  const f = world();
  for (const uid of UIDS) for (const [who, make] of Object.entries(NOT_PERSONS)) for (const action of [...WRITES, ...READS]) {
    const params = { documentId: 'globex-1', data: { x: 1 }, filters: { y: 2 } };
    const o = await run(f, make(), uid, action, params);
    through(o, `${who}: ${action} of ${uid}`);
    assert.deepEqual(o.context.params, params, `${who}: ${action} of ${uid} is passed on as it was asked`);
  }
});

test('a workspace\'s own service account reaches none of them, as it did', async () => {
  const f = world();
  for (const uid of UIDS) for (const action of [...WRITES, ...READS]) {
    refused(await run(f, person(SVC, EDITOR), uid, action, {}), `${action} of ${uid}`, /only the workspace's content/);
  }
});

test('the workspace is the one whose roster lists the account, whatever the request names', async () => {
  const f = world();
  const asked = { state: { tenantKey: 'globex', tenantId: GLOBEX, user: { id: ANN, email: EMAILS[ANN], roles: [EDITOR] } }, get: header({ 'x-tenant': 'globex', 'x-webx-acting-tenant': 'globex' }) };
  const o = await run(f, asked, 'api::audit-log.audit-log', 'findMany', {});
  through(o, 'acme\'s Editor naming globex');
  assert.deepEqual(o.context.params.filters, { tenantKey: 'acme' });
});
