// An Author reads every block type and icon of their workspace, which they place in the pages they build, and changes only the ones they
// made. For a person acting on webx-control's token the hook applies it (src/utils/acting-rules.ts, READ_WHOLE_WORKSPACE); for a person's
// own session the Author role's read of these types carries no is-creator condition and names every field an Author reads (src/setup.ts,
// ensureAuthorsReadWholeWorkspace, at every start). Every other type keeps an Author's reads to what they made, and another workspace's
// entries stay out of reach.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { actingAccess, READ_WHOLE_WORKSPACE } from '../src/utils/acting-rules';
import { AUTHOR_READ_FIELDS, ensureAuthorsReadWholeWorkspace } from '../src/setup';
import { fakeStrapi, type FakeEntry } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const BT = 'api::block-type.block-type';
const ICON = 'api::icon.icon';
const ARTICLE = 'api::article.article';
const ANN = 2, AVA = 3, GIL = 4, SCHED = 7;
const ACME = 3, GLOBEX = 40;
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const ACCOUNTS = { [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [SCHED]: ['strapi-super-admin'] };
const EMAILS: Record<number, string> = { [ANN]: 'ann@acme.test', [AVA]: 'ava@acme.test', [GIL]: 'gil@globex.test', [SCHED]: 'scheduler@webx.local' };
const model = { attributes: { key: { type: 'string' }, name: { type: 'string' }, tenant: { type: 'relation', relation: 'manyToOne', target: 'api::tenant.tenant' } } };
const MODELS = { [BT]: model, [ICON]: model, [ARTICLE]: model };

// for each of the three types: acme's entries made by its Editor (Ann) and by its Author (Ava), and globex's made by Gil
const ENTRIES = (): Record<string, FakeEntry[]> => Object.fromEntries([BT, ICON, ARTICLE].map((uid) => [uid, [
  { id: 1, documentId: 'ann-1', tenant: ACME, createdBy: ANN },
  { id: 2, documentId: 'ava-1', tenant: ACME, createdBy: AVA },
  { id: 3, documentId: 'gil-1', tenant: GLOBEX, createdBy: GIL },
]]));

/** acme lists Ann and Ava; globex lists Gil. */
function world() {
  const rows = [
    { id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[AVA]], customRoleAssignments: {} },
    { id: GLOBEX, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
  ];
  const others: Record<string, any[]> = { 'api::field-policy.field-policy': [], 'api::audit-log.audit-log': [], 'plugin::upload.file': [] };
  const f = fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, models: MODELS, others, entries: ENTRIES() });
  return { ...f, hook: f.hook() };
}
type World = ReturnType<typeof world>;

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
/** the shared account acting for `who` of `workspace`, with `role`, on webx-control's token */
const actingFor = (workspace: string, who: number, role: string) =>
  ({ state: { user: { id: SCHED, email: EMAILS[SCHED], roles: [SUPER] } }, get: header(actingHeaders(workspace, role, { sub: EMAILS[who] })) });

type Outcome = { error: any; reached: boolean; context: any };
async function run(f: World, request: any, uid: string, action: string, documentId?: string, data?: any): Promise<Outcome> {
  f.setRequest(request);
  const context: any = { uid, action, params: { ...(documentId ? { documentId } : {}), ...(data ? { data } : {}) } };
  let reached = false;
  const error = await f.hook(context, async () => { reached = true; return {}; }).then(() => null, (e: any) => e);
  return { error, reached, context };
}
const through = (o: Outcome, what: string) => {
  assert.equal(o.error, null, `${what} is let through: ${o.error?.message}`);
  assert.equal(o.reached, true, what);
};
const refused = (o: Outcome, message: RegExp, what: string) => {
  assert.equal(o.error?.name, 'ForbiddenError', `${what} is refused: ${o.error?.message ?? 'it went through'}`);
  assert.match(o.error.message, message, what);
  assert.equal(o.reached, false, `${what}: nothing went on to the document service`);
};
const MADE_BY_OTHERS = /only on entries you made/;
const READ_BY_OTHERS = /reading only entries you made/;
const CROSS = /cross-tenant/;
const WHOLE = [BT, ICON];

