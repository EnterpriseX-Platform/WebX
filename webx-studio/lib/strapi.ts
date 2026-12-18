// Server-only Strapi helpers. The opaque admin session token never leaves the server;
// it is read from the httpOnly cookie and attached here (BFF pattern).
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { cookies } from "next/headers";
import { STRAPI_URL, SESSION_COOKIE, ENGINE_COOKIE, STRAPI_INTERNAL_SECRET } from "./config";
import { isSealedSession, openProviderToken } from "./providerSession";
import type { CurrentUser } from "./cms/types";

// Sent on every call this file makes to Strapi's admin surface (/admin/*) —
// strapi-cms's own admin-mfa.ts middleware now requires MFA on that whole
// surface (a 2026-09-12 audit fix closing a gap where /admin/login and
// /content-manager/* weren't covered by the original, narrower MFA gate),
// and this webx-studio backend is the trusted first-party caller of it on
// every real user's behalf — the shared secret is the same signal
// rate-limit.ts's own /api/internal/* exemption already uses for exactly
// this kind of trust boundary. See admin-mfa.ts's own comment for why this
// isn't a reopened hole: a stolen user credential still can't produce it.
function internalHeader(): Record<string, string> {
  return STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": STRAPI_INTERNAL_SECRET } : {};
}

// Lets a caller with no incoming request/cookies (the Phase 5 release
// scheduler — see lib/cms/governance.ts's processDueReleases, which has no
// admin session to read a cookie from) supply a token explicitly for the
// duration of an async call tree. cms/{strapi,wordpress}.ts both get
// whichever engine's token they need from lib/engineAuth.ts, which reads it
// through this same sessionToken(), so one override point covers either
// adapter. Outside this file only lib/engineAuth.ts calls sessionToken(),
// and engine calls get their credential there (tests/engine-auth.test.ts).
const tokenOverride = new AsyncLocalStorage<string>();
export function withServiceToken<T>(token: string, fn: () => Promise<T>): Promise<T> {
  return tokenOverride.run(token, fn);
}

/** The credential withServiceToken put in place for this call tree, if any (lib/engineAuth.ts: it wins over any person's session). */
export function serviceTokenOverride(): string | undefined {
  return tokenOverride.getStore();
}

/** The session cookie as this request carries it: the engine's token, and the workspace whose single sign-on provider opened the session
 * when one did (lib/providerSession.ts: such a cookie is sealed with the workspace's key). A sealed value that does not open (changed, past
 * its time, made under another secret) is no session at all, and is never read as a token. Any other value is the engine's token as it
 * always was and names no workspace. */
async function sessionCookie(): Promise<{ token: string; workspace: string | null } | null> {
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (!value) return null;
  if (!isSealedSession(value)) return { token: value, workspace: null };
  const opened = openProviderToken("access", value);
  return opened ? { token: opened.token, workspace: opened.workspace } : null;
}

export async function sessionToken(): Promise<string | null> {
  const override = tokenOverride.getStore();
  if (override) return override;
  return (await sessionCookie())?.token ?? null;
}

/** The workspace whose provider opened the session this request carries, for a session one did (E2; governance.ts holds the person to it).
 * Null for any other: a password's, one from before sessions were sealed, a call made on a service token or for a background job, and a call
 * that is no request at all. */
export async function sessionWorkspace(): Promise<string | null> {
  if (tokenOverride.getStore() || actingStore.getStore()) return null;
  try { return (await sessionCookie())?.workspace ?? null; }
  catch { return null; } // cookies() outside a request
}

/** A background agent job acting as its owner (lib/cms/governance.ts's
 * runAsJobOwner). There is no request, cookie or session in the worker, so
 * the identity comes from here, the token from withServiceToken (the
 * scheduler's, or the workspace's own, which a Rust workspace always uses),
 * and governance.ts fails closed on anything outside the owner's tenant.
 *
 * A scheduled release that falls due on a Rust workspace publishes the same way, as the person who scheduled it (governance.ts's
 * processDueReleases): `releaseId` says so, and webx-control then makes the acting token out to the release's grant rather than to
 * a job it holds (lib/engineAuth.ts); `jobId` is then "release:<id>". */
