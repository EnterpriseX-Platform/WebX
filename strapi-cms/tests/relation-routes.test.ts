// The routes of Strapi's admin panel that offer and list the entries a relation links (utils/relation-routes.ts, policies/relation-scope.ts),
// and what the panel's other routes show of entries while someone edits one.
//
// The panel's relation picker reads its entries from the database, below the hook that scopes every document to the workspace of the person
// who asks, so the two routes of it are held: the policy places the request in its workspace, and the database reads of the workspace-scoped
// types made while it is served are limited to that workspace. Every other route of the content-manager is said to be one that holds no entry,
// one that reads or writes through the hook, or one that answers a number or a yes-or-no; a route that is in none of these lists fails the
// first test here, which is the first thing an upgrade of Strapi shows.
import { test, beforeEach, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import relationScope from '../src/policies/relation-scope';
import contentManagerExtension from '../src/extensions/content-manager/strapi-server';
import i18nExtension from '../src/extensions/i18n/strapi-server';
import { holdRelationRoutes, holdRelationCandidates, pinRelationReads, HELD_ROUTES, I18N_HELD_ROUTES, CONFIG_ROUTES, DOCUMENT_ROUTES, COUNT_ROUTES, FLAG_GATED_ROUTES, LICENSED_ROUTES } from '../src/utils/relation-routes';
import { I18N_SUPER_ADMIN_ROUTES, CONTENT_MANAGER_SUPER_ADMIN_ROUTES } from '../src/utils/super-admin-routes';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import engine, { SCOPED } from '../src/index';
import { fakeStrapi } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

const OPS = 1, ANN = 2, GIL = 4, ROOT = 5, NOBODY = 6, SCHED = 7;
const EMAILS: Record<number, string> = { [OPS]: 'ops@webx.test', [ANN]: 'ann@acme.test', [GIL]: 'gil@globex.test', [ROOT]: 'root@webx.test', [NOBODY]: 'new.person@elsewhere.test', [SCHED]: 'scheduler@webx.local' };
const ACCOUNTS = { [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [GIL]: ['strapi-editor'], [ROOT]: ['strapi-super-admin'], [NOBODY]: ['strapi-editor'], [SCHED]: ['strapi-super-admin'] };
const EDITOR = { id: 20, name: 'Editor', code: 'strapi-editor' };
const SUPER = { id: 22, name: 'Super Admin', code: 'strapi-super-admin' };
const world = () => fakeStrapi([
  { id: 3, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [EMAILS[ANN], EMAILS[OPS]], customRoleAssignments: {} },
  { id: 40, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [EMAILS[GIL]], customRoleAssignments: {} },
], {
  accounts: ACCOUNTS, emails: EMAILS,
  models: { 'api::article.article': { attributes: { tenant: { type: 'relation', target: 'api::tenant.tenant' }, related: { type: 'relation', target: 'api::article.article' }, createdBy: { type: 'relation', target: 'admin::user' } } } },
});

// ---- what the content-manager has ------------------------------------------------------------------------------------------------------------

/** a plugin's own definition, as Strapi loads it, with its route lists copied: what the extension changes is the copy */
function stockPlugin(pkg = '@strapi/content-manager'): any {
  const was = (global as any).strapi;
  // the plugin reads the edition's features when it is loaded; this edition has no history of entries
  (global as any).strapi = { ee: { features: { isEnabled: () => false } } };
  try {
    const loaded = require(`${pkg}/strapi-server`);
    const make = loaded.default || loaded;
    const plugin = typeof make === 'function' ? make() : make;
    const copy = (c: any) => (Array.isArray(c) ? c.map((r: any) => ({ ...r })) : c && Array.isArray(c.routes) ? { ...c, routes: c.routes.map((r: any) => ({ ...r })) } : c);
    return { ...plugin, routes: Object.fromEntries(Object.entries<any>(plugin.routes).map(([name, container]) => [name, copy(container)])) };
  } finally {
    (global as any).strapi = was;
  }
}
const keyOf = (r: any) => `${r.method} ${r.path}`;
const policiesOf = (r: any): any[] => r.config?.policies || [];
const nameOf = (p: any) => (typeof p === 'string' ? p : p?.name);
const adminRoutesOf = (plugin: any): any[] => Object.values<any>(plugin.routes).filter((c) => c && !Array.isArray(c) && c.type === 'admin').flatMap((c) => c.routes);
const stockRoutes = () => Object.values<any>(stockPlugin().routes).flatMap((c) => c.routes);

test("every route of the content-manager is said to be held, to hold no entry, to go through the hook, to answer a number or to belong to a feature that is off: one that is in none is the first thing an upgrade shows", () => {
  const lists = [HELD_ROUTES, CONFIG_ROUTES, DOCUMENT_ROUTES, COUNT_ROUTES, FLAG_GATED_ROUTES];
  const listed = lists.flat();
  assert.equal(new Set(listed).size, listed.length, 'no route is in two lists');
  const real = stockRoutes().map(keyOf);
  assert.deepEqual(real.filter((k) => !listed.includes(k)), [], 'a route of the plugin that nobody has classified');
  assert.deepEqual(listed.filter((k) => !real.includes(k)), [], 'a route in a list that the plugin does not have (a misspelt one)');
  assert.deepEqual(LICENSED_ROUTES.filter((k) => real.includes(k) || listed.includes(k)), [], "the history of an entry is a licensed feature: its routes are in no list, and the engine's edition has none of them");
  assert.ok(real.length >= 41, 'the plugin has its admin routes, the preview ones, the move of an entry and the home page ones');
  assert.deepEqual(HELD_ROUTES, ['GET /relations/:model/:targetField', 'GET /relations/:model/:id/:targetField'], 'the routes that list entries below the hook are the two of the relation picker');
});

test('the routes that read or write an entry through the document service are the ones that carry the hook, and the held ones are those that read the database itself', () => {
  for (const key of DOCUMENT_ROUTES) assert.ok(!HELD_ROUTES.includes(key));
  for (const key of ['GET /collection-types/:model', 'PUT /collection-types/:model/:id', 'POST /collection-types/:model/clone/:sourceId', 'GET /homepage/recent-documents']) {
    assert.ok(DOCUMENT_ROUTES.includes(key), `${key} reads or writes through the document service`);
  }
  for (const key of ['GET /collection-types/:model/actions/countManyEntriesDraftRelations', 'POST /uid/check-availability', 'GET /homepage/count-documents']) {
    assert.ok(COUNT_ROUTES.includes(key), `${key} answers a number or a yes-or-no`);
  }
});

test('the move of an entry (Strapi 5.68.0) belongs to a feature that is off: this engine switches no future flag on, and the controller of the route answers not found while the flag is off', async () => {
  const routes = Object.values<any>(stockPlugin().routes).flatMap((c) => c.routes);
  for (const key of FLAG_GATED_ROUTES) assert.ok(routes.some((r: any) => keyOf(r) === key), `${key} is a route of the plugin`);
  // Strapi reads the future flags from the file config/features, which this engine has not got: a file there is a change to read before it is made
  const configDir = path.join(__dirname, '..', 'config');
  assert.deepEqual(fs.readdirSync(configDir).filter((name) => /^features\./.test(name)), [], 'a features file in config/ can switch a future flag on: read FLAG_GATED_ROUTES in src/utils/relation-routes.ts first');
  // the controller of the route, asked with the flag off as this engine has it
  const dir = path.dirname(require.resolve('@strapi/content-manager/package.json'));
  const { createCustomOrderController } = require(path.join(dir, 'dist/server/custom-order/controllers/custom-order.js'));
  const asked: string[] = [];
  const controller = createCustomOrderController({ strapi: { features: { future: { isEnabled: (name: string) => { asked.push(name); return false; } } } } });
  let answer = 'nothing';
  const ctx: any = { notFound: () => { answer = 'not found'; return answer; }, forbidden: () => { answer = 'forbidden'; return answer; }, state: {}, params: {}, request: {}, query: {} };
  assert.equal(await controller.move(ctx), 'not found');
  assert.deepEqual(asked, ['unstableCustomOrder'], 'it asks the one flag, first');
  assert.equal(answer, 'not found');
});

// ---- the policy on the two routes ------------------------------------------------------------------------------------------------------------

test("the extension puts the relation policy after the plugin's own on the two routes of the relation picker, and a Super Admin's on the write of a component's layout, once, and touches no other", () => {
  const before = stockRoutes();
  const plugin = contentManagerExtension(stockPlugin());
  const after = Object.values<any>(plugin.routes).flatMap((c) => c.routes);
  assert.equal(after.length, before.length);
  for (const [i, route] of after.entries()) {
    const key = keyOf(route);
    const was = policiesOf(before[i]);
    if (CONTENT_MANAGER_SUPER_ADMIN_ROUTES.includes(key)) {
      // Strapi 5.68.0 asks a permission of its own for the layout of a component (components.configure-layout, which a Super Admin holds); the policy stays, after it
      assert.ok(!was.some((p) => nameOf(p) === 'global::super-admin-only'), `${key}: the plugin has not got the policy`);
      assert.deepEqual(policiesOf(route), [...was, 'global::super-admin-only'], `${key}: a Super Admin's, after the plugin's own`);
      assert.equal(route.handler, before[i].handler, `${key}: the same handler`);
      continue;
    }
    if (!HELD_ROUTES.includes(key)) {
      assert.deepEqual(policiesOf(route), was, `${key}: as the plugin has it`);
      continue;
    }
    const now = policiesOf(route);
    assert.deepEqual(now.slice(0, -1), was, `${key}: the plugin's own policies come first, as they were`);
    assert.equal(nameOf(now[now.length - 1]), 'global::relation-scope', key);
    assert.equal(route.handler, before[i].handler, `${key}: the same handler`);
    assert.equal(route.method, before[i].method);
    assert.equal(route.path, before[i].path);
  }
  assert.deepEqual(CONTENT_MANAGER_SUPER_ADMIN_ROUTES, ['PUT /components/:uid/configuration']);
  assert.ok(CONFIG_ROUTES.includes('PUT /components/:uid/configuration'), 'it holds no entry: it is a route of configuration, and a Super Admin\'s');
  assert.equal(after.filter((r) => policiesOf(r).some((p) => nameOf(p) === 'global::relation-scope')).length, 2, 'the two');
  assert.equal(after.filter((r) => policiesOf(r).some((p) => nameOf(p) === 'global::super-admin-only')).length, 1, 'the one');
  // held once, however many times the extension is applied to the same route objects
  const again = contentManagerExtension(plugin);
  for (const route of Object.values<any>(again.routes).flatMap((c) => c.routes)) {
    assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::relation-scope').length <= 1, keyOf(route));
    assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::super-admin-only').length <= 1, keyOf(route));
  }
});

test("the i18n extension puts the relation policy after the plugin's own on its two routes that read an entry below the hook, and a Super Admin's on the write of its setting, once, and touches no other", () => {
  const before = adminRoutesOf(stockPlugin('@strapi/i18n'));
  assert.deepEqual(before.map(keyOf).filter((k) => I18N_HELD_ROUTES.includes(k)), I18N_HELD_ROUTES, 'the plugin has the two');
  const plugin = i18nExtension(stockPlugin('@strapi/i18n'));
  const after = adminRoutesOf(plugin);
  assert.equal(after.length, before.length);
  for (const [i, route] of after.entries()) {
    const key = keyOf(route);
    const was = policiesOf(before[i]);
    if (I18N_SUPER_ADMIN_ROUTES.includes(key)) {
      assert.deepEqual(was, ['admin::isAuthenticatedAdmin'], `${key}: the plugin has only its check that the request is an admin's`);
      assert.deepEqual(policiesOf(route), [...was, 'global::super-admin-only'], `${key}: a Super Admin's, after the plugin's own`);
      assert.equal(route.handler, before[i].handler, `${key}: the same handler`);
      continue;
    }
    if (!I18N_HELD_ROUTES.includes(key)) {
      assert.deepEqual(policiesOf(route), was, `${key}: as the plugin has it`);
      continue;
    }
    const now = policiesOf(route);
    assert.deepEqual(now.slice(0, -1), was, `${key}: the plugin's own policies come first, as they were`);
    assert.equal(nameOf(now[now.length - 1]), 'global::relation-scope', key);
    assert.equal(route.handler, before[i].handler, `${key}: the same handler`);
    assert.equal(route.method, before[i].method);
    assert.equal(route.path, before[i].path);
  }
  assert.deepEqual(I18N_SUPER_ADMIN_ROUTES, ['PUT /settings']);
  assert.equal(after.filter((r) => policiesOf(r).some((p) => nameOf(p) === 'global::relation-scope')).length, 2, 'the two');
  assert.equal(after.filter((r) => policiesOf(r).some((p) => nameOf(p) === 'global::super-admin-only')).length, 1, 'the one');
  // held once, however many times the extension is applied to the same route objects
  for (const route of adminRoutesOf(i18nExtension(plugin))) {
    assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::relation-scope').length <= 1, keyOf(route));
    assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::super-admin-only').length <= 1, keyOf(route));
  }
  // each extension holds the routes of its own plugin: the content-manager's leaves the i18n plugin's as they are, and the i18n one leaves the content-manager's
  assert.deepEqual(adminRoutesOf(contentManagerExtension(stockPlugin('@strapi/i18n'))).map(policiesOf), before.map(policiesOf));
  assert.deepEqual(adminRoutesOf(i18nExtension(stockPlugin())).map(policiesOf), adminRoutesOf(stockPlugin()).map(policiesOf));
});

test('a route that has no policies, no config or no list is given the policy or left as it is', () => {
  const plugin = {
    routes: {
      admin: { type: 'admin', routes: [
        { method: 'GET', path: '/relations/:model/:targetField' },
        { method: 'GET', path: '/relations/:model/:id/:targetField', config: { policies: ['admin::isAuthenticatedAdmin'], auth: { scope: ['x'] } } },
        { method: 'GET', path: '/collection-types/:model', config: { policies: ['a'] } },
      ] },
      other: { type: 'admin', routes: [{ method: 'GET', path: '/relations/:model/:targetField' }] },
    },
  };
  assert.equal(holdRelationRoutes(plugin), plugin, 'the plugin itself is returned');
  assert.deepEqual(plugin.routes.admin.routes[0].config, { policies: ['global::relation-scope'] });
  assert.deepEqual(plugin.routes.admin.routes[1].config, { policies: ['admin::isAuthenticatedAdmin', 'global::relation-scope'], auth: { scope: ['x'] } }, 'what else the route says is kept');
  assert.deepEqual(plugin.routes.admin.routes[2].config, { policies: ['a'] });
  assert.equal(plugin.routes.other.routes[0].config, undefined, 'only the admin list is read');
  assert.deepEqual(holdRelationRoutes({}), {});
  assert.deepEqual(holdRelationRoutes({ routes: { admin: {} } }), { routes: { admin: {} } });
  assert.equal(holdRelationRoutes(undefined), undefined);
});

const ask = async (f: ReturnType<typeof world>, request: any, params: Record<string, string> = { model: 'api::article.article', targetField: 'related' }) => {
  f.setRequest(request);
  const policyCtx: any = request ? { state: request.state, params } : { state: {}, params };
  const result = await relationScope(policyCtx, undefined, { strapi: f.strapi });
  return { result, scope: policyCtx.state.relationScope, id: policyCtx.state.relationScopeId, target: policyCtx.state.relationTarget };
};
const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (id: number, role: any, h: Record<string, string> = {}) => ({ state: { user: { id, email: EMAILS[id], roles: [role] } }, get: header(h) });

const pick = ({ result, scope }: { result: unknown; scope: unknown }) => ({ result, scope });

test("the policy places the request in the workspace that lists the account, or the one a service account acts for, and in none for a request that links what it chooses", async () => {
  const f = world();
  assert.deepEqual(pick(await ask(f, person(ANN, EDITOR))), { result: true, scope: 'acme' }, "acme's Editor");
  assert.deepEqual(pick(await ask(f, person(GIL, EDITOR))), { result: true, scope: 'globex' }, "globex's Editor");
  assert.deepEqual(pick(await ask(f, person(ROOT, SUPER))), { result: true, scope: undefined }, 'a Super Admin that no workspace lists acts on every workspace');
  assert.deepEqual(pick(await ask(f, person(OPS, SUPER))), { result: true, scope: undefined }, 'a Super Admin that a workspace lists links what they choose, and so is offered what they may link');
  assert.deepEqual(pick(await ask(f, person(SCHED, SUPER, actingHeaders('globex', 'editor', { sub: EMAILS[GIL] })))), { result: true, scope: 'globex' }, "the shared account, acting for globex's Editor");
  assert.deepEqual(pick(await ask(f, person(SCHED, SUPER, actingHeaders('acme', 'super-admin', { sa: true, sub: EMAILS[OPS] })))), { result: true, scope: undefined }, 'the shared account acting for someone webx-control says is a Super Admin');
  assert.deepEqual(pick(await ask(f, person(SCHED, SUPER, actingHeaders('acme', 'editor', { sa: false, sub: EMAILS[OPS] })))), { result: true, scope: 'acme' }, 'the same person when the token says they act as an Editor: in the workspace the token names');
  const withToken = (strategy: string, type?: string) => ({ state: { tenantKey: 'acme', tenantId: 3, auth: { strategy: { name: strategy }, ...(type ? { credentials: { type } } : {}) } }, get: header() });
  assert.deepEqual(pick(await ask(f, withToken('content-api-token', 'full-access'))), { result: true, scope: undefined }, 'a request signed in with a full-access API token');
  assert.deepEqual(pick(await ask(f, withToken('content-api-token', 'read-only'))), { result: true, scope: 'acme' }, 'a token that is not a full-access one, in the workspace it names');
  assert.deepEqual(pick(await ask(f, withToken('admin-token', 'full-access'))), { result: true, scope: 'acme' }, 'an admin API token');
  assert.deepEqual(pick(await ask(f, withToken('users-permissions'))), { result: true, scope: 'acme' }, 'one signed in another way, in the workspace it names');
});

test("the policy says what the request is for: the workspace's number and what the relation targets, for the request it places in a workspace only", async () => {
  const f = world();
  const asAnn = person(ANN, EDITOR);
  assert.deepEqual(await ask(f, asAnn, { model: 'api::article.article', targetField: 'tenant' }), { result: true, scope: 'acme', id: 3, target: 'api::tenant.tenant' });
  assert.deepEqual(await ask(f, person(ANN, EDITOR), { model: 'api::article.article', targetField: 'related' }), { result: true, scope: 'acme', id: 3, target: 'api::article.article' });
  assert.deepEqual(await ask(f, person(ANN, EDITOR), { model: 'api::article.article', targetField: 'createdBy' }), { result: true, scope: 'acme', id: 3, target: 'admin::user' });
  assert.deepEqual(await ask(f, person(ANN, EDITOR), { model: 'api::nothing.nothing', targetField: 'x' }), { result: true, scope: 'acme', id: 3, target: undefined }, 'a type the engine has no model of');
  assert.deepEqual(await ask(f, person(ANN, EDITOR), {}), { result: true, scope: 'acme', id: 3, target: undefined }, 'a request that names neither');
  assert.deepEqual(await ask(f, person(GIL, EDITOR), { model: 'api::article.article', targetField: 'tenant' }), { result: true, scope: 'globex', id: 40, target: 'api::tenant.tenant' });
  assert.deepEqual(await ask(f, person(ROOT, SUPER), { model: 'api::article.article', targetField: 'tenant' }), { result: true, scope: undefined, id: undefined, target: undefined }, 'a request that links what it chooses is placed in none');
});

test('the policy refuses an account that no workspace lists, and a token that does not hold, as the hook does', async () => {
  const f = world();
  await assert.rejects(ask(f, person(NOBODY, EDITOR)), { name: 'ForbiddenError', message: 'This account belongs to no workspace.' });
  await assert.rejects(ask(f, person(SCHED, SUPER, actingHeaders('nowhere', 'editor', { sub: EMAILS[ANN] }))), { name: 'ForbiddenError' }, 'a token for a workspace the engine has not');
  await assert.rejects(ask(f, person(SCHED, SUPER, { 'x-webx-acting': 'not.a.token' })), { name: 'ForbiddenError' }, 'a token that is none');
  await assert.rejects(ask(f, person(SCHED, SUPER, { ...actingHeaders('acme', 'editor', { sub: EMAILS[ANN] }), 'x-webx-acting-tenant': 'globex' })), { name: 'ForbiddenError' }, 'old headers that say something else than the token');
});

test('the policy leaves nothing in the request when it has no workspace, and does not carry one request\'s over to the next', async () => {
  const f = world();
  const first = person(ANN, EDITOR);
  assert.equal((await ask(f, first)).scope, 'acme');
  const second = person(GIL, EDITOR);
  assert.equal((await ask(f, second)).scope, 'globex', "the next request is placed on its own account, not on the last one's");
  assert.equal((await ask(f, person(ROOT, SUPER))).scope, undefined);
  assert.equal(first.state.relationScope, 'acme', "and the first request's own state is as it was");
  assert.equal((await ask(f, null)).scope, undefined, 'a request with no context at all: nothing to limit, as for the hook');
});

// ---- the page of workspaces ------------------------------------------------------------------------------------------------------------------

/** the stock relations controller's `findAvailable`, stood in for by a function that answers as it does: a page of `results` and its `pagination` */
const stockWithPage = (page: any) => {
  const calls: { self: unknown; args: unknown[] }[] = [];
  const findAvailable = async function (this: unknown, ctx: any, ...rest: unknown[]) { calls.push({ self: this, args: [ctx, ...rest] }); ctx.body = page(ctx); };
  const findExisting = async () => undefined;
  const plugin: any = { controllers: { relations: { findAvailable, findExisting, extractAndValidateRequestInfo: () => 'info' }, uid: { generate: () => 1 } } };
  return { plugin, calls, findAvailable, findExisting };
};
const WORKSPACES = () => ({ results: [{ id: 3, documentId: 'w3', name: 'ACME' }, { id: 40, documentId: 'w40', name: 'GLOBEX' }, { id: 41, documentId: 'w41', name: 'INITECH' }], pagination: { page: 1, pageSize: 10, pageCount: 1, total: 3 } });
const requestFor = (state: Record<string, unknown>) => ({ state, params: { model: 'api::article.article', targetField: 'tenant' }, body: undefined as any });

test("a relation to a workspace's record offers a person's own workspace and no other, with the page that says so", async () => {
  const { plugin } = stockWithPage(WORKSPACES);
  holdRelationCandidates(plugin);
  const ctx = requestFor({ relationScope: 'acme', relationScopeId: 3, relationTarget: 'api::tenant.tenant' });
  await plugin.controllers.relations.findAvailable(ctx);
  assert.deepEqual(ctx.body, { results: [{ id: 3, documentId: 'w3', name: 'ACME' }], pagination: { page: 1, pageSize: 10, pageCount: 1, total: 1 } });
  const other = requestFor({ relationScope: 'globex', relationScopeId: 40, relationTarget: 'api::tenant.tenant' });
  await plugin.controllers.relations.findAvailable(other);
  assert.deepEqual(other.body.results.map((r: any) => r.name), ['GLOBEX']);
  const away = requestFor({ relationScope: 'nowhere', relationScopeId: 9, relationTarget: 'api::tenant.tenant' });
  await plugin.controllers.relations.findAvailable(away);
  assert.deepEqual(away.body, { results: [], pagination: { page: 1, pageSize: 10, pageCount: 1, total: 0 } }, 'a workspace that is not on the page offers nothing');
});

test("every other request is answered as the panel answers it: the entries of a type a workspace holds (the database reads are limited), the request that links what it chooses, any other target", async () => {
  const { plugin } = stockWithPage(WORKSPACES);
  holdRelationCandidates(plugin);
  for (const state of [
    { relationScope: 'acme', relationScopeId: 3, relationTarget: 'api::article.article' },
    { relationScope: 'acme', relationScopeId: 3, relationTarget: 'admin::user' },
    { relationScope: 'acme', relationScopeId: 3, relationTarget: undefined },
    { relationScope: undefined, relationScopeId: undefined, relationTarget: undefined },
    { relationTarget: 'api::tenant.tenant' },
    { relationScopeId: '3', relationTarget: 'api::tenant.tenant' },
    {},
  ]) {
    const ctx = requestFor(state);
    await plugin.controllers.relations.findAvailable(ctx);
    assert.deepEqual(ctx.body, WORKSPACES(), JSON.stringify(state));
  }
});

test("a page that is not the page the panel makes is offered to nobody, when it is a list of workspaces for a workspace", async () => {
  for (const odd of [undefined, null, 'x', {}, { data: [{ id: 3 }] }, { results: 'x' }, { results: null, pagination: 7 }]) {
    const { plugin } = stockWithPage(() => odd);
    holdRelationCandidates(plugin);
    const ctx = requestFor({ relationScope: 'acme', relationScopeId: 3, relationTarget: 'api::tenant.tenant' });
    await plugin.controllers.relations.findAvailable(ctx);
    assert.deepEqual(ctx.body.results, [], JSON.stringify(odd));
    assert.equal(ctx.body.pagination.total, 0);
    assert.equal(JSON.stringify(ctx.body).includes('GLOBEX'), false);
  }
});

test("the controller's own action runs as it does, with its own object and every argument, and what it throws is thrown; the other actions are left as they are", async () => {
  const { plugin, calls, findExisting } = stockWithPage(WORKSPACES);
  const before = plugin.controllers.relations;
  const uidController = plugin.controllers.uid;
  holdRelationCandidates(plugin);
  const held = plugin.controllers.relations;
  assert.notEqual(held.findAvailable, before.findAvailable, 'the action is held');
  assert.equal(held.findExisting, findExisting, 'the other is the panel\'s own');
  assert.equal(held.extractAndValidateRequestInfo(), 'info');
  assert.equal(plugin.controllers.uid, uidController, 'and the other controllers are left as they are');
  const ctx = requestFor({});
  await held.findAvailable(ctx, 'more');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].self, held, "it runs on the controller it is called on (the panel's own action reads its other functions from it)");
  assert.deepEqual(calls[0].args, [ctx, 'more']);
  const failing: any = { controllers: { relations: { findAvailable: async () => { throw new Error('the panel said no'); } } } };
  holdRelationCandidates(failing);
  await assert.rejects(failing.controllers.relations.findAvailable(requestFor({ relationScopeId: 3, relationTarget: 'api::tenant.tenant' })), { message: 'the panel said no' });
  // held once, however many times the extension is applied
  const once = plugin.controllers.relations.findAvailable;
  holdRelationCandidates(plugin);
  assert.equal(plugin.controllers.relations.findAvailable, once);
  for (const plugin of [{}, { controllers: {} }, { controllers: { relations: {} } }, { controllers: { relations: { findAvailable: 5 } } }, undefined]) {
    assert.doesNotThrow(() => holdRelationCandidates(plugin as any));
  }
  assert.deepEqual(holdRelationCandidates({}), {});
});

