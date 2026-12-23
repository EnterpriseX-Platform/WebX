// A Super Admin's request that carries webx-control's acting headers is for the one workspace they name (src/utils/admin-scope.ts, actingHold).
//
// Studio calls the engine for a person signed in through webx-control with the shared account's credential (the scheduler's, a Super
// Admin) and says who it is for in X-WebX-Acting (webx-control's signed token) and the two unsigned headers beside it. A Super Admin's own
// request names its workspace with ?tenant=, X-Tenant or the Host. A request made for a person is for the workspace the headers name,
// whatever else it says; a request that names another one is refused; and the lists it is shown (the dashboard's workspaces, the
// console's context, the console's accounts) hold that workspace only. A request with no acting header is the account's own.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import analytics from '../src/api/analytics/controllers/analytics';
import consoleController from '../src/api/console/controllers/console';
import mediaMeta from '../src/api/media-meta/controllers/media-meta';
import tenantMiddleware, { invalidateTenantCache } from '../src/middlewares/tenant';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { actingHeaders, actingToken, engineChecksActingTokens } from './support/acting-token';
import { parseAsStrapi, padding } from './support/strapi-query';

const SUPER = 1, EDITOR = 2, SCHEDULER = 7;
const ACCOUNTS = { [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [SCHEDULER]: ['strapi-super-admin'] };
const EMAILS = { [SUPER]: 'ops@x.test', [EDITOR]: 'ann@acme.test', [SCHEDULER]: 'scheduler@webx.local' };
let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

const rows = () => [
  { id: 3, key: 'acme', name: 'ACME', active: true, engine: 'strapi', domains: ['acme.example'], adminEmails: ['ann@acme.test'], analytics: { gtag: 'G-ACME' }, brand: { primaryColor: '#111111' }, contact: { phone: '1' }, customRoleAssignments: {} },
  { id: 40, key: 'globex', name: 'GLOBEX', active: true, engine: 'strapi', domains: ['globex.example'], adminEmails: ['gil@globex.test'], analytics: { gtag: 'G-GLOBEX' }, brand: { primaryColor: '#222222' }, contact: { phone: '2' }, customRoleAssignments: {} },
];
const TYPES = ['article', 'service', 'job', 'faq', 'download', 'ebook', 'gallery', 'banner', 'video', 'award', 'popup', 'poll', 'landing', 'complaint', 'application', 'registration', 'consent-log', 'audit-log', 'contact-message'];
const others = Object.fromEntries(TYPES.map((t) => [`api::${t}.${t}`, []]));
const world = () => fakeStrapi(rows(), { accounts: ACCOUNTS, emails: EMAILS, others });
type World = ReturnType<typeof world>;
const never = (f: World) => f.counts.length + f.queries.length;

beforeEach(() => { invalidateAdminTenants(); invalidateTenantCache(); });

type Over = { qs?: string; query?: Record<string, any>; header?: Record<string, string>; account?: [number, string] };

/** the routes whose workspace a Super Admin's request names: what each is asked, and the workspaces each was for */
const ROUTES: Record<string, { run: (f: World, ctx: any) => Promise<void>; query?: Record<string, any>; body?: any; served: (ctx: any) => string[]; writes: boolean }> = {
  summary: { run: (_f, ctx) => analytics.summary(ctx), served: (c) => [c.body.scope], writes: false },
  report: { run: (_f, ctx) => analytics.report(ctx), query: { month: '2026-11' }, served: (c) => [/monthly-report-(.+)-2026-11\.xlsx/.exec(c.sent['Content-Disposition'])![1]], writes: false },
  context: { run: (_f, ctx) => consoleController.context(ctx), served: (c) => c.body.tenants.map((t: any) => t.key), writes: false },
  branding: { run: (_f, ctx) => consoleController.updateBranding(ctx), body: { brand: { primaryColor: '#abcdef' } }, served: (c) => [c.body.tenant], writes: true },
  export: { run: (_f, ctx) => consoleController.exportData(ctx), query: { type: 'application' }, served: (c) => [/application-(.+)\.xlsx/.exec(c.sent['Content-Disposition'])![1]], writes: false },
  users: { run: (_f, ctx) => consoleController.users(ctx), served: (c) => [c.body.tenant.key], writes: false },
  usersPut: { run: (_f, ctx) => consoleController.updateUsers(ctx), body: { adminEmails: ['new@somewhere.test'] }, served: (c) => [c.body.tenant], writes: true },
};
type Route = keyof typeof ROUTES;

/** one request to a route, made through the tenant middleware where the route reads what it decides (the dashboard's) */
async function ask(f: World, route: Route, o: Over = {}) {
  const r = ROUTES[route];
  const [id, email] = o.account ?? [SCHEDULER, 'scheduler@webx.local'];
  const query = { ...(o.qs !== undefined ? parseAsStrapi(o.qs) : (o.query ?? {})), ...(r.query ?? {}) };
  const header = o.header ?? {};
  const ctx: any = adminCtx(id, email, { query, header, ...(r.body ? { body: r.body } : {}) });
  ctx.path = '/api/' + (route === 'summary' || route === 'report' ? 'analytics/' + route : 'console/' + route);
  await asGlobal(f.strapi, async () => {
    await tenantMiddleware({}, { strapi: f.strapi })(ctx, async () => {});
    await r.run(f, ctx);
  });
  return ctx;
}

const ACME = actingHeaders('acme', 'editor');
const ALL = Object.keys(ROUTES) as Route[];

test('a request made for a person is for the workspace the token names, however it is made: naming it, naming none, or arriving at another workspace\'s Host', async () => {
  for (const route of ALL) {
    for (const [what, over] of [
      ['naming none', {}],
      ['naming acme by ?tenant=', { query: { tenant: 'acme' } }],
      ['naming acme by X-Tenant', { header: { ...ACME, 'x-tenant': 'acme' } }],
      ["at globex's Host, naming none", { header: { ...ACME, host: 'globex.example' } }],
    ] as [string, Over][]) {
      const f = world();
      const ctx = await ask(f, route, { header: ACME, ...over });
      assert.equal(ctx.status, 200, `${route}, ${what}: ${JSON.stringify(ctx.body)}`);
      assert.deepEqual(ROUTES[route].served(ctx), ['acme'], `${route}, ${what}: acme's, not globex's and not every workspace's`);
      if (ROUTES[route].writes) assert.deepEqual(f.writes.map((w) => w.id), [3], `${route}, ${what}: only acme's record was written`);
    }
  }
});

test('and a request that names another workspace is refused, in every form that can name one, with nothing read, counted or written', async () => {
  const forms: [string, Over][] = [
    ['?tenant=globex', { query: { tenant: 'globex' } }],
    ['X-Tenant: globex', { header: { ...ACME, 'x-tenant': 'globex' } }],
    ['?tenant=nosuch', { query: { tenant: 'nosuch' } }],
    ['?tenant[]=globex', { qs: 'tenant[]=globex' }],
    ['?tenant[]=globex, the pin last in a query of 1,000 parameters (the 1,001st is not read)', { qs: `tenant[]=globex&${padding(999)}&tenant=acme` }],
    ['?tenant=acme&tenant=globex', { qs: 'tenant=acme&tenant=globex' }],
    ['?tenant[key]=acme', { qs: 'tenant[key]=acme' }],
  ];
  for (const route of ALL) {
    for (const [what, over] of forms) {
      const f = world();
      const ctx = await ask(f, route, { header: ACME, ...over });
      assert.equal(ctx.status, 403, `${route}, ${what}: ${JSON.stringify(ctx.body)}`);
      assert.equal(ctx.sent['Content-Disposition'], undefined, `${route}, ${what}: no file`);
      assert.equal(never(f), 0, `${route}, ${what}: nothing was counted or read`);
      assert.deepEqual(f.writes, [], `${route}, ${what}: nothing was written`);
    }
  }
});

test('the lists it is shown hold the one workspace: the dashboard\'s workspaces, the console\'s context, the console\'s accounts, the export', async () => {
  const f = world();
  const summary = await ask(f, 'summary', { header: ACME });
  assert.deepEqual(summary.body.tenants, [{ key: 'acme', name: 'ACME' }], "acme's alone, not the switcher's every workspace");
  assert.equal(summary.body.externalAnalytics.gtag, 'G-ACME');
  const context = await ask(f, 'context', { header: ACME });
  assert.deepEqual(context.body.tenants.map((t: any) => t.key), ['acme']);
  assert.deepEqual([context.body.admin.email, context.body.admin.isSuper], ['ann@acme.test', false], 'the person the token names, not the scheduler');
  const users = await ask(f, 'users', { header: ACME });
  assert.deepEqual(users.body.users.map((u: any) => u.email), ['ann@acme.test'], "acme's roster's accounts, not every account the engine has");
  assert.equal(users.body.isSuper, false);
  const sheet = await ask(f, 'export', { header: ACME });
  assert.match(sheet.sent['Content-Disposition'], /application-acme\.xlsx/, 'never every workspace together');
});

test("a token for a workspace that nobody has serves nothing: no other workspace's data, no file and no write, and the export does not turn into every workspace's", async () => {
  const NOBODY = actingHeaders('nosuch', 'editor');
  const expected: Record<Route, number> = { summary: 404, report: 404, context: 200, branding: 403, export: 404, users: 403, usersPut: 403 };
  for (const route of ALL) {
    const f = world();
    const ctx = await ask(f, route, { header: NOBODY });
    assert.equal(ctx.status, expected[route], `${route}: ${JSON.stringify(ctx.body)}`);
    assert.equal(ctx.sent['Content-Disposition'], undefined, `${route}: no file`);
    assert.equal(never(f), 0, `${route}: nothing was counted or read`);
    assert.deepEqual(f.writes, [], `${route}: nothing was written`);
    if (route === 'context') assert.deepEqual(ctx.body.tenants, [], 'the console lists no workspace');
  }
});

test('a token that is not good holds nothing and serves nothing: another key\'s, an expired one, another audience\'s, not a token, headers that disagree with it', async () => {
  const good = actingHeaders('acme', 'editor');
  const cases: [string, Record<string, string>][] = [
    ['signed by a key webx-control did not publish', { ...good, 'x-webx-acting': actingToken('acme', 'editor', {}, 'other') }],
    ['expired', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { nbf: 1_000_000, exp: 1_000_060 }) }],
    ["for Studio's own audience", { ...good, 'x-webx-acting': actingToken('acme', 'editor', { aud: 'webx-studio' }) }],
    ['not a token', { ...good, 'x-webx-acting': 'not.a.token' }],
    ["old headers naming another workspace beside acme's token", { ...good, 'x-webx-acting-tenant': 'globex' }],
    ['old headers naming another person beside the token', { ...good, 'x-webx-acting-email': 'someone@else.test' }],
  ];
  for (const route of ALL) {
    for (const [what, header] of cases) {
      const f = world();
      const ctx = await ask(f, route, { header, query: { tenant: 'acme' } });
      assert.equal(ctx.status, 403, `${route}, ${what}: ${JSON.stringify(ctx.body)}`);
      assert.equal(never(f), 0, `${route}, ${what}`);
      assert.deepEqual(f.writes, [], `${route}, ${what}`);
    }
  }
  // and an engine that has no way to check a token (WEBX_CONTROL_URL or WEBX_CONTROL_ENGINE_TOKEN not set) serves a request that carries one to nobody
  const was = process.env.WEBX_CONTROL_ENGINE_TOKEN;
  delete process.env.WEBX_CONTROL_ENGINE_TOKEN;
  try {
    for (const route of ALL) {
      const f = world();
      const ctx = await ask(f, route, { header: good, query: { tenant: 'acme' } });
      assert.equal(ctx.status, 403, route);
      assert.equal(never(f), 0, route);
      assert.deepEqual(f.writes, [], route);
    }
  } finally { process.env.WEBX_CONTROL_ENGINE_TOKEN = was; }
});

