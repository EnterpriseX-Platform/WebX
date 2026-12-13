import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE } from "@/lib/config";
import { clearControlCookies, endCurrentControlSession } from "@/lib/identity";

// C4 step 6: a session made by webx-control is ended there, so its tokens stop working everywhere at once (other tabs, and
// Studio's own 30-second cache of the session is dropped here). The session is the one the access cookie's signature proves,
// expired or not, or else the one the refresh token proves to webx-control (lib/identity.ts endCurrentControlSession). The
// cookies are cleared whatever happens, the switch off included; when a session may still be alive the answer says so (502).
export async function POST() {
  const jar = await cookies();
  const ended = await endCurrentControlSession().catch(() => "failed" as const);
  clearControlCookies(jar);
  jar.delete(SESSION_COOKIE);
  jar.delete(REFRESH_COOKIE);
  jar.delete(ENGINE_COOKIE);
  if (ended === "failed") {
    return NextResponse.json({ ok: false, error: "Signed out here, but the sign-in service could not end the session: it ends on its own." }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
