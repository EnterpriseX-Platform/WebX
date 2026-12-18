/* Field policies (api::field-policy.field-policy): a row names a role and a content type, and the fields that are hidden or read-only
 * for that role there. The hook in src/index.ts strips them from every write a person makes (the engine's backstop to Studio, which
 * strips them first, lib/cms/governance.ts).
 *
 * A row also names the WORKSPACE it is for (`tenantKey`, 15 Dec 2026). Before that the whole table was one list that held every
 * workspace's people and that any workspace's administrators could write through Studio's generic routes, so one workspace could set
 * what applied to another. Now a row holds the people of its own workspace only; a row that names none is the platform's, made before
 * the key was there or by an operator, and holds every workspace. Studio reads the same rule (fieldPolicyIsFor). */

export type PolicyRow = { role?: unknown; contentType?: unknown; hidden?: unknown; readonly?: unknown; tenantKey?: unknown };

/** The rows that hold a workspace's people: its own and the platform's. With no workspace known (an account on no workspace's roster,
 * which the hook does not narrow to a workspace either) every row, the most that can hold someone. */
export function policiesFor<T extends PolicyRow>(rows: T[], tenantKey: string | null | undefined): T[] {
  if (!tenantKey) return rows;
  return rows.filter((p) => {
    const key = String(p?.tenantKey ?? '');
    return key === '' || key === tenantKey;
  });
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : []);

/** The fields a write by someone holding these roles may not carry in a content type: what the rows hide and what they lock. */
export function forbiddenFields(rows: PolicyRow[], uid: string, roleNames: string[]): Set<string> {
  const out = new Set<string>();
  for (const p of rows) {
    if (p.contentType === uid && typeof p.role === 'string' && roleNames.includes(p.role)) {
      names(p.hidden).forEach((f) => out.add(f));
      names(p.readonly).forEach((f) => out.add(f));
    }
  }
  return out;
}

/** What a write by someone holding these roles in a workspace may not carry in a content type: what the rows that hold that workspace hide
 * and lock for those roles there. This is the whole of what the hook asks, with the rows it was given. */
export function forbiddenFor(rows: PolicyRow[], tenantKey: string | null | undefined, uid: string, roleNames: string[]): Set<string> {
  return forbiddenFields(policiesFor(rows, tenantKey), uid, roleNames);
}

/** The rows of a table read a page at a time to the end (`read` gives the page from an offset). The first 500 were all that was read
 * before, so with more rows the newest never held anyone. A table this long (20,000 rows) is not read further. */
export async function readAll<T>(read: (offset: number, limit: number) => Promise<T[]>, page = 500, most = 40): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < most; i++) {
    const got = await read(i * page, page);
    rows.push(...got);
    if (got.length < page) break;
  }
  return rows;
}

/** Where webx-control answers a workspace's rows (every row, for none). The key is encoded: it is whatever the public sign-up or an
 * operator made it (capitals, Thai letters, dots), not only a-z, 0-9 and `-`. */
export function controlPoliciesUrl(base: string, tenantKey: string | null | undefined): string {
  return `${base}/engine/field-policies${tenantKey ? `?tenant=${encodeURIComponent(tenantKey)}` : ''}`;
}

/** The rows webx-control answers for a workspace, with the engines' credential. Anything but a 2xx is an error, so that the caller keeps
 * what it last read and says so, and does not take the answer to a question that failed for a list that is empty. */
export async function readControlPolicies(
  cfg: { base: string; engineToken: string },
  tenantKey: string | null | undefined,
  doFetch: (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }> = fetch as any,
): Promise<any[]> {
  const r = await doFetch(controlPoliciesUrl(cfg.base, tenantKey), { headers: { Authorization: `Bearer ${cfg.engineToken}` }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`webx-control's field policies answered ${r.status}`);
  const body: any = await r.json();
  return Array.isArray(body?.data) ? body.data : [];
}

export type PolicySlot = { at: number; list: any[] };
/** How long a list is kept before it is read again: the other instances of Studio and the other engines read at the same rate. */
export const POLICY_TTL_MS = 15_000;

/**
 * One slot's rows (a workspace's, or every row for none) from the cache while they are fresh, else read again with `read`. A read that
 * fails keeps the list last read for the slot, none at the very start (nothing is held back until the answer comes: the engine's
 * backstop is open while it cannot be asked), asks again after the TTL, and says so with `warn` every time, so that it is seen.
 */
export async function cachedPolicies(
  cache: Map<string, PolicySlot>,
  slot: string,
  now: number,
  read: () => Promise<any[]>,
  warn: (message: string) => void,
  opts: { ttl?: number; most?: number } = {},
): Promise<any[]> {
  const have = cache.get(slot);
  if (!have || now - have.at > (opts.ttl ?? POLICY_TTL_MS)) {
    try {
      const list = await read();
      if (cache.size > (opts.most ?? 500)) cache.clear();
      cache.set(slot, { at: now, list });
    } catch (e: any) {
      warn(
        `[field-policy] the field policies${slot ? ` of workspace "${slot}"` : ''} could not be read: ${e?.message ?? e}; ` +
          (have ? `the ${have.list.length} row(s) read at ${new Date(have.at).toISOString()} go on applying` : 'none have been read yet, so none applies until they can be'),
      );
      cache.set(slot, { at: now, list: have?.list ?? [] });
    }
  }
  return cache.get(slot)!.list;
}
