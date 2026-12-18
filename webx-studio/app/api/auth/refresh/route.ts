// Silent session renewal: exchange the rotating refresh token for a fresh
// access token and rotate both httpOnly cookies. Called by the client on a timer.
//
// C4 step 6: a session made by webx-control is refreshed there (its refresh cookie is sent to /api/auth only, and never from
// another site). The answer says when the new access token expires, so SessionKeeper refreshes again two minutes before.
import { NextResponse } from "next/server";
import { legacySignInOff } from "@/lib/legacySignIn";
import { cookies } from "next/headers";
import { strapiMe, strapiRefresh, sessionEngine } from "@/lib/strapi";
import { passwordSessionEnds, providerSessionEnded, someWorkspaceRequiresSso } from "@/lib/cms/governance";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL } from "@/lib/config";
import { clearControlCookies, clearLegacyCookies, identity, isBrokerError, refreshCookie, refreshMatchesAccess, setSessionCookies } from "@/lib/identity";
import { isSealedSession, openProviderToken, sealProviderToken } from "@/lib/providerSession";

/** The answer of `p`, or null when it has not come in `ms` milliseconds. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([p, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}

/** E2, "Require single sign-on": whether the session `token` opens is one a password could have opened in a workspace that requires
 * single sign-on, so it is not renewed. Asked only where some workspace requires it. Throws when it cannot be decided. */
async function endsForSingleSignOn(token: string): Promise<boolean> {
  if (!(await someWorkspaceRequiresSso())) return false;
  const me = await strapiMe(token);
  return Boolean(me?.email) && (await passwordSessionEnds(String(me!.email), me!.id));
}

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

  const stored = jar.get(REFRESH_COOKIE)?.value;
  if (!stored) return NextResponse.json({ ok: false }, { status: 401 });
  // A session a workspace's provider opened keeps its refresh token sealed with that workspace's key (lib/providerSession.ts). A sealed
  // value that does not open is no refresh token; one that is not sealed is the engine's, as sessions have always held it
  const opened = isSealedSession(stored) ? openProviderToken("renewal", stored) : null;
  if (isSealedSession(stored) && !opened) return NextResponse.json({ ok: false }, { status: 401 });
  const refresh = opened ? opened.token : stored;
  const res = await strapiRefresh(refresh);
  if (!res) return NextResponse.json({ ok: false }, { status: 401 });
  // E2: a session a provider opened is renewed for as long as the person is that workspace's: not once another workspace lists them (or
  // none does). It ends, the cookies with it, and the page asks them to sign in again. The engine has already rotated the refresh token, so
  // the answer is given four seconds, as the one below is; when it cannot be decided the session is renewed as before, and the next
  // request, which is held to the same rule, is the one that refuses.
  if (opened) {
    try {
      if ((await within(providerSessionEnded(res.token, opened.workspace), 4_000)) === true) {
        clearLegacyCookies(jar);
        return NextResponse.json({ ok: false, reason: "workspace_changed" }, { status: 401 });
      }
    } catch { /* renewed as before */ }
  }
  // E2, "Require single sign-on": a session a password opened is not renewed once its workspace requires single sign-on; it ends with the
  // access token it has. One single sign-on opened is renewed. Asked only where some workspace requires it, so an install where none
  // does renews as it always did, with no extra question about the session. The whole question is given four seconds, the lists it
  // reads included, because the engine has already rotated the refresh token: a request that hangs here and is cut off loses the
  // new one. When it cannot be decided, or does not come in time, the session is renewed as before: a blip must not sign anybody out.
  try {
    if ((await within(endsForSingleSignOn(res.token), 4_000)) === true) return NextResponse.json({ ok: false, reason: "sso_required" }, { status: 401 });
  } catch { /* renewed as before */ }
  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  // the renewed session is as sealed as it was: the same workspace, a new token
  jar.set(SESSION_COOKIE, opened ? sealProviderToken("access", res.token, opened.workspace, SESSION_TTL) : res.token, { ...base, maxAge: SESSION_TTL });
  if (res.refresh) jar.set(REFRESH_COOKIE, opened ? sealProviderToken("renewal", res.refresh, opened.workspace, REFRESH_TTL) : res.refresh, { ...base, maxAge: REFRESH_TTL });
  return NextResponse.json({ ok: true });
}
