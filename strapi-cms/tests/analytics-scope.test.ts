// The dashboard's routes (src/api/analytics: summary and the monthly report): which workspace they count.
//
// They are admin-only (a Bearer admin session), and took the workspace from the request: ?tenant=, X-Tenant or the Host, which the tenant
// middleware reads for every /api/ request. So an Author of one workspace who named another read its counts of published content,
// submissions and cookie choices, its top article titles, its polls and votes, its last ten audit rows with its administrators' addresses,
// its analytics settings, and the keys and names of the workspaces (independent read of the fourth round, 18 Dec 2026, P1). Anyone who is
// no Super Admin now counts the one workspace the engine places them in, whatever the request names.
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import analytics from '../src/api/analytics/controllers/analytics';
import tenantMiddleware, { invalidateTenantCache } from '../src/middlewares/tenant';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { actingHeaders, actingToken, engineChecksActingTokens } from './support/acting-token';

const SUPER = 1, EDITOR = 2, AUTHOR = 3;
// the service accounts: a workspace's own (svc-<key>@svc.webx.internal, an Editor on no roster), a Super Admin's role given to one by
// mistake, the scheduler as the seed makes it (a Super Admin) and as an install may have made it (an Editor)
const SVC_ACME = 4, SVC_GLOBEX = 5, SVC_GLOBEX_SUPER = 6, SCHEDULER = 7, SHARED_EDITOR = 8;
const ACCOUNTS = {
  [SUPER]: ['strapi-super-admin'], [EDITOR]: ['strapi-editor'], [AUTHOR]: ['strapi-author'],
  [SVC_ACME]: ['strapi-editor'], [SVC_GLOBEX]: ['strapi-editor'], [SVC_GLOBEX_SUPER]: ['strapi-super-admin'],
  [SCHEDULER]: ['strapi-super-admin'], [SHARED_EDITOR]: ['strapi-editor'],
};
const SVC = { acme: 'svc-acme@svc.webx.internal', globex: 'svc-globex@svc.webx.internal' };
let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());

/** acme (number 3, the lowest, so the default workspace) and globex (number 40); p@x.test is on both rosters, so the engine places them in
 * globex. `active: false` for every workspace is an engine whose tenant middleware finds none. */
function rows(active = true) {
  return [
    { id: 3, key: 'acme', name: 'ACME', active, domains: ['acme.example'], adminEmails: ['p@x.test', 'ann@acme.test', 'ava@acme.test'], analytics: { ga4PropertyId: '', gtag: 'G-ACME' }, customRoleAssignments: {} },
    { id: 40, key: 'globex', name: 'GLOBEX', active, domains: ['globex.example'], adminEmails: ['p@x.test', 'gil@globex.test'], analytics: { ga4PropertyId: '', gtag: 'G-GLOBEX' }, customRoleAssignments: {} },
  ];
}
const TYPES = [
  'article', 'service', 'job', 'faq', 'download', 'ebook', 'gallery', 'banner', 'video', 'award', 'popup', 'poll', 'landing',
  'complaint', 'application', 'registration', 'consent-log', 'audit-log',
];
const others = Object.fromEntries(TYPES.map((t) => [`api::${t}.${t}`, []]));
const world = (active = true) => fakeStrapi(rows(active), { accounts: ACCOUNTS, others });

/** a request as the tenant middleware leaves it when the caller names `key` (the workspace it sets is the one named) */
const naming = (key: string | undefined) => (key ? { query: { tenant: key }, state: { tenantKey: key, tenantId: key === 'acme' ? 3 : 40 } } : {});

/** every workspace id a count or a read of a type that has one was narrowed to */
const scopedTo = (f: ReturnType<typeof world>) => new Set([
  ...f.counts.map((c) => c.where?.tenant),
  ...f.queries.filter((q) => q.uid !== 'api::audit-log.audit-log').map((q) => q.q.where?.tenant),
]);

beforeEach(() => { invalidateAdminTenants(); invalidateTenantCache(); });

/** The request as the engine sees it at the controller: the real tenant middleware first decides what the request is for (the workspace it
 * names by ?tenant= or X-Tenant, else the one its Host belongs to, else the default workspace, the lowest number or WEBX_DEFAULT_TENANT,
 * and none at all when no workspace is active) and leaves it in `ctx.state`, which is all the controller used to read. */
async function through(f: ReturnType<typeof world>, ctx: any, route: 'summary' | 'report') {
  ctx.path = `/api/analytics/${route}`;
  await tenantMiddleware({}, { strapi: f.strapi })(ctx, async () => {});
  return ctx;
}

