import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE, CONTROL_ACCESS_COOKIE } from "@/lib/config";
import { peekClaims } from "@/lib/tokenPeek";
import { clientAddress, trustedProxies } from "@/lib/clientAddress";
import { crossSiteRefusal, csrfExempt, parseTrustedOrigins } from "@/lib/csrf";

// Basic per-IP rate limiting for the BFF's own API routes — previously
// nothing here at all (Strapi's own API had src/middlewares/rate-limit.ts;
// webx-studio's had no equivalent — gap audit). Sliding window (a
// timestamp log per key), same shape as Strapi's own limiter, deliberately
// simple in-memory state: this matches the self-host/Docker-Compose
// deployment target (DEPLOY.md path A, one long-lived Node process) that's
// the realistic target for an on-prem deployment; a multi-instance
// serverless deployment would need a shared store instead, out of scope here.
const hits = new Map<string, number[]>();
// The caps can be set: everyone behind one address (an office network whose proxy sends no X-Forwarded-For, or a test run where
// every spec signs in from one machine) shares one bucket, and 10 sign-ins in 10 minutes is little for that.
const AUTH_MAX = Math.max(1, Math.floor(Number(process.env.WEBX_AUTH_RATE_MAX)) || 10);
const API_MAX = Math.max(1, Math.floor(Number(process.env.WEBX_API_RATE_MAX)) || 60);

function hit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  let arr = hits.get(key);
  if (!arr) { arr = []; hits.set(key, arr); }
  let i = 0;
  while (i < arr.length && arr[i] < cutoff) i++;
  if (i > 0) arr.splice(0, i);
  if (arr.length >= max) return false;
  arr.push(now);
  return true;
}

// How many reverse proxies of ours stand in front of Studio (WEBX_TRUSTED_PROXIES, one unless set): which X-Forwarded-For
// entry may be believed. The first entry may not: it is the one the caller writes, and used as the key it let anyone pick a
// fresh address per attempt and so never reach the sign-in limit (lib/clientAddress.ts).
const PROXIES = trustedProxies(process.env.WEBX_TRUSTED_PROXIES);

function clientIp(req: NextRequest): string {
  // req.ip (Vercel-only, removed from NextRequest as of Next 15) isn't available here, so a request that does not come through
  // a proxy (local dev) shares one "unknown" bucket.
  return clientAddress(req.headers.get("x-forwarded-for"), PROXIES);
}

const AUTH_PREFIX = "/api/auth/";
// Refreshing, switching workspace and logging out are not guesses at anyone's credentials: they count with the rest of the API,
// not against the 10 sign-ins per 10 minutes (D16: a refresh every 13 minutes per tab would use that up on a shared address).
const NOT_SIGN_IN = new Set(["/api/auth/refresh", "/api/auth/switch", "/api/auth/logout"]);

// Pages on other origins that may post to this API (WEBX_TRUSTED_ORIGINS, comma-separated). None unless set: the API is
// called by Studio's own pages, which are same-origin (lib/csrf.ts).
const TRUSTED_ORIGINS = parseTrustedOrigins(process.env.WEBX_TRUSTED_ORIGINS);

// Gate every app route on the presence of a session cookie. Token *validity* is
// re-checked server-side in the (app) layout via /admin/users/me.
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Who is asking comes before how often: a page on another site that posts with the visitor's cookie is refused before it
  // can use up the visitor's sign-in attempts (the limits below count per address, and that address is the visitor's).
  if (pathname.startsWith("/api/") && !csrfExempt(pathname)) {
    const refusal = crossSiteRefusal({
      method: req.method,
      origin: req.headers.get("origin"),
      secFetchSite: req.headers.get("sec-fetch-site"),
      host: req.headers.get("host"),
      forwardedHost: req.headers.get("x-forwarded-host"),
    }, TRUSTED_ORIGINS);
    if (refusal) {
      return NextResponse.json({ error: "This request came from another site and was refused." }, { status: 403 });
    }
  }

  if (req.method === "POST" && pathname.startsWith("/api/")) {
    const ip = clientIp(req);
    // Tighter cap for login/signup/MFA-verify/SSO — the actual
    // brute-force/credential-stuffing surface, matches Strapi's own
    // /admin/login convention (10 per 10 min). Everything else under
    // /api/* gets the broader general-abuse backstop.
    const ok = pathname.startsWith(AUTH_PREFIX) && !NOT_SIGN_IN.has(pathname)
      ? hit("auth:" + ip, AUTH_MAX, 10 * 60 * 1000)
      : hit("api:" + ip, API_MAX, 60 * 1000);
    if (!ok) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": "60" } }
      );
    }
    if (hits.size > 20000) {
      const evictBefore = Date.now() - 10 * 60 * 1000;
      for (const [k, arr] of hits) { if (!arr.length || arr[arr.length - 1] < evictBefore) hits.delete(k); }
    }
  }

  // login, signup (both public by definition — gating signup on already
  // having a session would defeat the point of it), the auth API, and
  // api/internal (its own secret-header auth — see
  // app/api/internal/releases/process-due, called by an external scheduler
  // with no session cookie) stay open, same as before — just no longer
  // excluded from the matcher entirely, since the rate limiter above still
  // needs to see them. api/webhooks joins them for the same reason as
  // api/internal: Stripe's own servers call this with no session cookie at
  // all (auth is stripe.webhooks.constructEvent's signature check inside
  // the route itself, not a cookie) — found live testing app/api/webhooks/
  // stripe/route.ts: without this, every real Stripe delivery silently
  // redirected to the login page's HTML instead of ever reaching the
  // handler, so no subscription state would ever update after checkout.
  if (
    pathname === "/login" || pathname === "/signup" || pathname === "/auth/resume" ||
    pathname.startsWith(AUTH_PREFIX) || pathname.startsWith("/api/internal") || pathname.startsWith("/api/webhooks")
  ) {
    return NextResponse.next();
  }

  // C4 step 6: a session made by webx-control. Its access token lasts 15 minutes; once it has run out (or is about to) the page
  // goes through /auth/resume, which refreshes it with the refresh cookie (sent to /api/auth only, never from another site) and
  // comes back. Only the expiry is read here, unchecked: who the person is, and whether the session is still good, is decided by
  // the page itself (lib/identity.ts).
  const control = req.cookies.get(CONTROL_ACCESS_COOKIE)?.value;
  if (control && !pathname.startsWith("/api/")) {
    const exp = peekClaims(control)?.exp;
    if (!exp || exp * 1000 - Date.now() < 30_000) {
      const url = req.nextUrl.clone();
      url.pathname = "/auth/resume";
      url.search = "";
      url.searchParams.set("next", pathname + req.nextUrl.search);
      return NextResponse.redirect(url);
    }
  }

  const hasSession = Boolean(req.cookies.get(SESSION_COOKIE)?.value) || Boolean(control);
  if (!hasSession) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
