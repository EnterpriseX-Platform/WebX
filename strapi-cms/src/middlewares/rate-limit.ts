/* rate-limit — กันยิงซ้ำ: ล็อกอินหลังบ้าน + POST /api (ฟอร์มสาธารณะ)
 *
 * Sliding window (a timestamp log per key, not a single fixed-reset
 * counter): a fixed window would let up to 2x max through across
 * a window boundary (e.g. max=10 at t=599s, another 10 at t=600s = 20 in
 * under a second) and reset the count to a flat 0 the instant the window
 * rolled over, rather than reflecting fading-out recent activity.
 *
 * The /admin/login bucket keys per (ip, email), not on IP alone. Every
 * caller in this deployment — every human admin, the scheduler service
 * account, self-serve signup's auto-login, SSO, MFA-disable's re-proof —
 * shares one container IP (webx -> strapi in docker-compose), so an
 * IP-only key would put them all in ONE bucket: a handful of staff signing
 * in around the same time, or the scheduler refreshing its own token,
 * could lock out everyone else on a platform-wide 10-per-10-minute cap.
 * Keyed per (ip, email), one busy or misbehaving account does not exhaust
 * the budget for every other login — and the scheduler account is exempt
 * entirely, the same way requireUnscoped()-style
 * exemptions work elsewhere in this system for the one caller that's
 * infrastructure, not a person hitting "sign in" too many times.
 *
 * The gate's own code page (POST /api/mfa/verify, the form of api/security) is counted by the client's address alone. The code it takes
 * belongs to no account: it is checked against the one key of the deployment, and the form sends no e-mail. So nothing the request says
 * about itself is anything to count by: a count that included an e-mail would give a client that names another at each try a count of its
 * own every time, and one that let a service account's address pass uncounted would let a request choose to be left out. The address is the
 * one utils/client-address.ts works out: the address the connection came from or, when TRUST_PROXY says a reverse proxy of the operator's
 * stands in front, the X-Forwarded-For entry that proxy added; an IPv6 address counts by its /64 (countKey), so a client takes no fresh count
 * by moving about inside one /64. A caller given a larger block (a /56, a /48) has a count for each /64 of it, so the page also counts the
 * wrong codes of all clients together and takes none past thirty in ten minutes (MAX_WRONG_CODES, utils/mfa.ts): that holds the guessing of
 * the one key to a rate, whatever addresses a caller has, with five more for each pass of the gate it holds (one code makes no more than
 * one pass). Without TRUST_PROXY, behind a reverse proxy every client has the proxy's address,
 * and so shares the one budget (ten tries in ten minutes for all of them). A browser that brings a good pass of the gate (utils/mfa.ts) is
 * counted by its pass instead, at the code page itself, so that the tries of others at its address do not keep it out. */
import { hasInternalSecret } from '../utils/internal-secret';
import { isServiceAccount } from '../utils/service-accounts';
import { routedPath } from '../utils/routed-path';
import { countKey } from '../utils/client-address';
import { passOf } from '../utils/mfa';

const hits = new Map<string, number[]>();
// When the keys were last walked for ones with no request in the longest window (sweep below).
let swept = Date.now();

/** Counts a request under a key: 0 when it is taken; when the key has had `max` in the window, how long until the oldest of them is out of
 * it (more than 0), and the request is not counted. A request is in the window while it is less than windowMs old. */
function hit(key: string, max: number, windowMs: number): number {
  const now = Date.now();
  const cutoff = now - windowMs;
  let arr = hits.get(key);
  if (!arr) { arr = []; hits.set(key, arr); }
  // Evict anything outside the window, then check + record in one pass.
  let i = 0;
  while (i < arr.length && arr[i] <= cutoff) i++;
  if (i > 0) arr.splice(0, i);
  if (arr.length >= max) return arr[0] + windowMs - now;
  arr.push(now);
  return 0;
}

/** Drops the keys with no request in the longest window (ten minutes), at most once a minute, when a request comes: the map then holds about
 * the keys of the eleven minutes before the latest request (a quiet engine keeps them until its next one), and no request pays for walking it
 * more often than that. */
function sweep(now: number): void {
  if (now - swept < 60 * 1000) return;
  swept = now;
  const cutoff = now - 10 * 60 * 1000;
  for (const [k, arr] of hits) { if (!arr.length || arr[arr.length - 1] < cutoff) hits.delete(k); }
}

/** Whether a key is being counted now (for the tests). */
export function isCounted(key: string): boolean {
  return hits.has(key);
}

export default (_config: any, _ctx: any) => {
  return async (ctx: any, next: any) => {
    if (ctx.method === 'POST') {
      const p = routedPath(ctx.path);
      // webx-studio's own service calls (the agent worker heartbeats and
      // checkpoints every few seconds per job) all come from one container IP
      // and would share the public 60-per-minute bucket with every form post.
      if (p.indexOf('/api/internal/') === 0 && hasInternalSecret(ctx)) {
        return next();
      }
      const ip = countKey(ctx) || 'unknown';
      let wait = 0; // past a limit: how long until the client is taken again
      if (p === '/api/mfa/verify') {
        // the address alone: no e-mail of the request, no exemption for one that names a service account (see the header)
        // a browser with a good pass of the gate is counted by its pass at the code page (utils/mfa.ts)
        if (!passOf(ctx)) wait = hit('mfa:' + ip, 10, 10 * 60 * 1000); // 10 ครั้ง/10 นาที ต่อที่อยู่ของผู้เรียก
      } else if (p === '/admin/login' || p === '/admin/forgot-password') {
        // no e-mail address is longer than 254 characters (RFC 5321): a longer one is counted by its first 254, so a key never holds more
        const email = String(ctx.request.body?.email || '').slice(0, 254).toLowerCase();
        // the service accounts (utils/service-accounts.ts, C4 step 8: the scheduler's, and any per-workspace one) are infrastructure
        if (!isServiceAccount(email)) {
          wait = hit('login:' + ip + ':' + (email || 'unknown'), 10, 10 * 60 * 1000); // 10 ครั้ง/10 นาที ต่อ (ip, email)
        }
      } else if (p.indexOf('/api/') === 0) {
        wait = hit('api:' + ip, 60, 60 * 1000); // 60 ครั้ง/นาที
      }
      if (wait > 0) {
        ctx.status = 429;
        // when the oldest request of its window is out of it: a client that comes back then is taken
        ctx.set('Retry-After', String(Math.ceil(wait / 1000)));
        ctx.body = { error: { status: 429, name: 'TooManyRequests', message: 'คำขอมากเกินไป โปรดลองใหม่ภายหลัง' } };
        return;
      }
    }
    sweep(Date.now());
    return next();
  };
};
