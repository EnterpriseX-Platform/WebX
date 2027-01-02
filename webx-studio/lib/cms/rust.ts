// CmsAdapter for the Rust engine's write API (rust-engine/, README "Write API",
// docs/engine-contract.md section 8). Content only: schema, entries, publish.
// Media (the tenant's library) is in the engine too (R4). Users are not
// (identity is in the control plane, C2), so auth calls refuse with 501 instead
// of pretending.
//
// The engine scopes every call to the tenant of the bearer token, so there is
// one adapter per tenant. `token` is a function so the caller can fetch it
// from wherever tenant credentials live when the call is made.
import type { CmsAdapter, ContentTypeInfo, EntryList, EntryQuery, MediaAsset } from "./types";
import { CmsError } from "./types";
import { pathSegment } from "./engineRef";

export type RustAdapterConfig = {
  /** e.g. http://localhost:1338 (the engine started with --db) */
  baseUrl: string;
  /** a token from `webx-read-engine token --tenant <key>` */
  token: () => string | Promise<string>;
  /** more headers for every call: who it is for (X-WebX-Acting, webx-control's signed token), where the engine checks that */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
};

/** The engine scopes every call to its token's tenant, so the tenant Studio's governance stamps on a write, or filters a list by,
 * says nothing more: it is taken out here rather than sent as a field the content model does not have. */
function withoutTenant<T>(data: T): T {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const { tenant: _t, tenantKey: _k, ...rest } = data as Record<string, unknown>;
  return rest as T;
}

// What a list query may name. The field, the operator, the sort and the status come from the request (lib/cms/route-helpers.ts parseQuery
// takes ?filter= as JSON), so they are checked before they go into the query string, as strapi.ts buildQuery's are (C4 step 6): a sort of
// "title&status=draft" would add a parameter of its own. What the engine's list route takes is in rust-engine/src/main.rs
// (write_api) and query.rs: any field name, a sort on a field with no dot, a status of draft, published or modified, and the operators
// $eq, $ne, $contains, $startsWith, $null and $notNull. Studio's FilterOp has no word for the last three, and the two it has that the
// engine does not know ($gte, $lte) get a 400 there ("unsupported filter operator"). So what passes here is what Studio can ask and the
// engine can answer: field names of letters, digits and "_" (up to four, joined by dots), eq, ne and contains. Anything else is a 400
// here, and the engine is asked nothing.
const FILTER_OPS = new Set(["eq", "ne", "contains"]);
const NAME = /^[A-Za-z0-9_]{1,64}$/;
const SORT = /^[A-Za-z0-9_]{1,64}(:(asc|desc))?(,[A-Za-z0-9_]{1,64}(:(asc|desc))?){0,4}$/i;
const STATUSES = new Set(["draft", "published", "modified"]);

/** The engine's answer to `access=1` (rust-engine src/main.rs, cannot_of): which listed entries it would refuse this person a change and
 * a delete of. Anything else (an engine that does not answer it, or a malformed answer) is no answer. */
function refusedIds(v: unknown): { update: string[]; delete: string[] } | undefined {
  const ids = (x: unknown) => (Array.isArray(x) && x.every((id) => typeof id === "string") ? (x as string[]) : null);
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const update = o ? ids(o.update) : null;
  const remove = o ? ids(o.delete) : null;
  return update && remove ? { update, delete: remove } : undefined;
}

