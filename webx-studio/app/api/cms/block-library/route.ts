// The shared block library (lib/cms/governance.ts, blockLibrary): what the Builder's block type screen offers this person and what is in the
// library (GET), and sharing one of the workspace's own block types into it, or bringing its copy there up to date (POST, { id }).
import { NextRequest } from "next/server";
import { blockLibrary } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";
import { CmsError } from "@/lib/cms/types";

export async function GET() {
  return handle(() => blockLibrary.state());
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  return handle(async () => {
    if (typeof body?.id !== "string" || !body.id) throw new CmsError("Name the block type to share: { id }", 400);
    return blockLibrary.share(body.id);
  });
}
