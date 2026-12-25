/* The address a request counts under and is logged under. One place works it out, for the per-address counts (middlewares/rate-limit.ts and
 * the public routes' own) and for the traffic log (middlewares/traffic-log.ts), so that they cannot differ.
 *
 * Without TRUST_PROXY it is the address the connection came from. With a reverse proxy in front that address is the proxy's, the same for
 * every client, so an operator who has one says so: TRUST_PROXY=true for one proxy, a number for more. X-Forwarded-For is a list. Each
 * reverse proxy of ours that handles a request adds the address it received it from at the end, so the entry that can be believed is the
 * one the outermost of them added: that many places from the right. Everything to its left was written by the caller, who can put anything
 * there, and believing the first entry would let a caller choose the address it is counted and logged under. With no proxy set, too few
 * entries (the request did not pass through all of them) or an entry that is not an address, the connecting address is used.
 *
 * The same rule as webx-studio/lib/clientAddress.ts and webx-control/src/visitors.rs client_ip (WEBX_TRUSTED_PROXIES). Like them, the counts
 * take an IPv6 address by its /64 (countKey): the smallest block one customer is given, so moving about inside it buys no fresh count (a caller
 * given a larger block has a count for each /64 of it; the gate's code page also counts all clients together, utils/mfa.ts). The
 * traffic log keeps the whole address. The ways the engine differs from Studio: unset, TRUST_PROXY means no proxy (Studio's setting means
 * one); a value that is no number means none (Studio's, one); and where no entry can be believed the engine has the connecting address to
 * fall back on (Studio's middleware has none, and counts such requests together).
 *
 * Koa's own proxy option (app.proxy, set in Strapi by server.proxy.koa) is not used for this: by default it takes the first entry, and it
 * also makes the engine believe X-Forwarded-Host and X-Forwarded-Proto, which nothing here asks for. config/server.ts leaves it off.
 */
import { isIP } from 'net';

/** TRUST_PROXY: how many reverse proxies of the operator's stand in front of the engine. `true` is one, a number from 1 to 99 is that many;
 * unset, empty, `false`, `0` and anything else mean none, and X-Forwarded-For is not read. */
export function trustedProxies(value: unknown): number {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'true') return 1;
  return /^[1-9]\d?$/.test(v) ? Number(v) : 0;
}

/** The eight 16-bit groups of an IPv6 address (`::` expanded, an IPv4 tail allowed), or null. A zone id (`%eth0`) names an interface of this
 * machine, not the client, and is left out. */
function v6Groups(text: string): number[] | null {
  let s = text.split('%')[0];
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) {
    if (isIP(tail[2]) !== 4) return null;
    const [a, b, c, d] = tail[2].split('.').map(Number);
    s = tail[1] + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (x: string) => (x === '' ? [] : x.split(':'));
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  if (halves.length === 1 ? head.length !== 8 : head.length + rest.length > 7) return null;
  const zeros = halves.length === 2 ? new Array(8 - head.length - rest.length).fill('0') : [];
  const all = [...head, ...zeros, ...rest].map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  return all.length === 8 && all.every((n) => Number.isInteger(n)) ? all : null;
}

/** IPv6 groups in the short form RFC 5952 gives: lower case, no leading zeros, the longest run of two or more zero groups (the first, of
 * runs as long) written `::`. */
function v6Text(g: number[]): string {
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  if (bestLen < 2) return hex.join(':');
  return hex.slice(0, best).join(':') + '::' + hex.slice(best + bestLen).join(':');
}

/** An address as one text, the same however it was written: IPv4 as it is, an IPv4 address in an IPv6 form (`::ffff:1.2.3.4`,
 * `::ffff:102:304`, written out in full) as the IPv4 address, any other IPv6 address in its short form without a zone id; null when the
 * text is no address. */
export function addressText(text: string): string | null {
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6) return null;
  const g = v6Groups(text);
  if (!g) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  return v6Text(g);
}

/** One X-Forwarded-For entry as a proxy writes it (bare, with a port, or an IPv6 address in brackets), as the address it holds (addressText);
 * null when it holds none. */
export function entryAddress(entry: string): string | null {
  let host = entry.trim();
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close < 0) return null;
    const after = host.slice(close + 1);
    if (after !== '' && !/^:\d{1,5}$/.test(after)) return null;
    host = host.slice(1, close);
  } else if (host.split(':').length === 2) {
    const [bare, port] = host.split(':'); // 203.0.113.7:51234
    if (!/^\d{1,5}$/.test(port)) return null;
    host = bare;
  }
  return addressText(host);
}

/** The address a request counts under, from the connecting address, X-Forwarded-For (as one text: Node joins the lines of a repeated header
 * with commas) and the number of proxies in front. With proxies set, the connecting address it falls back on is written as an entry is. */
export function addressFrom(connecting: string, forwarded: unknown, proxies: number): string {
  if (!(proxies >= 1)) return connecting;
  const fallback = addressText(connecting) ?? connecting;
  const entries = String(forwarded ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (entries.length < proxies) return fallback;
  return entryAddress(entries[entries.length - proxies]) ?? fallback;
}

/** The address this request counts under; empty when it has none at all (the connection is gone). Without TRUST_PROXY it is exactly the
 * request's own `ip`. */
export function clientAddress(ctx: any): string {
  const req = ctx?.request;
  const proxies = trustedProxies(process.env.TRUST_PROXY);
  if (proxies === 0) return String(req?.ip || '');
  const connecting = String(req?.socket?.remoteAddress || req?.ip || '');
  return addressFrom(connecting, req?.headers?.['x-forwarded-for'] ?? req?.header?.['x-forwarded-for'], proxies);
}

/** What a per-address count counts an address by: an IPv4 address as it is, an IPv6 address by its /64 (written `2001:db8:1:2::/64`, as
 * Studio writes it), so that a client takes no fresh count by moving about inside one /64. Text that is no address is
 * counted as it is (empty stays empty). */
export function limitKey(address: string): string {
  const text = addressText(address);
  if (text === null) return address;
  if (isIP(text) === 4) return text;
  const g = v6Groups(text) as number[];
  return g.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';
}

/** The key the per-address limits count this request under: its address (clientAddress), an IPv6 one by its /64 (limitKey). Empty when
 * the request has no address at all. */
export function countKey(ctx: any): string {
  return limitKey(clientAddress(ctx));
}
