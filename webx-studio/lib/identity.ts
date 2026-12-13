// A person signed in through webx-control (docs/c4-identity-plan.md, C4 step 6): the session in this request, its cookies,
// and the broker calls with this deployment's settings. lib/identity-core.ts holds the checks; this file adds the request.
//
// With WEBX_CONTROL_IDENTITY off (the default) none of it does anything: controlSession() is null and the engines' own sign-in
// is the only way in, as before.
import "server-only";
import { cookies, headers } from "next/headers";
import {
  CONTROL_ACCESS_COOKIE, CONTROL_REFRESH_COOKIE, CONTROL_PENDING_COOKIE, CONTROL_AUTH_PATH,
  SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE, MFA_PENDING_COOKIE,
} from "./config";
import {
  createBroker, createKeySet, createStatusCache, identityConfig, isBrokerError, tokenMatchesSession, verifyAccessToken,
  type AccessClaims, type Broker, type IdentityConfig, type KeyLookup, type SessionTokens, type StatusCache,
} from "./identity-core";
import { clientAddress, trustedProxies } from "./clientAddress";
import { sameSitePath } from "./safePath";
import { CmsError } from "./cms/types";

// `isBrokerError`, never `instanceof BrokerError`, for an error that came out of the broker: see identity-core.ts
export { BrokerError, isBrokerError } from "./identity-core";

/** A session made by webx-control, as Studio uses it. */
export type ControlSession = {
  token: string;
  uid: string;
  email: string;
  name: string | null;
  sid: string;
  /** the workspace the session is in: every request is scoped to it, a super admin's too */
  tenantKey: string;
  role: string | null;
  customRole: string | null;
  superAdmin: boolean;
  mfa: boolean;
  /** "enroll": the workspace requires a second factor and this person has none yet; nothing but setting one up is allowed */
  scope: "full" | "enroll";
  exp: number;
  workspaces: { key: string; role: string | null }[];
};

type Wiring = { cfg: IdentityConfig; broker: Broker; keyFor: KeyLookup; status: StatusCache };
// One per process, not per module: Next bundles route handlers and pages apart, so this file can be loaded more than once in a
// process, and a session ended by /api/auth/logout has to be forgotten by the cache the pages read as well (at once, not up to
// 30 seconds later). Other Studio processes ask webx-control again within 30 seconds (D16).
const holder = globalThis as typeof globalThis & { __webxIdentity?: Wiring | null };

