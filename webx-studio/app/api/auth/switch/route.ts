// Moving a session made by webx-control to another of the person's workspaces (C4 step 6, target flow item 7). webx-control
// decides: the person must be a member (a super admin need not be), the workspace must sign in through it, and the session
// must have been made with that workspace's own provider (rule R1); otherwise the person signs in there. A session from the
// engines' own sign-in has no such move: its workspace is chosen in the browser, as before.
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { workspaceEngine } from "@/lib/cms/governance";
import { engineActsForControl } from "@/lib/controlEngines";
import { controlSession, identity, isBrokerError, setSessionCookies } from "@/lib/identity";

export async function POST(req: Request) {
  const w = identity();
  const session = w ? await controlSession() : null;
  if (!w || !session) return NextResponse.json({ error: "Not signed in through the sign-in service." }, { status: 401 });
  const { tenantKey } = await req.json().catch(() => ({}));
  if (typeof tenantKey !== "string" || !/^[a-z0-9-]{2,32}$/.test(tenantKey)) {
    return NextResponse.json({ error: "Name a workspace." }, { status: 400 });
  }
  if (tenantKey === session.tenantKey) return NextResponse.json({ ok: true, tenantKey });
  // as at sign-in: a WordPress workspace only where WordPress checks webx-control's acting token itself (C4 step 9)
  const engine = await workspaceEngine(tenantKey);
  if (!engine) return NextResponse.json({ error: "No such workspace." }, { status: 404 });
  if (!engineActsForControl(engine)) {
    return NextResponse.json({ error: "This workspace cannot be opened with this sign-in yet.", reason: "control_engine_not_ready" }, { status: 409 });
  }
  try {
    const moved = await w.broker.switchTo(session.sid, tenantKey);
    w.status.forget(session.sid);
    setSessionCookies(await cookies(), moved);
    return NextResponse.json({ ok: true, tenantKey });
  } catch (e) {
    if (!isBrokerError(e)) return NextResponse.json({ error: "Cannot reach the sign-in service." }, { status: 502 });
    // another provider, or a workspace that asks for a second factor this session did not give: sign in there
    if (e.reason === "issuer_mismatch" || e.reason === "mfa_required") {
      return NextResponse.json({ error: "Sign in to that workspace with its own account.", reason: e.reason, signIn: `/login?tenant=${encodeURIComponent(tenantKey)}` }, { status: 409 });
    }
    return NextResponse.json({ error: e.message, reason: e.reason }, { status: e.status === 503 ? 503 : e.status === 401 ? 401 : 403 });
  }
}
