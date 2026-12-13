// Secret-protected trigger for requestPublicSiteRebuild() — mirrors
// app/api/internal/releases/process-due/route.ts's exact auth pattern
// (x-internal-secret / WEBX_SCHEDULER_SECRET), reused here rather than
// minting a second internal secret. The one intended caller is
// wordpress/mu-plugins/webx-blocks-sync.php: a native-Gutenberg save on a
// WordPress-tenant page has no webx-studio session to call doPublish()
// through (that's the ONLY other place requestPublicSiteRebuild() is
// triggered from — see governance.ts's doPublish/unpublish), so this is the
// one new HTTP surface that lets a WordPress-side save trigger the same
// debounced rebuild an in-app Publish click already does.
//
// C6: webx-control's rebuild trigger (webx-control/src/rebuilds.rs) calls this as its build hook, with
// `X-WebX-Rebuild-Secret: WEBX_REBUILD_HOOK_SECRET`: that call builds here. WordPress's call (the scheduler secret) is a request
// like a publish, which goes to webx-control when WEBX_CONTROL_REBUILDS=1, and is built here otherwise.
import { NextRequest, NextResponse } from "next/server";
import { buildPublicSiteSoon, requestPublicSiteRebuild } from "@/lib/publicSiteBuild";
import { schedulerSecretRefusal } from "@/lib/internalAuth";
import { secretMatches } from "@/lib/secretCompare";

export async function POST(req: NextRequest) {
  const hookSecret = process.env.WEBX_REBUILD_HOOK_SECRET || "";
  if (hookSecret && secretMatches(req.headers.get("x-webx-rebuild-secret"), hookSecret)) {
    buildPublicSiteSoon();
    return NextResponse.json({ ok: true, built: "here" });
  }
  const refused = schedulerSecretRefusal(req);
  if (refused) return refused;
  requestPublicSiteRebuild();
  return NextResponse.json({ ok: true });
}
