// A Strapi stand-in for the tests of what the engine does with the workspace list: it holds the registry, answers as the query engine and
// the document service do (oldest first, `offset`/`start` and `limit`), and says what was asked of it. Shared by the tests of the map of who
// belongs to whom (tenant-map), of the console's and the dashboard's routes (console-scope, analytics-scope) and of the public sites'
// middlewares.
import assert from 'node:assert/strict';
import engine from '../../src/index';

/** n workspaces, oldest first: w1 .. wn, each listing p<id>@x.test, plus whatever `extra` names (key → more addresses). */
export function registry(n: number, extra: Record<string, string[]> = {}, inactive: number[] = []) {
  const rows: any[] = [];
  for (let id = 1; id <= n; id++) {
    rows.push({ id, key: `w${id}`, name: `Workspace ${id}`, active: !inactive.includes(id), adminEmails: [`p${id}@x.test`, ...(extra[`w${id}`] || [])], customRoleAssignments: {}, domains: [`w${id}.example`] });
  }
  return rows;
}

export type Options = {
  /** the roles' codes each admin account holds, by the account's number */
  accounts?: Record<number, string[]>;
  /** the address of an admin account, by its number (account<n>@x.test when not named); a read that names addresses (`where.email.$in`) gets those */
  emails?: Record<number, string>;
  /** what the other types answer to `findMany` (`count` says how many); a type not named here is unexpected, and throws */
  others?: Record<string, any[]>;
};

/** A Strapi with this registry. `calls` are the reads of the list, `writes` what was written to a workspace's record, `counts` the `where`
 * of every count of a type the registry does not hold. */
export function fakeStrapi(rows: any[], opts: Options = {}) {
  const calls: { via: string; offset: number; limit: number | undefined }[] = [];
  const writes: { id: number; data: any }[] = [];
  const counts: { uid: string; where: any }[] = [];
  const queries: { uid: string; q: any }[] = [];
  const page = (all: any[], offset = 0, limit?: number) => all.slice(offset, limit === undefined ? undefined : offset + limit);
  const sel = (r: any, select?: string[]) => Object.fromEntries((select || Object.keys(r)).map((k: string) => [k, r[k]]));
  const middleware: Function[] = [];
  let reqCtx: any = null;
  const strapi: any = {
    db: {
      query: (uid: string) => {
        if (uid === 'admin::role') return { findMany: async () => [] };
        if (uid === 'admin::user') {
          const roles = (id: any) => (opts.accounts?.[id] || []).map((code) => ({ code, name: code }));
          return {
            findOne: async (q: any) => (opts.accounts?.[q.where.id] ? { id: q.where.id, roles: roles(q.where.id) } : null),
            findMany: async (q: any) => {
              const all = Object.keys(opts.accounts || {}).map((id) => ({ id: Number(id), email: opts.emails?.[Number(id)] ?? `account${id}@x.test`, firstname: '', lastname: '', isActive: true, blocked: false, roles: roles(id) }));
              const named: string[] | undefined = q?.where?.email?.$in;
              return named ? all.filter((u) => named.includes(u.email)) : all;
            },
          };
        }
        if (uid !== 'api::tenant.tenant') {
          const held = opts.others?.[uid];
          if (!held) throw new Error('unexpected query on ' + uid);
          return {
            findMany: async (q: any) => { queries.push({ uid, q }); return held; },
            count: async (q: any) => { counts.push({ uid, where: q?.where }); return held.length; },
            findOne: async (q: any) => { queries.push({ uid, q }); return held[0] ?? null; },
          };
        }
        return {
          findMany: async (q: any) => {
            calls.push({ via: 'db', offset: q.offset ?? 0, limit: q.limit });
            // the readers of the whole list page through it (offset), and read it oldest first; a single read of its first rows (the
            // dashboard's list of names for a Super Admin's switcher) is not one of them
            if (q.offset !== undefined) assert.deepEqual(q.orderBy, { id: 'asc' }, 'the list is read oldest first');
            return page(rows.filter((r) => !q.where || Object.entries(q.where).every(([k, v]) => r[k] === v)), q.offset, q.limit).map((r) => sel(r, q.select));
          },
          findOne: async (q: any) => {
            const r = rows.find((x) => Object.entries(q.where).every(([k, v]) => x[k] === v));
            return r ? sel(r, q.select) : null;
          },
          update: async (q: any) => {
            const r = rows.find((x) => x.id === q.where.id);
            assert.ok(r, 'a workspace that is there');
            writes.push({ id: q.where.id, data: q.data });
            Object.assign(r, q.data);
            return r;
          },
        };
      },
    },
    documents: Object.assign((uid: string) => {
      if (uid !== 'api::tenant.tenant') throw new Error('unexpected documents on ' + uid);
      return {
        findMany: async (q: any) => {
          calls.push({ via: 'documents', offset: q.start ?? 0, limit: q.limit });
          assert.equal(q.sort, 'id:asc', 'the list is read oldest first');
          return page(rows.filter((r) => r.active === q.filters?.active), q.start, q.limit);
        },
      };
    }, { use: (fn: Function) => middleware.push(fn) }),
    requestContext: { get: () => reqCtx },
    log: { warn() {}, info() {}, error() {} },
  };
  return {
    strapi, calls, writes, counts, queries, rows,
    setRequest: (c: any) => { reqCtx = c; },
    /** the hook for the workspace-scoped types (the second the engine registers) */
    hook: () => { engine.register({ strapi }); return middleware[middleware.length - 1]; },
  };
}

/** `global.strapi`, which the controllers read, for the length of one test. */
export function asGlobal<T>(strapi: any, fn: () => Promise<T>): Promise<T> {
  const before = (global as any).strapi;
  (global as any).strapi = strapi;
  return fn().finally(() => { (global as any).strapi = before; });
}

/** A request context for a controller, as the admin-only policy leaves it. */
export function adminCtx(adminId: number, email: string, extra: Record<string, any> = {}) {
  const set: Record<string, string> = {};
  const ctx: any = {
    state: { adminUser: { id: adminId, email, firstname: 'A' }, ...(extra.state || {}) },
    query: extra.query || {},
    request: { body: extra.body || {}, header: extra.header || {} },
    headers: extra.headers || {},
    status: 200, body: undefined, set: (k: string, v: string) => { set[k] = v; }, sent: set,
    notFound: (m?: string) => { ctx.status = 404; ctx.body = { error: m }; },
    forbidden: (m?: string) => { ctx.status = 403; ctx.body = { error: m }; },
  };
  return ctx;
}
