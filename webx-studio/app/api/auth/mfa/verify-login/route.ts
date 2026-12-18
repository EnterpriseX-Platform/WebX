import { NextResponse } from "next/server";
import { legacyGone, legacySignInOff } from "@/lib/legacySignIn";
import { cookies } from "next/headers";
import { passwordSignInRequiresSso, verifyLoginMfaCode } from "@/lib/cms/governance";
import { MESSAGES as SIGN_ON_MESSAGES } from "@/lib/cms/signOnRules";
import { CmsError } from "@/lib/cms/types";
import { openMfaPending, spendMfaPending } from "@/lib/mfaPending";
import {
  SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE,
  MFA_PENDING_COOKIE,
} from "@/lib/config";
import { clearLegacyCookies, endCurrentControlSession, identity, isBrokerError, pendingCookie, setSessionCookies, clearControlCookies } from "@/lib/identity";

// Step 2 of an MFA-enrolled login — /api/auth/login already verified the
// password and sealed the real token in MFA_PENDING_COOKIE rather than the
// real session cookie (lib/mfaPending.ts: the browser holds it but can't
// read, use or change it). This checks the code and, only if it's right,
// promotes that token into the actual session — same cookie-setting as a
// normal login, just gated on one more step.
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
  // The same words, and the cookie taken away, for a value that is not there, is not one the password step sealed (the old JSON form, a
  // made-up or a changed one), waited too long or was used already: nobody has to learn which. None of them is counted against anyone's
  // wrong codes, so a value made up for an e-mail locks nobody out.
  const expired = () => {
    jar.delete(MFA_PENDING_COOKIE);
    return NextResponse.json({ error: "Session expired — please sign in again" }, { status: 401 });
  };
  const staged = openMfaPending(jar.get(MFA_PENDING_COOKIE)?.value);
  if (!staged) return expired();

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

  // The code was right. The value is used up here, and only here (a wrong code leaves it for the next try), with nothing awaited since the
  // check: of two requests that come with one value at once, one signs in and the other is told it expired.
  if (!spendMfaPending(staged)) return expired();

  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  await endCurrentControlSession();
  clearControlCookies(jar);
  jar.set(SESSION_COOKIE, staged.token, { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  if (staged.refresh) jar.set(REFRESH_COOKIE, staged.refresh, { ...base, maxAge: REFRESH_TTL });
  jar.delete(MFA_PENDING_COOKIE);
  return NextResponse.json({ ok: true, user: { email: staged.email } });
}
