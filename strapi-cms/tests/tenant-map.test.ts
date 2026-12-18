// Which workspace is a person's, in the engine (src/utils/custom-role.ts adminTenantFor) and what the hook in src/index.ts does with a
// request when it finds none. The engine read the first 500 workspaces only, so a person on the roster of the 501st was placed in no
// workspace, and for such an account the hook applied none: no filter, no stamp, no ownership check, so they read and wrote every
// workspace's rows (third independent read of the sign-in closure, 18 Dec 2026, finding 1).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { adminTenantFor, invalidateAdminTenants } from '../src/utils/custom-role';
import { allTenantRows, allActiveTenants } from '../src/utils/tenants';
import { isUnplacedAdmin, tenantByKey } from '../src/index';
import tenantLifecycles from '../src/api/tenant/content-types/tenant/lifecycles';
import consoleController from '../src/api/console/controllers/console';
import tenantMiddleware, { invalidateTenantCache } from '../src/middlewares/tenant';
import seoMiddleware from '../src/middlewares/seo';
import { registry, fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';

const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';
const person = (email: string, ...roles: any[]) => ({ state: { user: { email, roles } }, get: header() });

beforeEach(() => invalidateAdminTenants());

test('a person on the roster of a workspace past the 500th is placed in it: the map reads the list to its end', async () => {
  const f = fakeStrapi(registry(1300));
  assert.deepEqual(await adminTenantFor(f.strapi, 'p1@x.test'), { key: 'w1', id: 1, customRoleAssignments: {} });
  assert.deepEqual(await adminTenantFor(f.strapi, 'P1299@X.TEST'), { key: 'w1299', id: 1299, customRoleAssignments: {} }, 'any case, as the engine has always read an address');
  assert.equal(await adminTenantFor(f.strapi, 'nobody@x.test'), null);
  assert.deepEqual(f.calls.map((c) => [c.offset, c.limit]), [[0, 500], [500, 500], [1000, 500]], 'three pages, read once for all three questions (the map is kept 30 seconds)');
});

test('a person two workspaces list is placed in the newest, as Studio places them, however far down the list it is', async () => {
  const f = fakeStrapi(registry(1100, { w3: ['both@x.test'], w1050: ['both@x.test'] }));
  assert.equal((await adminTenantFor(f.strapi, 'both@x.test'))?.key, 'w1050');
  invalidateAdminTenants();
  const g = fakeStrapi(registry(400, { w3: ['both@x.test'], w390: ['both@x.test'] }));
  assert.equal((await adminTenantFor(g.strapi, 'both@x.test'))?.key, 'w390', 'and with fewer than 500, as before');
});

test('the two readers of the list read it to its end, a page at a time', async () => {
  const f = fakeStrapi(registry(1201, {}, [7]));
  const rows = await allTenantRows(f.strapi, ['id', 'key']);
  assert.equal(rows.length, 1201);
  assert.deepEqual(rows[1200], { id: 1201, key: 'w1201' });
  assert.deepEqual(f.calls.map((c) => c.offset), [0, 500, 1000]);
  const active = await allActiveTenants(f.strapi, ['key', 'domains']);
  assert.equal(active.length, 1200, 'the one that is not active is left out');
  assert.equal(active[1199].key, 'w1201');
});

// What reads the list is the console and the public sites; they are what stopped at 200 and at 500 workspaces, so each is asked here, with
// the workspace it must find as the 1201st (a test of the two readers above leaves any of them on a read of its own green).

test('the console reaches the 1201st workspace: an operator lists every workspace and writes the one it names; an editor, theirs', async () => {
  const f = fakeStrapi(registry(1201), { accounts: { 1: ['strapi-super-admin'], 2: ['strapi-editor'] } });
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(1, 'ops@x.test');
    await consoleController.context(ctx);
    assert.equal(ctx.body.tenants.length, 1201, 'every workspace, the last of them too');
    assert.equal(ctx.body.tenants[1200].key, 'w1201');
    const write = adminCtx(1, 'ops@x.test', { query: { tenant: 'w1201' }, body: { contact: { phone: '1' } } });
    await consoleController.updateBranding(write);
    assert.equal(write.body?.tenant, 'w1201', JSON.stringify(write.body));
    assert.deepEqual(f.writes.map((w) => w.id), [1201]);
    // an editor on the roster of the 1201st: placed there, whatever else the list holds
    invalidateAdminTenants();
    const mine = adminCtx(2, 'p1201@x.test', { body: { contact: { phone: '2' } } });
    await consoleController.updateBranding(mine);
    assert.equal(mine.body?.tenant, 'w1201', JSON.stringify(mine.body));
  });
});