test("the extension holds the stock content-manager's own page of candidates, and no other controller", () => {
  const stock = stockPlugin();
  const plugin = contentManagerExtension(stockPlugin());
  assert.notEqual(plugin.controllers.relations.findAvailable, stock.controllers.relations.findAvailable);
  assert.equal(String(plugin.controllers.relations.findExisting), String(stock.controllers.relations.findExisting));
  for (const name of Object.keys(stock.controllers).filter((n) => n !== 'relations')) assert.equal(plugin.controllers[name], stock.controllers[name], name);
});

// ---- the database reads --------------------------------------------------------------------------------------------------------------------

type Event = { params: any };
const fire = (f: ReturnType<typeof world>, name: 'beforeFindOne' | 'beforeFindMany' | 'beforeCount', event: Event) => {
  for (const s of f.subscribers) s[name]?.(event);
  return JSON.parse(JSON.stringify(event.params)); // what the query says (the mark that it was limited is a symbol, which a copy does not have)
};
const inRequest = (f: ReturnType<typeof world>, state: Record<string, any>) => f.setRequest({ state, get: header() });

test('the reads of the workspace-scoped types are limited to the workspace the policy placed the request in, for a read of one entry, of many and a count', () => {
  const f = world();
  pinRelationReads(f.strapi, ['api::article.article', 'api::page.page']);
  assert.equal(f.subscribers.length, 1);
  assert.deepEqual(f.subscribers[0].models, ['api::article.article', 'api::page.page'], 'for the types a workspace holds, and no other');
  inRequest(f, { relationScope: 'acme' });
  assert.deepEqual(fire(f, 'beforeFindMany', { params: { where: { title: { $contains: 'x' } }, limit: 10 } }), { where: { $and: [{ title: { $contains: 'x' } }, { tenant: { key: 'acme' } }] }, limit: 10 });
  assert.deepEqual(fire(f, 'beforeFindMany', { params: { limit: 10 } }).where, { tenant: { key: 'acme' } }, 'a read with no condition');
  assert.deepEqual(fire(f, 'beforeFindOne', { params: { where: { documentId: 'g1' } } }).where, { $and: [{ documentId: 'g1' }, { tenant: { key: 'acme' } }] }, 'a read of one entry: another workspace\'s is not found');
  assert.deepEqual(fire(f, 'beforeCount', { params: { where: { id: { $in: [1, 2] } } } }).where, { $and: [{ id: { $in: [1, 2] } }, { tenant: { key: 'acme' } }] }, 'a count');
  inRequest(f, { relationScope: 'globex' });
  assert.deepEqual(fire(f, 'beforeFindMany', { params: {} }).where, { tenant: { key: 'globex' } }, "the next request's workspace is its own");
});

