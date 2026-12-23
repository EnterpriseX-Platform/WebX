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
  /** the numbers of the admin accounts that are not active */
  inactive?: number[];
  /** what the other types answer to `findMany` (`count` says how many); a type not named here is unexpected, and throws */
  others?: Record<string, any[]>;
  /** the files of the media library (plugin::upload.file): `tenant` is a workspace's number or null, `createdBy` an account's number or null */
  files?: FakeFile[];
  /** the content types' and the components' models, for what reads the schema (the media fields of a write): by uid */
  models?: Record<string, any>;
  components?: Record<string, any>;
  /** the entries of the types a workspace holds (the targets of a relation, and the entries a write is made on): `tenant` is a workspace's number
   * or null; the other keys are the entry's own, a relation's value being the entries it links ({ id, documentId }) */
  entries?: Record<string, FakeEntry[]>;
};

export type FakeEntry = { id: number; documentId: string; tenant: number | null; createdBy?: number | null; [attribute: string]: unknown };

export type FakeFile = { id: number; documentId: string; name: string; tenant: number | null; createdBy: number | null; caption?: string | null; alternativeText?: string | null; tags?: string | null };

/** A Strapi with this registry. `calls` are the reads of the list, `writes` what was written to a workspace's record, `counts` the `where`
 * of every count of a type the registry does not hold. */
