// A request names its workspace as one string, and as nothing else (src/utils/tenant-param.ts).
//
// Strapi parses the query with qs, so `?tenant[]=globex` reaches a route as the array ["globex"], `?tenant=a&tenant=b` as ["a","b"] and
// `?tenant[x]=y` as an object, and qs reads no more than 1,000 parameters of a query. Every reader of ?tenant= (the tenant middleware, the
// dashboard's two routes, the console's five, the public resolve and assist routes) reads one string, and a workspace named in any other
// form is a workspace nobody has: decision D9, a list reads empty and a write is a 404.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { requestedTenant, tenantParam, keyOf, NO_SUCH_WORKSPACE } from '../src/utils/tenant-param';
import tenantMiddleware, { invalidateTenantCache } from '../src/middlewares/tenant';
import analytics from '../src/api/analytics/controllers/analytics';
import consoleController from '../src/api/console/controllers/console';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { parseAsStrapi, padding } from './support/strapi-query';

const SUPER = 1, SCHEDULER = 7;
const ACCOUNTS = { [SUPER]: ['strapi-super-admin'], [SCHEDULER]: ['strapi-super-admin'] };
const rows = () => [
  { id: 3, key: 'acme', name: 'ACME', active: true, engine: 'strapi', domains: ['acme.example'], adminEmails: ['ann@acme.test'], brand: { primaryColor: '#111111' }, contact: {}, customRoleAssignments: {} },
  { id: 40, key: 'globex', name: 'GLOBEX', active: true, engine: 'strapi', domains: ['globex.example'], adminEmails: ['gil@globex.test'], brand: { primaryColor: '#222222' }, contact: {}, customRoleAssignments: {} },
];
const TYPES = ['article', 'service', 'job', 'faq', 'download', 'ebook', 'gallery', 'banner', 'video', 'award', 'popup', 'poll', 'landing', 'complaint', 'application', 'registration', 'consent-log', 'audit-log', 'contact-message'];
const others = Object.fromEntries(TYPES.map((t) => [`api::${t}.${t}`, []]));
const world = () => fakeStrapi(rows(), { accounts: ACCOUNTS, others });
const never = (f: ReturnType<typeof world>) => f.counts.length + f.queries.length;

beforeEach(() => { invalidateAdminTenants(); invalidateTenantCache(); });

// every form in which a request can name globex, and the ones that do not
const NAMES_NOBODY: [string, string][] = [
  ['an array: tenant[]=globex', 'tenant[]=globex'],
  ['an array of one empty string: tenant[]=', 'tenant[]='],
  ['an array by repetition: tenant=globex&tenant=acme', 'tenant=globex&tenant=acme'],
  ['an array with an index: tenant[0]=globex', 'tenant[0]=globex'],
  ['an object: tenant[key]=globex', 'tenant[key]=globex'],
  ['an object, deeper: tenant[a][b]=globex', 'tenant[a][b]=globex'],
  ['the array in a long query, with a plain tenant= last (past the 1,000th parameter)', `tenant[]=globex&${padding(999)}&tenant=acme`],
];

test('what the parser hands a route: an array, an object, and nothing past the 1,000th parameter', () => {
  assert.deepEqual(parseAsStrapi('tenant=globex').tenant, 'globex');
  assert.deepEqual(parseAsStrapi('tenant[]=globex').tenant, ['globex']);
  assert.deepEqual(parseAsStrapi('tenant[]=globex&tenant=acme').tenant, ['globex', 'acme']);
  assert.deepEqual(parseAsStrapi('tenant[key]=globex').tenant, { key: 'globex' });
  assert.deepEqual(parseAsStrapi(`tenant[]=globex&${padding(999)}&tenant=acme`).tenant, ['globex'], 'the 1,001st parameter is not there at all');
  assert.deepEqual(parseAsStrapi(`tenant[]=globex&${padding(100)}&tenant=acme`).tenant, ['globex', 'acme']);
});

