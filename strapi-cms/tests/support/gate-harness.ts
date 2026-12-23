// The engine's HTTP front for a route behind global::admin-only, in a test: a real server on a port of its own that runs, in front of the
// route, what the engine runs there, with the engine's own code:
//   - the MFA gate (src/middlewares/admin-mfa.ts), for every request, the policy's call to /admin/users/me included;
//   - the tenant middleware, for what is under /api/;
//   - the route's policy, called with the context Strapi builds for a policy (createPolicyContext of @strapi/utils, which keeps a Koa
//     context's own properties only: its `path`, `method`, `query`, `cookies` and `get` are on its prototype and are not there), then
//     the route's own controller, from the route files of the three APIs.
// /admin/users/me is answered from a table of tokens, behind the same gate; every request the server gets is written down (its
// headers, how it was answered), so that a test can say what the policy sent on and what it did not.
//
// The context is a model of Koa's (a prototype of getters and own state, request and response objects), and the model is checked against
// the real thing in the first test of tests/admin-routes-gate.test.ts, where Koa can be had.
import http from 'node:http';
import { errors, policy as strapiPolicy } from '@strapi/utils';
import adminMfa from '../../src/middlewares/admin-mfa';
import tenantMiddleware from '../../src/middlewares/tenant';
import adminOnly from '../../src/policies/admin-only';
import analyticsRoutes from '../../src/api/analytics/routes/analytics';
import consoleRoutes from '../../src/api/console/routes/console';
import mediaRoutes from '../../src/api/media-meta/routes/media-meta';
import analytics from '../../src/api/analytics/controllers/analytics';
import consoleController from '../../src/api/console/controllers/console';
import mediaMeta from '../../src/api/media-meta/controllers/media-meta';

const CONTROLLERS: Record<string, any> = { analytics, console: consoleController, 'media-meta': mediaMeta };
const POLICIES: Record<string, any> = { 'global::admin-only': adminOnly };
export type RouteDef = { method: string; path: string; handler: string; config?: { auth?: any; policies?: string[] } };
export const ROUTES: RouteDef[] = [...analyticsRoutes.routes, ...consoleRoutes.routes, ...mediaRoutes.routes].map((r: any) => ({ ...r, path: '/api' + r.path }));

let Cookies: any = null;
try { Cookies = require('cookies'); } catch { /* the reader below reads a Cookie header the same way */ }
function cookieReader(req: http.IncomingMessage, res: http.ServerResponse) {
  // as Strapi has it: a Koa app with keys, whose cookie reader gives the value a cookie was sent with when it is not asked for a signed one
  if (Cookies) return new Cookies(req, res, { keys: ['a-key-of-the-test'] });
  return { get: (name: string) => (String(req.headers.cookie || '').match(new RegExp('(?:^|;) *' + name + '=([^;]*)')) || [])[1] };
}

/** A context as Koa builds one: accessors on a prototype, and the request, the response and the state as properties of its own. */
function koaLike(req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: any, sent: Record<string, string>) {
  const proto: any = {
    get path() { return url.pathname; },
    get method() { return req.method; },
    get query() { return Object.fromEntries(url.searchParams.entries()); },
    get headers() { return req.headers; },
    get cookies() { return cookieReader(req, res); },
    get(name: string) { const v = req.headers[name.toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v || ''; },
    set(name: string, value: string) { sent[name] = value; },
    redirect(to: string) { this.status = 302; sent.Location = to; },
    forbidden(message?: string) { this.status = 403; this.body = { data: null, error: { status: 403, name: 'ForbiddenError', message } }; },
    notFound(message?: string) { this.status = 404; this.body = { data: null, error: { status: 404, name: 'NotFoundError', message } }; },
  };
  const ctx: any = Object.create(proto);
  const request: any = Object.create({
    get header() { return req.headers; },
    get headers() { return req.headers; },
    get ip() { return '127.0.0.1'; },
    get ctx() { return ctx; },
  });
  request.body = body;
  Object.assign(ctx, { app: {}, req, res, originalUrl: req.url, state: {}, params: {}, request, response: {}, status: 404, body: undefined });
  return ctx;
}

const readBody = (req: http.IncomingMessage) => new Promise<string>((resolve) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

function matchRoute(method: string, pathname: string): { route: RouteDef; params: Record<string, string> } | null {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const want = route.path.split('/'); const got = pathname.split('/');
    if (want.length !== got.length) continue;
    const params: Record<string, string> = {};
    if (want.every((seg, i) => (seg.startsWith(':') ? ((params[seg.slice(1)] = got[i]), true) : seg === got[i]))) return { route, params };
  }
  return null;
}

export type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; status: number };
export type TokenUser = { id: number; email: string; firstname?: string; isActive?: boolean; blocked?: boolean };

