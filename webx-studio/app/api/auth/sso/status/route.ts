import { NextRequest, NextResponse } from "next/server";
import { ssoLoginAvailable } from "@/lib/cms/governance";
import { identity } from "@/lib/identity";

// Without a workspace: whether this Studio offers signing in with an organisation's account through webx-control (C4 step 6),
// so the sign-in page can ask for the workspace. With one: whether that workspace has a single sign-on button, by its settings
// in webx-control when it signs in there ("both" or "control"), else by its own SSO settings.
export async function GET(req: NextRequest) {
  const tenantKey = req.nextUrl.searchParams.get("tenant") || "";
  const w = identity();
  if (!tenantKey) return NextResponse.json({ enabled: false, organisation: Boolean(w) });
  if (w) {
    const ws = await w.broker.workspace(tenantKey).catch(() => null);
    // passwordOff: the login route refuses the engine's own password here (Studio and the workspace both "control"), so the page offers none
    if (ws && ws.mode !== "legacy") return NextResponse.json({ enabled: true, organisation: true, passwordOff: w.cfg.mode === "control" && ws.mode === "control" });
  }
  return NextResponse.json({ ...(await ssoLoginAvailable(tenantKey).catch(() => ({ enabled: false }))), organisation: Boolean(w) });
}
