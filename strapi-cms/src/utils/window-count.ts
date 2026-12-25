/* A count per key in fixed windows, for the public routes with a limit of their own (api/ab-event, api/search-stat, api/assist).
 *
 * A key's window starts at its first request and lasts `windowMs`; in it, `limit` requests are let through and the rest refused. Keys
 * whose window has ended are dropped, at most once a window, when a request comes, so the map holds only the keys seen in about the two
 * windows before the latest request, however many a caller makes up (a quiet engine keeps them until its next request), and no request pays
 * for walking it more often than that. */
export type WindowCount = {
  /** Counts a request under `key`: true while the key is within its limit, false (counting nothing more) once it has had `limit` in its
   * window. */
  allow(key: string, now?: number): boolean;
  /** How many keys it holds. */
  size(): number;
};

export function windowCount(limit: number, windowMs: number): WindowCount {
  const hits = new Map<string, { n: number; t: number }>();
  let swept = Date.now();
  return {
    allow(key: string, now = Date.now()): boolean {
      if (now - swept >= windowMs) {
        for (const [k, rec] of hits) if (now - rec.t >= windowMs) hits.delete(k);
        swept = now;
      }
      const rec = hits.get(key);
      if (rec && now - rec.t < windowMs) {
        if (rec.n >= limit) return false;
        rec.n++;
        return true;
      }
      hits.set(key, { n: 1, t: now });
      return true;
    },
    size: () => hits.size,
  };
}
