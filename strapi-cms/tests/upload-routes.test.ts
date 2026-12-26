// The stock upload plugin's admin routes (the media library of Strapi's own panel) and who may use them (policies/upload-scope.ts,
// utils/upload-routes.ts).
//
// The plugin works on every file, whichever workspace holds it: its Editor permissions are over all files, its Author permissions over all
// that the account made. The library that is for one workspace at a time is src/api/media-meta. The plugin's routes that read, change or
// remove a file or a folder that is already there are a Super Admin's; the routes that only make one are everyone's who may make one;
// and a route the plugin gains is a Super Admin's until it is read.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import upload from '../src/policies/upload-scope';
import uploadExtension from '../src/extensions/upload/strapi-server';
import { holdUploadRoutes, OPEN_ROUTES, WHEN_ID_ROUTES, SCOPED_ROUTES } from '../src/utils/upload-routes';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

const SUPER = 1, EDITOR = 2, AUTHOR = 3, SVC = 4, SCHED = 5;
const EMAILS: Record<number, string> = { [SUPER]: 'ops@x.test', [EDITOR]: 'ann@acme.test', [AUTHOR]: 'ava@acme.test', [SVC]: 'svc-acme@svc.webx.internal', [SCHED]: 'scheduler@webx.local' };
const ACCOUNTS = { [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [AUTHOR]: ['strapi-author'], [SVC]: ['strapi-super-admin'], [SCHED]: ['strapi-super-admin'] };
const world = () => fakeStrapi([{ id: 3, key: 'acme', name: 'ACME', active: true, adminEmails: [EMAILS[EDITOR]], customRoleAssignments: {} }], { accounts: ACCOUNTS, emails: EMAILS });

beforeEach(() => invalidateAdminTenants());
let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

/** the plugin's own definition, as Strapi loads it, with its route lists copied: what the extension changes is the copy */
function stockPlugin(): any {
  const loaded = require('@strapi/upload/strapi-server');
  const make = loaded.default || loaded;
  const plugin = typeof make === 'function' ? make() : make;
  return { ...plugin, routes: { ...plugin.routes, admin: structuredClone(plugin.routes.admin), viewConfiguration: structuredClone(plugin.routes.viewConfiguration) } };
}
const keyOf = (r: any) => `${r.method} ${r.path}`;
const policiesOf = (r: any): any[] => r.config?.policies || [];
const nameOf = (p: any) => (typeof p === 'string' ? p : p?.name);
const stockRoutes = () => [...stockPlugin().routes.admin.routes, ...stockPlugin().routes.viewConfiguration.routes];

test("every route of the plugin is said to be open, one that depends on the request, or a Super Admin's: a route in none of the lists is the first thing an upgrade shows", () => {
  const listed = new Set([...OPEN_ROUTES, ...WHEN_ID_ROUTES, ...SCOPED_ROUTES]);
  assert.equal(listed.size, OPEN_ROUTES.length + WHEN_ID_ROUTES.length + SCOPED_ROUTES.length, 'no route is in two lists');
  const real = stockRoutes().map(keyOf);
  assert.deepEqual(real.filter((k) => !listed.has(k)), [], 'a route of the plugin that nobody has classified');
  assert.deepEqual([...listed].filter((k) => !real.includes(k)), [], 'a route in a list that the plugin does not have (a misspelt one)');
  assert.ok(real.length >= 26, 'the plugin has its admin routes and the view-configuration ones');
});

test('the extension puts the policy after the plugin\'s own on every route that is not open, with the mode on the one that makes files too, and leaves the open ones as they are', () => {
  const before = stockRoutes();
  const plugin = uploadExtension(stockPlugin());
  const after = [...plugin.routes.admin.routes, ...plugin.routes.viewConfiguration.routes];
  assert.equal(after.length, before.length);
  for (const [i, route] of after.entries()) {
    const key = keyOf(route);
    const was = policiesOf(before[i]);
    if (OPEN_ROUTES.includes(key)) {
      assert.deepEqual(policiesOf(route), was, `${key}: as the plugin has it`);
      continue;
    }
    const now = policiesOf(route);
    assert.deepEqual(now.slice(0, -1), was, `${key}: the plugin's own policies come first, as they were`);
    assert.equal(nameOf(now[now.length - 1]), 'global::upload-scope', key);
    assert.deepEqual(typeof now[now.length - 1] === 'string' ? undefined : now[now.length - 1].config, WHEN_ID_ROUTES.includes(key) ? { mode: 'when-id' } : undefined, key);
    assert.equal(route.handler, before[i].handler, `${key}: the same handler`);
    assert.equal(route.method, before[i].method);
    assert.equal(route.path, before[i].path);
  }
  // each is held once, however many times the extension is applied to the same route objects
  const again = uploadExtension(plugin);
  for (const route of [...again.routes.admin.routes, ...again.routes.viewConfiguration.routes]) {
    assert.ok(policiesOf(route).filter((p) => nameOf(p) === 'global::upload-scope').length <= 1, keyOf(route));
  }
});

test('each route is where the rule puts it: those that read, change or remove what is there are held, those that make something or are settings are not', () => {
  const plugin = uploadExtension(stockPlugin());
  const held = (key: string): any => {
    const route = [...plugin.routes.admin.routes, ...plugin.routes.viewConfiguration.routes].find((r: any) => keyOf(r) === key);
    assert.ok(route, `the plugin has ${key}`);
    return policiesOf(route).find((p) => nameOf(p) === 'global::upload-scope');
  };
  for (const key of [
    'GET /files', 'GET /files/:id', 'DELETE /files/:id', 'PUT /files/:id', 'POST /files/:id/replace', 'GET /files/:id/references', 'POST /files/usage-count',
    'GET /folders', 'GET /folders/:id', 'PUT /folders/:id', 'GET /folder-structure',
    'POST /actions/bulk-delete', 'POST /actions/bulk-move', 'POST /actions/bulk-update',
    'POST /actions/generate-ai-metadata', 'POST /ai-metadata-jobs', 'GET /ai-metadata-jobs/pending-count', 'GET /ai-metadata-jobs/latest',
    'POST /actions/upload-from-urls', 'POST /folders', 'PUT /configuration',
  ]) assert.equal(held(key), 'global::upload-scope', `${key} is a Super Admin's`);
  assert.deepEqual(held('POST /'), { name: 'global::upload-scope', config: { mode: 'when-id' } }, 'a new upload is open, a change or replacement of a file is held');
  for (const key of ['POST /files', 'GET /settings', 'PUT /settings', 'GET /configuration']) {
    assert.equal(held(key), undefined, `${key} is as the plugin has it`);
  }
});

// What the open list counts on for each of its routes, said where it can fail: a route of the plugin that is open here is open because of the
// permission, or the check in its controller, that Strapi puts on it, and an upgrade that takes that away leaves the route open to everyone.
test('the open routes are open for the reasons the list gives: the plugin\'s own permission on the settings, and the controller\'s own check on a new file', () => {
  const stock = (key: string): any => stockRoutes().find((r: any) => keyOf(r) === key);
  const permissions = (key: string): string[] => policiesOf(stock(key)).filter((p: any) => nameOf(p) === 'admin::hasPermissions').flatMap((p: any) => p.config?.actions ?? []);
  // Strapi 5.68.0 lets whoever may read files read the settings (they hold four options, a number and whether an AI provider is there: nothing of a workspace);
  // writing them stays with the permission that Super Admins hold
  assert.deepEqual(permissions('GET /settings'), ['plugin::upload.read']);
  assert.deepEqual(permissions('PUT /settings'), ['plugin::upload.settings.read']);
  // the route that makes a file has no route policy but the sign-in: it asks for the create permission in its controller, which this test reads
  assert.deepEqual(permissions('POST /files'), []);
  const controller = fs.readFileSync(path.join(path.dirname(require.resolve('@strapi/upload/package.json')), 'dist/server/controllers/admin-upload.js'), 'utf8');
  // the function `uploadFile` (the one file), and not `uploadFiles` (the route that is the whole of POST /), which has the name's first letters
  const from = controller.indexOf('async uploadFile (ctx) {'), to = controller.indexOf('async uploadFromUrls (ctx) {');
  assert.ok(from > 0 && to > from, 'the controller has the function of the route that makes one file, and the next one after it');
  const makes = controller.slice(from, to);
  assert.ok(makes.includes('action: constants.ACTIONS.create,') && makes.includes('if (!pm.isAllowed)') && makes.includes('return ctx.forbidden()'), "the controller of the route that makes a file asks for the create permission");
  assert.ok(!makes.includes('ctx.params') && !makes.includes('ctx.query.id'), 'and it names no file that is there');
});

test('a route that no list names is held in either of the two lists the extension reads, whatever list it is in; a plugin with no such list is left as it is', () => {
  const plugin = {
    routes: {
      admin: { type: 'admin', routes: [{ method: 'GET', path: '/a-new-one', config: { policies: ['admin::isAuthenticatedAdmin'] } }, { method: 'GET', path: '/settings', config: { policies: [] } }] },
      viewConfiguration: { type: 'admin', routes: [{ method: 'GET', path: '/another-new-one' }, { method: 'GET', path: '/configuration' }] },
      'content-api': () => ({ routes: [{ method: 'GET', path: '/files' }] }),
    },
  };
  const changed = holdUploadRoutes(plugin);
  assert.equal(changed, plugin, 'the plugin itself is returned');
  assert.deepEqual(plugin.routes.admin.routes[0].config.policies, ['admin::isAuthenticatedAdmin', 'global::upload-scope'], "after the plugin's own");
  assert.deepEqual(plugin.routes.viewConfiguration.routes[0].config.policies, ['global::upload-scope'], 'a route with no config at all gets one');
  assert.deepEqual(plugin.routes.admin.routes[1].config.policies, [], 'an open route is not touched');
  assert.equal(plugin.routes.viewConfiguration.routes[1].config, undefined, 'and neither is the open one of the second list');
  assert.equal(typeof plugin.routes['content-api'], 'function', 'the content API is not built, let alone changed');
  assert.deepEqual(holdUploadRoutes({}), {}, 'a plugin with no routes is returned as it is');
  assert.deepEqual(holdUploadRoutes({ routes: { admin: {} } }), { routes: { admin: {} } }, 'and so is one whose list is not a list');
});

test("it reads the admin and view-configuration lists and nothing else: the content API's routes are built when they are asked for", () => {
  const plugin: any = stockPlugin();
  Object.defineProperty(plugin.routes, 'content-api', { get() { throw new Error('the content API routes were asked for'); }, enumerable: true, configurable: true });
  assert.doesNotThrow(() => uploadExtension(plugin));
  assert.doesNotThrow(() => holdUploadRoutes({}));
  assert.doesNotThrow(() => holdUploadRoutes({ routes: {} }));
});

const ask = async (accountId: number | null, over: { config?: any; query?: any; headers?: Record<string, string> } = {}) => {
  const f = world();
  const ctx: any = { state: accountId === null ? {} : { user: { id: accountId, email: EMAILS[accountId] } }, request: { query: over.query ?? {}, header: over.headers ?? {} } };
  return upload(ctx, over.config, { strapi: f.strapi });
};

test('the policy lets a Super Admin through and refuses anyone else, and a request with no account', async () => {
  assert.equal(await ask(SUPER), true);
  assert.equal(await ask(EDITOR), false, 'an Editor');
  assert.equal(await ask(AUTHOR), false, 'an Author');
  assert.equal(await ask(SVC), false, "a workspace's own service account, whatever role it was given");
  assert.equal(await ask(99), false, 'an account the engine has no roles for');
  assert.equal(await ask(null), false, 'no account on the request');
});

test("a call that the shared account makes for a person is a Super Admin's when webx-control's token says the person is one, and not because of the account that carries it", async () => {
  const token = (over: Record<string, unknown> = {}) => actingHeaders('acme', 'editor', over);
  assert.equal(await ask(SCHED), true, 'its own session, for no one: the account is a Super Admin');
  assert.equal(await ask(SCHED, { headers: token() }), false, 'for an Editor');
  assert.equal(await ask(SCHED, { headers: token({ sa: true }) }), true, 'for a Super Admin');
  assert.equal(await ask(SCHED, { headers: { ...token({ sa: true }), 'x-webx-acting': 'not.a.token' } }), false, 'a token that is not good');
  assert.equal(await ask(SCHED, { headers: token({ sa: true }), query: {}, config: { mode: 'when-id' } }), true, 'a new file, for a Super Admin');
  const when = { mode: 'when-id' };
  assert.equal(await ask(SCHED, { headers: token(), config: when, query: {} }), true, 'a new file, for an Editor, is open');
  assert.equal(await ask(SCHED, { headers: token(), config: when, query: { id: '7' } }), false, 'the replacement of a file, for an Editor');
  assert.equal(await ask(SCHED, { headers: token({ sa: true }), config: when, query: { id: '7' } }), true, 'the replacement of a file, for a Super Admin');
  assert.equal(await ask(SVC, { headers: token({ sa: true }) }), true, "a workspace's own service account, for a Super Admin of its workspace");
  assert.equal(await ask(SVC, { headers: token() }), false, "a workspace's own service account, for an Editor, whatever role it was given");
  assert.equal(await ask(EDITOR, { headers: token({ sa: true }) }), false, 'an Editor who sends a token that says Super Admin');
});

test("the route that makes a file is refused only when the request names a file: an Editor's or an Author's new upload goes through, a change or a replacement does not", async () => {
  const when = { config: { mode: 'when-id' } };
  for (const who of [EDITOR, AUTHOR, SVC]) {
    assert.equal(await ask(who, { ...when, query: {} }), true, `${EMAILS[who]} makes a file`);
    assert.equal(await ask(who, { ...when, query: { path: 'x' } }), true, `${EMAILS[who]} makes a file in a folder`);
    for (const query of [{ id: '7' }, { id: '' }, { id: ['7'] }, { id: { a: '7' } }, { id: undefined }]) {
      assert.equal(await ask(who, { ...when, query }), false, `${EMAILS[who]} names a file: ${JSON.stringify(query)}`);
    }
  }
  assert.equal(await ask(SUPER, { ...when, query: { id: '7' } }), true, 'a Super Admin replaces a file');
  assert.equal(await ask(SUPER, when), true);
  assert.equal(await ask(null, when), true, 'the plugin\'s own check that the request is an admin\'s is in front of this and refuses them');
});

test('a query that has no prototype or none at all is read as no file named', async () => {
  const f = world();
  const bare = Object.create(null);
  const ctx: any = { state: { user: { id: EDITOR, email: EMAILS[EDITOR] } }, request: { query: bare } };
  assert.equal(await upload(ctx, { mode: 'when-id' }, { strapi: f.strapi }), true);
  bare.id = '7';
  assert.equal(await upload(ctx, { mode: 'when-id' }, { strapi: f.strapi }), false);
  assert.equal(await upload({ state: ctx.state, request: {} }, { mode: 'when-id' }, { strapi: f.strapi }), true);
});
