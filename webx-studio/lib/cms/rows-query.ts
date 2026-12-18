// A list query (the filters, sort and page a screen asks the generic route for) answered from rows already in hand, for the types whose
// rows Studio gathers itself instead of asking the engine: the field policies of a workspace are its own rows together with the
// platform's (governance.ts, "Field policies"), which no single query to the engine or the control plane can ask for.
//
// It answers the filters the screens send: eq, ne, contains, gte and lte on a field of the row (a dotted path reads into a
// relation), the sort as `field:asc` or `field:desc` (several, separated by commas), and the page. A row is matched on the text of
// its value, as the engines' own filters match, so a number or a boolean asked for as "3" or "true" is found.
//
// No "server-only" import: it is plain code, so tests can load it.
import type { EntryList, EntryQuery } from "./types";

type Row = Record<string, any>;
type Filter = NonNullable<EntryQuery["filter"]>[number];

const valueAt = (r: Row, path: string): unknown => path.split(".").reduce<any>((v, k) => (v == null ? undefined : v[k]), r);
const text = (v: unknown): string => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** `a` against `b`: as numbers when both are, else as text (dates and ids written as ISO text order as they should). */
function order(a: unknown, b: unknown): number {
  const x = text(a), y = text(b);
  const nx = Number(x), ny = Number(y);
  if (x !== "" && y !== "" && Number.isFinite(nx) && Number.isFinite(ny)) return nx - ny;
  return x < y ? -1 : x > y ? 1 : 0;
}

function matches(row: Row, f: Filter): boolean {
  const have = valueAt(row, f.field);
  switch (f.op) {
    case "eq": return text(have) === text(f.value);
    case "ne": return text(have) !== text(f.value);
    case "contains": return text(have).toLowerCase().includes(text(f.value).toLowerCase());
    case "gte": return text(have) !== "" && order(have, f.value) >= 0;
    case "lte": return text(have) !== "" && order(have, f.value) <= 0;
    default: return false; // an operator this does not know matches nothing, never everything
  }
}

/** The page the query asks for out of `rows`, with the total that matched (before paging). Nothing is changed: the rows come back as
 * they are, sorted into a copy. A query with no sort keeps the order the rows came in. */
export function queryRows<T extends Row>(rows: T[], q?: EntryQuery): EntryList<T> {
  const hits = rows.filter((r) => (q?.filter || []).every((f) => matches(r, f)));
  const keys = (q?.sort || "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const [field, dir = "asc"] = s.split(":");
    return { field, sign: dir.toLowerCase() === "desc" ? -1 : 1 };
  });
  if (keys.length) {
    hits.sort((a, b) => {
      for (const k of keys) {
        const d = order(valueAt(a, k.field), valueAt(b, k.field));
        if (d) return k.sign * d;
      }
      return 0;
    });
  }
  const size = Math.max(1, Math.floor(q?.pageSize ?? 25));
  const page = Math.max(1, Math.floor(q?.page ?? 1));
  return { data: hits.slice((page - 1) * size, page * size), total: hits.length, pageCount: Math.max(1, Math.ceil(hits.length / size)) };
}
