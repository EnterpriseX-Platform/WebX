import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { strapiLogin } from "@/lib/strapi";
import { wordpressLogin } from "@/lib/wordpress";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE, MFA_PENDING_COOKIE, MFA_PENDING_TTL } from "@/lib/config";
import { isMfaEnabled, passwordSignInRequiresSso, rosterTenantKeyOf } from "@/lib/cms/governance";
import { MESSAGES as SIGN_ON_MESSAGES } from "@/lib/cms/signOnRules";
import { clearControlCookies, endCurrentControlSession, identity } from "@/lib/identity";
import { legacyGone, legacySignInOff } from "@/lib/legacySignIn";
import { sealMfaPending } from "@/lib/mfaPending";

/** C4 step 6, WEBX_CONTROL_IDENTITY=control: a member of a workspace that signs in only through webx-control (its mode is
 * "control") may not use the old password sign-in. C4 step 7 review, in any workspace that signs in through webx-control ("both"
 * too): someone whose second factor is kept there, or who is past the workspace's second-factor deadline without one, may not
 * either: the password sign-in can check neither (it asks Strapi's own factor, and only shows the requirement), so it would get
 * around both. Decided before the password is tried, and refused when webx-control cannot be asked (it is then the one that
 * decides). A person on no workspace's roster (a super admin) keeps the old way until it is retired (step 11). */
async function passwordRefusedFor(email: string): Promise<NextResponse | null> {
  const w = identity();
  if (!w) return null;
  const unavailable = () => NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  const refuse = (error: string, reason: string, tenant: string) => NextResponse.json({ error, tenant, reason }, { status: 403 });
  // the workspace list has to be read for this: when it cannot be, nobody is let in by password (C4 step 6 review: an empty list
  // read as "on no workspace's roster", which let everyone in)
  let key: string | null;
  try { key = await rosterTenantKeyOf(String(email)); } catch { return unavailable(); }
  if (!key) return null;
  let ws;
  try { ws = await w.broker.settings(key); }
  catch { return unavailable(); }
  if (ws?.mode !== "both" && ws?.mode !== "control") return null;
  if (w.cfg.mode === "control" && ws.mode === "control") return refuse("This workspace signs in with your organisation's account.", "legacy_password_refused", key);
  let m;
  try { m = await w.broker.member(key, String(email)); }
  catch { return unavailable(); }
  if (m?.mfaEnrolled) return refuse("Your second factor is kept with your organisation's sign-in: sign in with your organisation's account.", "second_factor_elsewhere", key);
  if (m?.mfaOverdue) return refuse("This workspace requires a second factor: sign in with your organisation's account to set one up.", "mfa_required", key);
  return null;
}

/** E2, "Require single sign-on" (lib/cms/signOnRules.ts): a member of a workspace that requires it signs in with it and takes no
 * password. When the workspace list cannot be read nobody is let in by password, as passwordRefusedFor does for webx-control's
 * workspaces. Someone on no workspace's roster (an operator) is never refused: docs/sign-on-rules.md. */
async function ssoRequiredFor(email: string): Promise<NextResponse | null> {
  try {
    const key = await passwordSignInRequiresSso(email);
    return key ? NextResponse.json({ error: SIGN_ON_MESSAGES.passwordRefused, reason: "sso_required", tenant: key }, { status: 403 }) : null;
  } catch {
    return NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  }
}

