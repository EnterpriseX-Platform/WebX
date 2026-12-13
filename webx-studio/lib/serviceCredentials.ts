// The scheduler's service credentials: a Strapi admin token and a WordPress application password, for the calls Studio makes
// with no person's own engine credential (bookkeeping, the release scheduler, background jobs and, from C4 step 6, a person
// signed in through webx-control, whose calls carry this credential plus who they are acting for). Moved here from
// lib/cms/governance.ts, so lib/engineAuth.ts can use them without importing governance.
//
// Held once per process (on globalThis), not once per module: Next bundles route handlers and pages apart, and its dev server
// loads a module again as it compiles new routes, so a module-level cache signed the scheduler in to Strapi once per copy. Strapi
// allows 20 admin sign-ins per 10 minutes per e-mail and address (strapi-cms/config/admin.ts), and the copies used that up: found
// in CI (C4 step 6), where bookkeeping then failed ("No such workspace", a 503 at sign-in).
type SchedulerState = {
  strapi: { at: number; token: string | null; refresh: string | null };
  refreshing: Promise<string | null> | null;
  wp: string | null;
};
const holder = globalThis as typeof globalThis & { __webxScheduler?: SchedulerState };
const state: SchedulerState = (holder.__webxScheduler ??= { strapi: { at: 0, token: null, refresh: null }, refreshing: null, wp: null });
import "server-only";
import { STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD, WORDPRESS_SCHEDULER_USERNAME, WORDPRESS_SCHEDULER_APP_PASSWORD } from "./config";
import { strapiLogin, strapiRefresh } from "./strapi";
import { wordpressLogin } from "./wordpress";

// The scheduler has no browser session cookie to read a token from, so it
// logs in as a dedicated service account (strapi-cms/src/seed/seed.ts's
// seedScheduler; a WordPress equivalent needs its own Application Password —
// see webx-studio/.env.example) and holds the token briefly. Release
// bookkeeping is always Strapi (see RELEASE_UID's module-header note), so a
// Strapi token is required for the scheduler to do anything; the WordPress
// token is only needed if a due release actually contains a WordPress item.
// Phase 6 also routes every BOOKKEEPING_UIDS operation through this same
// credential (see strapiBookkeeping/withContentAdapter) — a WordPress-session
// admin hits the Users/Field Access/Audit Log/Releases pages far more often
// than the scheduler ever ticks, so the cache TTL is close to the token's
// own ~30min lifetime (SESSION_TTL) rather than a short interval: logging in
// this often is what tripped Strapi's own admin-login rate limiter during
// Phase 6 verification.
// Single-flight guard: without this, two calls landing during the same
// cache-miss window (e.g. SSO's login-initiation and callback routes, a few
// hundred ms apart) each independently decide the cache is stale and fire
// their own /admin/login — found live during SSO verification, where the
// second one tripped the rate limiter the first had just cleared. Every
// concurrent caller now awaits the SAME in-flight refresh instead.
export async function schedulerStrapiToken(): Promise<string | null> {
  if (Date.now() - state.strapi.at > 25 * 60_000 || !state.strapi.token) {
    if (!state.refreshing) {
      state.refreshing = (async () => {
        try {
          // Prefer refreshing the existing session over a fresh /admin/login —
          // the refresh endpoint isn't behind the same brute-force rate
          // limiter, and at this call frequency (every BOOKKEEPING_UIDS
          // operation, not just a scheduler tick) a full re-login every cache
          // expiry tripped it during Phase 6 verification.
          if (state.strapi.refresh) {
            const rr = await strapiRefresh(state.strapi.refresh);
            if (rr) {
              state.strapi = { at: Date.now(), token: rr.token, refresh: rr.refresh ?? state.strapi.refresh };
              return state.strapi.token;
            }
          }
          if (!STRAPI_SCHEDULER_EMAIL || !STRAPI_SCHEDULER_PASSWORD) return null;
          const r = await strapiLogin(STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD);
          // Only cache on success — a transient failure (Strapi briefly down,
          // its login rate-limiter tripped) shouldn't lock bookkeeping out for
          // the full cache window; retry on the very next call instead.
          if (r.ok) state.strapi = { at: Date.now(), token: r.token, refresh: r.refresh ?? null };
          return state.strapi.token;
        } finally {
          state.refreshing = null;
        }
      })();
    }
    return state.refreshing;
  }
  return state.strapi.token;
}
export async function schedulerWpToken(): Promise<string | null> {
  // Only cache on SUCCESS — same fix as schedulerStrapiToken's own comment
  // above already explains for the Strapi side. This used to cache `null`
  // itself on a single failed login (WordPress briefly down, credentials
  // not yet configured at boot) using `undefined` as the only "unset"
  // sentinel — after that one failure, every WordPress-engine operation
  // (user management, release publishing, plan-limit counting, tenant-term
  // creation) silently failed or returned 0 for the rest of the process's
  // life, since nothing ever retried. Application Passwords genuinely don't
  // expire, so caching a real token for the process lifetime is still
  // correct — it's caching the ABSENCE of one that was the bug.
  if (state.wp) return state.wp;
  if (!WORDPRESS_SCHEDULER_USERNAME || !WORDPRESS_SCHEDULER_APP_PASSWORD) return null;
  const r = await wordpressLogin(WORDPRESS_SCHEDULER_USERNAME, WORDPRESS_SCHEDULER_APP_PASSWORD);
  if (r.ok) state.wp = r.token;
  return state.wp;
}
