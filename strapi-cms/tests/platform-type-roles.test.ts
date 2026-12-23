// The default roles of a person's own session (Editor and Author) hold no content-manager action on the platform's own record types
// (src/utils/platform-types.ts): the start takes any grant of them off, every time, and the admin panel does not offer the types. The roles
// an operator made, the Super Admin role and every other kind of permission are left as they are. The hook (src/index.ts) is the control
// whatever a role holds; this keeps the panel from offering what the hook refuses, and keeps the role's own list short.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensurePageBuilderEditorPermissions, removePlatformTypeAccessFromPersonRoles } from '../src/setup';
import { PLATFORM_TYPES } from '../src/utils/platform-types';

type Perm = { id: number; role: number; action: string; subject: string | null };
const ACTIONS = ['create', 'read', 'update', 'delete', 'publish'].map((a) => `plugin::content-manager.explorer.${a}`);
const ROLES = [
  { id: 1, code: 'strapi-super-admin' }, { id: 2, code: 'strapi-editor' }, { id: 3, code: 'strapi-author' }, { id: 4, code: 'webx-custom' },
];

/** a database of roles and their permissions behind the two queries the start's step makes */
function database(perms: Perm[]) {
  const logged: string[] = [];
  const strapi = {
    contentTypes: { 'api::page.page': {}, 'api::landing.landing': {}, 'api::icon.icon': {}, 'api::page-template.page-template': {} } as Record<string, unknown>,
    log: { info: (m: string) => logged.push(m) },
    plugin: () => ({ service: () => ({ find: async () => [] }) }),
    db: {
      query: (uid: string) => {
        if (uid === 'admin::role') {
          return {
            findMany: async ({ where }: any) => ROLES.filter((r) => where.code.$in.includes(r.code)),
            findOne: async ({ where }: any) => ROLES.find((r) => r.code === where.code) ?? null,
          };
        }
        if (uid === 'admin::permission') {
          return {
            findMany: async ({ where }: any) => perms.filter((p) => p.role === where.role).map((p) => ({ ...p })),
            delete: async ({ where }: any) => { const i = perms.findIndex((p) => p.id === where.id); if (i >= 0) perms.splice(i, 1); },
            create: async ({ data }: any) => { perms.push({ id: perms.length + 1000, role: data.role, action: data.action, subject: data.subject }); },
          };
        }
        throw new Error('unexpected query on ' + uid);
      },
    },
  };
  return { strapi, perms, logged };
}

/** what a default role holds after the first start: every action on every type, the platform's own among them */
function seeded(): Perm[] {
  let id = 1;
  const out: Perm[] = [];
  for (const role of [2, 3]) {
    for (const subject of [...Object.keys(PLATFORM_TYPES), 'api::article.article', 'api::page.page']) for (const action of ACTIONS) out.push({ id: id++, role, action, subject });
    out.push({ id: id++, role, action: 'plugin::upload.read', subject: null }, { id: id++, role, action: 'plugin::upload.assets.create', subject: null });
  }
  for (const subject of [...Object.keys(PLATFORM_TYPES), 'api::article.article']) for (const action of ACTIONS) out.push({ id: id++, role: 1, action, subject });
  for (const subject of ['api::field-policy.field-policy', 'api::article.article']) for (const action of ACTIONS) out.push({ id: id++, role: 4, action, subject });
  return out;
}
const held = (perms: Perm[], role: number) => perms.filter((p) => p.role === role);
const onPlatform = (p: Perm) => p.subject !== null && p.subject in PLATFORM_TYPES;

test('the Editor and Author roles lose every content-manager action on every one of the platform\'s record types, and keep the rest', async () => {
  const { strapi, perms } = database(seeded());
  const before = { editor: held(perms, 2).length, author: held(perms, 3).length };
  const removed = await removePlatformTypeAccessFromPersonRoles(strapi);
  const types = Object.keys(PLATFORM_TYPES).length;
  assert.equal(removed, 2 * types * ACTIONS.length);
  for (const role of [2, 3]) {
    assert.deepEqual(held(perms, role).filter(onPlatform), [], `role ${role} holds none of them`);
    // the other types' actions and the upload permissions stay
    for (const subject of ['api::article.article', 'api::page.page']) assert.equal(held(perms, role).filter((p) => p.subject === subject).length, ACTIONS.length, `role ${role} keeps ${subject}`);
    assert.equal(held(perms, role).filter((p) => p.subject === null).length, 2, `role ${role} keeps the upload permissions`);
  }
  assert.equal(held(perms, 2).length, before.editor - types * ACTIONS.length);
  assert.equal(held(perms, 3).length, before.author - types * ACTIONS.length);
});