/** Starts the front. `serve` says which Strapi stand-in answers the routes and which tokens /admin/users/me knows; `seen` is every request so far. */
export async function startFront() {
  let strapi: any = null;
  let tokens = new Map<string, TokenUser>();
  const seen: Seen[] = [];
  const gate: any = (adminMfa as any)({}, {});

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const sent: Record<string, string> = {};
    const raw = await readBody(req);
    let body: any = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    const ctx = koaLike(req, res, url, body, sent);
    const run = async () => {
      await gate(ctx, async () => {
        if (url.pathname === '/admin/users/me' && req.method === 'GET') {
          const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
          const user = m ? tokens.get(m[1]) : undefined;
          if (!user) { ctx.status = 401; ctx.body = { error: { status: 401, name: 'UnauthorizedError', message: 'Invalid credentials' } }; return; }
          ctx.status = 200; ctx.body = { data: user };
          return;
        }
        const hit = matchRoute(req.method || 'GET', url.pathname);
        if (!hit) { ctx.status = 404; return; }
        ctx.params = hit.params;
        if (url.pathname.startsWith('/api/')) await (tenantMiddleware as any)({}, { strapi })(ctx, async () => {});
        for (const name of hit.route.config?.policies || []) {
          const handler = POLICIES[name];
          if (!handler) throw new Error('a policy the stand-in does not have: ' + name);
          const verdict = await handler(strapiPolicy.createPolicyContext('koa', ctx), {}, { strapi });
          if (![true, undefined].includes(verdict)) throw new errors.PolicyError();
        }
        const [api, action] = hit.route.handler.split('.');
        ctx.status = 200;
        await CONTROLLERS[api][action](ctx);
      });
    };
    try { await run(); }
    catch (e: any) {
      if (e instanceof errors.PolicyError) { ctx.status = 403; ctx.body = { data: null, error: { status: 403, name: 'PolicyError', message: 'Policy Failed' } }; }
      else { ctx.status = 500; ctx.body = { data: null, error: { status: 500, name: 'InternalServerError', message: String(e?.message || e) } }; }
    }
    seen.push({ method: req.method || 'GET', path: url.pathname, headers: { ...req.headers }, status: ctx.status });
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(sent)) out[name.toLowerCase()] = value;
    if (!out['content-type']) out['content-type'] = Buffer.isBuffer(ctx.body) ? 'application/octet-stream' : 'application/json';
    res.writeHead(ctx.status, out);
    res.end(ctx.body === undefined ? '' : Buffer.isBuffer(ctx.body) ? ctx.body : JSON.stringify(ctx.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port as number;
  return {
    port, seen,
    /** what the policy asked /admin/users/me, each time */
    get loopbacks() { return seen.filter((s) => s.path === '/admin/users/me'); },
    serve(next: any, table: Record<string, TokenUser>) {
      strapi = next;
      strapi.config = { get: (key: string, fallback?: any) => (key === 'server.port' ? port : fallback) };
      tokens = new Map(Object.entries(table));
      seen.length = 0;
    },
    /** a request to the front as a client makes it (the original request: not the policy's own call) */
    async request(method: string, path: string, opts: { headers?: Record<string, string>; body?: any } = {}) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method, headers: { ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const buf = Buffer.from(await r.arrayBuffer());
      let json: any;
      try { json = JSON.parse(buf.toString('utf8')); } catch { json = undefined; }
      return { status: r.status, json, buf, headers: r.headers };
    },
    /** the same, with `http` itself, for what fetch will not send: a header given twice */
    raw(method: string, path: string, headers: Record<string, string | string[]>) {
      return new Promise<{ status: number; json: any }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => { let json: any; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = undefined; } resolve({ status: res.statusCode || 0, json }); });
        });
        r.on('error', reject);
        r.end();
      });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type Front = Awaited<ReturnType<typeof startFront>>;
