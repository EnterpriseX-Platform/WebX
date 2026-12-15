import { NextResponse } from "next/server";
import { legacyGone, legacySignInOff } from "@/lib/legacySignIn";
import { cookies } from "next/headers";
import { passwordSignInRequiresSso, verifyLoginMfaCode } from "@/lib/cms/governance";
import { MESSAGES as SIGN_ON_MESSAGES } from "@/lib/cms/signOnRules";
import { CmsError } from "@/lib/cms/types";
import {
  SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE,
  MFA_PENDING_COOKIE,
} from "@/lib/config";
import { clearLegacyCookies, endCurrentControlSession, identity, isBrokerError, pendingCookie, setSessionCookies, clearControlCookies } from "@/lib/identity";

// Step 2 of an MFA-enrolled login — /api/auth/login already verified the
// password and stashed the real token in MFA_PENDING_COOKIE rather than the
// real session cookie. This checks the code and, only if it's right,
// promotes that stashed token into the actual session — same cookie-setting
// as a normal login, just gated on one more step.
//
// C4 step 6: a sign-in through webx-control that waits for the person's code keeps only an opaque id here (webx-control's
// auth_pending row holds the rest); the code goes to webx-control, which decides the sign-in again and makes the session.
export async function POST(req: Request) {
  const { code } = await req.json().catch(() => ({}));
  const jar = await cookies();

  const w = identity();
  const pendingId = w ? await pendingCookie() : null;
  if (w && pendingId) {
    try {
      const session = await w.broker.completeMfa(pendingId, String(code || "").trim());
      await endCurrentControlSession();
      clearControlCookies(jar);
      clearLegacyCookies(jar);
      setSessionCookies(jar, session);
      return NextResponse.json({ ok: true });
    } catch (e) {
      if (!isBrokerError(e)) return NextResponse.json({ error: "Cannot reach the sign-in service." }, { status: 502 });
      // a wrong code leaves the sign-in waiting (and is counted against the person); anything else ends it
      if (e.reason === "mfa_invalid") return NextResponse.json({ error: "Incorrect code" }, { status: 401 });
      if (e.reason === "mfa_locked") return NextResponse.json({ error: "Too many wrong codes. Wait ten minutes and sign in again." }, { status: 429 });
      clearControlCookies(jar);
      if (e.status === 503) return NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
      return NextResponse.json({ error: "Session expired — please sign in again", reason: e.reason }, { status: 401 });
    }
  }

  // C4 step 11: the engines' own sign-in, and its second step, retired
  if (legacySignInOff()) return legacyGone();
  const pending = jar.get(MFA_PENDING_COOKIE)?.value;
  if (!pending) return NextResponse.json({ error: "Session expired — please sign in again" }, { status: 401 });

  let staged: { token: string; refresh: string | null; email: string };
  try {
    staged = JSON.parse(pending);
  } catch {
    return NextResponse.json({ error: "Session expired — please sign in again" }, { status: 401 });
  }

  // E2: a workspace that began to require single sign-on between the password and this code takes no password session either
  try {
    if (await passwordSignInRequiresSso(String(staged.email || ""))) {
      jar.delete(MFA_PENDING_COOKIE);
      return NextResponse.json({ error: SIGN_ON_MESSAGES.passwordRefused, reason: "sso_required" }, { status: 403 });
    }
  } catch {
    return NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  }

  try {
    const ok = await verifyLoginMfaCode(staged.email, String(code || ""));
    if (!ok) return NextResponse.json({ error: "Incorrect code" }, { status: 401 });
  } catch (e) {
    if (e instanceof CmsError) return NextResponse.json({ error: e.message }, { status: e.status || 401 });
    return NextResponse.json({ error: "Cannot reach the backend." }, { status: 502 });
  }

  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  await endCurrentControlSession();
  clearControlCookies(jar);
  jar.set(SESSION_COOKIE, staged.token, { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  if (staged.refresh) jar.set(REFRESH_COOKIE, staged.refresh, { ...base, maxAge: REFRESH_TTL });
  jar.delete(MFA_PENDING_COOKIE);
  return NextResponse.json({ ok: true, user: { email: staged.email } });
}
