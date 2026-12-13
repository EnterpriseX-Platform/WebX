// The end of a sign-in through webx-control (C4 step 6): the provider sent the person back to Studio with a code, and webx-control
// decides whether they may sign in to the workspace, and how. Shared by the callback routes.
//
// Each workspace has its own callback address, /api/auth/sso/callback/<key>, registered at its provider, and a response is taken
// only on the address of the workspace the sign-in was started for. Found in the C4 step 6 review (2026-12-01): with one address
// for every workspace and both ways in, a workspace whose provider an attacker controls could have a member's code for another
// workspace sent to Studio's callback, Studio would exchange it at the attacker's token endpoint (the sign-in in progress was the
// attacker's workspace's), and the attacker could then finish that member's sign-in in their own browser (an OIDC mix-up).
import "server-only";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { workspaceEngine } from "./cms/governance";
import { engineActsForControl } from "./controlEngines";
import { exchangeCode } from "./oidc";
import { SSO_PENDING_COOKIE } from "./config";
import {
  callerDetails, clearLegacyCookies, endCurrentControlSession, identity, isBrokerError, safeNext, setPendingCookie, setSessionCookies,
} from "./identity";

type Jar = Awaited<ReturnType<typeof cookies>>;

/** What the start route noted about a sign-in in progress (the browser keeps it in a cookie; it decides nothing on its own). */
export type PendingSignIn = { via?: "control"; tenantKey: string; codeVerifier: string; state: string; nonce?: string; next?: string };

/** The sign-in in progress, from its cookie, which is used once: it is taken away whatever it holds. */
export function takePendingSignIn(jar: Jar): PendingSignIn | null {
  const raw = jar.get(SSO_PENDING_COOKIE)?.value;
  jar.delete(SSO_PENDING_COOKIE);
  if (!raw) return null;
  let p: any;
  try { p = JSON.parse(raw); } catch { return null; }
  if (!p || typeof p.tenantKey !== "string" || typeof p.codeVerifier !== "string" || typeof p.state !== "string") return null;
  return p as PendingSignIn;
}

/** The address a workspace's provider sends people back to after a sign-in through webx-control. */
export function controlCallbackUrl(tenantKey: string, base: string): string {
  return new URL(`/api/auth/sso/callback/${encodeURIComponent(tenantKey)}`, base).toString();
}

/** Back to the sign-in page with a reason. */
export function backToSignIn(req: NextRequest, tenantKey: string | null) {
  return (error: string) =>
    NextResponse.redirect(new URL(`/login?${tenantKey ? `tenant=${encodeURIComponent(tenantKey)}&` : ""}error=${encodeURIComponent(error)}`, req.url));
}

/** The provider vouched for the person on the workspace's own callback address; webx-control decides. */
export async function finishControlSignIn(req: NextRequest, jar: Jar, pending: PendingSignIn): Promise<NextResponse> {
  const back = backToSignIn(req, pending.tenantKey);
  const w = identity();
  if (!w || typeof pending.nonce !== "string" || !pending.nonce) return back("sso_expired");
  // The workspace's settings are read again: one that went back to legacy, or changed its provider, in the meantime is not signed in to
  let ws;
  try { ws = await w.broker.workspace(pending.tenantKey); } catch { return back("sso_unavailable"); }
  if (!ws || ws.mode === "legacy" || !ws.issuer || !ws.clientId) return back("sso_disabled");
  if (!engineActsForControl(await workspaceEngine(pending.tenantKey))) return back("control_engine_not_ready");

  let said: { email: string; emailVerified: boolean; sub: string; issuer: string; amr: string[] };
  try {
    said = await exchangeCode(
      { issuerUrl: ws.issuer, clientId: ws.clientId, clientSecret: ws.clientSecret || "" },
      new URL(req.url), pending.codeVerifier, pending.state, pending.nonce,
    );
  } catch {
    return back("sso_failed");
  }

  const { ip, userAgent } = await callerDetails();
  try {
    const begun = await w.broker.signIn({
      issuer: said.issuer, subject: said.sub, email: said.email, emailVerified: said.emailVerified, amr: said.amr,
      ip, userAgent, tenantKey: pending.tenantKey,
    });
    const next = safeNext(pending.next, req.url);
    if (begun.kind === "mfa") {
      // the person has a second factor: the sign-in waits in webx-control, and only its opaque id waits here
      setPendingCookie(jar, begun.pendingId, begun.expiresAt);
      return NextResponse.redirect(new URL(`/login?mfa=control&next=${encodeURIComponent(next)}`, req.url));
    }
    // a session this browser had before is ended, not only forgotten: its cookies may have been copied
    await endCurrentControlSession();
    clearLegacyCookies(jar);
    setSessionCookies(jar, begun.session);
    return NextResponse.redirect(new URL(next, req.url));
  } catch (e) {
    // webx-control's reason (sessions.rs decide): not_a_member, unknown_user, user_disabled, email_not_verified, issuer_mismatch, ...
    return back(isBrokerError(e) ? e.reason : "sso_failed");
  }
}
