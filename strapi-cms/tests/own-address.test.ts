// The route of Strapi's admin panel that changes an account's own details, and the e-mail address that places the account in a workspace
// (policies/own-address.ts, utils/admin-routes.ts).
//
// A person is in a workspace because the workspace's roster lists the address of their account, and a workspace's own service account is
// known by its address: the address is not the account's to change through a route that no permission keeps to anyone.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ownAddress from '../src/policies/own-address';
import engine from '../src/index';
import { ADMIN_OWN_ADDRESS_ROUTES, holdAdminRoutes } from '../src/utils/admin-routes';
import { adminTenantFor, invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, type Options } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

const SUPER = 1, EDITOR = 2, AUTHOR = 3, OWN = 4, SHARED = 5, PENDING = 6;
const EMAILS: Record<number, string> = {
  [SUPER]: 'ops@webx.test', [EDITOR]: 'ann@acme.test', [AUTHOR]: 'ava@acme.test', [OWN]: 'svc-acme@svc.webx.internal', [SHARED]: 'scheduler@webx.local', [PENDING]: 'pat@acme.test',
};
const ACCOUNTS: Options['accounts'] = {
  [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [AUTHOR]: ['strapi-author'], [OWN]: ['strapi-super-admin'], [SHARED]: ['strapi-super-admin'], [PENDING]: ['strapi-editor'],
};
// globex's roster lists an address that no account has yet, and a person who is on no roster at all signs in with no workspace
const GLOBEX_PENDING = 'new.person@globex.test';
const world = () => fakeStrapi([
  { id: 3, key: 'acme', name: 'ACME', active: true, adminEmails: [EMAILS[EDITOR], EMAILS[AUTHOR], EMAILS[PENDING]], customRoleAssignments: {} },
  { id: 4, key: 'globex', name: 'GLOBEX', active: true, adminEmails: [GLOBEX_PENDING], customRoleAssignments: {} },
], { accounts: ACCOUNTS, emails: EMAILS });

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const ask = async (accountId: number | null, body: unknown, header: Record<string, string> = {}) => {
  const f = world();
  const ctx: any = { state: accountId === null ? {} : { user: { id: accountId, email: EMAILS[accountId] } }, request: { query: {}, header, body } };
  return ownAddress(ctx, undefined, { strapi: f.strapi });
};

test('the profile route goes on when the call names no address, or the account\'s own in any case, and is refused when it names another', async () => {
  for (const who of [EDITOR, AUTHOR, PENDING]) {
    assert.equal(await ask(who, { firstname: 'A', lastname: 'B' }), true, 'no address named');
    assert.equal(await ask(who, {}), true, 'an empty body');
    assert.equal(await ask(who, { email: EMAILS[who] }), true, 'the account\'s own address, as the panel\'s profile form sends it');
    assert.equal(await ask(who, { email: '  ' + EMAILS[who].toUpperCase() + ' ', firstname: 'A' }), true, 'the same address in another case, with spaces around it');
    assert.equal(await ask(who, { email: GLOBEX_PENDING }), false, "an address another workspace's roster lists");
    assert.equal(await ask(who, { email: 'svc-globex@svc.webx.internal' }), false, "another workspace's own service account's address");
    assert.equal(await ask(who, { email: 'scheduler@webx.local' }), false, "the shared service account's address");
    assert.equal(await ask(who, { email: 'someone.else@nowhere.test' }), false, 'an address no roster lists');
    assert.equal(await ask(who, { email: EMAILS[who] + '.x' }), false, 'a different address that begins with the account\'s own');
  }
  for (const odd of [null, '', 7, true, ['ann@acme.test'], { email: 'ann@acme.test' }]) assert.equal(await ask(EDITOR, { email: odd }), false, `an address that is ${JSON.stringify(odd)}`);
  for (const body of [undefined, null, 'text', 7, []]) assert.equal(await ask(EDITOR, body), true, `a body that is ${JSON.stringify(body)}: it names no address`);
  assert.equal(await ask(null, { firstname: 'A' }), false, 'no account');
});

test("a Super Admin may change their own address, and a call that Studio makes for a person on a service account is believed on webx-control's token, never on the account that carries it", async () => {
  assert.equal(await ask(SUPER, { email: 'ops.new@webx.test' }), true, 'a Super Admin');
  assert.equal(await ask(SHARED, { email: 'scheduler.new@webx.local' }), true, 'the shared account, for no one: its own role');
  const forEditor = actingHeaders('acme', 'editor', { sub: EMAILS[EDITOR] });
  assert.equal(await ask(SHARED, { email: GLOBEX_PENDING }, forEditor), false, "for an Editor: the token says the person is no Super Admin");
  assert.equal(await ask(SHARED, { firstname: 'A' }, forEditor), true, 'for an Editor, naming no address');
  assert.equal(await ask(SHARED, { email: GLOBEX_PENDING }, actingHeaders('acme', 'editor', { sub: EMAILS[SUPER], sa: true })), true, 'for a person the token says is a Super Admin');
  assert.equal(await ask(OWN, { email: GLOBEX_PENDING }), false, "a workspace's own service account with no token: its role is nothing to go on");
  assert.equal(await ask(OWN, { email: GLOBEX_PENDING }, actingHeaders('acme', 'editor', { sub: EMAILS[EDITOR] })), false, 'for an Editor of its workspace');
  assert.equal(await ask(EDITOR, { email: GLOBEX_PENDING }, actingHeaders('acme', 'editor', { sa: true })), false, 'an Editor who sends a token that says Super Admin');
});

test("the roster of a workspace places the account that has an address it lists, and the route refuses an address that a roster lists", async () => {
  const f = world();
  assert.equal((await adminTenantFor(f.strapi, GLOBEX_PENDING))?.key, 'globex', 'the roster of globex lists the address, and the engine places the account that has it there');
  assert.equal((await adminTenantFor(f.strapi, EMAILS[EDITOR]))?.key, 'acme');
  assert.equal(await ask(EDITOR, { email: GLOBEX_PENDING }), false);
});

test("the route list of Strapi's admin package has the policy on the profile route after its own, once, and on no other route", () => {
  const stock = () => {
    const was = (global as any).strapi;
    (global as any).strapi = { ee: { features: { isEnabled: () => false, list: () => [] }, isEE: false }, features: { isEnabled: () => false }, config: { get: (_k: string, f: unknown) => f, has: () => false } };
    try {
      const loaded = require('@strapi/admin/strapi-server');
      const make = loaded.default || loaded;
      const admin = typeof make === 'function' ? make() : make;
      return { ...admin, routes: { admin: { ...admin.routes.admin, routes: admin.routes.admin.routes.map((r: any) => ({ ...r, config: r.config ? { ...r.config } : r.config })) } } };
    } finally { (global as any).strapi = was; }
  };
  const before = stock();
  const keyOf = (r: any) => `${r.method} ${r.path}`;
  const policiesOf = (r: any): any[] => r.config?.policies || [];
  const nameOf = (p: any) => (typeof p === 'string' ? p : p?.name);
  assert.deepEqual(ADMIN_OWN_ADDRESS_ROUTES, ['PUT /users/me']);
  assert.deepEqual(before.routes.admin.routes.filter((r: any) => ADMIN_OWN_ADDRESS_ROUTES.includes(keyOf(r))).map((r: any) => policiesOf(r)), [['admin::isAuthenticatedAdmin']], 'the package has the route, with only its check that the request is an admin\'s');
  const was = before.routes.admin.routes.map((r: any) => policiesOf(r));
  const after = holdAdminRoutes(before);
  assert.equal(after, before, 'the package itself is returned');
  after.routes.admin.routes.forEach((r: any, i: number) => {
    if (ADMIN_OWN_ADDRESS_ROUTES.includes(keyOf(r))) assert.deepEqual(policiesOf(r).map(nameOf), [...was[i].map(nameOf), 'global::own-address'], keyOf(r));
    else assert.deepEqual(policiesOf(r), was[i], `${keyOf(r)}: as the package has it`);
  });
  holdAdminRoutes(after);
  assert.equal(after.routes.admin.routes.filter((r: any) => policiesOf(r).some((p: any) => nameOf(p) === 'global::own-address')).length, 1, 'once, however often it is applied');
  assert.deepEqual(holdAdminRoutes({}), {}, 'a package with no list is returned as it is');
  assert.equal(holdAdminRoutes(undefined), undefined);
});

test("the engine's own register puts the policy on the route list the server reads next, and does so before it adds the hook to the document service", () => {
  const routes = { admin: { type: 'admin', routes: [{ method: 'PUT', path: '/users/me', config: { policies: ['admin::isAuthenticatedAdmin'] } }, { method: 'GET', path: '/users/me', config: { policies: ['admin::isAuthenticatedAdmin'] } }] } };
  const used: unknown[] = [];
  engine.register({ strapi: { admin: { routes }, documents: { use: (m: unknown) => used.push(m) }, requestContext: { get: () => undefined } } as any });
  assert.deepEqual(routes.admin.routes[0].config.policies, ['admin::isAuthenticatedAdmin', 'global::own-address']);
  assert.deepEqual(routes.admin.routes[1].config.policies, ['admin::isAuthenticatedAdmin'], 'the read of the profile is as the package has it');
  assert.equal(used.length > 0, true, 'the document service has its middleware');
});