test('an author reads every block type and icon of the workspace; every other type, only what they made; changes stay their own', () => {
  assert.deepEqual([...READ_WHOLE_WORKSPACE], WHOLE);
  for (const uid of WHOLE) {
    assert.equal(actingAccess('author', false, 'read', uid), 'all', uid);
    for (const action of ['update', 'delete'] as const) assert.equal(actingAccess('author', false, action, uid), 'own', `${action} of ${uid}`);
    assert.equal(actingAccess('author', false, 'create', uid), 'all');
    assert.equal(actingAccess('author', false, 'publish', uid), 'none');
    for (const role of ['admin', 'editor', 'viewer']) assert.equal(actingAccess(role, false, 'read', uid), 'all', `${role} of ${uid}`);
    assert.equal(actingAccess('viewer', false, 'update', uid), 'none');
    assert.equal(actingAccess('Lead Editor', false, 'read', uid), 'none', 'a role the catalogue does not know reads nothing');
    assert.equal(actingAccess(null, false, 'read', uid), 'none');
  }
  assert.equal(actingAccess('author', false, 'read', ARTICLE), 'own');
  assert.equal(actingAccess('author', false, 'read'), 'own', 'with no type named, the base role');
});

test("an author's list of block types or icons is the workspace's whole, and a list of another type stays what they made", async () => {
  for (const uid of WHOLE) {
    const o = await run(world(), actingFor('acme', AVA, 'author'), uid, 'findMany');
    through(o, `the author's list of ${uid}`);
    assert.deepEqual(o.context.params.filters, { tenant: { key: 'acme' } }, `${uid}: the workspace, and no one who made them`);
  }
  const articles = await run(world(), actingFor('acme', AVA, 'author'), ARTICLE, 'findMany');
  through(articles, "the author's list of articles");
  assert.deepEqual(articles.context.params.filters, { $and: [{ tenant: { key: 'acme' } }, { createdBy: { id: AVA } }] });
});

test('an author opens a block type or icon someone else of the workspace made, and not an article someone else made, nor anything of another workspace', async () => {
  const f = world();
  const author = actingFor('acme', AVA, 'author');
  for (const uid of WHOLE) {
    through(await run(f, author, uid, 'findOne', 'ann-1'), `the Editor's ${uid}, opened by the author`);
    through(await run(f, author, uid, 'findOne', 'ava-1'), `the author's own ${uid}`);
    refused(await run(f, author, uid, 'findOne', 'gil-1'), CROSS, `globex's ${uid}, opened by acme's author`);
  }
  refused(await run(f, author, ARTICLE, 'findOne', 'ann-1'), READ_BY_OTHERS, "the Editor's article, opened by the author");
  through(await run(f, author, ARTICLE, 'findOne', 'ava-1'), "the author's own article");
});

test('an author changes and deletes only the block types and icons they made; an Editor of the workspace changes them all', async () => {
  for (const uid of WHOLE) {
    for (const action of ['update', 'delete']) {
      const f = world();
      const author = actingFor('acme', AVA, 'author');
      refused(await run(f, author, uid, action, 'ann-1', { name: 'x' }), MADE_BY_OTHERS, `${action} of the Editor's ${uid} by the author`);
      through(await run(f, author, uid, action, 'ava-1', { name: 'x' }), `${action} of the author's own ${uid}`);
      refused(await run(f, author, uid, action, 'gil-1', { name: 'x' }), CROSS, `${action} of globex's ${uid} by acme's author`);
      through(await run(f, actingFor('acme', ANN, 'editor'), uid, action, 'ava-1', { name: 'x' }), `${action} of the author's ${uid} by the Editor`);
    }
  }
  refused(await run(world(), actingFor('acme', AVA, 'author'), BT, 'publish', 'ava-1'), /does not permit/, 'an author publishes nothing');
});