/** the query the report asks for; and how much was counted or read (nothing, where a request is refused) */
const month = (route: 'summary' | 'report') => (route === 'report' ? { month: '2026-11' } : {});
const never = (f: ReturnType<typeof world>) => f.counts.length + f.queries.length;

test('an Author or an Editor who names another workspace counts their own: the counts, the titles, the polls, the audit rows and the settings', async () => {
  for (const [account, email] of [[AUTHOR, 'ava@acme.test'], [EDITOR, 'ann@acme.test']] as const) {
    const f = world();
    await asGlobal(f.strapi, async () => {
      const ctx = adminCtx(account, email, naming('globex'));
      await analytics.summary(ctx);
      assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
      assert.equal(ctx.body.scope, 'acme', email);
      assert.deepEqual([...scopedTo(f)], [3], 'everything counted or read was narrowed to acme, and to nothing else');
      assert.ok(f.queries.some((q) => q.uid === 'api::audit-log.audit-log' && q.q.where?.tenantKey === 'acme'), "the audit rows are acme's");
      assert.equal(ctx.body.externalAnalytics.gtag, 'G-ACME', "acme's settings, not globex's");
      assert.deepEqual(ctx.body.tenants, [{ key: 'acme', name: 'ACME' }], 'and the list of workspaces is theirs alone');
    });
  }
});

test("the monthly report is the same: the workbook is the person's own workspace's, whatever the request names", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(AUTHOR, 'ava@acme.test', { ...naming('globex'), query: { tenant: 'globex', month: '2026-11' } });
    await analytics.report(ctx);
    assert.equal(ctx.status, 200);
    assert.match(ctx.sent['Content-Disposition'], /monthly-report-acme-2026-11\.xlsx/);
    assert.deepEqual([...scopedTo(f)], [3]);
    assert.ok(f.queries.some((q) => q.uid === 'api::audit-log.audit-log' && q.q.where?.tenantKey === 'acme'));
  });
});

test('a person two workspaces list counts the newest, as everywhere else in the engine', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const ctx = adminCtx(EDITOR, 'p@x.test', naming('acme'));
    await analytics.summary(ctx);
    assert.equal(ctx.body.scope, 'globex');
    assert.deepEqual([...scopedTo(f)], [40]);
  });
});

test('an account no workspace lists counts nothing, and one taken off the roster in the last half minute is no longer served', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const stranger = adminCtx(EDITOR, 'stranger@x.test', naming('acme'));
    await analytics.summary(stranger);
    assert.equal(stranger.status, 403);
    assert.equal(f.counts.length + f.queries.length, 0, 'nothing was counted or read');
    const first = adminCtx(AUTHOR, 'ava@acme.test');
    await analytics.summary(first);
    assert.equal(first.status, 200);
    f.rows[0].adminEmails = ['p@x.test', 'ann@acme.test'];
    const later = adminCtx(AUTHOR, 'ava@acme.test');
    await analytics.report(later);
    assert.equal(later.status, 403, 'the engine'+"'"+'s map still names acme: the roster as it is now does not');
  });
});

// What this one tests: the controller on a request the tenant middleware has NOT been run on (as the other tests' `through` runs it), so
// `ctx.state` names no workspace: a Super Admin is then counted for the one the state names, for every workspace together when it names
// none, and refused for one nobody has. Through the middleware a request that names none is for the Host's or the default workspace, which
// the test after this one checks.
test('a Super Admin whose request carries the workspace in its state is counted for it, for every workspace where the state names none (the middleware is skipped here), and refused for one nobody has', async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const named = adminCtx(SUPER, 'ops@x.test', naming('globex'));
    await analytics.summary(named);
    assert.equal(named.body.scope, 'globex');
    assert.deepEqual([...scopedTo(f)], [40]);
    assert.equal(named.body.externalAnalytics.gtag, 'G-GLOBEX');
    const none = adminCtx(SUPER, 'ops@x.test');
    await analytics.summary(none);
    assert.equal(none.body.scope, 'all');
    assert.deepEqual(none.body.tenants.map((t: any) => t.key), ['acme', 'globex'], 'the switcher lists every workspace');
    const unknown = adminCtx(SUPER, 'ops@x.test', { state: { tenantKey: 'nosuch', tenantUnknown: true }, query: { tenant: 'nosuch' } });
    await analytics.summary(unknown);
    assert.equal(unknown.status, 404);
  });
});

