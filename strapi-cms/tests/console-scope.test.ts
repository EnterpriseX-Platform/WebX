// The console's routes (src/api/console): which workspace an admin account acts on, and who may change a workspace's branding.
//
// A person who is no Super Admin acts in the one workspace the engine places them in: the newest roster that lists them (the map the hook
// in src/index.ts scopes their content by, and Studio's). The console took the OLDEST roster that listed them, so for a person two
// workspaces list the Branding screen wrote a different workspace from the one Studio showed (independent read of 18 Dec 2026, N1); and
// it let any admin account change the branding, an Author included (Studio holds a person signed in through webx-control to an
// administrator or an Editor).
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import consoleController from '../src/api/console/controllers/console';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { actingHeaders, actingToken, engineChecksActingTokens } from './support/acting-token';

const SUPER = 1, EDITOR = 2, AUTHOR = 3, SVC_ACME = 4, SVC_GLOBEX = 5;
const ACCOUNTS = {
  [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [AUTHOR]: ['strapi-author'],
  // a workspace's own service account is made an Editor and is on no roster (C4 step 10)
  [SVC_ACME]: ['strapi-editor'], [SVC_GLOBEX]: ['strapi-editor'],
};
const SVC = { acme: 'svc-acme@svc.webx.internal', globex: 'svc-globex@svc.webx.internal' };
let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

/** acme (number 3, the older) and globex (number 40, the newer) both list p@x.test: the engine places them in globex */
function twoRosters() {
  return [
    { id: 3, key: 'acme', name: 'ACME', active: true, engine: 'strapi', adminEmails: ['p@x.test', 'ann@acme.test'], brand: { primaryColor: '#111111' }, contact: { phone: '1' }, customRoleAssignments: {} },
    { id: 40, key: 'globex', name: 'GLOBEX', active: true, engine: 'strapi', adminEmails: ['p@x.test', 'gil@globex.test'], brand: { primaryColor: '#222222' }, contact: { phone: '2' }, customRoleAssignments: {} },
  ];
}
const others = { 'api::application.application': [], 'api::complaint.complaint': [], 'api::registration.registration': [], 'api::contact-message.contact-message': [] };
const world = () => fakeStrapi(twoRosters(), { accounts: ACCOUNTS, others });

beforeEach(() => invalidateAdminTenants());

test('a person two workspaces list changes the branding of the newest, the one the engine places them in, not the oldest', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(EDITOR, 'p@x.test', { body: { brand: { primaryColor: '#abcdef' } } });
    await consoleController.updateBranding(ctx);
    assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
    assert.equal(ctx.body.tenant, 'globex');
    assert.deepEqual(f.writes.map((w) => w.id), [40], 'globex was written, acme was not');
    assert.deepEqual(f.rows[0].brand, { primaryColor: '#111111' });
  });
});

test('the other routes of the console take the same workspace: its users, the write of them, the export and the context', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    // the users: whose roster is shown, and the one that is written
    const users = adminCtx(EDITOR, 'p@x.test');
    await consoleController.users(users);
    assert.equal(users.body.tenant.key, 'globex');
    assert.deepEqual(users.body.tenant.adminEmails, ['p@x.test', 'gil@globex.test']);
    const write = adminCtx(EDITOR, 'p@x.test', { body: { adminEmails: ['p@x.test', 'gil@globex.test', 'new@globex.test'] } });
    await consoleController.updateUsers(write);
    assert.equal(write.body.tenant, 'globex');
    assert.deepEqual(f.writes.map((w) => w.id), [40]);
    assert.deepEqual(f.rows[0].adminEmails, ['p@x.test', 'ann@acme.test'], "acme's roster is as it was");
    // the export: the file is globex's
    const sheet = adminCtx(EDITOR, 'p@x.test', { query: { type: 'application' } });
    await consoleController.exportData(sheet);
    assert.match(sheet.sent['Content-Disposition'], /application-globex\.xlsx/);
    // the context: the one workspace, not both
    const context = adminCtx(EDITOR, 'p@x.test');
    await consoleController.context(context);
    assert.deepEqual(context.body.tenants.map((t: any) => t.key), ['globex']);
  });
});