test('the public sites reach the 1201st workspace: it is known to the tenant middleware and served by the sitemap and robots middleware', async () => {
  const f = fakeStrapi(registry(1201));
  invalidateTenantCache();
  const named: any = { path: '/api/pages', query: { tenant: 'w1201' }, request: { header: {} }, state: {} };
  await tenantMiddleware({}, { strapi: f.strapi })(named, async () => {});
  assert.deepEqual([named.state.tenantKey, named.state.tenantId, named.state.tenantUnknown], ['w1201', 1201, undefined], 'known: not "a tenant nobody has"');
  const byHost: any = { path: '/api/pages', query: {}, request: { header: { host: 'w1201.example:1337' } }, state: {} };
  await tenantMiddleware({}, { strapi: f.strapi })(byHost, async () => {});
  assert.equal(byHost.state.tenantKey, 'w1201', 'and by its own domain');
  const robots: any = { method: 'GET', path: '/robots.txt', headers: { host: 'w1201.example' }, set() {} };
  await seoMiddleware({}, { strapi: f.strapi })(robots, async () => { throw new Error('the sitemap and robots middleware did not know the host'); });
  assert.match(robots.body, /Sitemap: https:\/\/w1201\.example\/sitemap\.xml/);
});

// ---- the hook ---------------------------------------------------------------------------------------------------------------------------

const SUPER = { id: 1, name: 'Super Admin', code: 'strapi-super-admin' };
const EDITOR = { id: 2, name: 'Editor', code: 'strapi-editor' };

test('an editor on the roster of a workspace past the 500th reads that workspace and no other', async () => {
  const f = fakeStrapi(registry(1300));
  f.setRequest(person('p1299@x.test', EDITOR));
  const ctx: any = { uid: 'api::page.page', action: 'findMany', params: {} };
  await f.hook()(ctx, async () => []);
  assert.deepEqual(ctx.params.filters, { tenant: { key: 'w1299' } });
});

test('an admin account that is no Super Admin and that no workspace lists is refused, not left to read every workspace', async () => {
  const f = fakeStrapi(registry(1300));
  f.setRequest(person('stranger@x.test', EDITOR));
  const hook = f.hook();
  for (const action of ['findMany', 'findOne', 'create', 'update', 'delete', 'publish', 'count']) {
    let reached = false;
    await assert.rejects(
      hook({ uid: 'api::page.page', action, params: { documentId: 'd1', data: { title: 'x' } } }, async () => { reached = true; return {}; }),
      (e: any) => e?.name === 'ForbiddenError' && /belongs to no workspace/.test(e.message), action);
    assert.equal(reached, false, `a ${action} went no further`);
  }
  // an account with no role at all is no Super Admin either
  f.setRequest(person('roleless@x.test'));
  await assert.rejects(hook({ uid: 'api::page.page', action: 'findMany', params: {} }, async () => []), /belongs to no workspace/);
});

test('a Super Admin on no roster acts on every workspace, as before: the scheduler and an operator', async () => {
  const f = fakeStrapi(registry(1300));
  f.setRequest(person('scheduler@webx.local', SUPER));
  const ctx: any = { uid: 'api::page.page', action: 'findMany', params: {} };
  assert.deepEqual(await f.hook()(ctx, async () => ['all']), ['all']);
  assert.equal(ctx.params.filters, undefined, 'no workspace filter');
  // by the role's name where the code is not carried
  f.setRequest(person('op@x.test', { name: 'Super Admin' }));
  const again: any = { uid: 'api::page.page', action: 'findMany', params: {} };
  await f.hook()(again, async () => []);
  assert.equal(again.params.filters, undefined);
});