test("through the real tenant middleware a Super Admin who names none is counted for the workspace the Host belongs to, else the default one", async () => {
  const cases: [string, Record<string, any>, string, string?][] = [
    ['names none: the default workspace is the lowest number, acme', {}, 'acme'],
    ['names none: the configured default workspace is globex', {}, 'globex', 'globex'],
    ["names none: its Host is globex's", { header: { host: 'globex.example:1337' } }, 'globex'],
    ['names globex', { query: { tenant: 'globex' } }, 'globex'],
  ];
  const before = process.env.WEBX_DEFAULT_TENANT;
  try {
    for (const [why, request, expected, configured] of cases) {
      for (const route of ['summary', 'report'] as const) {
        if (configured) process.env.WEBX_DEFAULT_TENANT = configured; else delete process.env.WEBX_DEFAULT_TENANT;
        invalidateTenantCache();
        const f = world();
        await asGlobal(f.strapi, async () => {
          const ctx = await through(f, adminCtx(SUPER, 'ops@x.test', { ...request, query: { ...(request.query || {}), ...month(route) } }), route);
          await analytics[route](ctx);
          assert.equal(ctx.status, 200, `${route}, ${why}: ${JSON.stringify(ctx.body)}`);
          assert.deepEqual([...scopedTo(f)], [expected === 'acme' ? 3 : 40], `${route}, ${why}: ${expected}'s, not every workspace's`);
          if (route === 'summary') assert.equal(ctx.body.scope, expected, why); else assert.match(ctx.sent['Content-Disposition'], new RegExp(`monthly-report-${expected}-2026-11\\.xlsx`), why);
        });
      }
    }
  } finally {
    if (before === undefined) delete process.env.WEBX_DEFAULT_TENANT; else process.env.WEBX_DEFAULT_TENANT = before;
  }
});

test("a request that names no workspace is for the default one, or its Host's, and the summary and the report still count the person's own", async () => {
  const cases: [number, string, string, Record<string, any>, string, string, string?][] = [
    // account, address, their own workspace, what the request carries, what the tenant middleware makes of it, why, a configured default
    [AUTHOR, 'gil@globex.test', 'globex', {}, 'acme', 'names none: the default workspace is the lowest number, acme'],
    [EDITOR, 'ann@acme.test', 'acme', {}, 'globex', 'names none: the configured default workspace is globex', 'globex'],
    [EDITOR, 'ann@acme.test', 'acme', { header: { host: 'globex.example:1337' } }, 'globex', "names none: its Host is globex's"],
    [AUTHOR, 'ava@acme.test', 'acme', { header: { 'x-tenant': 'globex' } }, 'globex', 'names globex by the header'],
    [AUTHOR, 'ava@acme.test', 'acme', { query: { tenant: 'globex' } }, 'globex', 'names globex by ?tenant='],
  ];
  const before = process.env.WEBX_DEFAULT_TENANT;
  try {
    for (const [account, email, own, request, middlewareSays, why, configured] of cases) {
      for (const route of ['summary', 'report'] as const) {
        const label = `${email}, ${route}, ${why}`;
        if (configured) process.env.WEBX_DEFAULT_TENANT = configured; else delete process.env.WEBX_DEFAULT_TENANT;
        invalidateTenantCache();
        const f = world();
        await asGlobal(f.strapi, async () => {
          const ctx = await through(f, adminCtx(account, email, { ...request, query: { ...(request.query || {}), ...(route === 'report' ? { month: '2026-11' } : {}) } }), route);
          assert.equal(ctx.state.tenantKey, middlewareSays, `${label}: the request is ${middlewareSays}'s by the time it reaches the controller`);
          await analytics[route](ctx);
          assert.equal(ctx.status, 200, label + ' ' + JSON.stringify(ctx.body));
          assert.deepEqual([...scopedTo(f)], [own === 'acme' ? 3 : 40], `${label}: everything counted or read is ${own}'s and nobody else's`);
          assert.ok(f.queries.some((q) => q.uid === 'api::audit-log.audit-log' && q.q.where?.tenantKey === own), `${label}: the audit rows are ${own}'s`);
          if (route === 'summary') {
            assert.equal(ctx.body.scope, own, label);
            assert.equal(ctx.body.externalAnalytics.gtag, own === 'acme' ? 'G-ACME' : 'G-GLOBEX', `${label}: ${own}'s settings`);
            assert.deepEqual(ctx.body.tenants, [{ key: own, name: own.toUpperCase() }], `${label}: the workspaces listed are theirs alone`);
          } else {
            assert.match(ctx.sent['Content-Disposition'], new RegExp(`monthly-report-${own}-2026-11\\.xlsx`), label);
          }
        });
      }
    }
  } finally {
    if (before === undefined) delete process.env.WEBX_DEFAULT_TENANT; else process.env.WEBX_DEFAULT_TENANT = before;
  }
});

