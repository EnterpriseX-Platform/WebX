// Silent session renewal: exchange the rotating refresh token for a fresh
// access token and rotate both httpOnly cookies. Called by the client on a timer.
//
// C4 step 6: a session made by webx-control is refreshed there (its refresh cookie is sent to /api/auth only, and never from
// another site). The answer says when the new access token expires, so SessionKeeper refreshes again two minutes before.
import { NextResponse } from "next/server";
import { legacySignInOff } from "@/lib/legacySignIn";
import { cookies } from "next/headers";
import { strapiRefresh, sessionEngine } from "@/lib/strapi";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL } from "@/lib/config";
import { clearControlCookies, clearLegacyCookies, identity, isBrokerError, refreshCookie, refreshMatchesAccess, setSessionCookies } from "@/lib/identity";

export async function POST() {
  const jar = await cookies();

  const w = identity();
  const controlRefresh = w ? await refreshCookie() : null;
  if (w && controlRefresh) {
    // only this browser's own session is refreshed: one whose access cookie (host-only) names the session the refresh token is for.
    // A refresh cookie set from another site of the same parent domain names someone else's session, and is refused (C4 step 6 review).
    if (!(await refreshMatchesAccess(controlRefresh))) return NextResponse.json({ ok: false }, { status: 401 });
    try {
      const s = await w.broker.refresh(controlRefresh);
      setSessionCookies(jar, s);
      clearLegacyCookies(jar);
      w.status.forget(s.sessionId);
      return NextResponse.json({ ok: true, expiresAt: s.accessExpiresAt });
    } catch (e) {
      // webx-control unreachable or failing: keep the cookies, the next try may work; a refusal (ended, replayed, unknown) is final
      if (!isBrokerError(e) || e.status >= 500) return NextResponse.json({ ok: false }, { status: 503 });
      clearControlCookies(jar);
      return NextResponse.json({ ok: false }, { status: 401 });
    }
  }

  // C4 step 11: an engine session is not refreshed once the engines' own sign-in is retired
  if (legacySignInOff()) return NextResponse.json({ ok: false, reason: "legacy_retired" }, { status: 410 });

  if ((await sessionEngine()) === "wordpress") {
    // Application Passwords don't expire or rotate — nothing to refresh.
    // Just confirm a session cookie is still present.
    return jar.get(SESSION_COOKIE)?.value
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ ok: false }, { status: 401 });
  }

  const refresh = jar.get(REFRESH_COOKIE)?.value;
  if (!refresh) return NextResponse.json({ ok: false }, { status: 401 });
  const res = await strapiRefresh(refresh);
  if (!res) return NextResponse.json({ ok: false }, { status: 401 });
  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  jar.set(SESSION_COOKIE, res.token, { ...base, maxAge: SESSION_TTL });
  if (res.refresh) jar.set(REFRESH_COOKIE, res.refresh, { ...base, maxAge: REFRESH_TTL });
  return NextResponse.json({ ok: true });
}
