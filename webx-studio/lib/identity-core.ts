// Studio's side of signing in through webx-control (docs/c4-identity-plan.md, C4 step 6): checking the access tokens
// webx-control signs, asking it whether a session is still good, and the broker calls that make, refresh, move and end a
// session. Plain fetch and node:crypto, no request scope, so tests can load it; lib/identity.ts adds the cookies.
//
// The checks are webx-control's own (webx-control/src/identity.rs, verify_token): EdDSA only; the key the token names by `kid`,
// from the key set webx-control publishes, and no other; the signature; `iss` webx-control and `aud` webx-studio, one string,
// exactly; `nbf` and `exp`, with 30 seconds' leeway for clocks; and every claim a session token always has. Then the session
// itself: webx-control is asked whether it is still good at most every 30 seconds per session (the D16 decision), and a
// token whose workspace, scope or second factor no longer matches the session is refused until the next refresh brings
// one that does (rule R12). When webx-control cannot be asked and the last answer is older than that, the session is
// refused: Studio fails closed.
import crypto from "node:crypto";
import { isPathSegment } from "./cms/engineRef";

export type IdentityMode = "off" | "both" | "control";
export type IdentityConfig = { mode: Exclude<IdentityMode, "off">; baseUrl: string; token: string };

/** WEBX_CONTROL_IDENTITY as Studio understands it, or "invalid" (lib/startupChecks.ts refuses to start then). */
export function identityMode(env: Record<string, string | undefined> = process.env): IdentityMode | "invalid" {
  const v = (env.WEBX_CONTROL_IDENTITY || "off").trim().toLowerCase();
  return v === "off" || v === "both" || v === "control" ? v : "invalid";
}

/** Where webx-control is and the broker credential, when sign-in through it is switched on; null when it is off. */
export function identityConfig(env: Record<string, string | undefined> = process.env): IdentityConfig | null {
  const mode = identityMode(env);
  if (mode === "off" || mode === "invalid") return null;
  const baseUrl = (env.WEBX_CONTROL_URL || "").trim().replace(/\/+$/, "");
  const token = (env.WEBX_CONTROL_AUTH_TOKEN || "").trim();
  return baseUrl && token ? { mode, baseUrl, token } : null;
}

// ---------------------------------------------------------------- the access token

export const ISSUER = "webx-control";
export const AUDIENCE = "webx-studio";
/** Clock difference allowed on `nbf` and `exp`. */
export const LEEWAY_SECS = 30;
const MAX_TOKEN_LEN = 32 * 1024;

export type AccessClaims = {
  /** the person's e-mail */
  sub: string;
  uid: string;
  name: string | null;
  sid: string;
  /** the workspace the session is in */
  tid: string;
  role: string | null;
  crole: string | null;
  sa: boolean;
  mfa: boolean;
  amr: string[];
  scope: "full" | "enroll";
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
};

export type Verified = { ok: true; claims: AccessClaims } | { ok: false; why: string };
export type KeyLookup = (kid: string) => Promise<crypto.KeyObject | null>;

function part(s: string): Buffer | null {
  return /^[A-Za-z0-9_-]*$/.test(s) ? Buffer.from(s, "base64url") : null;
}

function json(b: Buffer | null): any {
  if (!b) return null;
  try { return JSON.parse(b.toString("utf8")); } catch { return null; }
}

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** A session's access token checked as webx-control checks it. `ignoreTimes` is for logging out with a token that has
 * expired: whose session it is still has to be proven by the signature. */