test('where the tenant middleware finds no workspace at all the person still counts their own, and every workspace together is a Super Admin\'s alone', async () => {
  for (const route of ['summary', 'report'] as const) {
    const month = route === 'report' ? { query: { month: '2026-11' } } : {};
    const f = world(false); // no workspace is active: nothing is set for the request (as when the middleware's list could not be read)
    await asGlobal(f.strapi, async () => {
      const own = await through(f, adminCtx(AUTHOR, 'ava@acme.test', month), route);
      assert.deepEqual([own.state.tenantKey, own.state.tenantId], [undefined, undefined], 'the middleware names nothing for the request');
      await analytics[route](own);
      assert.equal(own.status, 200, route + ' ' + JSON.stringify(own.body));
      assert.deepEqual([...scopedTo(f)], [3], `${route}: acme's, not every workspace's`);
      assert.ok(f.queries.some((q) => q.uid === 'api::audit-log.audit-log' && q.q.where?.tenantKey === 'acme'), `${route}: the audit rows are acme's`);
      if (route === 'summary') assert.equal(own.body.scope, 'acme'); else assert.match(own.sent['Content-Disposition'], /monthly-report-acme-2026-11\.xlsx/);
    });
    const g = world(false);
    await asGlobal(g.strapi, async () => {
      const ops = await through(g, adminCtx(SUPER, 'ops@x.test', month), route);
      await analytics[route](ops);
      assert.equal(ops.status, 200);
      assert.deepEqual([...scopedTo(g)], [undefined], `${route}: a Super Admin's counts every workspace together, as documented`);
      if (route === 'summary') assert.equal(ops.body.scope, 'all'); else assert.match(ops.sent['Content-Disposition'], /monthly-report-all-2026-11\.xlsx/);
    });
  }
});


// ---- a workspace's own service account (C4 step 10): the workspace is the one webx-control's token names, and there is no other way to place it

test("a workspace's own service account counts the workspace webx-control's token names, when it is its own, whatever the request names", async () => {
  for (const route of ['summary', 'report'] as const) {
    for (const named of [undefined, 'globex'] as const) {
      const f = world();
      await asGlobal(f.strapi, async () => {
        const request = adminCtx(SVC_ACME, SVC.acme, { header: actingHeaders('acme', 'editor'), query: { ...(named ? { tenant: named } : {}), ...month(route) } });
        const ctx = await through(f, request, route);
        await analytics[route](ctx);
        const label = `${route}, naming ${named ?? 'none'}`;
        assert.equal(ctx.status, 200, label + ' ' + JSON.stringify(ctx.body));
        assert.deepEqual([...scopedTo(f)], [3], `${label}: everything counted or read is acme's and nobody else's`);
        assert.ok(f.queries.some((q) => q.uid === 'api::audit-log.audit-log' && q.q.where?.tenantKey === 'acme'), `${label}: the audit rows are acme's`);
        if (route === 'summary') {
          assert.equal(ctx.body.scope, 'acme', label);
          assert.equal(ctx.body.externalAnalytics.gtag, 'G-ACME', label);
          assert.deepEqual(ctx.body.tenants, [{ key: 'acme', name: 'ACME' }], label);
        } else {
          assert.match(ctx.sent['Content-Disposition'], /monthly-report-acme-2026-11\.xlsx/, label);
        }
      });
    }
  }
});

test("and counts nothing for another workspace's token, whoever the token is for, or for none", async () => {
  for (const route of ['summary', 'report'] as const) {
    for (const [what, account, header] of [
      ["globex's token on acme's account", [SVC_ACME, SVC.acme], actingHeaders('globex', 'editor')],
      ["acme's token on globex's account", [SVC_GLOBEX, SVC.globex], actingHeaders('acme', 'editor')],
      ["no token on acme's account", [SVC_ACME, SVC.acme], {}],
      ["no token on globex's account", [SVC_GLOBEX, SVC.globex], {}],
    ] as const) {
      const f = world();
      await asGlobal(f.strapi, async () => {
        const ctx = await through(f, adminCtx(account[0] as number, account[1] as string, { header: header as any, query: { tenant: 'acme', ...month(route) } }), route);
        await analytics[route](ctx);
        assert.equal(ctx.status, 403, `${route}, ${what}`);
        assert.equal(never(f), 0, `${route}, ${what}: nothing was counted or read`);
      });
    }
  }
});