// ---------- the Author role of a person's own session (src/setup.ts) ----------

test("the fields an Author reads of each of these types are every field the type has, but the shared library's marks on a block type", () => {
  assert.deepEqual(Object.keys(AUTHOR_READ_FIELDS).sort(), [...READ_WHOLE_WORKSPACE].sort());
  for (const uid of READ_WHOLE_WORKSPACE) {
    const name = uid.split('.').pop()!;
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'api', name, 'content-types', name, 'schema.json'), 'utf8'));
    const expected = Object.keys(schema.attributes).filter((f) => !(uid === BT && (f === 'sharedFrom' || f === 'sharedKey')));
    assert.deepEqual([...AUTHOR_READ_FIELDS[uid]].sort(), expected.sort(), uid);
  }
});

type Perm = { id: number; role: number; action: string; subject: string; properties: any; conditions: string[] };
const A = (x: string) => `plugin::content-manager.explorer.${x}`;
const EDITOR_ROLE = 2, AUTHOR_ROLE = 3;

/** the roles and their permissions behind the queries the start's step makes; every write is counted */
function roleDb(perms: Perm[], opts: { types?: string[]; roles?: string[] } = {}) {
  const roles = (opts.roles ?? ['strapi-editor', 'strapi-author']).map((code) => ({ id: code === 'strapi-editor' ? EDITOR_ROLE : AUTHOR_ROLE, code }));
  const writes: string[] = [];
  const strapi = {
    contentTypes: Object.fromEntries((opts.types ?? [BT, ICON, ARTICLE]).map((uid) => [uid, {}])),
    log: { info: () => {} },
    db: {
      query: (uid: string) => {
        if (uid === 'admin::role') return { findOne: async ({ where }: any) => roles.find((r) => r.code === where.code) ?? null };
        if (uid === 'admin::permission') {
          return {
            findMany: async ({ where }: any) => perms.filter((p) => p.role === where.role && (!where.subject || p.subject === where.subject)).map((p) => structuredClone(p)),
            create: async ({ data }: any) => { writes.push(`create ${data.action} ${data.subject}`); perms.push({ id: 1000 + perms.length, ...structuredClone(data) }); },
            update: async ({ where, data }: any) => { writes.push('update ' + where.id); Object.assign(perms.find((p) => p.id === where.id)!, structuredClone(data)); },
          };
        }
        throw new Error('unexpected query on ' + uid);
      },
    },
  };
  return { strapi, perms, writes };
}
/** what Strapi's first start gives its two roles on a type: the Editor every action, the Author the same but publish, held to what they made */
function seeded(subject: string, from: number, fields: string[] = [...(AUTHOR_READ_FIELDS[subject] ?? ['key', 'name'])]): Perm[] {
  const out: Perm[] = [];
  let id = from;
  for (const x of ['create', 'read', 'update', 'delete', 'publish']) out.push({ id: id++, role: EDITOR_ROLE, action: A(x), subject, properties: { fields: [...fields] }, conditions: [] });
  for (const x of ['create', 'read', 'update', 'delete']) out.push({ id: id++, role: AUTHOR_ROLE, action: A(x), subject, properties: { fields: [...fields] }, conditions: ['admin::is-creator'] });
  return out;
}
const find = (perms: Perm[], role: number, subject: string, x: string) => perms.find((p) => p.role === role && p.subject === subject && p.action === A(x));