test('?tenant= and X-Tenant name a workspace as one string; any other form names none', () => {
  assert.deepEqual(requestedTenant({ tenant: 'GlobeX' }), { key: 'globex', malformed: false });
  assert.deepEqual(requestedTenant({}, 'ACME'), { key: 'acme', malformed: false });
  assert.deepEqual(requestedTenant({ tenant: 'globex' }, 'acme'), { key: 'globex', malformed: false }, 'the query first, as ever');
  assert.deepEqual(requestedTenant({ tenant: '' }, 'acme'), { key: 'acme', malformed: false }, 'an empty value names none: the header is read');
  assert.deepEqual(requestedTenant({ tenant: null }, 'acme'), { key: 'acme', malformed: false }, 'a bare ?tenant names none');
  assert.deepEqual(requestedTenant({}), { key: '', malformed: false });
  assert.deepEqual(requestedTenant(undefined), { key: '', malformed: false });
  for (const [what, qs] of NAMES_NOBODY) {
    const q = parseAsStrapi(qs);
    assert.deepEqual(requestedTenant(q), { key: '', malformed: true }, what);
    assert.deepEqual(requestedTenant(q, 'acme'), { key: '', malformed: true }, `${what}: and the header does not stand in for it`);
    assert.equal(keyOf(requestedTenant(q)), NO_SUCH_WORKSPACE, what);
  }
  assert.deepEqual(requestedTenant({}, ['acme', 'globex']), { key: '', malformed: true }, 'a header that came as a list');
  assert.deepEqual(tenantParam({ tenant: 'acme' }), { key: 'acme', malformed: false });
  assert.match(NO_SUCH_WORKSPACE, /^[^a-z0-9-]/, 'nobody can have it as a key');
});

/** a request as the tenant middleware sees it, the query parsed as Strapi parses it */
async function middlewareSays(f: ReturnType<typeof world>, qs: string, header: Record<string, string> = {}) {
  const ctx: any = { path: '/api/analytics/summary', query: parseAsStrapi(qs), request: { header }, state: {} };
  await tenantMiddleware({}, { strapi: f.strapi })(ctx, async () => {});
  return ctx.state;
}

test('the tenant middleware: a workspace named in a form that is not one string is unknown, whatever else the request says', async () => {
  for (const [what, qs] of NAMES_NOBODY) {
    for (const header of [{}, { 'x-tenant': 'acme' }, { host: 'acme.example' }]) {
      const s = await middlewareSays(world(), qs, header);
      assert.equal(s.tenantUnknown, true, `${what} ${JSON.stringify(header)}`);
      assert.equal(s.tenantKey, NO_SUCH_WORKSPACE, what);
      assert.equal(s.tenantId, null, what);
    }
  }
  // and a name that is one string names its workspace
  assert.deepEqual(await middlewareSays(world(), 'tenant=globex'), { tenantKey: 'globex', tenantId: 40 });
  assert.deepEqual(await middlewareSays(world(), '', { 'x-tenant': 'GLOBEX' }), { tenantKey: 'globex', tenantId: 40 });
  assert.deepEqual(await middlewareSays(world(), 'tenant=nosuch'), { tenantKey: 'nosuch', tenantId: null, tenantUnknown: true });
  assert.deepEqual(await middlewareSays(world(), ''), { tenantKey: 'acme', tenantId: 3 }, 'naming none still falls back to the default');
});

/** the dashboard's routes, for a request the real middleware has read, as the scheduler's token makes it */
async function dashboard(f: ReturnType<typeof world>, route: 'summary' | 'report', qs: string, header: Record<string, string> = {}) {
  const state = await middlewareSays(f, qs, header);
  const ctx = adminCtx(SCHEDULER, 'scheduler@webx.local', { query: { ...parseAsStrapi(qs), ...(route === 'report' ? { month: '2026-11' } : {}) }, header, state });
  ctx.path = `/api/analytics/${route}`;
  await asGlobal(f.strapi, () => analytics[route](ctx));
  return ctx;
}

