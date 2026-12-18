// The console's users routes (GET and PUT /api/console/users, src/api/console): who an administrator of a workspace sees and sets.
//
// The Users page of a static site that uses the console (its console script) lists the engine's admin accounts with a box beside each, and
// PUT sends the roster back. For anyone who was no Super Admin the list was every admin account the engine has (up to 500: every workspace's people, an
// operator's, the scheduler's and the service accounts), and the write took any admin account's list as it came: an Author of one workspace
// could list an operator, the scheduler, a service account or another workspace's person, and the engine places whoever a roster lists in
// that workspace and no other (independent read of 18 Dec 2026, E3).
//
// The write asks what Studio's Add asks of an address the roster does not list yet: another workspace's person, anyone the engine already has
// an account for (an operator, the scheduler, a service account, or a person whom no roster lists) and a service account's name are an operator's
// to add, in one answer; an address with no account yet is the administrator's own to list (independent read of 18 Dec 2026, N3).
import { test, beforeEach, before, after } from 'node:test';
import assert from 'node:assert/strict';
import consoleController from '../src/api/console/controllers/console';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi, asGlobal, adminCtx } from './support/fake-registry';
import { actingHeaders, engineChecksActingTokens } from './support/acting-token';

const OPS = 1, ANN = 2, AVA = 3, GIL = 4, GUS = 5, SCHED = 6, CORA = 7, SVC_INITECH = 8, SVC_GLOBEX = 9, NEWBIE = 10, ROOT = 11;
const ACCOUNTS = {
  [OPS]: ['strapi-super-admin'], [ANN]: ['strapi-editor'], [AVA]: ['strapi-author'], [GIL]: ['strapi-editor'], [GUS]: ['strapi-author'],
  [SCHED]: ['strapi-super-admin'], [CORA]: ['strapi-editor'], [SVC_INITECH]: ['strapi-editor'], [SVC_GLOBEX]: ['strapi-editor'],
  [NEWBIE]: ['strapi-author'], [ROOT]: ['strapi-super-admin'],
};
const EMAILS = {
  [OPS]: 'ops@webx.test', [ANN]: 'ann@initech.test', [AVA]: 'ava@initech.test', [GIL]: 'gil@globex.test', [GUS]: 'gus@globex.test',
  [SCHED]: 'scheduler@webx.local', [CORA]: 'cora@initech.test', [SVC_INITECH]: 'svc-initech@svc.webx.internal',
  [SVC_GLOBEX]: 'svc-globex@svc.webx.internal', [NEWBIE]: 'newbie@x.test', [ROOT]: 'root@x.test',
} as Record<number, string>;
const mail = (id: number) => EMAILS[id];

let stopTokens: () => void;
before(() => { stopTokens = engineChecksActingTokens(); });
after(() => stopTokens());
beforeEach(() => invalidateAdminTenants());

/** initech (the person Cora has a custom role there) and globex, and the accounts of both, an operator, the scheduler, the service accounts */
function world() {
  const rows = [
    { id: 3, key: 'initech', name: 'INITECH', active: true, engine: 'strapi', adminEmails: [mail(ANN), mail(AVA), mail(CORA), 'nobody@initech.test'], customRoleAssignments: { [mail(CORA)]: 'support' }, brand: {}, contact: {} },
    { id: 40, key: 'globex', name: 'GLOBEX', active: true, engine: 'strapi', adminEmails: [mail(GIL), mail(GUS)], customRoleAssignments: {}, brand: {}, contact: {} },
  ];
  return fakeStrapi(rows, { accounts: ACCOUNTS, emails: EMAILS, others: {} });
}
const listed = (ctx: any) => ctx.body.users.map((u: any) => u.email).sort();
const put = (who: number, list: string[], extra: Record<string, any> = {}) => adminCtx(who, mail(who), { body: { adminEmails: list }, ...extra });