export async function verifyAccessToken(token: string, keyFor: KeyLookup, nowSecs: number, opts: { ignoreTimes?: boolean } = {}): Promise<Verified> {
  const no = (why: string): Verified => ({ ok: false, why });
  if (typeof token !== "string" || !token || token.length > MAX_TOKEN_LEN) return no("not a token");
  const parts = token.split(".");
  if (parts.length !== 3) return no("not a token");
  const [h, c, s] = parts;
  const header = json(part(h));
  if (!header || typeof header !== "object") return no("not a token");
  if (header.alg !== "EdDSA") return no("unsupported algorithm");
  if (!isText(header.kid)) return no("unknown signing key");
  const key = await keyFor(header.kid);
  if (!key) return no("unknown signing key");
  const sig = part(s);
  // exactly as webx-control writes it: a last character with other unused bits decodes to the same bytes, and is refused, as there
  if (!sig || sig.length !== 64 || sig.toString("base64url") !== s) return no("bad signature");
  let good = false;
  try { good = crypto.verify(null, Buffer.from(`${h}.${c}`), key, sig); } catch { good = false; }
  if (!good) return no("bad signature");
  const claims = json(part(c));
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) return no("not a token");
  if (claims.iss !== ISSUER) return no("wrong issuer");
  if (claims.aud !== AUDIENCE) return no("wrong audience");
  if (!isInt(claims.exp) || !isInt(claims.nbf)) return no("not a token");
  if (!opts.ignoreTimes) {
    if (claims.exp + LEEWAY_SECS <= nowSecs) return no("token expired");
    if (claims.nbf - LEEWAY_SECS > nowSecs) return no("token not yet valid");
  }
  if (!isText(claims.sub) || !isText(claims.uid) || !isText(claims.jti)) return no("not a token");
  // a token made by /internal/token belongs to no session, and one for an engine is not for Studio: Studio takes session tokens only
  if (!isText(claims.sid) || !isText(claims.tid)) return no("not a session token");
  if (claims.purpose !== undefined) return no("not a session token");
  if (claims.scope !== "full" && claims.scope !== "enroll") return no("not a token");
  if (typeof claims.sa !== "boolean" || typeof claims.mfa !== "boolean") return no("not a token");
  const textOrNull = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    ok: true,
    claims: {
      sub: claims.sub.toLowerCase(), uid: claims.uid, name: textOrNull(claims.name), sid: claims.sid, tid: claims.tid,
      role: textOrNull(claims.role), crole: textOrNull(claims.crole), sa: claims.sa, mfa: claims.mfa,
      amr: Array.isArray(claims.amr) ? claims.amr.filter((a: unknown): a is string => typeof a === "string") : [],
      scope: claims.scope, iat: isInt(claims.iat) ? claims.iat : claims.nbf, nbf: claims.nbf, exp: claims.exp, jti: claims.jti,
    },
  };
}

// ---------------------------------------------------------------- the key set

/** webx-control's key set, kept five minutes; a token naming a key it does not have fetches it again, at most once a minute;
 * when webx-control cannot be reached the keys it gave are used for up to a day, then nothing verifies. */
export function createKeySet(fetchJwks: () => Promise<unknown>, clock: () => number = Date.now): KeyLookup {
  const FRESH = 5 * 60_000, STALE = 24 * 3600_000, RETRY = 10_000, UNKNOWN_KID = 60_000;
  let keys = new Map<string, crypto.KeyObject>();
  let fetchedAt = 0;
  let lastAttempt = -Infinity;
  let lastUnknown = -Infinity;
  let inflight: Promise<void> | null = null;
  const load = () => {
    inflight ??= (async () => {
      lastAttempt = clock();
      try {
        const next = parseJwks(await fetchJwks());
        if (next.size) { keys = next; fetchedAt = clock(); }
      } catch { /* the keys already held go on serving until they are a day old */ } finally { inflight = null; }
    })();
    return inflight;
  };
  return async (kid: string) => {
    if (clock() - fetchedAt > FRESH && clock() - lastAttempt > RETRY) await load();
    if (clock() - fetchedAt > STALE) return null;
    let k = keys.get(kid);
    if (!k && clock() - lastUnknown > UNKNOWN_KID) {
      lastUnknown = clock();
      await load();
      k = keys.get(kid);
    }
    return k ?? null;
  };
}