export type ActingSession = { engine: "strapi" | "wordpress" | "rust"; tenantKey: string; email: string; user: CurrentUser; jobId: string; releaseId?: string };
const actingStore = new AsyncLocalStorage<ActingSession>();
export function withActingSession<T>(acting: ActingSession, fn: () => Promise<T>): Promise<T> {
  return actingStore.run(acting, fn);
}
export function actingSession(): ActingSession | undefined {
  return actingStore.getStore();
}

/** Which engine this session's token authenticates against — set at login
 * (app/api/auth/login/route.ts) from the target tenant's own engine field,
 * not a global switch (Phase 6). Defaults to "strapi" for older sessions
 * created before this cookie existed. */
export async function sessionEngine(): Promise<"strapi" | "wordpress"> {
  const acting = actingStore.getStore();
  // a Rust workspace's job never gets here for its content (governance.ts's activeAdapter sends it to that engine first):
  // nobody signs in to the Rust engine, so what is left to ask is Strapi's
  if (acting) return acting.engine === "wordpress" ? "wordpress" : "strapi";
  const jar = await cookies();
  return jar.get(ENGINE_COOKIE)?.value === "wordpress" ? "wordpress" : "strapi";
}

/** Exchange admin credentials for an opaque session token (Strapi 5 /admin/login). */
export async function strapiLogin(email: string, password: string) {
  let r: Response;
  try {
    r = await fetch(`${STRAPI_URL}/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...internalHeader() },
      body: JSON.stringify({ email, password }),
      cache: "no-store",
    });
  } catch {
    // Backend unreachable (Strapi not running, wrong STRAPI_URL, network down).
    return { ok: false as const, network: true as const };
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j?.data?.token) return { ok: false as const, status: r.status };
  return { ok: true as const, token: j.data.token as string, refresh: refreshFromHeaders(r.headers), user: j.data.user };
}

/** Pull Strapi's rotating admin refresh token out of the Set-Cookie header. */
function refreshFromHeaders(headers: Headers): string | null {
  const list = (headers as any).getSetCookie?.() ?? [];
  for (const c of list) {
    const m = /^strapi_admin_refresh=([^;]+)/.exec(c);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

/** Exchange the (single-use, rotating) refresh token for a fresh access token. */
export async function strapiRefresh(refreshToken: string): Promise<{ token: string; refresh: string | null } | null> {
  try {
    const r = await fetch(`${STRAPI_URL}/admin/access-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `strapi_admin_refresh=${encodeURIComponent(refreshToken)}`, ...internalHeader() },
      cache: "no-store",
    });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    const token = j?.data?.token ?? j?.token;
    if (!token) return null;
    return { token, refresh: refreshFromHeaders(r.headers) };
  } catch {
    return null;
  }
}

/** Validate a token by self-calling /admin/users/me (the token is opaque, not a JWT). */
export async function strapiMe(token: string) {
  const r = await fetch(`${STRAPI_URL}/admin/users/me`, {
    headers: { Authorization: `Bearer ${token}`, ...internalHeader() },
    cache: "no-store",
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  return j?.data ?? null;
}

/** Authenticated GET against Strapi with the engine credential the caller got from lib/engineAuth.ts. Returns null on any failure. */
export async function strapiGet<T = any>(path: string, token: string): Promise<T | null> {
  if (!token) return null;
  try {
    const r = await fetch(`${STRAPI_URL}${path.startsWith("/") ? "" : "/"}${path}`, {
      headers: { Authorization: `Bearer ${token}`, ...internalHeader() },
      cache: "no-store",
    });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}