/** This deployment's broker, key set and status cache, made once per process. */
export function identity(): Wiring | null {
  const cfg = identityConfig();
  if (!cfg) return null;
  const w = holder.__webxIdentity;
  if (!w || w.cfg.baseUrl !== cfg.baseUrl || w.cfg.token !== cfg.token || w.cfg.mode !== cfg.mode) {
    const broker = createBroker(cfg);
    holder.__webxIdentity = { cfg, broker, keyFor: createKeySet(() => broker.jwks()), status: createStatusCache((sid) => broker.status(sid)) };
  }
  return holder.__webxIdentity!;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

function toSession(token: string, c: AccessClaims, workspaces: ControlSession["workspaces"]): ControlSession {
  return {
    token, uid: c.uid, email: c.sub, name: c.name, sid: c.sid, tenantKey: c.tid, role: c.role, customRole: c.crole,
    superAdmin: c.sa, mfa: c.mfa, scope: c.scope, exp: c.exp, workspaces,
  };
}

/** The session an access token stands for, when the token verifies and webx-control says the session is still that. */
export async function sessionFromToken(token: string): Promise<ControlSession | null> {
  const w = identity();
  if (!w || !token) return null;
  const v = await verifyAccessToken(token, w.keyFor, nowSecs());
  if (!v.ok) return null;
  let st = await w.status.get(v.claims.sid);
  if (st && st !== "unavailable" && !tokenMatchesSession(v.claims, st)) {
    // the token may be newer than what this process last heard of its session (another process refreshed or moved it, or a second
    // factor was confirmed there): asked once more before it is refused (C4 step 7 review)
    w.status.forget(v.claims.sid);
    st = await w.status.get(v.claims.sid);
  }
  if (st === "unavailable" || !st || !tokenMatchesSession(v.claims, st)) return null;
  return toSession(token, v.claims, st.workspaces);
}

/** The person signed in through webx-control in this request, or null (not signed in that way, or it is switched off). */
export async function controlSession(): Promise<ControlSession | null> {
  if (!identityConfig()) return null;
  let token: string | undefined;
  try { token = (await cookies()).get(CONTROL_ACCESS_COOKIE)?.value; } catch { return null; }
  return token ? sessionFromToken(token) : null;
}

/** The session made by webx-control in this request, or null when the request is not one (no such cookie, or the switch is off).
 * A request that carries the cookie of a session that is not good (ended, moved, expired, or webx-control could not be asked) is
 * refused with a 401 here, never treated as an engine session or as no session: found in the C4 step 6 review, where a second look
 * at the session in the middle of a request came back empty and the code fell back to the old rules, unscoped. */
export async function controlSessionOrRefuse(): Promise<ControlSession | null> {
  const cs = await controlSession();
  if (cs) return cs;
  if (await hasControlCookie()) throw new CmsError("Your session has ended: sign in again.", 401);
  return null;
}

/** Whether this request carries a webx-control access cookie at all (good or not). */
export async function hasControlCookie(): Promise<boolean> {
  if (!identityConfig()) return false;
  try { return Boolean((await cookies()).get(CONTROL_ACCESS_COOKIE)?.value); } catch { return false; }
}

/** The session id an access cookie names, proven by its signature even when it has expired, or null. */
async function provenSessionId(w: Wiring, jar: Jar): Promise<string | null> {
  const token = jar.get(CONTROL_ACCESS_COOKIE)?.value;
  if (!token) return null;
  const v = await verifyAccessToken(token, w.keyFor, nowSecs(), { ignoreTimes: true });
  return v.ok ? v.claims.sid : null;
}

/** Whether a refresh token belongs to this browser's own session: the access cookie (host-only, `__Host-` in production, so no other
 * site of the same parent domain can set it) proves its session id by its signature, and the refresh token names the same session.
 * Found in the C4 step 6 review: a `__Secure-` refresh cookie can be planted from a sibling subdomain (with Domain=parent), and a
 * refresh with it put another person's session into this browser. */
export async function refreshMatchesAccess(refreshToken: string): Promise<boolean> {
  const w = identity();
  if (!w) return false;
  const sid = await provenSessionId(w, await cookies());
  return Boolean(sid) && refreshToken.split(".")[0] === sid;
}

/** Ends the webx-control session this browser holds, if any, in webx-control itself (so copied cookies stop too), and forgets it
 * here. The session is the one the access cookie's signature proves, expired or not; failing that, the one the refresh token proves
 * to webx-control by being refreshed (it ends at once, so the rotation does not matter). "none" when there is none to end; "failed"
 * when one may still be alive (webx-control could not be told, or nothing proves which session it is). */
export async function endCurrentControlSession(): Promise<"ended" | "none" | "failed"> {
  const w = identity();
  if (!w) return "none";
  const jar = await cookies();
  const access = jar.get(CONTROL_ACCESS_COOKIE)?.value;
  const refresh = jar.get(CONTROL_REFRESH_COOKIE)?.value;
  if (!access && !refresh) return "none";
  let sid = await provenSessionId(w, jar);
  if (!sid && refresh) {
    try {
      sid = (await w.broker.refresh(refresh)).sessionId;
    } catch (e) {
      // a refresh token webx-control does not take belongs to no live session; one it could not be asked about may
      if (isBrokerError(e) && e.status >= 500) return "failed";
      return access ? "failed" : "none";
    }
  }
  if (!sid) return "failed";
  w.status.forget(sid);
  try { await w.broker.end(sid); } catch { return "failed"; }
  w.status.forget(sid);
  return "ended";
}

// ---------------------------------------------------------------- cookies

const secure = process.env.NODE_ENV === "production";
type Jar = Awaited<ReturnType<typeof cookies>>;

/** Puts a session's tokens in the cookies: the access token for every page, the refresh token for /api/auth only, never sent
 * from another site. Both last until the session's own end (24 hours at most), so an access token that has expired leads to a
 * refresh (middleware.ts) rather than to the sign-in page. */
export function setSessionCookies(jar: Jar, s: SessionTokens): void {
  const now = nowSecs();
  const until = s.absoluteExpiresAt && s.absoluteExpiresAt > now ? s.absoluteExpiresAt - now : 24 * 3600;
  jar.set(CONTROL_ACCESS_COOKIE, s.accessToken, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: until });
  if (s.refreshToken) {
    jar.set(CONTROL_REFRESH_COOKIE, s.refreshToken, { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge: until });
  }
}

/** The opaque id of a sign-in waiting for the person's second factor (nothing else: no token waits in a cookie). `Path=/` so that
 * in production it can carry the `__Host-` prefix: no other site of the same parent domain can set it (C4 step 6 review). */
export function setPendingCookie(jar: Jar, pendingId: string, expiresAt: number): void {
  const maxAge = Math.max(1, Math.min(600, expiresAt - nowSecs()));
  jar.set(CONTROL_PENDING_COOKIE, pendingId, { httpOnly: true, secure, sameSite: "strict", path: "/", maxAge });
}