export function fakeStrapi(rows: any[], opts: Options = {}) {
  const calls: { via: string; offset: number; limit: number | undefined }[] = [];
  const writes: { id: number; data: any }[] = [];
  const counts: { uid: string; where: any }[] = [];
  const queries: { uid: string; q: any }[] = [];
  const files: FakeFile[] = opts.files ? opts.files.map((f) => ({ ...f })) : [];
  const fileWrites: { documentId: string; data: any }[] = [];
  const removedFiles: string[] = [];
  const page = (all: any[], offset = 0, limit?: number) => all.slice(offset, limit === undefined ? undefined : offset + limit);
  const sel = (r: any, select?: string[]) => Object.fromEntries((select || Object.keys(r)).map((k: string) => [k, r[k]]));
  const middleware: Function[] = [];
  const subscribers: any[] = [];
  let reqCtx: any = null;
  const strapi: any = {
    db: {
      // the database layer's own events (`beforeFindMany` and the rest): who subscribed, for the tests that fire them
      lifecycles: { subscribe: (s: any) => { subscribers.push(s); return () => { subscribers.splice(subscribers.indexOf(s), 1); }; } },
      query: (uid: string) => {
        if (uid === 'admin::role') return { findMany: async () => [] };
        if (uid === 'admin::user') {
          const roles = (id: any) => (opts.accounts?.[id] || []).map((code) => ({ code, name: code }));
          return {
            findOne: async (q: any) => {
              const id = q.where.email !== undefined ? Object.keys(opts.accounts || {}).map(Number).find((n) => (opts.emails?.[n] ?? `account${n}@x.test`) === q.where.email) : q.where.id;
              return id !== undefined && opts.accounts?.[id] ? { id, email: opts.emails?.[id] ?? `account${id}@x.test`, isActive: !opts.inactive?.includes(id), roles: roles(id) } : null;
            },
            findMany: async (q: any) => {
              const all = Object.keys(opts.accounts || {}).map((id) => ({ id: Number(id), email: opts.emails?.[Number(id)] ?? `account${id}@x.test`, firstname: '', lastname: '', isActive: true, blocked: false, roles: roles(id) }));
              const named: string[] | undefined = q?.where?.email?.$in;
              return named ? all.filter((u) => named.includes(u.email)) : all;
            },
          };
        }
        if (uid === 'plugin::upload.file' && opts.files) {
          // as the query engine answers for the media library: a file's workspace and uploader come as records when they are populated (the
          // uploader with the columns that are asked for, and its number alone when none is named)
          const account = (id: number, select?: string[]) => {
            const row: Record<string, unknown> = { id, email: opts.emails?.[id] ?? `account${id}@x.test` };
            return select ? Object.fromEntries(select.map((k) => [k, row[k]])) : { id };
          };
          const shown = (f: FakeFile, populate?: any) => ({
            ...f,
            tenant: populate?.tenant ? (f.tenant == null ? null : { id: f.tenant, key: rows.find((r) => r.id === f.tenant)?.key }) : undefined,
            createdBy: populate?.createdBy ? (f.createdBy == null ? null : account(f.createdBy, populate.createdBy.select)) : undefined,
          });
          const matching = (where: any): FakeFile[] => {
            if (where?.$or) return files.filter((f) => where.$or.some((w: any) => matching(w).includes(f)));
            return files.filter((f) => (where?.documentId === undefined || (typeof where.documentId === 'object' ? where.documentId.$in?.includes(f.documentId) : f.documentId === where.documentId))
              && (where?.id === undefined || where.id.$in?.includes(f.id))
              && (where?.tenant?.id === undefined || f.tenant === where.tenant.id));
          };
          return {
            findOne: async (q: any) => { queries.push({ uid, q }); const f = matching(q.where)[0]; return f ? shown(f, q.populate) : null; },
            findMany: async (q: any) => { queries.push({ uid, q }); return page(matching(q.where), q.offset, q.limit).map((f) => shown(f, q.populate)); },
            count: async (q: any) => { counts.push({ uid, where: q?.where }); return matching(q.where).length; },
            update: async (q: any) => {
              const f = files.find((x) => (q.where.documentId !== undefined ? x.documentId === q.where.documentId : x.id === q.where.id));
              assert.ok(f, 'a file that is there');
              fileWrites.push({ documentId: f.documentId, data: q.data });
              Object.assign(f, q.data);
              return shown(f);
            },
          };
        }
        if (opts.entries?.[uid]) {
          // as the query engine answers for a type of entries: the workspace comes as a record when it is populated, a relation as what it links
          const held = opts.entries[uid];
          const shown = (e: FakeEntry, populate?: any) => {
            const out: any = { id: e.id, documentId: e.documentId };
            for (const [k, v] of Object.entries(e)) if (!['id', 'documentId', 'tenant', 'createdBy'].includes(k) && populate?.[k]) out[k] = v;
            if (populate?.tenant) out.tenant = e.tenant == null ? null : { id: e.tenant, key: rows.find((r) => r.id === e.tenant)?.key };
            if (populate?.createdBy) out.createdBy = e.createdBy == null ? null : { id: e.createdBy };
            return out;
          };
          const matching = (where: any): FakeEntry[] => (Object.keys(where || {}).forEach((k) => assert.ok(['id', 'documentId'].includes(k), `a condition the registry does not answer: ${k}`)), held).filter((e) => (where?.id === undefined || (typeof where.id === 'object' ? where.id.$in?.includes(e.id) : e.id === where.id))
            && (where?.documentId === undefined || (typeof where.documentId === 'object' ? where.documentId.$in?.includes(e.documentId) : e.documentId === where.documentId)));
          return {
            findOne: async (q: any) => { queries.push({ uid, q }); const e = matching(q.where)[0]; return e ? shown(e, q.populate) : null; },
            findMany: async (q: any) => { queries.push({ uid, q }); return matching(q.where).map((e) => shown(e, q.populate)); },
            count: async (q: any) => { counts.push({ uid, where: q?.where }); return matching(q.where).length; },
          };
        }
        if (uid !== 'api::tenant.tenant') {
          const held = opts.others?.[uid];
          if (!held) throw new Error('unexpected query on ' + uid);
          return {
            findMany: async (q: any) => { queries.push({ uid, q }); return held; },
            count: async (q: any) => { counts.push({ uid, where: q?.where }); return held.length; },
            // a row asked for by its document number is that one; any other question gets the first row
            findOne: async (q: any) => { queries.push({ uid, q }); return (q?.where?.documentId !== undefined ? held.find((r) => r.documentId === q.where.documentId) : held[0]) ?? null; },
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
    getModel: (uid: string) => opts.models?.[uid],
    contentTypes: opts.models || {},
    components: opts.components || {},
    log: { warn() {}, info() {}, error() {} },
    config: { get: (_key: string, fallback?: any) => fallback },
    // the upload plugin's own service, which takes a file off the disk and its row out
    plugin: (name: string) => {
      assert.equal(name, 'upload', 'the upload plugin is the one plugin asked for');
      return { service: () => ({ remove: async (file: any) => { removedFiles.push(file.documentId); files.splice(files.findIndex((x) => x.documentId === file.documentId), 1); } }) };
    },
  };
  return {
    strapi, calls, writes, counts, queries, rows, files, fileWrites, removedFiles, subscribers,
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