test('what is not an admin account is not asked: a visitor, a request that names a workspace, a site login', async () => {
  const f = fakeStrapi(registry(10));
  const hook = f.hook();
  // a visitor of a site: no one signed in, the workspace the request names (src/middlewares/tenant.ts)
  f.setRequest({ state: { tenantKey: 'w4', tenantId: 4 }, get: header() });
  const visitor: any = { uid: 'api::article.article', action: 'findMany', params: {} };
  await hook(visitor, async () => []);
  assert.ok(JSON.stringify(visitor.params.filters).includes('"w4"'), 'that workspace and no other');
  // a site's own login (no admin roles): not an admin account, as it never was
  f.setRequest({ state: { user: { email: 'v@x.test', role: { type: 'authenticated' } }, tenantKey: 'w4', tenantId: 4 }, get: header() });
  await hook({ uid: 'api::article.article', action: 'findMany', params: {} }, async () => []);
  // no request at all (the engine's own work at start)
  f.setRequest(null);
  await hook({ uid: 'api::article.article', action: 'findMany', params: {} }, async () => []);
});

test('isUnplacedAdmin: only an admin account that is no Super Admin', async () => {
  const strapi = { db: { query: () => ({ findMany: async () => [] }) } };
  assert.equal(await isUnplacedAdmin(strapi, null), false);
  assert.equal(await isUnplacedAdmin(strapi, { state: {} }), false);
  assert.equal(await isUnplacedAdmin(strapi, { state: { user: { email: 'a@x.test' } } }), false, 'no list of roles: not an admin account');
  assert.equal(await isUnplacedAdmin(strapi, person('a@x.test', EDITOR)), true);
  assert.equal(await isUnplacedAdmin(strapi, person('a@x.test', EDITOR, SUPER)), false);
});

test('a workspace is found by its key however far down the list it is: a token that names the 1001st is not refused as naming none', async () => {
  const f = fakeStrapi(registry(1300));
  assert.deepEqual(await tenantByKey(f.strapi, 'w1'), { key: 'w1', id: 1 });
  assert.deepEqual(await tenantByKey(f.strapi, 'w1299'), { key: 'w1299', id: 1299 });
  assert.equal(await tenantByKey(f.strapi, 'w1301'), null, 'a workspace the engine does not have is none');
});

test("a workspace written in this process is placed at once: its lifecycles clear the map as they clear the middleware's own cache", async () => {
  const writes: [string, (rows: any[]) => void, string, string | null][] = [
    ['afterCreate', (rows) => rows.push({ id: 9, key: 'w9', name: 'W9', active: true, adminEmails: ['new@x.test'], customRoleAssignments: {} }), 'new@x.test', 'w9'],
    ['afterUpdate', (rows) => rows[1].adminEmails.push('added@x.test'), 'added@x.test', 'w2'],
    ['afterDelete', (rows) => rows.splice(0, 1), 'p1@x.test', null],
  ];
  for (const [hook, write, who, placed] of writes) {
    const f = fakeStrapi(registry(3));
    // the map is read and kept: it knows everyone as the roster stood
    assert.equal((await adminTenantFor(f.strapi, 'p1@x.test'))?.key, 'w1');
    write(f.rows);
    if (placed) assert.equal(await adminTenantFor(f.strapi, who), null, `${hook}: the map in hand does not know what was written yet`);
    else assert.equal((await adminTenantFor(f.strapi, who))?.key, 'w1', `${hook}: nor that a workspace is gone`);
    await (tenantLifecycles as any)[hook]({});
    assert.equal((await adminTenantFor(f.strapi, who))?.key ?? null, placed, `${hook}: read again, and the person is where the roster says`);
  }
});