test("the start takes the is-creator condition off the Author role's read of block types and icons, and leaves every other permission as it is", async () => {
  const perms = [...seeded(BT, 1), ...seeded(ICON, 50), ...seeded(ARTICLE, 100)];
  const before = structuredClone(perms);
  const db = roleDb(perms);
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 2);
  const reads = WHOLE.map((uid) => find(perms, AUTHOR_ROLE, uid, 'read')!);
  for (const read of reads) {
    assert.deepEqual(read.conditions, [], read.subject);
    assert.deepEqual(read.properties, { fields: [...AUTHOR_READ_FIELDS[read.subject]] }, `${read.subject}: the read's fields stay as they were held`);
  }
  for (const p of perms) if (!reads.includes(p)) assert.deepEqual(p, before.find((b) => b.id === p.id), `${p.action} on ${p.subject} for role ${p.role}`);
  assert.deepEqual(db.writes, reads.map((r) => 'update ' + r.id));
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 0, 'a second start writes nothing');
  assert.equal(db.writes.length, 2);
});

test("an Author role older than an icon's svg and viewBox is given them, beside the fields it holds; a read that names no fields keeps reading them all", async () => {
  const db = roleDb([...seeded(BT, 1), ...seeded(ICON, 50, ['key', 'name', 'image', 'tenant'])]);
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 2);
  const read = find(db.perms, AUTHOR_ROLE, ICON, 'read')!;
  assert.deepEqual(read.properties.fields, ['key', 'name', 'image', 'tenant', 'svg', 'viewBox']);
  assert.deepEqual(read.conditions, []);
  assert.deepEqual(find(db.perms, EDITOR_ROLE, ICON, 'read')!.properties.fields, ['key', 'name', 'image', 'tenant'], "the Editor role's read is left as it is");
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 0);

  const all = seeded(ICON, 50).map((p) => (p.role === AUTHOR_ROLE && p.action === A('read') ? { ...p, properties: {} } : p));
  const db2 = roleDb([...seeded(BT, 1), ...all]);
  await ensureAuthorsReadWholeWorkspace(db2.strapi);
  const read2 = find(db2.perms, AUTHOR_ROLE, ICON, 'read')!;
  assert.deepEqual(read2.properties, {}, 'no list of fields is made where none was');
  assert.deepEqual(read2.conditions, []);
});

test('where the Author role holds no read of a block type or an icon (its database is older than the type), the start makes one with the fields an Author reads', async () => {
  const db = roleDb(seeded(ARTICLE, 100));
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 2);
  for (const uid of WHOLE) {
    const read = find(db.perms, AUTHOR_ROLE, uid, 'read')!;
    assert.ok(read, `a read of ${uid} was made`);
    assert.deepEqual(read.conditions, []);
    assert.deepEqual(read.properties, { fields: [...AUTHOR_READ_FIELDS[uid]] });
    assert.deepEqual(db.perms.filter((p) => p.subject === uid).map((p) => p.action), [A('read')], `${uid}: nothing to change or delete it is made`);
  }
  assert.ok(!AUTHOR_READ_FIELDS[BT].includes('sharedFrom') && !AUTHOR_READ_FIELDS[BT].includes('sharedKey'), "not the shared library's marks");
  assert.equal(await ensureAuthorsReadWholeWorkspace(db.strapi), 0);
  assert.deepEqual(db.writes, WHOLE.map((uid) => `create ${A('read')} ${uid}`));
});

test('a type the build does not have is passed over, and nothing is written where the database has no Author role', async () => {
  const noIcons = roleDb(seeded(BT, 1), { types: [BT, ARTICLE] });
  assert.equal(await ensureAuthorsReadWholeWorkspace(noIcons.strapi), 1);
  assert.deepEqual(noIcons.writes, ['update ' + find(noIcons.perms, AUTHOR_ROLE, BT, 'read')!.id]);
  assert.ok(!noIcons.perms.some((p) => p.subject === ICON), 'no read of a type the build does not have');
  const noAuthor = roleDb(seeded(BT, 1), { roles: ['strapi-editor'] });
  assert.equal(await ensureAuthorsReadWholeWorkspace(noAuthor.strapi), 0);
  assert.deepEqual(noAuthor.writes, []);
});