test("an Author or an Editor of a workspace sees the people its roster lists and no other account of the engine; a Super Admin sees every one", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    for (const who of [AVA, ANN, CORA]) {
      const ctx = adminCtx(who, mail(who), { query: { tenant: 'globex' } });
      await consoleController.users(ctx);
      assert.equal(ctx.status, 200, mail(who));
      assert.equal(ctx.body.tenant.key, 'initech', mail(who) + ': their own workspace, whatever the request names');
      assert.deepEqual(listed(ctx), [mail(ANN), mail(AVA), mail(CORA)].sort(), mail(who) + ': initech\'s accounts: no globex person, no operator, no scheduler, no service account');
      assert.equal(ctx.body.isSuper, false);
    }
    const ops = adminCtx(OPS, mail(OPS), { query: { tenant: 'initech' } });
    await consoleController.users(ops);
    assert.equal(ops.body.users.length, Object.keys(ACCOUNTS).length, 'every account the engine has, as before');
    assert.equal(ops.body.isSuper, true);
  });
});

test("an Author, and an Editor who has a custom role, do not set the roster; an Editor does", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    for (const who of [AVA, CORA]) {
      const ctx = put(who, [mail(ANN), mail(AVA), mail(CORA), 'fresh@x.test']);
      await consoleController.updateUsers(ctx);
      assert.equal(ctx.status, 403, mail(who));
    }
    const nobody = put(NEWBIE, [mail(NEWBIE)]);
    await consoleController.updateUsers(nobody);
    assert.equal(nobody.status, 403, 'no roster lists them');
    assert.deepEqual(f.writes, [], 'nothing was written');
    // an Editor sets it: removes the Author, keeps the rest, adds a person who has no account yet
    const ok = put(ANN, [mail(ANN), mail(CORA), 'fresh@x.test'], { query: { tenant: 'globex' } });
    await consoleController.updateUsers(ok);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.tenant, 'initech', 'their own workspace, whatever the request names');
    assert.deepEqual(f.writes.map((w) => w.id), [3]);
    assert.deepEqual(f.rows[0].adminEmails, [mail(ANN), mail(CORA), 'fresh@x.test']);
    assert.deepEqual(f.rows[1].adminEmails, [mail(GIL), mail(GUS)], "globex's roster is as it was");
  });
});

test("an Editor adds no one an operator adds: another workspace's person, an operator, the scheduler, a service account, anyone the engine has an account for (any case)", async () => {
  const was = process.env.WEBX_SERVICE_ACCOUNTS;
  process.env.WEBX_SERVICE_ACCOUNTS = 'shared-bot@x.test';
  try {
    const f = world();
    const answers = new Set<string>();
    await asGlobal(f.strapi, async () => {
      // a person globex lists who has no account yet (their first sign-in makes it): the roster question alone refuses them
      f.rows[1].adminEmails.push('hal@globex.test');
      invalidateAdminTenants();
      for (const [what, address] of [
        ["globex's person who has no account yet", 'hal@globex.test'], ["the same, in capitals", 'HAL@Globex.test'],
        ["globex's person", mail(GIL)], ["globex's person, in capitals", 'GIL@Globex.test'], ['an operator', mail(OPS)], ['an operator nobody lists', mail(ROOT)],
        ['the scheduler', mail(SCHED)], ["the workspace's own service account", mail(SVC_INITECH)], ["another workspace's service account", mail(SVC_GLOBEX)],
        ['a shared service account the install names', 'shared-bot@x.test'],
        ["a person whose account no roster lists (an Author's)", mail(NEWBIE)], ['the same, in capitals', 'NEWBIE@X.test'],
      ] as const) {
        const ctx = put(ANN, [mail(ANN), mail(AVA), mail(CORA), address]);
        await consoleController.updateUsers(ctx);
        assert.equal(ctx.status, 409, `${what}: ${JSON.stringify(ctx.body)}`);
        assert.equal(f.writes.length, 0, `${what}: nothing was written`);
        answers.add(JSON.stringify(ctx.body));
      }
      assert.equal(answers.size, 1, 'one answer whichever way the address is somebody\'s, as Add\'s is');
      // the roster is as it was, so is what the same Editor sees
      const after = adminCtx(ANN, mail(ANN));
      await consoleController.users(after);
      assert.deepEqual(after.body.tenant.adminEmails, [mail(ANN), mail(AVA), mail(CORA), 'nobody@initech.test']);
    });
  } finally { if (was === undefined) delete process.env.WEBX_SERVICE_ACCOUNTS; else process.env.WEBX_SERVICE_ACCOUNTS = was; }
});

