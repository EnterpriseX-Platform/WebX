// Where a workspace's provider sends people back after a sign-in through webx-control (C4 step 6): one address per workspace,
// /api/auth/sso/callback/<key>, registered at that workspace's provider. A response is taken only here, and only for a sign-in
// that was started for this workspace through webx-control; anything else is refused before its code is exchanged anywhere
// (lib/controlSignIn.ts says why: an OIDC mix-up).
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { backToSignIn, finishControlSignIn, takePendingSignIn } from "@/lib/controlSignIn";

type Ctx = { params: Promise<{ tenant: string }> };

export async function GET(req: NextRequest, { params }: Ctx) {
  const { tenant } = await params;
  const jar = await cookies();
  const pending = takePendingSignIn(jar);
  if (!pending) return NextResponse.redirect(new URL("/login?error=sso_expired", req.url));
  if (pending.via !== "control" || pending.tenantKey !== tenant) return backToSignIn(req, pending.tenantKey)("sso_expired");
  return finishControlSignIn(req, jar, pending);
}