test('a query that findPage shares between its read of many and its count is limited once', () => {
  const f = world();
  pinRelationReads(f.strapi, ['api::article.article']);
  inRequest(f, { relationScope: 'acme' });
  const query = { where: { title: 'x' }, limit: 10, offset: 0 };
  fire(f, 'beforeFindMany', { params: query });
  const once = JSON.stringify(query.where);
  fire(f, 'beforeCount', { params: query });
  assert.equal(JSON.stringify(query.where), once, 'the count of the same query is not limited again');
  assert.deepEqual(query.where, { $and: [{ title: 'x' }, { tenant: { key: 'acme' } }] });
  // a copy of it that is read again (the same object is the only mark) is limited as a new query is
  const fresh = { where: { title: 'x' } };
  fire(f, 'beforeCount', { params: fresh });
  assert.deepEqual(fresh.where, { $and: [{ title: 'x' }, { tenant: { key: 'acme' } }] });
});

test('a read made when no held route has placed the request is left as it is: the rest of the engine, the site, a Super Admin, a seed', () => {
  const f = world();
  pinRelationReads(f.strapi, ['api::article.article']);
  for (const state of [{}, { relationScope: undefined }, { relationScope: null }, { relationScope: 7 }, { relationScope: { key: 'acme' } }, { tenantKey: 'acme' }, { user: { id: 1 } }]) {
    inRequest(f, state);
    const params = { where: { title: 'x' } };
    fire(f, 'beforeFindMany', { params });
    assert.deepEqual(params.where, { title: 'x' }, JSON.stringify(state));
  }
  inRequest(f, { relationScope: '' });
  const blank: any = { where: { title: 'x' } };
  fire(f, 'beforeFindMany', { params: blank });
  assert.deepEqual(blank.where, { $and: [{ title: 'x' }, { tenant: { key: '' } }] }, 'a blank workspace matches no workspace: nothing is listed, and not everything');
  f.setRequest(null);
  const params: any = { where: { title: 'x' } };
  fire(f, 'beforeFindMany', { params });
  assert.deepEqual(params.where, { title: 'x' }, 'no request at all');
  for (const bad of [undefined, null, {}, { params: null }, { params: 5 }, { params: 'x' }]) assert.doesNotThrow(() => { inRequest(f, { relationScope: 'acme' }); for (const s of f.subscribers) s.beforeFindMany(bad); });
  assert.doesNotThrow(() => pinRelationReads({}, ['api::article.article']), 'a database layer with no events');
  assert.doesNotThrow(() => pinRelationReads({ db: {} }, []));
});