test("an address the roster lists already is not asked again, whoever it is; and a Super Admin sets any list, as before", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    // the workspace lists a person globex lists as well, an operator's address (listed before this rule) and a person whose account no other
    // roster lists: the Editor keeps them
    f.rows[0].adminEmails.push(mail(GIL), mail(OPS), mail(NEWBIE));
    invalidateAdminTenants();
    const keep = put(ANN, [mail(ANN), mail(GIL), mail(OPS), mail(NEWBIE)]);
    await consoleController.updateUsers(keep);
    assert.equal(keep.status, 200, JSON.stringify(keep.body));
    assert.deepEqual(f.rows[0].adminEmails, [mail(ANN), mail(GIL), mail(OPS), mail(NEWBIE)]);
    // a Super Admin names the workspace and sets whatever list it likes
    const ops = adminCtx(OPS, mail(OPS), { query: { tenant: 'globex' }, body: { adminEmails: [mail(GUS), mail(SCHED), mail(ROOT), mail(AVA)] } });
    await consoleController.updateUsers(ops);
    assert.equal(ops.status, 200, JSON.stringify(ops.body));
    assert.equal(ops.body.tenant, 'globex');
    assert.deepEqual(f.rows[1].adminEmails, [mail(GUS), mail(SCHED), mail(ROOT), mail(AVA)]);
  });
});

test("an Editor's write that cannot be checked is refused and writes nothing", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const warm = adminCtx(ANN, mail(ANN));
    await consoleController.users(warm);
    const query = f.strapi.db.query;
    f.strapi.db.query = (uid: string) => {
      const q = query(uid);
      return uid === 'api::tenant.tenant' ? { ...q, findMany: async () => { throw new Error('the registry is down'); } } : q;
    };
    const ctx = put(ANN, [mail(ANN), 'fresh@x.test']);
    await consoleController.updateUsers(ctx);
    assert.equal(ctx.status, 503);
    assert.equal(f.writes.length, 0);
    // removing someone asks nothing of the registry
    const remove = put(ANN, [mail(ANN)]);
    await consoleController.updateUsers(remove);
    assert.equal(remove.status, 200);
    assert.equal(f.writes.length, 1);
  });
});

test("through a workspace's own service account the roster is an administrator's by webx-control's token, and the list is the roster's", async () => {
  const f = world();
  await asGlobal(f.strapi, async () => {
    const read = adminCtx(SVC_INITECH, mail(SVC_INITECH), { header: actingHeaders('initech', 'viewer'), query: { tenant: 'globex' } });
    await consoleController.users(read);
    assert.equal(read.status, 200);
    assert.equal(read.body.tenant.key, 'initech');
    assert.deepEqual(listed(read), [mail(ANN), mail(AVA), mail(CORA)].sort());
    for (const [what, header, status] of [
      ['an administrator', actingHeaders('initech', 'admin'), 200],
      ['an Editor (Studio holds the roster to an administrator)', actingHeaders('initech', 'editor'), 403],
      ['an administrator with a custom role', actingHeaders('initech', 'admin', { crole: 'support' }), 403],
      ['an Author', actingHeaders('initech', 'author'), 403],
      ["another workspace's administrator", actingHeaders('globex', 'admin'), 403],
      ['no token', {}, 403],
    ] as const) {
      const ctx = adminCtx(SVC_INITECH, mail(SVC_INITECH), { header: header as any, body: { adminEmails: [mail(ANN), mail(AVA), mail(CORA), 'fresh@x.test'] } });
      await consoleController.updateUsers(ctx);
      assert.equal(ctx.status, status, `${what}: ${JSON.stringify(ctx.body)}`);
    }
    assert.equal(f.writes.length, 1, 'only the administrator wrote');
    const operator = adminCtx(SVC_INITECH, mail(SVC_INITECH), { header: actingHeaders('initech', 'admin'), body: { adminEmails: [mail(ANN), mail(OPS)] } });
    await consoleController.updateUsers(operator);
    assert.equal(operator.status, 409, "an administrator adds no operator through the service account either");
  });
});