test("a token that is not good places nobody: another key's, an expired one, one for another audience, and old headers that say something else", async () => {
  const good = actingHeaders('acme', 'editor');
  const cases: [string, Record<string, string>][] = [
    ['signed by a key webx-control did not publish', { ...good, 'x-webx-acting': actingToken('acme', 'editor', {}, 'other') }],
    ['expired', { ...good, 'x-webx-acting': actingToken('acme', 'editor', { nbf: 1_000_000, exp: 1_000_060 }) }],
    ["for Studio's own audience", { ...good, 'x-webx-acting': actingToken('acme', 'editor', { aud: 'webx-studio' }) }],
    ['not a token', { ...good, 'x-webx-acting': 'not.a.token' }],
    ["old headers naming another workspace beside acme's token", { ...good, 'x-webx-acting-tenant': 'globex' }],
    ["old headers naming another person beside the token", { ...good, 'x-webx-acting-email': 'someone@else.test' }],
    ['a token for a workspace the engine does not have, on an account whose name says so', { ...actingHeaders('ghost', 'editor') }],
  ];
  for (const [what, header] of cases) {
    const f = world();
    await asGlobal(f.strapi, async () => {
      const account = what.startsWith('a token for a workspace') ? [SVC_ACME, 'svc-ghost@svc.webx.internal'] : [SVC_ACME, SVC.acme];
      const ctx = await through(f, adminCtx(account[0] as number, account[1] as string, { header }), 'summary');
      await analytics.summary(ctx);
      assert.equal(ctx.status, 403, what);
      assert.equal(never(f), 0, what);
    });
  }
  // and an engine that has no way to check tokens (WEBX_CONTROL_URL or WEBX_CONTROL_ENGINE_TOKEN not set) believes none
  const token = process.env.WEBX_CONTROL_ENGINE_TOKEN;
  delete process.env.WEBX_CONTROL_ENGINE_TOKEN;
  try {
    const f = world();
    await asGlobal(f.strapi, async () => {
      const ctx = await through(f, adminCtx(SVC_ACME, SVC.acme, { header: good }), 'summary');
      await analytics.summary(ctx);
      assert.equal(ctx.status, 403);
    });
  } finally { process.env.WEBX_CONTROL_ENGINE_TOKEN = token; }
});

test("a workspace's own account is held to its token whatever role it was given: a Super Admin's too, and no roster places it", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    // globex's account that was made a Super Admin by mistake names no workspace of its own choosing
    const bare = await through(f, adminCtx(SVC_GLOBEX_SUPER, SVC.globex, { query: { tenant: 'acme' } }), 'summary');
    await analytics.summary(bare);
    assert.equal(bare.status, 403, 'no token: nothing, not every workspace');
    assert.equal(never(f), 0);
    const named = await through(f, adminCtx(SVC_GLOBEX_SUPER, SVC.globex, { header: actingHeaders('globex'), query: { tenant: 'acme' } }), 'summary');
    await analytics.summary(named);
    assert.equal(named.body.scope, 'globex', "globex's, whatever the request names");
    assert.deepEqual([...scopedTo(f)], [40]);
    // and listing the account on a roster places it nowhere either: its workspace is its token's
    f.rows[0].adminEmails.push(SVC.globex);
    invalidateAdminTenants();
    const listed = await through(f, adminCtx(SVC_GLOBEX, SVC.globex), 'summary');
    await analytics.summary(listed);
    assert.equal(listed.status, 403);
  });
});

test("a shared service account answers as any account does: the scheduler (a Super Admin by seed) names the workspace, one that is no Super Admin has no roster to be placed by", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    // what Studio's own count of a workspace's items asks (tenantItemCount): the scheduler's token, naming the workspace
    const sched = await through(f, adminCtx(SCHEDULER, 'scheduler@webx.local', { query: { tenant: 'globex' } }), 'summary');
    await analytics.summary(sched);
    assert.equal(sched.status, 200);
    assert.equal(sched.body.scope, 'globex');
    // one an install made an Editor (or one listed in WEBX_SERVICE_ACCOUNTS that is no Super Admin): refused, with a token or without
    for (const header of [{}, actingHeaders('acme')]) {
      const ctx = await through(f, adminCtx(SHARED_EDITOR, 'scheduler@webx.local', { header, query: { tenant: 'acme' } }), 'summary');
      await analytics.summary(ctx);
      assert.equal(ctx.status, 403, JSON.stringify(Object.keys(header)));
    }
  });
});