test('the unsigned headers, with no token, hold the request to the workspace they name too: and name none, or an invalid one, and it is refused', async () => {
  const old = (tenant: string | undefined, email = 'ann@acme.test') => ({ 'x-webx-acting-email': email, ...(tenant === undefined ? {} : { 'x-webx-acting-tenant': tenant }) });
  for (const route of ALL) {
    const f = world();
    const held = await ask(f, route, { header: old('acme') });
    assert.equal(held.status, 200, `${route}: ${JSON.stringify(held.body)}`);
    assert.deepEqual(ROUTES[route].served(held), ['acme'], route);
    for (const [what, header, query] of [
      ['naming globex', old('acme'), { tenant: 'globex' }],
      ['the person only, no workspace', old(undefined), {}],
      ['a key that is no key', old('Acme!'), {}],
      ['a workspace and no person, naming another', { 'x-webx-acting-tenant': 'acme' }, { tenant: 'globex' }],
    ] as [string, Record<string, string>, Record<string, any>][]) {
      const g = world();
      const ctx = await ask(g, route, { header, query });
      assert.equal(ctx.status, 403, `${route}, ${what}`);
      assert.equal(never(g), 0, `${route}, ${what}`);
      assert.deepEqual(g.writes, [], `${route}, ${what}`);
    }
  }
});

