// The password step of an engine sign-in, for an account that has a second factor, waiting for its code (app/api/auth/login, then
// app/api/auth/mfa/verify-login).
//
// What waits is the engine's session token and refresh token and the e-mail the code is checked for. They are sealed (lib/sealedCookie.ts)
// in MFA_PENDING_COOKIE, so whoever knows the password and reads the answer holds a value they can neither use as a session (it is not a
// token the engine knows) nor as a refresh token, nor change (the e-mail the code is checked for is part of what is sealed), nor use
// after the time it may wait (MFA_PENDING_TTL), nor use twice. Until 15 Dec 2026 it was those tokens and that e-mail as plain JSON.
//
// A value that does not open as one Studio's own password step made (the old JSON form, a forged or a changed one, one that waited too
// long, one already used) is answered like a sign-in that waited too long, and counts against nobody's wrong codes.
import "server-only";
import { MFA_PENDING_TTL } from "./config";
import { isSpent, open, seal, spend, type SealOptions } from "./sealedCookie";

const PURPOSE = "webx-studio/mfa-pending/1";
const FALLBACK_TTL = 300; // when WEBX_MFA_PENDING_TTL is not a number of seconds the cookie's lifetime is as odd as it was, but the server's own limit holds

export type MfaPendingState = { token: string; refresh: string | null; email: string };
/** a pending sign-in as opened: what was sealed, with the id spendMfaPending takes */
export type MfaPending = MfaPendingState & { id: string; expiresAt: number };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isState = (v: any): v is MfaPendingState => !!v && typeof v === "object" && nonEmpty(v.token) && nonEmpty(v.email) && (v.refresh === null || typeof v.refresh === "string");

/** The cookie's value for a password that was right, for the account `email`, which the engine gave `token` (and `refresh`). */
export function sealMfaPending(state: MfaPendingState, o: SealOptions = {}): string {
  if (!isState(state)) throw new Error("a pending sign-in needs the engine's token and the e-mail it was made for");
  const ttl = Number.isFinite(MFA_PENDING_TTL) && MFA_PENDING_TTL > 0 ? MFA_PENDING_TTL : FALLBACK_TTL;
  return seal(PURPOSE, { token: state.token, refresh: state.refresh, email: state.email }, ttl, o).value;
}

/** What a cookie's value holds, or null: it was not made here, it was changed, it waited too long, or it was used already. */
export function openMfaPending(value: unknown, o: SealOptions = {}): MfaPending | null {
  const opened = open(PURPOSE, value, o);
  if (!opened || isSpent(PURPOSE, opened.id) || !isState(opened.data)) return null;
  const { token, refresh, email } = opened.data;
  return { id: opened.id, expiresAt: opened.expiresAt, token, refresh, email };
}

/** Use it up, when the code has been checked and was right: true for the one call that does, false for any other (a second request that
 * carries the same value, even at the same moment). Call it with nothing awaited between the code's check and this. */
export function spendMfaPending(p: Pick<MfaPending, "id" | "expiresAt">, o: Pick<SealOptions, "now"> = {}): boolean {
  return spend(PURPOSE, p.id, p.expiresAt, o);
}
