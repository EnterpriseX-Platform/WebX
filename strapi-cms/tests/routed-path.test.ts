// A rule that is keyed on a path reads the path the way Strapi's router does (src/utils/routed-path.ts): the router answers /api/complaints,
// /api/complaints/ and /API/Complaints with the same route, so the form guards, the workspace a request is for, the limit on sign-in and
// what webx-control holds are asked about the path in lower case with no slash at its end.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { routedPath, underApi } from '../src/utils/routed-path';
import captchaGuard from '../src/middlewares/captcha-guard';
import tenantMiddleware, { invalidateTenantCache } from '../src/middlewares/tenant';
import rateLimit from '../src/middlewares/rate-limit';
import controlOwns from '../src/middlewares/control-owns';
import { fakeStrapi } from './support/fake-registry';

/** the spellings the router answers as one route */
const SPELLINGS = (p: string) => [p, p + '/', p.toUpperCase(), p.toUpperCase() + '/', p.replace(/\/(\w)/g, (_m, c) => '/' + c.toUpperCase()), p.replace(/\/(\w)/g, (_m, c) => '/' + c.toUpperCase()) + '/'];

test('the path a request is routed by is in lower case with no slash at its end', () => {
  assert.equal(routedPath('/api/complaints'), '/api/complaints');
  assert.equal(routedPath('/api/complaints/'), '/api/complaints');
  assert.equal(routedPath('/API/Complaints'), '/api/complaints');
  assert.equal(routedPath('/Api/Complaints///'), '/api/complaints');
  assert.equal(routedPath('/'), '/');
  assert.equal(routedPath('///'), '/');
  assert.equal(routedPath(''), '');
  for (const nothing of [undefined, null, 5, {}, []]) assert.equal(routedPath(nothing), '');
  assert.equal(routedPath('/admin/login/'), '/admin/login');
  assert.equal(routedPath('/api//complaints'), '/api//complaints', 'a double slash inside the path is no route of the router, and is left as it is');
});

test('the API is the path /api and what is below it, however it is spelt', () => {
  for (const p of ['/api', '/api/', '/API', '/Api/Articles', '/api/articles/']) assert.equal(underApi(p), true, p);
  for (const p of ['/apix', '/apis/x', '/admin/api/x', '/', '', '/content-manager/api', undefined, null]) assert.equal(underApi(p), false, String(p));
});

test('the CAPTCHA is asked of a form wherever the router would take it, however its path is spelt', async () => {
  const guard = captchaGuard({}, {});
  for (const base of ['/api/complaints', '/api/complaints/submit', '/api/applications', '/api/applications/submit', '/api/registrations', '/api/contact-messages']) {
    for (const path of SPELLINGS(base)) {
      const ctx: any = { method: 'POST', path, request: { body: { subject: 'x' } }, state: {} };
      let reached = false;
      await guard(ctx, async () => { reached = true; });
      assert.equal(reached, false, `${path}: not let through without one`);
      assert.equal(ctx.status, 400, path);
      assert.equal(ctx.body.error.name, 'CaptchaError', path);
    }
  }
  // a path with more than one slash at its end is read as the form's too: the router answers it with no route, and asking for the CAPTCHA first costs nothing
  { const ctx: any = { method: 'POST', path: '/api/complaints//', request: { body: {} }, state: {} }; let reached = false; await guard(ctx, async () => { reached = true; }); assert.equal(reached, false); assert.equal(ctx.status, 400); }
  // what is no form of the guard's, and what is no post, is let through
  for (const [method, path] of [['POST', '/api/articles'], ['POST', '/api/complaints/other'], ['GET', '/api/complaints'], ['GET', '/API/complaints/']] as const) {
    const ctx: any = { method, path, request: { body: {} }, state: {} };
    let reached = false;
    await guard(ctx, async () => { reached = true; });
    assert.equal(reached, true, `${method} ${path}`);
  }
});

