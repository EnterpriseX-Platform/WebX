// The session a workspace's single sign-on provider opened, and the workspace whose provider it was.
//
// A provider vouches for an address on behalf of one workspace. The engine account behind the address is the person's, whichever
// workspaces list them, and Studio places the person in the last roster that lists them (governance.ts, resolveEffectiveTenant). So a
// session that workspace A's provider opened could, once the person was placed somewhere else (A's administrator removed them, an operator
// listed them on a newer workspace), go on acting there, and be renewed there, with nobody in that workspace's provider ever having
// vouched for them (third independent read of the sign-in closure, 18 Dec 2026, finding 2).
//
// The engine's token and refresh token of such a session are sealed (lib/sealedCookie.ts) together with the workspace's key, so the
// browser holds neither the token it could use alone nor a note of the workspace it could take off: the cookie opens only for Studio, and
// opens to both. The request is then refused where the person is placed in another workspace than the one named, and the renewal ends
// the session there (governance.ts, assertSessionIsForPlacement and providerSessionEnded). A session that is no provider's (a password's,
// webx-control's, or one a provider opened before sessions were sealed) is a raw token as it always was and carries no workspace.
//
// A sealed value opens only for the purpose it was made for: the session's, the renewal's, and the password step's of a second factor
// (lib/mfaPending.ts) are three, so none stands in for another.
import "server-only";
import { isSealedValue, open, seal, type SealOptions } from "./sealedCookie";

const ACCESS = "webx-studio/provider-session/access/1";
const RENEWAL = "webx-studio/provider-session/renewal/1";

export type ProviderToken = { token: string; workspace: string };
export type ProviderTokenKind = "access" | "renewal";

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const purposeOf = (kind: ProviderTokenKind) => (kind === "access" ? ACCESS : RENEWAL);

/** The cookie's value for the engine's `token` (the access token or the refresh token: `kind`) of a session `workspace`'s provider
 * opened, good for `ttlSeconds` (the cookie's own lifetime). */
export function sealProviderToken(kind: ProviderTokenKind, token: string, workspace: string, ttlSeconds: number, o: SealOptions = {}): string {
  if (!nonEmpty(token) || !nonEmpty(workspace)) throw new Error("a provider's session needs the engine's token and the workspace whose provider opened it");
  return seal(purposeOf(kind), { token, workspace }, ttlSeconds, o).value;
}

/** What a cookie's value holds, or null: it was not made here for this purpose, it was changed, it is past its time, or it was made under
 * another secret (a restart of a Studio that has none of its own). Which of them it was is not said. */
export function openProviderToken(kind: ProviderTokenKind, value: unknown, o: SealOptions = {}): ProviderToken | null {
  const opened = open(purposeOf(kind), value, o);
  const d: any = opened?.data;
  return d && nonEmpty(d.token) && nonEmpty(d.workspace) ? { token: d.token, workspace: d.workspace } : null;
}

/** Whether a cookie's value is a sealed one, whether or not it opens: one that is sealed and does not open is no session, and is never
 * taken for a token of the engine's. */
export function isSealedSession(value: unknown): boolean {
  return isSealedValue(value);
}
