// C4 step 11 (docs/c4-identity-plan.md): the engines' own sign-in retired. With WEBX_LEGACY_SIGN_IN=off, set by the operator only
// after every workspace has been on "control" for the agreed soak (D23) and webx-control/tools/retire-legacy.mjs has run, Studio takes
// no engine password, no old-style SSO and no engine session any more: those routes answer 410 Gone, and a leftover engine session
// cookie reaches no engine. People sign in through webx-control alone. Unset: the engines' own sign-in stays. Read each time.
import "server-only";
import { NextResponse } from "next/server";

export function legacySignInOff(env: Record<string, string | undefined> = process.env): boolean {
  return env.WEBX_LEGACY_SIGN_IN === "off";
}

/** The answer of a retired sign-in route. */
export function legacyGone(): NextResponse {
  return NextResponse.json(
    { error: "Signing in with an engine account has been retired: sign in with your organisation's account.", reason: "legacy_retired" },
    { status: 410 },
  );
}
