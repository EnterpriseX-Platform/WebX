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
 * engine's own idea of the client's, ctx.request.ip: what Koa makes of the connection under the server's proxy setting (config/server.ts).
 * Behind a reverse proxy every client has the proxy's address, and so shares the one budget (ten tries in ten minutes for all of them),
 * unless the proxy passes the client's address on and the engine is set to read it. */
import { hasInternalSecret } from '../utils/internal-secret';
import { isServiceAccount } from '../utils/service-accounts';
import { routedPath } from '../utils/routed-path';

const hits = new Map<string, number[]>();

function hit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  let arr = hits.get(key);
  if (!arr) { arr = []; hits.set(key, arr); }
  // Evict anything outside the window, then check + record in one pass.
  let i = 0;
  while (i < arr.length && arr[i] < cutoff) i++;
  if (i > 0) arr.splice(0, i);
  if (arr.length >= max) return false;
  arr.push(now);
  return true;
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
      const ip = ctx.request.ip || 'unknown';
      let ok = true;
      if (p === '/api/mfa/verify') {
        // the address alone: no e-mail of the request, no exemption for one that names a service account (see the header)
        ok = hit('mfa:' + ip, 10, 10 * 60 * 1000); // 10 ครั้ง/10 นาที ต่อที่อยู่ของผู้เรียก
      } else if (p === '/admin/login' || p === '/admin/forgot-password') {
        const email = String(ctx.request.body?.email || '').toLowerCase();
        // the service accounts (utils/service-accounts.ts, C4 step 8: the scheduler's, and any per-workspace one) are infrastructure
        if (!isServiceAccount(email)) {
          ok = hit('login:' + ip + ':' + (email || 'unknown'), 10, 10 * 60 * 1000); // 10 ครั้ง/10 นาที ต่อ (ip, email)
        }
      } else if (p.indexOf('/api/') === 0) {
        ok = hit('api:' + ip, 60, 60 * 1000); // 60 ครั้ง/นาที
      }
      if (!ok) {
        ctx.status = 429;
        ctx.set('Retry-After', '60');
        ctx.body = { error: { status: 429, name: 'TooManyRequests', message: 'คำขอมากเกินไป โปรดลองใหม่ภายหลัง' } };
        return;
      }
    }
    if (hits.size > 20000) {
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const [k, arr] of hits) { if (!arr.length || arr[arr.length - 1] < cutoff) hits.delete(k); }
    }
    return next();
  };
};