test('the Super Admin role and a role an operator made are left as they are', async () => {
  const { strapi, perms } = database(seeded());
  const superBefore = JSON.stringify(held(perms, 1)), customBefore = JSON.stringify(held(perms, 4));
  await removePlatformTypeAccessFromPersonRoles(strapi);
  assert.equal(JSON.stringify(held(perms, 1)), superBefore);
  assert.equal(JSON.stringify(held(perms, 4)), customBefore, 'a custom role keeps what the operator gave it (the hook holds it to its own workspace\'s rows)');
});

test('it is done at every start and changes nothing the second time', async () => {
  const { strapi, perms, logged } = database(seeded());
  assert.ok((await removePlatformTypeAccessFromPersonRoles(strapi)) > 0);
  const after = JSON.stringify(perms);
  assert.equal(await removePlatformTypeAccessFromPersonRoles(strapi), 0);
  assert.equal(JSON.stringify(perms), after);
  assert.equal(logged.length, 2, 'one line for each role it took permissions off, none the second time');
});

test('a database whose roles are older than a type holds none of that type\'s actions, and there is nothing to take off', async () => {
  const older = seeded().filter((p) => p.subject !== 'api::agent-job.agent-job' && p.subject !== 'api::sso-credential.sso-credential');
  const { strapi, perms } = database(older);
  const removed = await removePlatformTypeAccessFromPersonRoles(strapi);
  assert.equal(removed, 2 * (Object.keys(PLATFORM_TYPES).length - 2) * ACTIONS.length);
  assert.deepEqual(held(perms, 2).filter(onPlatform), []);
  // and a database with no such roles at all (a fresh one, before Strapi has made them) is no error
  const empty = database([]);
  assert.equal(await removePlatformTypeAccessFromPersonRoles(empty.strapi), 0);
});

test('only the content-manager actions go: another kind of permission on a platform type stays', async () => {
  const perms = seeded();
  perms.push({ id: 9001, role: 2, action: 'plugin::content-manager.explorer.read', subject: 'api::article.article' }, { id: 9002, role: 2, action: 'plugin::some-plugin.use', subject: 'api::audit-log.audit-log' });
  const { strapi } = database(perms);
  await removePlatformTypeAccessFromPersonRoles(strapi);
  assert.ok(perms.some((p) => p.id === 9002), 'a permission of another kind on one of the types is not this step\'s');
});

test('the Builder\'s page-template grant is no longer made to the Editor role: the type is one of the platform\'s own', async () => {
  const { strapi, perms } = database([]);
  await ensurePageBuilderEditorPermissions(strapi);
  assert.deepEqual(perms.filter((p) => p.subject === 'api::page-template.page-template'), []);
  assert.ok(perms.some((p) => p.subject === 'api::page.page'), 'the page builder\'s own types are still granted');
  assert.ok(perms.some((p) => p.subject === 'api::icon.icon'));
});

test('the start calls it, once, after every step that grants these roles something', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const source = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8');
  const start = source.slice(source.indexOf('async bootstrap('));
  assert.ok(start.length > 0 && source.includes('async bootstrap('), 'the start is found in src/index.ts');
  const calls = [...start.matchAll(/await\s+([A-Za-z0-9_]+)\(strapi\)/g)].map((m) => m[1]);
  const takeOff = calls.filter((c) => c === 'removePlatformTypeAccessFromPersonRoles');
  assert.equal(takeOff.length, 1, 'the step is called once at every start');
  const at = calls.indexOf('removePlatformTypeAccessFromPersonRoles');
  const grants = calls.filter((c) => /^(grant|ensure)[A-Za-z]*(Editor|Author|Permissions)[A-Za-z]*$/.test(c) && c !== 'ensurePublicPermissions');
  assert.ok(grants.length >= 3, 'the steps that grant the roles something are found: ' + JSON.stringify(calls));
  for (const g of grants) assert.ok(calls.indexOf(g) < at, `${g} runs before the step that takes the platform types off, not after it`);
});
