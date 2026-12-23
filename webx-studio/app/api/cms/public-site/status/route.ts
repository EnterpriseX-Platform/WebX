import { publicSiteStatus } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

// This route's result must always reflect the current state: without this,
// Next.js's App Router can treat this GET handler as statically cacheable
// and keep serving the response from the FIRST hit, never reflecting the
// in-memory building/lastBuiltAt state that changes on every rebuild —
// Status.tsx's own polling loop (every 3s while a build runs) would then
// never observe a real transition, so its "wait for building to flip back
// to false" logic would pass instantly against a stale cached "false", well
// before the actual build finishes.
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(() => publicSiteStatus());
}
