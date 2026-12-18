// What to give each workspace of the platform's field policies, and what to take away (tools/assign-field-policies.mjs reads and writes;
// this only decides, so that it can be tested without a server).
//
// A field policy names the workspace it is for (`tenantKey`, 15 Dec 2026). The rows made before that name none: they are the
// platform's, they hold every workspace, and only an operator changes them, so a workspace's administrators cannot loosen what was set
// before the key. Handing them over is the operator's decision, workspace by workspace or all at once: the workspace gets its own copy
// of what held it, which its administrators then manage, and the platform's row, which no one but an operator could change, goes.
//
// Nothing is loosened on the way. A workspace that already has a row for the same role and content type keeps it and gets the platform's
// hidden and read-only fields added to it, never taken from it; the platform's rows are taken away only when every workspace holds
// what they held, and a failed write leaves them where they are.

const names = (v) => (Array.isArray(v) ? v.filter((f) => typeof f === "string") : []);
const union = (a, b) => [...new Set([...a, ...b])];
const rest = (a, b) => a.filter((f) => !b.includes(f));
const kindOf = (row) => `${row.role}\u0000${row.contentType}`;

/** A row that names no workspace: the platform's. */
export const isPlatform = (row) => String(row?.tenantKey ?? "") === "";

/**
 * @param rows  every field policy there is, as the engine keeps them ({documentId, role, contentType, hidden, readonly, tenantKey})
 * @param keys  the keys of the workspaces there are
 * @param opts  { to: the workspaces to hand them to (default: all), keepPlatform: leave the platform's rows where they are }
 * @returns { create: rows to make, update: rows to change (the fields to put in them), remove: the platform's rows to delete, notes, counts }
 */
export function plan(rows, keys, opts = {}) {
  const known = new Set(keys);
  if (!known.size) throw new Error("there are no workspaces to hand the policies to");
  const to = opts.to?.length ? [...new Set(opts.to)] : [...known];
  const unknown = to.filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`not a workspace: ${unknown.join(", ")} (they are ${[...known].join(", ")})`);

  const platform = rows.filter(isPlatform);
  // the platform's rows for one role and content type hold everyone together: what they hide and lock, all of it
  const specs = new Map();
  for (const p of platform) {
    const s = specs.get(kindOf(p)) ?? { role: p.role, contentType: p.contentType, hidden: [], readonly: [] };
    s.hidden = union(s.hidden, names(p.hidden));
    s.readonly = union(s.readonly, names(p.readonly));
    specs.set(kindOf(p), s);
  }
  // each workspace's own rows by role and content type (the table can hold two: the first one is changed)
  const own = new Map();
  const orphans = [];
  for (const r of rows) {
    if (isPlatform(r)) continue;
    if (!known.has(r.tenantKey)) { orphans.push(r); continue; }
    const k = `${r.tenantKey}\u0001${kindOf(r)}`;
    own.set(k, [...(own.get(k) ?? []), r]);
  }

  const out = { create: [], update: [], remove: [], notes: [], held: 0, empty: 0, orphans: orphans.length, platform: platform.length };
  for (const s of specs.values()) {
    if (!s.hidden.length && !s.readonly.length) { out.empty++; continue; } // holds nothing: nothing to copy
    for (const key of to) {
      const mine = own.get(`${key}\u0001${s.role}\u0000${s.contentType}`) ?? [];
      if (!mine.length) {
        out.create.push({ tenantKey: key, role: s.role, contentType: s.contentType, hidden: s.hidden, readonly: s.readonly });
        continue;
      }
      const hidden = mine.flatMap((r) => names(r.hidden)), readonly = mine.flatMap((r) => names(r.readonly));
      const lack = { hidden: rest(s.hidden, hidden), readonly: rest(s.readonly, readonly) };
      if (!lack.hidden.length && !lack.readonly.length) { out.held++; continue; }
      const first = mine[0];
      out.update.push({
        tenantKey: key, role: s.role, contentType: s.contentType, documentId: first.documentId,
        hidden: union(names(first.hidden), lack.hidden), readonly: union(names(first.readonly), lack.readonly),
        was: { hidden: names(first.hidden), readonly: names(first.readonly) },
      });
    }
  }

  const all = [...known].every((k) => to.includes(k));
  if (opts.keepPlatform) {
    out.notes.push("the platform's rows are kept: they go on holding every workspace, whatever the workspace's own copy says");
  } else if (!all) {
    out.notes.push(`the platform's rows are kept, since the workspaces not named (${[...known].filter((k) => !to.includes(k)).join(", ")}) are still held by them`);
  } else {
    out.remove = platform;
  }
  if (orphans.length) out.notes.push(`${orphans.length} row(s) name a workspace that is not registered (${[...new Set(orphans.map((r) => r.tenantKey))].join(", ")}): they hold no one, and are left`);
  return out;
}
