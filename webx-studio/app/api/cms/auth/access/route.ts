import { NextRequest } from "next/server";
import { governed } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

// What the Users and Roles screens may offer this person in the workspace: `people` is add and remove people (and, where webx-control
// keeps them, change a person's role); `roles` is make, change and delete a custom role
export async function GET(req: NextRequest) {
  const tenant = req.nextUrl.searchParams.get("tenant") || "";
  return handle(() => governed.auth.access(tenant));
}
