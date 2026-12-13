import { NextRequest } from "next/server";
import { disableMfa } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

// {password} for an account the engine signs in; {code} (an authenticator code or a recovery code) for a person signed in through
// webx-control, which never takes a password (C4 step 7)
export async function POST(req: NextRequest) {
  const { password, code } = await req.json().catch(() => ({}));
  return handle(() => disableMfa(password, typeof code === "string" ? code : undefined));
}