test("a request for the fields an entry has in common between its languages, or for its fill from another language, is placed in its workspace: the entry it names is found there only", async () => {
  const f = world();
  pinRelationReads(f.strapi, ['api::article.article']);
  // the controller reads the entry by number (a single type has no number, and is read with no condition), and the fill reads the entries it links in the other language
  const byNumber = () => ({ where: { id: 9 } });
  const asAnn = person(ANN, EDITOR);
  assert.equal((await ask(f, asAnn, {})).scope, 'acme', 'the route of the fields: it names no model in its path');
  assert.deepEqual(fire(f, 'beforeFindOne', { params: byNumber() }).where, { $and: [{ id: 9 }, { tenant: { key: 'acme' } }] }, "another workspace's entry is not found");
  assert.deepEqual(fire(f, 'beforeFindOne', { params: { where: {} } }).where, { $and: [{}, { tenant: { key: 'acme' } }] }, "a single type is the workspace's own row, and not the first row there is");
  assert.equal((await ask(f, person(GIL, EDITOR), { model: 'api::article.article' })).scope, 'globex', 'the route of the fill: it names the model, and a workspace of its own for each person');
  assert.deepEqual(fire(f, 'beforeFindMany', { params: { where: { documentId: { $in: ['a1'] }, locale: 'th' }, select: ['id', 'documentId'] } }).where, { $and: [{ documentId: { $in: ['a1'] }, locale: 'th' }, { tenant: { key: 'globex' } }] }, 'the entries it links in the other language are the workspace\'s own');
  assert.deepEqual(fire(f, 'beforeCount', { params: { where: { id: 1 } } }).where, { $and: [{ id: 1 }, { tenant: { key: 'globex' } }] });
  // a request that links what it chooses is read as the panel reads it
  assert.equal((await ask(f, person(ROOT, SUPER), {})).scope, undefined);
  assert.deepEqual(fire(f, 'beforeFindOne', { params: byNumber() }).where, { id: 9 }, 'a Super Admin that no workspace lists reads any entry');
  // an account that no workspace lists is refused before the controller reads anything
  await assert.rejects(ask(f, person(NOBODY, EDITOR), { model: 'api::article.article' }), { name: 'ForbiddenError', message: 'This account belongs to no workspace.' });
});

