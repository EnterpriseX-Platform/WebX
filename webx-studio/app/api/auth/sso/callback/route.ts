import { NextRequest, NextResponse } from "next/server";
import { legacySignInOff } from "@/lib/legacySignIn";
import { cookies } from "next/headers";
import { resolveSsoRuntimeConfig, ssoLogin } from "@/lib/cms/governance";
import { exchangeCode } from "@/lib/oidc";
import { CmsError } from "@/lib/cms/types";
import { SESSION_COOKIE, SESSION_TTL, REFRESH_COOKIE, REFRESH_TTL, ENGINE_COOKIE } from "@/lib/config";
import { clearControlCookies, endCurrentControlSession, identity, safeNext } from "@/lib/identity";
import { sealProviderToken } from "@/lib/providerSession";
import { clientAddress, trustedProxies } from "@/lib/clientAddress";
import { backToSignIn, takePendingSignIn } from "@/lib/controlSignIn";

// The old SSO's callback (a workspace's own SSO settings, a Strapi shadow account). A sign-in through webx-control comes back to
// its workspace's own address, /api/auth/sso/callback/<key> (lib/controlSignIn.ts), never here: one that arrives here is refused
// before anything is exchanged.
export async function GET(req: NextRequest) {
  const jar = await cookies();
  const pending = takePendingSignIn(jar);
  if (!pending) return NextResponse.redirect(new URL("/login?error=sso_expired", req.url));
  const back = backToSignIn(req, pending.tenantKey);
  if (pending.via === "control") return back("sso_expired");
  // C4 step 11: the old SSO is retired
  if (legacySignInOff()) return back("legacy_retired");

  // The old SSO is only for a workspace that does not sign in through webx-control. The pending cookie is the browser's own (an
  // unsigned note of what the start route did), so it is not what decides: a workspace in "both" or "control" mode is refused
  // here however the cookie reads, and so is any when webx-control cannot be asked.
  const w = identity();
  if (w) {
    let ws;
    try { ws = await w.broker.workspace(pending.tenantKey); } catch { return back("sso_unavailable"); }
    if (ws && ws.mode !== "legacy") return back("sso_expired");
  }

  const cfg = await resolveSsoRuntimeConfig(pending.tenantKey);
  if (!cfg) return back("sso_disabled");

  let result: { email: string };
  try {
    result = await exchangeCode(cfg, new URL(req.url), pending.codeVerifier, pending.state);
  } catch {
    return back("sso_failed");
  }

  let login: { token: string; refresh: string | null };
  try {
    login = await ssoLogin(pending.tenantKey, result.email, cfg.fingerprint, clientAddress(req.headers.get("x-forwarded-for"), trustedProxies(process.env.WEBX_TRUSTED_PROXIES)));
  } catch (e) {
    return back(e instanceof CmsError ? e.message : "sso_failed");
  }

  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
  // a webx-control session this browser had is ended, not only forgotten
  await endCurrentControlSession();
  clearControlCookies(jar);
  // A session this workspace's provider opened is this workspace's: its two tokens are sealed with the workspace's key, so the browser
  // holds neither the token alone nor a note of the workspace it could take off, and Studio holds the person to it (lib/providerSession.ts)
  jar.set(SESSION_COOKIE, sealProviderToken("access", login.token, pending.tenantKey, SESSION_TTL), { ...base, maxAge: SESSION_TTL });
  jar.set(ENGINE_COOKIE, "strapi", { ...base, maxAge: SESSION_TTL });
  if (login.refresh) jar.set(REFRESH_COOKIE, sealProviderToken("renewal", login.refresh, pending.tenantKey, REFRESH_TTL), { ...base, maxAge: REFRESH_TTL });

  // `next.startsWith("/")` alone lets a protocol-relative value through —
  // "//evil.com" passes that check but new URL("//evil.com", req.url)
  // resolves to https://evil.com, an open redirect at the end of a real
  // login flow. Found in a full-codebase audit (2026-09-12). safeNext checks
  // the path as resolved ("/.//evil.com" resolves to "//evil.com": C4 step 6 review).
  return NextResponse.redirect(new URL(safeNext(pending.next, req.url), req.url));
}