export async function POST(req: Request) {
  // C4 step 11: the engines' own sign-in retired
  if (legacySignInOff()) return legacyGone();
  const { email, password, engine } = await req.json().catch(() => ({}));
  if (!email || !password) {
    return NextResponse.json({ error: "Email and password required" }, { status: 400 });
  }
  // E2: decided before the password is tried (as the check on webx-control's workspaces below is), so a right password learns nothing
  // and no engine session is made. A WordPress username is not an e-mail address: it is asked once WordPress has given the account's.
  if (engine !== "wordpress") {
    const refusedSso = await ssoRequiredFor(String(email));
    if (refusedSso) return refusedSso;
  }
  const jar = await cookies();
  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };

  // Which engine to authenticate against comes from the login form itself
  // (Phase 6 — engine is a per-tenant field, not a deployment-wide switch;
  // see docs/TECHNICAL.md), not inferred by trying both — that would double
  // login attempts against Strapi's own admin-login rate limiter for every
  // WordPress-tenant sign-in.
  if (engine === "wordpress") {
    // WordPress Application Passwords: "email" here is actually the WP
    // username, "password" the application password. Long-lived, no
    // rotation — no refresh cookie needed (see /api/auth/refresh).
    const res = await wordpressLogin(email, password);
    if (!res.ok) {
      if ("network" in res) return NextResponse.json({ error: "Cannot reach WordPress. Make sure it is running." }, { status: 502 });
      return NextResponse.json({ error: "Invalid username or application password" }, { status: 401 });
    }
    // a WordPress account whose e-mail is on the roster of a workspace that signs in only through webx-control does not get an
    // old-style session either (the check needs the account's e-mail, which WordPress gives once the password is right)
    const wpEmail = typeof res.user?.email === "string" ? res.user.email : "";
    if (wpEmail) {
      const refused = await passwordRefusedFor(wpEmail);
      if (refused) return refused;
      const refusedSso = await ssoRequiredFor(wpEmail);
      if (refusedSso) return refusedSso;
    } else if (identity()) {
      return NextResponse.json({ error: "This account has no e-mail address to check its workspace's sign-in by." }, { status: 403 });
    }
    await endCurrentControlSession();
    clearControlCookies(jar);
    jar.set(SESSION_COOKIE, res.token, { ...base, maxAge: SESSION_TTL });
    jar.set(ENGINE_COOKIE, "wordpress", { ...base, maxAge: SESSION_TTL });
    return NextResponse.json({ ok: true, user: { email: res.user?.email || res.user?.name } });
  }

  const refused = await passwordRefusedFor(email);
  if (refused) return refused;

  const res = await strapiLogin(email, password);
  if (!res.ok) {
    if ("network" in res) {
      return NextResponse.json(
        { error: "Cannot reach the Strapi backend. Make sure it is running." },
        { status: 502 }
      );
    }
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }
  // Real per-user MFA (see governance.ts's MFA functions) — opt-in per
  // admin, so an un-enrolled account's login is completely unaffected by
  // any of this. An enrolled account's real token isn't promoted to the
  // actual session cookie yet: it's kept in a short-lived, distinct cookie
  // until a correct code lands at /api/auth/mfa/verify-login. That cookie
  // is sealed (lib/mfaPending.ts): httpOnly alone keeps a cookie from the
  // page's scripts, not from whoever typed the password and reads the
  // answer, who would otherwise hold the engine's token and skip the code.
  let mfaOn: boolean;
  try {
    mfaOn = await isMfaEnabled(email);
  } catch {
    // A lookup failure here used to be swallowed into "not enrolled,"
    // silently letting an MFA-enrolled admin in on password alone — see
    // findMfaRow's own comment. Refuse the login instead; the same
    // condition (a transient Strapi/scheduler-credential blip) is retried
    // by the client on the next attempt.
    return NextResponse.json({ error: "Sign-in is temporarily unavailable — please try again shortly." }, { status: 503 });
  }
  if (mfaOn) {
    jar.set(MFA_PENDING_COOKIE, sealMfaPending({ token: res.token, refresh: res.refresh ?? null, email: String(email) }), {
      ...base, maxAge: MFA_PENDING_TTL,
    });
    return NextResponse.json({ mfaRequired: true });
  }
  // Token is stored httpOnly — it never reaches client JavaScript (BFF security model).
  await endCurrentControlSession();
  clearControlCookies(jar);
  jar.set(SESSION_COOKIE, res.token, { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  // store the rotating refresh token so the session can be silently renewed
  if (res.refresh) jar.set(REFRESH_COOKIE, res.refresh, { ...base, maxAge: REFRESH_TTL });
  return NextResponse.json({ ok: true, user: { email: res.user?.email } });
}