export function createRustAdapter(cfg: RustAdapterConfig): CmsAdapter {
  const base = cfg.baseUrl.replace(/\/$/, "");
  let types: Promise<ContentTypeInfo[]> | undefined;

  async function call(method: string, path: string, body?: unknown, raw?: { body: Blob; type: string }): Promise<any> {
    const r = await fetch(`${base}/write/${path}`, {
      method,
      headers: { Authorization: `Bearer ${await cfg.token()}`, ...((await cfg.headers?.()) ?? {}), ...(raw ? { "Content-Type": raw.type } : body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: raw ? raw.body : body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    let j: any = null;
    try { j = await r.json(); } catch { /* an empty or non-JSON body */ }
    if (!r.ok) throw new CmsError(j?.error?.message ? `${method} ${path} failed: ${j.error.message}` : `${method} ${path} failed`, r.status);
    return j;
  }

  async function listTypes(): Promise<ContentTypeInfo[]> {
    types ??= call("GET", "_types").then((j) => (j.data as ContentTypeInfo[]).sort((a, b) => a.name.localeCompare(b.name)));
    try { return await types; } catch (e) { types = undefined; throw e; }
  }
  async function plural(uid: string): Promise<string> {
    const t = (await listTypes()).find((x) => x.uid === uid);
    if (!t) throw new CmsError(`unknown content type ${uid}`, 404);
    return t.pluralName;
  }
  const loc = (opts?: { locale?: string }) => (opts?.locale ? `?locale=${encodeURIComponent(opts.locale)}` : "");

  function queryString(q?: EntryQuery): string {
    if (!q) return "";
    const parts: string[] = [];
    const int = (n: unknown, what: string) => {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 100_000) throw new CmsError(`${what} must be a whole number`, 400);
      return n;
    };
    if (q.page != null) parts.push("page=" + int(q.page, "page"));
    if (q.pageSize != null) parts.push("pageSize=" + int(q.pageSize, "pageSize"));
    if (q.sort) {
      if (typeof q.sort !== "string" || !SORT.test(q.sort)) throw new CmsError("sort is field:asc or field:desc, a field with no dot", 400);
      parts.push("sort=" + q.sort); // letters, digits, "_", ":" and "," only: nothing to encode
    }
    if (q.status) {
      if (!STATUSES.has(q.status)) throw new CmsError("status is draft, published or modified", 400);
      parts.push("status=" + q.status);
    }
    if (q.q && q.q.trim()) parts.push("_q=" + encodeURIComponent(q.q.trim()));
    if (q.locale) parts.push("locale=" + encodeURIComponent(q.locale));
    // the engine answers, for each listed entry, whether its check would refuse this person a change or a delete (EntryList.cannot)
    if (q.access) parts.push("access=1");
    for (const f of q.filter || []) {
      const segs = typeof f?.field === "string" ? f.field.split(".") : [];
      if (!segs.length || segs.length > 4 || !segs.every((s) => NAME.test(s))) throw new CmsError("A filter names a field by letters, digits and dots", 400);
      if (!FILTER_OPS.has(f.op)) throw new CmsError("A filter's operator is eq, ne or contains", 400);
      // after the check, so that a bad filter is a 400 whatever it starts with: the tenant's is left out (the engine's token scopes the call)
      if (f.field === "tenant" || f.field.startsWith("tenant.")) continue;
      parts.push("filters" + segs.map((seg) => "[" + seg + "]").join("") + "[$" + f.op + "]=" + encodeURIComponent(String(f.value)));
    }
    return parts.length ? "?" + parts.join("&") : "";
  }

  /** the engine's asset JSON -> MediaAsset (null fields become undefined) */
  const asset = (a: any): MediaAsset => ({
    id: a.id, documentId: a.documentId, url: a.url, mime: a.mime, name: a.name, thumbnailUrl: a.thumbnailUrl || a.url,
    caption: a.caption || undefined, alt: a.alt || undefined, tags: a.tags || undefined,
  });

  const unsupported = (what: string) => (): never => {
    throw new CmsError(`${what} is not available on the Rust engine yet`, 501);
  };

  return {
    schema: { listContentTypes: listTypes },
    entries: {
      // an id and a query are checked first: finding the plural name asks the engine for its type list, and a call refused here asks it nothing
      async list<T = any>(uid: string, query?: EntryQuery): Promise<EntryList<T>> {
        const qs = queryString(query);
        const j = await call("GET", (await plural(uid)) + qs);
        const rows: T[] = j.data ?? [];
        const cannot = query?.access ? refusedIds(j.meta?.cannot) : undefined;
        return { data: rows, total: j.meta?.pagination?.total ?? rows.length, pageCount: j.meta?.pagination?.pageCount ?? 1, ...(cannot ? { cannot } : {}) };
      },
      async get<T = any>(uid: string, id: string, opts?: { locale?: string }): Promise<T | null> {
        const seg = pathSegment(id);
        const j = await call("GET", `${await plural(uid)}/${seg}${loc(opts)}`);
        return (j.data as T | null) ?? null;
      },
      async create<T = any>(uid: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
        return (await call("POST", `${await plural(uid)}${loc(opts)}`, { data })).data as T;
      },
      async update<T = any>(uid: string, id: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
        const seg = pathSegment(id);
        return (await call("PUT", `${await plural(uid)}/${seg}${loc(opts)}`, { data })).data as T;
      },
      async remove(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
        const seg = pathSegment(id);
        await call("DELETE", `${await plural(uid)}/${seg}${loc(opts)}`);
      },
    },
    publish: {
      async publish(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
        const seg = pathSegment(id);
        await call("POST", `${await plural(uid)}/${seg}/publish${loc(opts)}`);
      },
      async unpublish(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
        const seg = pathSegment(id);
        await call("POST", `${await plural(uid)}/${seg}/unpublish${loc(opts)}`);
      },
    },
    media: {
      // the engine scopes to the token's tenant, so tenantKey is not needed
      async upload(file: File): Promise<MediaAsset> {
        const j = await call("POST", "_media?name=" + encodeURIComponent(file.name), undefined, { body: file, type: file.type || "application/octet-stream" });
        return asset(j.data);
      },
      async list(opts?: { search?: string; page?: number; pageSize?: number }) {
        const p: string[] = [];
        if (opts?.search?.trim()) p.push("search=" + encodeURIComponent(opts.search.trim()));
        if (opts?.page) p.push("page=" + opts.page);
        if (opts?.pageSize) p.push("pageSize=" + opts.pageSize);
        const j = await call("GET", "_media" + (p.length ? "?" + p.join("&") : ""));
        const pg = j.meta?.pagination;
        return { data: (j.data as any[]).map(asset), total: pg?.total ?? j.data.length, page: pg?.page ?? 1, pageSize: pg?.pageSize ?? j.data.length };
      },
      async update(id: string, patch: { caption?: string | null; alt?: string | null; tags?: string | null }): Promise<MediaAsset> {
        return asset((await call("PUT", "_media/" + pathSegment(id), patch)).data);
      },
      async remove(id: string): Promise<void> {
        await call("DELETE", "_media/" + pathSegment(id));
      },
    },
    auth: {
      me: unsupported("sign-in against the engine (identity is in the control plane)"),
      listRoles: unsupported("roles"),
      listUsers: unsupported("users"),
      findUserByEmail: unsupported("users"),
      create: unsupported("user creation"),
      remove: unsupported("user removal"),
    },
  };
}
