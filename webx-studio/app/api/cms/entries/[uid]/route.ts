import { NextRequest } from "next/server";
import { governed } from "@/lib/cms/governance";
import { handle, parseQuery } from "@/lib/cms/route-helpers";

type Ctx = { params: Promise<{ uid: string }> };

export async function GET(req: NextRequest, { params }: Ctx) {
  const { uid } = await params;
  const query = parseQuery(req.nextUrl.searchParams);
  return handle(async () => {
    const listed = await governed.list(uid, query);
    // a screen that offers changing what it lists also learns which of the entries this person may not change or delete
    return query.access ? governed.entryAccess(uid, listed) : listed;
  });
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const { uid } = await params;
  const data = await req.json().catch(() => ({}));
  return handle(() => governed.create(uid, data));
}