test('a workspace named in the request is no choice for anyone but a Super Admin: an editor of acme who names globex acts in acme', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(EDITOR, 'ann@acme.test', { query: { tenant: 'globex' }, body: { contact: { phone: '9' } } });
    await consoleController.updateBranding(ctx);
    assert.equal(ctx.body.tenant, 'acme');
    assert.deepEqual(f.writes.map((w) => w.id), [3]);
    const users = adminCtx(EDITOR, 'ann@acme.test', { query: { tenant: 'globex' } });
    await consoleController.users(users);
    assert.equal(users.body.tenant.key, 'acme');
  });
});

test('a Super Admin names the workspace, as before: one that is named, and a refusal for none', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const named = adminCtx(SUPER, 'ops@x.test', { query: { tenant: 'acme' }, body: { contact: { phone: '5' } } });
    await consoleController.updateBranding(named);
    assert.equal(named.body.tenant, 'acme');
    assert.deepEqual(f.writes.map((w) => w.id), [3]);
    const none = adminCtx(SUPER, 'ops@x.test', { body: { contact: { phone: '6' } } });
    await consoleController.updateBranding(none);
    assert.equal(none.status, 403, 'no workspace named: nothing to write');
    assert.equal(f.writes.length, 1);
    const all = adminCtx(SUPER, 'ops@x.test');
    await consoleController.context(all);
    assert.deepEqual(all.body.tenants.map((t: any) => t.key), ['acme', 'globex'], 'and the context lists every workspace');
  });
});

test('an Author does not change the branding; an Editor does', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const author = adminCtx(AUTHOR, 'ann@acme.test', { body: { brand: { primaryColor: '#000000' } } });
    await consoleController.updateBranding(author);
    assert.equal(author.status, 403);
    assert.deepEqual(f.writes, [], 'nothing was written');
    const editor = adminCtx(EDITOR, 'ann@acme.test', { body: { brand: { primaryColor: '#000000' } } });
    await consoleController.updateBranding(editor);
    assert.equal(editor.status, 200);
    assert.deepEqual(f.writes.map((w) => w.id), [3]);
  });
});

test('an account no workspace lists acts in none, and one taken off the roster in the last half minute is no longer served', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const stranger = adminCtx(EDITOR, 'stranger@x.test', { body: { contact: { phone: '7' } } });
    await consoleController.updateBranding(stranger);
    assert.equal(stranger.status, 403);
    // the engine's map was read (and is kept 30 seconds) while the person was listed; then the roster changed
    const first = adminCtx(EDITOR, 'ann@acme.test', { body: { contact: { phone: '8' } } });
    await consoleController.updateBranding(first);
    assert.equal(first.status, 200);
    f.rows[0].adminEmails = ['p@x.test'];
    const later = adminCtx(EDITOR, 'ann@acme.test', { body: { contact: { phone: '9' } } });
    await consoleController.updateBranding(later);
    assert.equal(later.status, 403, 'the map still names acme: the roster as it is now does not');
    assert.deepEqual(f.writes.map((w) => w.id), [3], 'only the first was written');
    for (const route of ['users', 'exportData'] as const) {
      const ctx = adminCtx(EDITOR, 'ann@acme.test', { query: { type: 'application' } });
      await consoleController[route](ctx);
      assert.equal(ctx.status, 403, route);
    }
  });
});

// ---- a workspace's own service account (C4 step 10, independent read of 18 Dec 2026, E4): it is on no roster, so the routes placed it in
// none, and a person signed in through webx-control in a workspace with a credential of its own had no Branding and no footer screen.
// It acts in the workspace webx-control's signed token names, when that is its own, for the person and the role the token names.

const throughAccount = (account: number, email: string, header: Record<string, string>, extra: Record<string, any> = {}) =>
  adminCtx(account, email, { header, ...extra });