test("the dashboard counts the workspace a Super Admin names as one string, and nobody's for any other form", async () => {
  for (const route of ['summary', 'report'] as const) {
    const named = world();
    const ok = await dashboard(named, route, 'tenant=globex');
    assert.equal(ok.status, 200, route);
    assert.ok(never(named) > 0, `${route}: a workspace named by one string is counted, as it always was`);
    for (const [what, qs] of NAMES_NOBODY) {
      const f = world();
      const ctx = await dashboard(f, route, qs);
      assert.equal(ctx.status, 404, `${route}, ${what}: ${JSON.stringify(ctx.body)}`);
      assert.equal(never(f), 0, `${route}, ${what}: nothing was counted or read`);
    }
  }
});

test("the console's five routes read ?tenant= as one string: any other form is a workspace nobody has, and nothing is read from or written to one", async () => {
  for (const [what, qs] of NAMES_NOBODY) {
    const f = world();
    await asGlobal(f.strapi, async () => {
      const query = parseAsStrapi(qs);
      const branding = adminCtx(SCHEDULER, 'scheduler@webx.local', { query, body: { brand: { primaryColor: '#abcdef' } } });
      await consoleController.updateBranding(branding);
      assert.equal(branding.status, 403, `branding, ${what}`);
      const roster = adminCtx(SCHEDULER, 'scheduler@webx.local', { query, body: { adminEmails: ['someone@else.test'] } });
      await consoleController.updateUsers(roster);
      assert.equal(roster.status, 403, `users PUT, ${what}`);
      const people = adminCtx(SCHEDULER, 'scheduler@webx.local', { query });
      await consoleController.users(people);
      assert.equal(people.status, 403, `users GET, ${what}`);
      const sheet = adminCtx(SCHEDULER, 'scheduler@webx.local', { query: { ...query, type: 'application' } });
      await consoleController.exportData(sheet);
      assert.equal(sheet.status, 404, `export, ${what}: not every workspace's submissions in its place`);
      assert.equal(sheet.sent['Content-Disposition'], undefined, `export, ${what}: no file`);
    });
    assert.deepEqual(f.writes, [], `${what}: nothing was written`);
  }
  // one string names the workspace, as it did
  const f = world();
  await asGlobal(f.strapi, async () => {
    const branding = adminCtx(SCHEDULER, 'scheduler@webx.local', { query: parseAsStrapi('tenant=globex'), body: { brand: { primaryColor: '#abcdef' } } });
    await consoleController.updateBranding(branding);
    assert.equal(branding.status, 200, JSON.stringify(branding.body));
    assert.equal(branding.body.tenant, 'globex');
    const sheet = adminCtx(SCHEDULER, 'scheduler@webx.local', { query: { ...parseAsStrapi('tenant=globex'), type: 'application' } });
    await consoleController.exportData(sheet);
    assert.match(sheet.sent['Content-Disposition'], /application-globex\.xlsx/);
    const all = adminCtx(SCHEDULER, 'scheduler@webx.local', { query: { type: 'application' } });
    await consoleController.exportData(all);
    assert.match(all.sent['Content-Disposition'], /application-all\.xlsx/, 'naming none is still every workspace for a Super Admin without acting headers');
  });
});

test('no route reads the workspace from the query by itself: every reader of ?tenant= is the helper', () => {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
  const readers = /\bquery\??\.tenant\b|\bquery\??\[\s*['"]tenant['"]\s*\]|\{[^}]*\btenant\b[^}]*\}\s*=\s*(?:ctx\.)?(?:request\.)?query\b/;
  const found = walk(join(__dirname, '..', 'src')).filter((f) => !f.endsWith('tenant-param.ts') && readers.test(readFileSync(f, 'utf8')));
  assert.deepEqual(found, [], 'a file that reads ?tenant= itself instead of through utils/tenant-param.ts');
});