/** {keys: [{kty: OKP, crv: Ed25519, kid, x}]} as webx-control publishes it; anything else is skipped. */
export function parseJwks(body: unknown): Map<string, crypto.KeyObject> {
  const out = new Map<string, crypto.KeyObject>();
  const list = body && typeof body === "object" && Array.isArray((body as any).keys) ? (body as any).keys : [];
  for (const k of list) {
    if (!k || k.kty !== "OKP" || k.crv !== "Ed25519" || !isText(k.kid) || !isText(k.x) || (k.alg !== undefined && k.alg !== "EdDSA")) continue;
    const raw = part(k.x);
    if (!raw || raw.length !== 32) continue;
    try { out.set(k.kid, crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" })); } catch { /* skipped */ }
  }
  return out;
}

// ---------------------------------------------------------------- is the session still good

export type SessionStatus = {
  active: boolean;
  reason: string | null;
  tenantKey: string | null;
  scope: string;
  mfa: boolean;
  /** the session's person (webx-control's user id) and, in its workspace, their role, custom role and super-admin flag as they are now */
  uid: string | null;
  role: string | null;
  crole: string | null;
  sa: boolean;
  /** the workspaces the person may move the session to (Studio's switcher) */
  workspaces: { key: string; role: string | null }[];
};

export type StatusCache = {
  /** The session's status, from a cache of at most 30 seconds: null when webx-control has no such session, "unavailable" when
   * it cannot be asked (callers refuse the session then: fail closed). */
  get(sid: string): Promise<SessionStatus | null | "unavailable">;
  /** Drop what is known of a session (it was just ended, moved or refreshed here). */
  forget(sid: string): void;
};

export function createStatusCache(fetchStatus: (sid: string) => Promise<SessionStatus | null>, clock: () => number = monotonicMs): StatusCache {
  const TTL = 30_000;
  const cache = new Map<string, { at: number; status: SessionStatus | null }>();
  const inflight = new Map<string, { generation: number; promise: Promise<SessionStatus | null | "unavailable"> }>();
  // Bumped by forget(): an answer to a question asked before it is not kept, so a session ended or moved here is never re-cached as
  // it was by a status check that was already on its way (C4 step 6).
  const generation = new Map<string, number>();
  const gen = (sid: string) => generation.get(sid) ?? 0;
  return {
    async get(sid) {
      const hit = cache.get(sid);
      if (hit && clock() - hit.at < TTL) return hit.status;
      const running = inflight.get(sid);
      if (running && running.generation === gen(sid)) return running.promise;
      const asked = gen(sid);
      // the answer is as old as the question: kept from when it was asked, not from when it came back
      const askedAt = clock();
      const promise = (async () => {
        try {
          const status = await fetchStatus(sid);
          if (gen(sid) === asked) {
            if (cache.size > 10_000) for (const [k, v] of cache) if (clock() - v.at >= TTL) cache.delete(k);
            cache.set(sid, { at: askedAt, status });
          }
          return status;
        } catch {
          return "unavailable" as const;
        } finally {
          if (inflight.get(sid)?.generation === asked) inflight.delete(sid);
        }
      })();
      inflight.set(sid, { generation: asked, promise });
      return promise;
    },
    forget(sid) {
      cache.delete(sid);
      inflight.delete(sid);
      if (generation.size > 10_000) generation.clear();
      generation.set(sid, gen(sid) + 1);
    },
  };
}

/** Milliseconds from a clock that only goes forward (a wall-clock step back would stretch every cached answer). */
function monotonicMs(): number {
  return performance.now();
}

export function parseStatus(d: any): SessionStatus {
  const textOrNull = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    active: d?.active === true,
    reason: typeof d?.reason === "string" ? d.reason : null,
    tenantKey: typeof d?.tenantKey === "string" ? d.tenantKey : null,
    scope: typeof d?.scope === "string" ? d.scope : "",
    mfa: d?.mfa === true,
    uid: textOrNull(d?.uid),
    role: textOrNull(d?.role),
    crole: textOrNull(d?.crole),
    sa: d?.sa === true,
    workspaces: Array.isArray(d?.workspaces)
      ? d.workspaces.filter((w: any) => isText(w?.key)).map((w: any) => ({ key: w.key, role: typeof w.role === "string" ? w.role : null }))
      : [],
  };
}

/** Whether a verified token still says what its session is: the same person, workspace, role, custom role, super-admin flag, scope
 * and second factor. A token from before a move, or from before the person set up or switched off a second factor, is refused until
 * the next refresh (R12). The person and roles are checked here too, as webx-control's own verify_access does: every change that
 * takes access away already ends the person's sessions, so this matters only if that ever fails, or a signing key leaks and is used
 * with a live session's id (C4 step 6). */
export function tokenMatchesSession(c: AccessClaims, s: SessionStatus): boolean {
  return s.active && s.tenantKey === c.tid && s.scope === c.scope && s.mfa === c.mfa
    && s.uid === c.uid && s.role === c.role && s.crole === c.crole && s.sa === c.sa;
}

// ---------------------------------------------------------------- the broker calls

/** A refusal or failure from webx-control: its HTTP status and its reason code (sessions.rs), or "control_unreachable". */
export class BrokerError extends Error {
  constructor(public status: number, public reason: string, message: string) {
    super(message);
    this.name = "BrokerError";
  }
}

/** Whether `e` is a BrokerError, whichever copy of this file made it. One broker serves a whole process (identity.ts keeps it on
 * globalThis), but Next compiles the route handlers and the pages apart and each can load its own copy of this file: an error raised
 * by a broker that another route's copy made is not `instanceof` this copy's class, which is why its name and fields are checked too.
 * Without that, a refusal from webx-control ("only someone who may publish in this workspace can schedule a release") would come out
 * of the CMS API as a 500 "Unexpected error". */
export function isBrokerError(e: unknown): e is BrokerError {
  if (e instanceof BrokerError) return true;
  const x = e as { name?: unknown; status?: unknown; reason?: unknown } | null;
  return e instanceof Error && x?.name === "BrokerError" && typeof x.status === "number" && typeof x.reason === "string";
}

/** A workspace's key, a session's or a release's id or a person's e-mail address as one segment of an address on webx-control, or a
 * BrokerError of 400 before anything is sent. Not `encodeURIComponent` alone: that leaves "." and ".." as they are, which fetch folds
 * into the path around them, and webx-control reads an escaped slash as one (lib/cms/engineRef.ts, isPathSegment). The workspace's key
 * of a sign-in page and the e-mail address of a sign-in form are typed by whoever opens the page. */
function segment(v: unknown): string {
  if (!isPathSegment(v)) throw new BrokerError(400, "bad_id", "That is not an id Studio can pass on.");
  return encodeURIComponent(String(v));
}

export type SignInRequest = {
  issuer: string; subject: string; email: string; emailVerified: boolean; amr: string[];
  ip?: string | null; userAgent?: string | null; tenantKey: string;
};

/** A new or refreshed session: what webx-control answered (sessions.rs open_session, refresh, switch). */
export type SessionTokens = {
  sessionId: string; accessToken: string; accessExpiresAt: number;
  refreshToken?: string; idleExpiresAt?: number; absoluteExpiresAt?: number; scope?: string; mfaDeadline?: number | null;
};

export type Begun = { kind: "session"; session: SessionTokens } | { kind: "mfa"; pendingId: string; expiresAt: number };

export type WorkspaceSignIn = { tenantKey: string; mode: "legacy" | "both" | "control"; issuer?: string; clientId?: string; clientSecret?: string | null };

/** A workspace's sign-in settings as webx-control shows them to Studio's screens (step 7): never the client secret itself. */
export type WorkspaceSettings = {
  tenantKey: string; mode: "legacy" | "both" | "control"; issuer: string | null; clientId: string | null; hasClientSecret: boolean;
  allowJit: boolean; jitRole: string | null; requireVerifiedEmail: boolean; mfaRequired: boolean; mfaRequiredAt: string | null; acceptIdpMfa: boolean;
};

/** A member of a workspace that signs in through webx-control, as webx-control keeps them (members.rs, step 7). */
export type Member = {
  /** the person's id in webx-control, as their tokens name them (absent when webx-control does not name it) */
  uid?: string;
  email: string; name: string | null; role: string | null; customRole: string | null; disabled: boolean; superAdmin: boolean; mfaEnrolled: boolean;
  /** the workspace requires a second factor, its grace period is over and they have none (their background jobs wait, R7) */
  mfaOverdue?: boolean;
};

/** A scheduled release's grant, as webx-control keeps it (release_grants.rs): who it publishes as, when it is due, and until when the
 * grant works. */
export type ReleaseGrant = { tenantKey: string; releaseId: string; ownerEmail: string | null; scheduledAt: string; expiresAt: string };

/** What a workspace's administrator may change of how it signs in (members.rs ADMIN_SETTINGS). */
export type SettingsChange = Partial<{ issuer: string; clientId: string; clientSecret: string; allowJit: boolean; jitRole: string | null; mfaRequired: boolean; acceptIdpMfa: boolean }>;

export function createBroker(cfg: IdentityConfig, fetchImpl: typeof fetch = fetch) {
  /** A call with the broker credential; `person` adds the access token of the person a change is made for (step 7), and `as`
   * replaces the broker credential with a person's own token (their own second factor, /api/auth/mfa). */
  async function call(method: string, path: string, body?: unknown, timeoutMs = 8000, opts: { person?: string; as?: string } = {}): Promise<{ status: number; data: any }> {
    let r: Response;
    try {
      r = await fetchImpl(`${cfg.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${opts.as ?? cfg.token}`,
          ...(opts.person ? { "X-WebX-Access-Token": opts.person } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new BrokerError(503, "control_unreachable", "The sign-in service cannot be reached.");
    }
    const j = await r.json().catch(() => null);
    if (!r.ok) {
      const reason = typeof j?.error?.details?.reason === "string" ? j.error.details.reason : `http_${r.status}`;
      throw new BrokerError(r.status, reason, typeof j?.error?.message === "string" ? j.error.message : `webx-control answered ${r.status}`);
    }
    return { status: r.status, data: j?.data ?? null };
  }

  const refreshing = new Map<string, Promise<SessionTokens>>();

  return {
    /** How a workspace signs in: null when webx-control has no settings for it. */
    async workspace(tenantKey: string): Promise<WorkspaceSignIn | null> {
      try {
        const { data } = await call("GET", `/internal/tenants/${segment(tenantKey)}/identity`);
        return data;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    async signIn(req: SignInRequest): Promise<Begun> {
      const { status, data } = await call("POST", "/internal/sessions", req);
      if (status === 202) return { kind: "mfa", pendingId: data.pendingId, expiresAt: data.expiresAt };
      return { kind: "session", session: data };
    },
    async completeMfa(pendingId: string, code: string): Promise<SessionTokens> {
      return (await call("POST", "/internal/sessions/mfa", { pendingId, code })).data;
    },
    /** One refresh at a time per refresh token in this process: two requests arriving together with the same token share the
     * answer (webx-control would accept the second for 20 seconds anyway, for an access token only). */
    refresh(refreshToken: string): Promise<SessionTokens> {
      let p = refreshing.get(refreshToken);
      if (!p) {
        p = call("POST", "/internal/sessions/refresh", { refreshToken }).then((r) => r.data as SessionTokens);
        refreshing.set(refreshToken, p);
        // shared only while it is on its way: a refresh token shown after that goes to webx-control, which gives a replaced one an
        // access token only for its grace and calls it theft after (kept any longer, the new refresh token would go to whoever
        // shows the old one)
        const done = () => { if (refreshing.get(refreshToken) === p) refreshing.delete(refreshToken); };
        p.then(done, done);
      }
      return p;
    },
    async switchTo(sid: string, tenantKey: string): Promise<SessionTokens> {
      return (await call("POST", `/internal/sessions/${segment(sid)}/switch`, { tenantKey })).data;
    },
    async end(sid: string): Promise<void> {
      try { await call("DELETE", `/internal/sessions/${segment(sid)}`); }
      catch (e) { if (!(e instanceof BrokerError && e.status === 404)) throw e; }
    },
    async status(sid: string): Promise<SessionStatus | null> {
      try {
        // asked on page loads: a webx-control that does not answer within 3 seconds is taken as unreachable (and the session refused)
        return parseStatus((await call("GET", `/internal/sessions/${segment(sid)}`, undefined, 3000)).data);
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    async jwks(): Promise<unknown> {
      const r = await fetchImpl(`${cfg.baseUrl}/.well-known/jwks.json`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`key set: ${r.status}`);
      return r.json();
    },

    // ---- step 7: a workspace that signs in through webx-control keeps its people and its sign-in there

    /** A workspace's sign-in settings without the secret, in any mode (Studio reads the mode to know where the workspace's people are
     * kept): null when webx-control has none for it, which means legacy. */
    async settings(tenantKey: string): Promise<WorkspaceSettings | null> {
      try {
        return (await call("GET", `/internal/tenants/${segment(tenantKey)}/settings`, undefined, 5000)).data;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    /** An administrator changes how the workspace signs in; webx-control checks that `accessToken`'s person may. */
    async saveSettings(tenantKey: string, accessToken: string, change: SettingsChange): Promise<WorkspaceSettings> {
      return (await call("PUT", `/internal/tenants/${segment(tenantKey)}/settings`, change, 8000, { person: accessToken })).data;
    },
    async members(tenantKey: string): Promise<Member[]> {
      const { data } = await call("GET", `/internal/tenants/${segment(tenantKey)}/members`);
      return Array.isArray(data) ? data : [];
    },
    /** A member, or a super admin (who may act in every workspace); null for anyone else. */
    async member(tenantKey: string, email: string): Promise<Member | null> {
      try {
        return (await call("GET", `/internal/tenants/${segment(tenantKey)}/members/${segment(email)}`, undefined, 5000)).data;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    /** Adds a person or changes their role there; `created` when webx-control made the person. */
    async saveMember(tenantKey: string, email: string, accessToken: string, body: { role: string; customRole?: string | null; name?: string }): Promise<{ member: Member; created: boolean }> {
      const { status, data } = await call("PUT", `/internal/tenants/${segment(tenantKey)}/members/${segment(email)}`, body, 8000, { person: accessToken });
      return { member: data, created: status === 201 };
    },
    /** False when they were not a member. */
    async removeMember(tenantKey: string, email: string, accessToken: string): Promise<boolean> {
      try {
        await call("DELETE", `/internal/tenants/${segment(tenantKey)}/members/${segment(email)}`, undefined, 8000, { person: accessToken });
        return true;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return false;
        throw e;
      }
    },
    /** webx-control's 60-second token for an engine call (C4 step 8, D18): for a session (`sessionId`, `tenantKey`), for the
     * background job a worker is running (`purpose: "job"`, `jobId`, `ownerEmail`, `tenantKey`), or for a scheduled release that
     * has fallen due (`purpose: "release"`, `releaseId`, `tenantKey`), made out to the person its grant names. */
    async engineToken(body: Record<string, string>): Promise<{ token: string; expiresAt: number }> {
      return (await call("POST", "/internal/engine-token", body, 5000)).data;
    },

    // ---- scheduled releases on the Rust engine (webx-control/src/release_grants.rs): nobody is signed in when one falls due, so the
    // person who schedules it vouches for it there, and it publishes as them

    /** The person behind `accessToken` vouches for `releaseId` of `tenantKey` to publish at `scheduledAt` (ISO 8601, UTC); webx-control
     * checks that they are signed in there and may publish. They are who it publishes as from now on, in place of whoever vouched before. */
    async saveReleaseGrant(tenantKey: string, releaseId: string, accessToken: string, body: { scheduledAt: string }): Promise<ReleaseGrant> {
      return (await call("PUT", `/internal/tenants/${segment(tenantKey)}/release-grants/${segment(releaseId)}`, body, 8000, { person: accessToken })).data;
    },
    /** Who a release publishes as, and when it is due; null when nobody has vouched for it (or it was withdrawn). */
    async releaseGrant(tenantKey: string, releaseId: string): Promise<ReleaseGrant | null> {
      try {
        return (await call("GET", `/internal/tenants/${segment(tenantKey)}/release-grants/${segment(releaseId)}`, undefined, 5000)).data;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    /** Takes the vouching away (the release was unscheduled, deleted or done); false when there was none. Only ever takes authority away,
     * so the broker credential is enough. */
    async removeReleaseGrant(tenantKey: string, releaseId: string): Promise<boolean> {
      try {
        await call("DELETE", `/internal/tenants/${segment(tenantKey)}/release-grants/${segment(releaseId)}`, undefined, 5000);
        return true;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return false;
        throw e;
      }
    },
    /** A workspace's own engine credential (C4 step 10, webx-control/src/credentials.rs): its service account's name and secret, or
     * null when webx-control keeps none for it (the shared account then serves: the rollback). */
    async engineCredential(tenantKey: string, kind: "strapi" | "wordpress" | "rust"): Promise<{ principal: string; secret: string } | null> {
      try {
        const { data } = await call("GET", `/internal/engines/${segment(tenantKey)}/credential/${segment(kind)}`, undefined, 5000);
        return typeof data?.principal === "string" && typeof data?.secret === "string" ? { principal: data.principal, secret: data.secret } : null;
      } catch (e) {
        if (e instanceof BrokerError && e.status === 404) return null;
        throw e;
      }
    },
    /** The person's own second factor (step 4's /api/auth/mfa), with their own access token rather than the broker credential. */
    async mfa(accessToken: string, what: "status" | "start" | "confirm" | "disable", body?: { code?: string }): Promise<any> {
      return (await call(what === "status" ? "GET" : "POST", `/api/auth/mfa/${what}`, what === "status" ? undefined : body ?? {}, 8000, { as: accessToken })).data;
    },
  };
}

export type Broker = ReturnType<typeof createBroker>;
