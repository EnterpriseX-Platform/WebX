// Engine-aware media upload — routes through governed.media.upload, which
// picks the active session's adapter (Strapi or WordPress) and is the one
// way a file is uploaded from Studio: the /api/strapi proxy carries no
// upload route. The Visual Builder's WordPress-backed pages (wp:page) take
// the absolute URL it answers with, a WordPress-hosted static export needs
// one; its Strapi pages take the asset's id and URL.
import { NextRequest } from "next/server";
import { governed } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

export async function POST(req: NextRequest) {
  return handle(async () => {
    const form = await req.formData();
    const file = form.get("files") ?? form.get("file");
    if (!(file instanceof File)) throw new Error("No file in request");
    return governed.media.upload(file);
  });
}

// Media library (search/tag/reuse/crop/caption) — list/edit/
// delete for MediaLibrary.tsx, both engines, same governed.media.* dispatch
// as the upload handler above (tenant-scoped for both, see
// governance.ts's media wrapper).
export async function GET(req: NextRequest) {
  return handle(async () => {
    const { searchParams } = new URL(req.url);
    return governed.media.list({
      search: searchParams.get("search") || undefined,
      page: searchParams.get("page") ? Number(searchParams.get("page")) : undefined,
      pageSize: searchParams.get("pageSize") ? Number(searchParams.get("pageSize")) : undefined,
    });
  });
}
