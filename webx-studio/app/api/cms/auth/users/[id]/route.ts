import { NextRequest } from "next/server";
import { governed } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

type Ctx = { params: Promise<{ id: string }> };

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const tenant = req.nextUrl.searchParams.get("tenant") || "";
  const email = req.nextUrl.searchParams.get("email") || "";
  return handle(() => governed.auth.remove(tenant, { id, email }));
}

// C4 step 7: a member's role and custom role, in a workspace whose people webx-control keeps ({role, customRole}); the person is the
// one ?email= names (their id there is their e-mail)
export async function PUT(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  const tenant = req.nextUrl.searchParams.get("tenant") || "";
  const email = req.nextUrl.searchParams.get("email") || id;
  const body = await req.json().catch(() => ({}));
  return handle(() => governed.auth.setRole(tenant, email, { role: body?.role, customRole: body?.customRole ?? null }));
}
