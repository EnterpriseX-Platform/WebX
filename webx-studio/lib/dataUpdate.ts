// A "data update" review: a proposed new version of a dataset's rows, filed on the Reviews board by an importer that reads a
// publisher's own data file (a statistics office's release, an index's download) and found figures that differ from the published
// ones. The importer cannot write the dataset itself: a write is believed only for a person (rust-engine/src/acting.rs), and new
// figures on a public site should come in under a person's name. On the board the person sees what would change and where it comes
// from, and Apply writes the rows into the dataset's draft in each language, as them; they check the figures and publish.
// Pure, so the rules are tested (tests/data-update.test.ts); ReviewBoard.tsx draws the card.

/** The one fields an Apply writes; a proposal that names others is not believed about them. */
export const DATA_UPDATE_FIELDS = ["rows", "updatedOn", "sourceName"] as const;

export type DataChange = { row: Record<string, unknown>; field: string; from: unknown; to: unknown };
export type DataUpdatePayload = {
  fields?: Record<string, unknown>;
  locales?: string[];
  /** the rows the importer compared with, required: a dataset whose rows differ now, in any language, has changed since, and the
   *  proposal is not applied; the card's list is worked out from these and the rows an Apply writes */
  baseRows?: Record<string, unknown>[];
  /** the fields that name a row (such as country and year), so a changed figure is listed as a change, not a row taken out and one added */
  keys?: string[];
  /** the importer's own account of the change; not shown, because the card lists what an Apply would write */
  changes?: DataChange[];
  added?: Record<string, unknown>[];
  source?: { name?: string; url?: string; file?: string; sha256?: string; fetchedAt?: string };
  /** what the person should look at too, such as pages whose text quotes a figure that changes */
  notes?: string[];
};

/** What an Apply writes into each locale's draft: the allowed fields only, and the figures always as not yet checked. */
export function dataUpdateWrite(p: DataUpdatePayload | undefined): Record<string, unknown> | null {
  const f = p?.fields;
  if (!f || !Array.isArray(f.rows) || !Array.isArray(p?.baseRows)) return null;
  const out: Record<string, unknown> = {};
  for (const k of DATA_UPDATE_FIELDS) if (k in f) out[k] = f[k];
  out.verified = false;
  return out;
}

/** The locales an Apply writes and a Publish publishes: the proposal's, or the default locale alone. */
export function dataUpdateLocales(p: DataUpdatePayload | undefined): string[] {
  const l = (p?.locales || []).filter((x) => typeof x === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(x));
  return l.length ? [...new Set(l)] : ["th"];
}

/** A value with its object keys in order, so two copies of the same rows compare equal however they were written. */
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as any)[k])])) : v;

/** Has the dataset changed since the importer compared it? Then the proposal may undo someone's edit, and is not applied. */
export function dataUpdateStale(p: DataUpdatePayload | undefined, entry: { rows?: unknown } | null): boolean {
  if (!entry || !Array.isArray(p?.baseRows)) return true;
  return JSON.stringify(canon(entry.rows ?? [])) !== JSON.stringify(canon(p.baseRows));
}

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "–" : String(v));

type Row = Record<string, unknown>;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const rowName = (r: Row) => Object.values(r).map(show).join(" · ");

/** The rows' keys, when every row in both lists has one and no key is there twice; else null, and rows are compared whole. */
function keyed(p: DataUpdatePayload, base: Row[], next: Row[]): ((r: Row) => string) | null {
  const keys = (p.keys || []).filter((k) => typeof k === "string" && k);
  if (!keys.length) return null;
  const key = (r: Row) => JSON.stringify(keys.map((k) => r?.[k] ?? null));
  for (const list of [base, next]) {
    const seen = new Set<string>();
    for (const r of list) { if (keys.some((k) => r?.[k] === undefined || r?.[k] === null) || seen.has(key(r))) return null; seen.add(key(r)); }
  }
  return key;
}

/** The lines the card lists, worked out from the rows the importer compared with and the rows an Apply writes, so the card shows
 *  exactly what would change: each changed figure as "row · field: old → new", then the rows added ("+") and taken out ("−"). */
export function dataUpdateLines(p: DataUpdatePayload | undefined, max = 8): { lines: string[]; more: number } {
  const base: Row[] = Array.isArray(p?.baseRows) ? p!.baseRows! : [];
  const next: Row[] = Array.isArray(p?.fields?.rows) ? (p!.fields!.rows as Row[]) : [];
  const all: string[] = [];
  const key = p ? keyed(p, base, next) : null;
  if (key) {
    const keys = (p!.keys || []).filter((k) => typeof k === "string" && k);
    const old = new Map(base.map((r) => [key(r), r]));
    const now = new Map(next.map((r) => [key(r), r]));
    for (const r of next) {
      const o = old.get(key(r));
      if (!o) continue;
      const name = keys.map((k) => show(r[k])).join(" · ");
      for (const f of [...new Set([...Object.keys(o), ...Object.keys(r)])]) if (!keys.includes(f) && !same(o[f], r[f])) all.push(`${name} · ${f}: ${show(o[f])} → ${show(r[f])}`);
    }
    for (const r of next) if (!old.has(key(r))) all.push(`+ ${rowName(r)}`);
    for (const r of base) if (!now.has(key(r))) all.push(`− ${rowName(r)}`);
  } else {
    const left = [...base];
    const added: Row[] = [];
    for (const r of next) { const i = left.findIndex((o) => same(o, r)); if (i >= 0) left.splice(i, 1); else added.push(r); }
    for (const r of added) all.push(`+ ${rowName(r)}`);
    for (const r of left) all.push(`− ${rowName(r)}`);
  }
  return { lines: all.slice(0, max), more: Math.max(0, all.length - max) };
}