/** Clears this browser's webx-control cookies, whatever the switch says (a browser that kept them through a rollback must not be
 * signed in again when the switch comes back on). */
export function clearControlCookies(jar: Jar): void {
  jar.set(CONTROL_ACCESS_COOKIE, "", { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: 0 });
  jar.set(CONTROL_REFRESH_COOKIE, "", { httpOnly: true, secure, sameSite: "strict", path: CONTROL_AUTH_PATH, maxAge: 0 });
  jar.set(CONTROL_PENDING_COOKIE, "", { httpOnly: true, secure, sameSite: "strict", path: "/", maxAge: 0 });
}

/** The engines' own session cookies: cleared when a person signs in through webx-control, so one session is in force. */
export function clearLegacyCookies(jar: Jar): void {
  for (const name of [SESSION_COOKIE, REFRESH_COOKIE, ENGINE_COOKIE, MFA_PENDING_COOKIE]) jar.delete(name);
}

export async function refreshCookie(): Promise<string | null> {
  return (await cookies()).get(CONTROL_REFRESH_COOKIE)?.value || null;
}

export async function pendingCookie(): Promise<string | null> {
  return (await cookies()).get(CONTROL_PENDING_COOKIE)?.value || null;
}

// ---------------------------------------------------------------- who is asking

const PROXIES = trustedProxies(process.env.WEBX_TRUSTED_PROXIES);

/** The caller's address and browser, for webx-control's sign-in audit rows (lib/clientAddress.ts: the entry our own proxy added). */
export async function callerDetails(): Promise<{ ip: string | null; userAgent: string | null }> {
  const h = await headers();
  const ip = clientAddress(h.get("x-forwarded-for"), PROXIES);
  return { ip: ip && ip !== "unknown" ? ip.slice(0, 64) : null, userAgent: (h.get("user-agent") || "").slice(0, 200) || null };
}

// ---------------------------------------------------------------- step 7: workspaces whose people webx-control keeps

/** How a workspace signs in, as webx-control says: "legacy" when the switch is off here or webx-control has no settings for it. Asked
 * each time (C4 step 7): it decides whether a workspace's people and sign-in are changed in webx-control or in the engine, and a stale
 * answer would send a change to the wrong one. 503 when webx-control cannot be asked. */
export async function workspaceMode(tenantKey: string): Promise<"legacy" | "both" | "control"> {
  const w = identity();
  if (!w) return "legacy";
  let s;
  try { s = await w.broker.settings(tenantKey); } catch { throw new CmsError("The sign-in service cannot be reached.", 503); }
  return s?.mode === "both" || s?.mode === "control" ? s.mode : "legacy";
}

/** A refusal from webx-control as Studio's API answers it: the same status, with webx-control's own words (members.rs writes them for
 * whoever reads the screen); a 503 when it cannot be reached, a 502 for anything else it answers. */
export function asCmsError(e: unknown): unknown {
  if (!isBrokerError(e)) return e;
  // a wrong code is the person's typo, not a session that ended: never a 401 to a screen that would take it for "signed out"
  if (e.reason === "mfa_invalid") return new CmsError("Incorrect code — check your authenticator app and try again", 400);
  const status = [400, 401, 403, 404, 409, 429, 503].includes(e.status) ? e.status : 502;
  return new CmsError(e.message, status);
}

/** A broker call, its refusals as CmsErrors. */
export async function viaBroker<T>(fn: (broker: Broker) => Promise<T>): Promise<T> {
  const w = identity();
  if (!w) throw new CmsError("Signing in through webx-control is switched off here.", 409);
  try { return await fn(w.broker); } catch (e) { throw asCmsError(e); }
}

/** After the session's second factor changed, webx-control gives a new access token for it (sessions.rs mfa_confirm, mfa_disable): it
 * takes the old one's place in the cookie, and what is cached about the session is dropped, so the next request asks again. */
export async function replaceAccessToken(sid: string, accessToken: string, absoluteExpiresAt?: number): Promise<void> {
  // as long as the session lasts, as setSessionCookies does (C4 step 7 review: it lasted a day whatever the session's end)
  const now = nowSecs();
  const maxAge = typeof absoluteExpiresAt === "number" && absoluteExpiresAt > now ? absoluteExpiresAt - now : 24 * 3600;
  (await cookies()).set(CONTROL_ACCESS_COOKIE, accessToken, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge });
  identity()?.status.forget(sid);
}

/** A same-origin path to go to after signing in, or the dashboard: never another site. Checked on the path as resolved, which is
 * what the redirect is built from: "/.//evil.example" resolves to the path "//evil.example", which a redirect would read as
 * another host (found in the C4 step 6 review). */
export function safeNext(next: string | null | undefined, base: string): string {
  return sameSitePath(next, base) ?? "/dashboard";
}