test("the scheduler's own calls, with no acting header, are the account's own: they name the workspace, and name none for every workspace together", async () => {
  const f = world();
  for (const route of ['summary', 'report', 'branding', 'export', 'users', 'usersPut'] as Route[]) {
    const g = world();
    const ctx = await ask(g, route, { query: { tenant: 'globex' } });
    assert.equal(ctx.status, 200, `${route}: ${JSON.stringify(ctx.body)}`);
    assert.deepEqual(ROUTES[route].served(ctx), ['globex'], route);
  }
  const all = await ask(f, 'summary');
  assert.equal(all.body.scope, 'acme', "naming none through the middleware is the default workspace's (as it always was)");
  assert.deepEqual(all.body.tenants.map((t: any) => t.key), ['acme', 'globex'], 'and the switcher lists every workspace');
  const context = await ask(f, 'context');
  assert.deepEqual(context.body.tenants.map((t: any) => t.key), ['acme', 'globex']);
  assert.equal(context.body.admin.isSuper, true);
  const everyone = await ask(f, 'export');
  assert.match(everyone.sent['Content-Disposition'], /application-all\.xlsx/);
  const accounts = await ask(f, 'users', { query: { tenant: 'globex' } });
  assert.equal(accounts.body.isSuper, true);
  assert.deepEqual(accounts.body.users.map((u: any) => u.email).sort(), Object.values(EMAILS).sort(), 'every account the engine has');
});

