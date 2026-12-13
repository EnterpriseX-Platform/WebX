import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { resolveSsoRuntimeConfig, workspaceEngine } from "@/lib/cms/governance";
import { buildAuthorizationRequest } from "@/lib/oidc";
import { identity } from "@/lib/identity";
import { controlCallbackUrl } from "@/lib/controlSignIn";
import { engineActsForControl } from "@/lib/controlEngines";
import { legacySignInOff } from "@/lib/legacySignIn";
import { SSO_PENDING_COOKIE, SSO_PENDING_TTL } from "@/lib/config";

const back = (req: NextRequest, tenantKey: string, error: string) =>
  NextResponse.redirect(new URL(`/login?tenant=${encodeURIComponent(tenantKey)}&error=${encodeURIComponent(error)}`, req.url));

export async function GET(req: NextRequest) {
  const tenantKey = req.nextUrl.searchParams.get("tenant") || "";
  const next = req.nextUrl.searchParams.get("next") || "";
  if (!tenantKey) return NextResponse.redirect(new URL("/login?error=missing_tenant", req.url));
  const redirectUri = new URL("/api/auth/sso/callback", req.url).toString();
  const jar = await cookies();
  const base = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };

  // C4 step 6: a workspace whose mode in webx-control is "both" or "control" signs in with the provider and client kept there,
  // and webx-control makes the session. Its settings decide, so when they cannot be read nobody is sent anywhere: falling back
  // to the old sign-in would go round webx-control for a workspace that has left it.
  const w = identity();
  if (w) {
    let ws;
    try {
      ws = await w.broker.workspace(tenantKey);
    } catch {
      return back(req, tenantKey, "sso_unavailable");
    }
    if (ws && ws.mode !== "legacy") {
      // A WordPress workspace signs in this way only where WordPress checks webx-control's acting token itself (C4 step 9,
      // lib/controlEngines.ts): without that it could not act for the person, only for the scheduler.
      const engine = await workspaceEngine(tenantKey);
      if (!engine) return back(req, tenantKey, "unknown_workspace");
      if (!engineActsForControl(engine)) return back(req, tenantKey, "control_engine_not_ready");
      if (!ws.issuer || !ws.clientId) return back(req, tenantKey, "sso_disabled");
      let built: { url: string; codeVerifier: string; state: string; nonce?: string };
      try {
        // this workspace's own callback address: a response is taken only there (lib/controlSignIn.ts: an OIDC mix-up)
        built = await buildAuthorizationRequest({ issuerUrl: ws.issuer, clientId: ws.clientId, clientSecret: ws.clientSecret || "" }, controlCallbackUrl(tenantKey, req.url), { nonce: true });
      } catch {
        return back(req, tenantKey, "sso_failed");
      }
      jar.set(SSO_PENDING_COOKIE, JSON.stringify({ via: "control", tenantKey, codeVerifier: built.codeVerifier, state: built.state, nonce: built.nonce, next }), {
        ...base, maxAge: SSO_PENDING_TTL,
      });
      return NextResponse.redirect(built.url);
    }
  }

  // C4 step 11: the old SSO (an engine account per person) is retired; only a workspace that signs in through webx-control signs in
  if (legacySignInOff()) return back(req, tenantKey, "legacy_retired");
  const cfg = await resolveSsoRuntimeConfig(tenantKey);
  if (!cfg) return back(req, tenantKey, "sso_disabled");

  let built: { url: string; codeVerifier: string; state: string };
  try {
    built = await buildAuthorizationRequest(cfg, redirectUri);
  } catch {
    return back(req, tenantKey, "sso_failed");
  }

  jar.set(SSO_PENDING_COOKIE, JSON.stringify({ tenantKey, codeVerifier: built.codeVerifier, state: built.state, next }), {
    ...base, maxAge: SSO_PENDING_TTL,
  });
  return NextResponse.redirect(built.url);
}
