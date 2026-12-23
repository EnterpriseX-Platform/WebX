// The policy for the routes a Super Admin alone may call (policies/super-admin-only.ts, utils/super-admin.ts, utils/super-admin-routes.ts).
//
// A Super Admin is the account that holds the role; for a call that a service account makes for a person it is webx-control's signed token
// that says whether the person is one, and never the account that carries the call.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import superAdminOnly from '../src/policies/super-admin-only';
import { holdToSuperAdmin } from '../src/utils/super-admin-routes';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, type Options } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

const SUPER = 1, EDITOR = 2, AUTHOR = 3, OWN = 4, SHARED = 5, BARE = 6;
const EMAILS: Record<number, string> = {
  [SUPER]: 'ops@webx.test', [EDITOR]: 'ann@acme.test', [AUTHOR]: 'ava@acme.test', [OWN]: 'svc-acme@svc.webx.internal', [SHARED]: 'scheduler@webx.local', [BARE]: 'nobody@acme.test',
};
const ACCOUNTS: Options['accounts'] = {
  [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [AUTHOR]: ['strapi-author'], [OWN]: ['strapi-super-admin'], [SHARED]: ['strapi-super-admin'], [BARE]: [],
};
const world = () => fakeStrapi([
  { id: 3, key: 'acme', name: 'ACME', active: true, adminEmails: [EMAILS[EDITOR], EMAILS[AUTHOR]], customRoleAssignments: {} },
  { id: 4, key: 'globex', name: 'GLOBEX', active: true, adminEmails: [], customRoleAssignments: {} },
], { accounts: ACCOUNTS, emails: EMAILS });

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const ask = async (accountId: number | null, header: Record<string, string> = {}) => {
  const f = world();
  const ctx: any = { state: accountId === null ? {} : { user: { id: accountId, email: EMAILS[accountId] } }, request: { query: {}, header } };
  return superAdminOnly(ctx, undefined, { strapi: f.strapi });
};
const token = (tenant: string, over: Record<string, unknown> = {}) => actingHeaders(tenant, 'editor', over);

test('the policy lets a Super Admin through, and refuses an Editor, an Author, an account with no role, and a request with no account', async () => {
  assert.equal(await ask(SUPER), true);
  assert.equal(await ask(EDITOR), false, 'an Editor');
  assert.equal(await ask(AUTHOR), false, 'an Author');
  assert.equal(await ask(BARE), false, 'an account with no role');
  assert.equal(await ask(99), false, 'an account the engine has no roles for');
  assert.equal(await ask(null), false, 'no account');
});

test("a call that a service account makes for a person is a Super Admin's when webx-control's token says so, and never because of the account that carries it", async () => {
  // the shared account (a Super Admin by role) carries the call
  assert.equal(await ask(SHARED), true, 'its own session, for no one: the account is a Super Admin');
  assert.equal(await ask(SHARED, token('acme', { sub: EMAILS[EDITOR] })), false, "for an Editor: the token says the person is no Super Admin");
  assert.equal(await ask(SHARED, token('acme', { sub: 'ops@webx.test', sa: true })), true, 'for a person the token says is a Super Admin');
  assert.equal(await ask(SHARED, token('nowhere', { sa: true })), false, 'a token for a workspace this engine does not have');
  assert.equal(await ask(SHARED, { ...token('acme', { sa: true }), 'x-webx-acting': token('acme', { sa: true })['x-webx-acting'].slice(0, -4) + 'AAAA' }), false, 'a token that is not good');
  const { 'x-webx-acting': _signed, ...unsigned } = token('acme', { sa: true });
  assert.equal(await ask(SHARED, unsigned), false, 'the unsigned headers alone name no one this engine believes');
  // a workspace's own service account acts only for someone, on a token for its own workspace
  assert.equal(await ask(OWN), false, 'with no token');
  assert.equal(await ask(OWN, token('acme', { sub: EMAILS[EDITOR] })), false, "for an Editor of its workspace, whatever role the account was given");
  assert.equal(await ask(OWN, token('acme', { sa: true })), true, 'for a Super Admin, when the token says so');
  assert.equal(await ask(OWN, token('globex', { sa: true })), false, "a token for another workspace than the account's own");
  // an account that is no service account is believed on its own role, and the acting headers it sends are nothing
  assert.equal(await ask(EDITOR, token('acme', { sa: true })), false, 'an Editor who sends a token that says Super Admin');
  assert.equal(await ask(SUPER, token('acme', { sub: EMAILS[EDITOR] })), true, 'a Super Admin of the engine is one, whatever headers they send');
});

test('a route that is named is held whatever policies it has, one that is not is left as it is, and a plugin with no list is returned as it is', () => {
  const plugin = {
    routes: { admin: { type: 'admin', routes: [{ method: 'PUT', path: '/a', config: { policies: ['x', { name: 'y', config: { k: 1 } }] } }, { method: 'GET', path: '/a' }, { method: 'POST', path: '/b', config: {} }] } },
  };
  const changed = holdToSuperAdmin(plugin, ['PUT /a', 'POST /b']);
  assert.equal(changed, plugin, 'the plugin itself is returned');
  assert.deepEqual(plugin.routes.admin.routes[0].config.policies, ['x', { name: 'y', config: { k: 1 } }, 'global::super-admin-only']);
  assert.equal(plugin.routes.admin.routes[1].config, undefined, 'a route that is not named is not touched');
  assert.deepEqual(plugin.routes.admin.routes[2].config.policies, ['global::super-admin-only'], 'a route with no policies gets the one');
  assert.deepEqual(holdToSuperAdmin({}, ['PUT /a']), {});
  assert.deepEqual(holdToSuperAdmin({ routes: { admin: {} } }, ['PUT /a']), { routes: { admin: {} } });
});
