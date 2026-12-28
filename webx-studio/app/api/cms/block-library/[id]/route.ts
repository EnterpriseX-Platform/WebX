// Takes an entry out of the shared block library (lib/cms/governance.ts, blockLibrary.withdraw): an administrator of the workspace that
// shared it may, and an operator. The copies other workspaces installed stay theirs.
import { NextRequest } from "next/server";
import { blockLibrary } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

type Ctx = { params: Promise<{ id: string }> };

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return handle(() => blockLibrary.withdraw(id));
}
