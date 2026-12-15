import { NextRequest } from "next/server";
import { getSignOnRules, saveSignOnRules } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

// E2: "Require single sign-on" and "Create accounts at first sign-in" (lib/cms/signOnRules.ts). Next to /api/cms/sso on purpose:
// the provider and the rules are two parts of how a workspace signs in, and the rules are not part of what that route saves.

export async function GET(req: NextRequest) {
  const tenant = req.nextUrl.searchParams.get("tenant") || "";
  return handle(() => getSignOnRules(tenant));
}

export async function PUT(req: NextRequest) {
  const tenant = req.nextUrl.searchParams.get("tenant") || "";
  const body = await req.json().catch(() => ({}));
  return handle(() => saveSignOnRules(tenant, body && typeof body === "object" ? body : {}));
}