test("the engine pins the reads of every type a workspace holds when it starts, and of no other", async (t) => {
  const f = world();
  t.mock.method(global, 'setInterval', () => 0 as any);
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    await engine.bootstrap({ strapi: f.strapi });
  } finally {
    mock.timers.reset();
  }
  const mine = f.subscribers.filter((s) => typeof s.beforeFindMany === 'function' && typeof s.beforeFindOne === 'function' && typeof s.beforeCount === 'function' && Array.isArray(s.models));
  assert.equal(mine.length, 1, 'the one subscription');
  assert.deepEqual([...mine[0].models].sort(), [...SCOPED].sort(), 'all of the workspace-scoped types, and not the workspace record or the admin accounts');
  assert.ok(!mine[0].models.includes('api::tenant.tenant'));
  assert.ok(!mine[0].models.some((u: string) => u.startsWith('admin::') || u.startsWith('plugin::')));
});

test('the policy is in the folder Strapi reads the engine\'s policies from, under the name the extension gives it', () => {
  assert.equal(typeof relationScope, 'function');
  const fs = require('node:fs');
  const path = require('node:path');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'policies', 'relation-scope.ts')), 'global::relation-scope is src/policies/relation-scope');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'extensions', 'content-manager', 'strapi-server.ts')), "Strapi reads a plugin's extension from src/extensions/<plugin>/strapi-server");
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'src', 'extensions', 'i18n', 'strapi-server.ts')), 'and the i18n plugin\'s');
});