test("a workspace's own service account gets the context of the workspace webx-control's token names, for the person it names", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = throughAccount(SVC_ACME, SVC.acme, actingHeaders('acme', 'editor', { sub: 'ann@acme.test' }), { query: { tenant: 'globex' } });
    await consoleController.context(ctx);
    assert.equal(ctx.status, 200);
    assert.deepEqual(ctx.body.tenants.map((t: any) => t.key), ['acme'], 'the one workspace, whatever the request names');
    assert.deepEqual(ctx.body.admin, { email: 'ann@acme.test', firstname: '', isSuper: false }, 'the person, not the account');
  });
});

test("and changes its branding when the token's role is an administrator's or an Editor's, not an Author's or a Viewer's", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    for (const role of ['admin', 'editor'] as const) {
      const ctx = throughAccount(SVC_ACME, SVC.acme, actingHeaders('acme', role), { query: { tenant: 'globex' }, body: { contact: { phone: role } } });
      await consoleController.updateBranding(ctx);
      assert.equal(ctx.status, 200, role + ' ' + JSON.stringify(ctx.body));
      assert.equal(ctx.body.tenant, 'acme', role);
    }
    assert.deepEqual(f.writes.map((w) => w.id), [3, 3], "acme's, twice, and globex's never");
    for (const role of ['author', 'viewer', null] as const) {
      const ctx = throughAccount(SVC_ACME, SVC.acme, actingHeaders('acme', role), { body: { contact: { phone: 'x' } } });
      await consoleController.updateBranding(ctx);
      assert.equal(ctx.status, 403, String(role));
    }
    assert.equal(f.writes.length, 2, 'and none of those wrote');
  });
});

test("and is placed by nothing else: another workspace's token, no token, and a token that is not good give it none", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    for (const [what, header] of [
      ["globex's token on acme's account", actingHeaders('globex', 'editor')],
      ['no token', {}],
      ['a token from a key webx-control did not publish', { ...actingHeaders('acme', 'editor'), 'x-webx-acting': actingToken('acme', 'editor', {}, 'other') }],
      ['the old headers alone', { 'x-webx-acting-email': 'ann@acme.test', 'x-webx-acting-tenant': 'acme' }],
    ] as const) {
      for (const route of ['users', 'exportData', 'context'] as const) {
        const ctx = throughAccount(SVC_ACME, SVC.acme, header as any, { query: { tenant: 'acme', type: 'application' } });
        await consoleController[route](ctx);
        if (route === 'context') assert.deepEqual(ctx.body.tenants, [], `${what}: the context lists nothing`);
        else assert.equal(ctx.status, 403, `${what}: ${route}`);
      }
      const write = throughAccount(SVC_ACME, SVC.acme, header as any, { query: { tenant: 'acme' }, body: { adminEmails: ['x@acme.test'], contact: { phone: 'z' } } });
      await consoleController.updateBranding(write);
      assert.equal(write.status, 403, `${what}: branding`);
      const roster = throughAccount(SVC_ACME, SVC.acme, header as any, { query: { tenant: 'acme' }, body: { adminEmails: ['x@acme.test'] } });
      await consoleController.updateUsers(roster);
      assert.equal(roster.status, 403, `${what}: roster`);
    }
    assert.deepEqual(f.writes, [], 'nothing was written');
  });
});

test("its export is the workspace's for a role that reads all of its content, and an Author's is not", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const ctx = throughAccount(SVC_ACME, SVC.acme, actingHeaders('acme', role), { query: { type: 'application', tenant: 'globex' } });
      await consoleController.exportData(ctx);
      assert.match(ctx.sent['Content-Disposition'], /application-acme\.xlsx/, role);
    }
    const author = throughAccount(SVC_ACME, SVC.acme, actingHeaders('acme', 'author'), { query: { type: 'application' } });
    await consoleController.exportData(author);
    assert.equal(author.status, 403);
    assert.equal(author.sent['Content-Disposition'], undefined, 'no file');
  });
});

test("a person the roster places is placed as before, with or without a token beside it", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(EDITOR, 'ann@acme.test', { header: actingHeaders('globex', 'author'), body: { contact: { phone: 'r' } } });
    await consoleController.updateBranding(ctx);
    assert.equal(ctx.status, 200, 'a token is not read for an account the roster places');
    assert.equal(ctx.body.tenant, 'acme');
  });
});