test("a Super Admin's own account is held the same when it carries the headers (an operator is no exception), and an account that is no Super Admin is placed by its roster", async () => {
  const operator: [number, string] = [SUPER, 'ops@x.test'];
  for (const route of ['summary', 'report', 'branding', 'export', 'users'] as Route[]) {
    const f = world();
    const named = await ask(f, route, { account: operator, header: ACME, query: { tenant: 'globex' } });
    assert.equal(named.status, 403, route);
    assert.equal(never(f), 0, route);
    const own = await ask(world(), route, { account: operator, header: ACME, query: { tenant: 'acme' } });
    assert.deepEqual(ROUTES[route].served(own), ['acme'], route);
  }
  // an Editor listed by acme: the headers are no identity for them (their own session scopes them), the workspace is the roster's
  for (const route of ['summary', 'report'] as Route[]) {
    const f = world();
    const ctx = await ask(f, route, { account: [EDITOR, 'ann@acme.test'], header: actingHeaders('globex', 'editor'), query: { tenant: 'globex' } });
    assert.equal(ctx.status, 200, `${route}: ${JSON.stringify(ctx.body)}`);
    assert.deepEqual(ROUTES[route].served(ctx), ['acme'], `${route}: acme's, the roster's, whatever the headers say`);
  }
});

test("the media library places a call by the roster or by webx-control's token and by nothing else: the scheduler, on no roster, gets nothing without the token, with the unsigned headers or without", async () => {
  const files = [
    { id: 1, documentId: 'file-acme', name: 'acme.png', tenant: 3, createdBy: null },
    { id: 2, documentId: 'file-globex', name: 'globex.png', tenant: 40, createdBy: null },
  ];
  const library = () => fakeStrapi(rows(), { accounts: ACCOUNTS, emails: EMAILS, others, files });
  const oldHeaders = { 'x-webx-acting-email': 'ann@acme.test', 'x-webx-acting-tenant': 'acme' };
  for (const header of [{}, oldHeaders]) {
    await asGlobal(library().strapi, async () => {
      const list = adminCtx(SCHEDULER, 'scheduler@webx.local', { header, query: { tenant: 'acme' } });
      await mediaMeta.list(list);
      assert.equal(list.status, 403, JSON.stringify(Object.keys(header)));
    });
  }
  // the token places the call in the workspace it names, whatever else the request says, and a request that names another is refused
  await asGlobal(library().strapi, async () => {
    for (const query of [{}, { tenant: 'acme' }]) {
      const own = adminCtx(SCHEDULER, 'scheduler@webx.local', { header: ACME, query });
      await mediaMeta.list(own);
      assert.deepEqual(own.body.data.map((x: any) => x.documentId), ['file-acme'], JSON.stringify(query));
    }
    const other = adminCtx(SCHEDULER, 'scheduler@webx.local', { header: ACME, query: { tenant: 'globex' } });
    await mediaMeta.list(other);
    assert.equal(other.status, 403);
  });
});