test('the workspace a request is for is found for a path under the API however it is spelt, and for none else', async () => {
  const rows = [{ id: 3, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [], customRoleAssignments: {} }, { id: 40, key: 'globex', name: 'GLOBEX', active: true, domains: ['globex.example'], adminEmails: [], customRoleAssignments: {} }];
  const { strapi } = fakeStrapi(rows, {});
  const run = tenantMiddleware({}, { strapi });
  invalidateTenantCache();
  for (const path of ['/api/articles', '/api/articles/', '/API/articles', '/API/Articles/', '/Api', '/api/']) {
    const ctx: any = { path, query: { tenant: 'globex' }, request: { header: { host: 'acme.example' } }, state: {} };
    let reached = false;
    await run(ctx, async () => { reached = true; });
    assert.equal(reached, true, path);
    assert.equal(ctx.state.tenantKey, 'globex', `${path}: the workspace it names`);
    assert.equal(ctx.state.tenantId, 40, path);
  }
  for (const path of ['/admin/users/me', '/content-manager/relations', '/apix/articles', '/uploads/a.png']) {
    const ctx: any = { path, query: { tenant: 'globex' }, request: { header: { host: 'acme.example' } }, state: {} };
    await run(ctx, async () => {});
    assert.equal(ctx.state.tenantKey, undefined, `${path}: no workspace is found for a path that is not the API's`);
  }
});

test('the limit on sign-in counts a sign-in however the path is spelt, and the limit on the API however its path is spelt', async () => {
  const limit = rateLimit({}, {});
  const post = async (path: string, email: string, ip = '203.0.113.9') => {
    const ctx: any = { method: 'POST', path, request: { ip, body: { email }, header: {} }, state: {}, set: () => {}, get: () => '' };
    let reached = false;
    await limit(ctx, async () => { reached = true; });
    return { reached, status: ctx.status };
  };
  for (const [i, path] of ['/admin/login', '/admin/login/', '/ADMIN/Login', '/Admin/Login/', '/admin/forgot-password/', '/api/mfa/verify/'].entries()) {
    const email = `limit-${i}@nowhere.test`;
    const seen: boolean[] = [];
    for (let n = 0; n < 12; n++) seen.push((await post(path, email)).reached);
    assert.deepEqual(seen, [...Array(10).fill(true), false, false], `${path}: ten in ten minutes, and then no more`);
  }
  // the same account is one account whichever way the path is spelt
  const email = 'shared-bucket@nowhere.test';
  const mixed: boolean[] = [];
  for (let n = 0; n < 12; n++) mixed.push((await post(['/admin/login', '/admin/login/', '/Admin/Login'][n % 3], email, '203.0.113.10')).reached);
  assert.deepEqual(mixed, [...Array(10).fill(true), false, false]);
  // the API's own limit, per address
  for (const [i, path] of ['/api/complaints', '/API/complaints/'].entries()) {
    const seen: boolean[] = [];
    for (let n = 0; n < 62; n++) seen.push((await post(path, '', `198.51.100.${i + 1}`)).reached);
    assert.deepEqual(seen, [...Array(60).fill(true), false, false], `${path}: sixty a minute`);
  }
  assert.equal((await post('/uploads/a.png', '', '198.51.100.50')).reached, true);
});

test('what webx-control holds answers 410 on every spelling of its path, and what it does not hold is served', async () => {
  const before = process.env.WEBX_CONTROL_OWNS;
  process.env.WEBX_CONTROL_OWNS = '1';
  try {
    const gone = controlOwns();
    for (const base of ['/api/complaints', '/api/complaints/submit', '/api/audit-logs', '/api/captcha', '/api/search-stats/log', '/content-manager/collection-types/api::complaint.complaint']) {
      for (const path of SPELLINGS(base)) {
        const ctx: any = { path, state: {} };
        let reached = false;
        await gone(ctx, async () => { reached = true; });
        assert.equal(reached, false, `${path}: served although it is held elsewhere`);
        assert.equal(ctx.status, 410, path);
      }
    }
    for (const path of ['/api/articles', '/API/Articles/', '/content-manager/collection-types/api::article.article', '/admin/users/me']) {
      const ctx: any = { path, state: {} };
      let reached = false;
      await gone(ctx, async () => { reached = true; });
      assert.equal(reached, true, path);
    }
  } finally {
    if (before === undefined) delete process.env.WEBX_CONTROL_OWNS; else process.env.WEBX_CONTROL_OWNS = before;
  }
});
beforeEach(() => invalidateTenantCache());
