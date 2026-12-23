// Where the credentials for calls to a content engine come from (docs/c4-identity-plan.md, step 5). The engine adapters,
// the AI routes, the /api/strapi proxy and the app layout ask here instead of reading the session cookie (only
// lib/strapi.ts's own helpers still read it directly), so a way in can be added in this file without changing the
// places that call an engine.
//
// The legacy way in is the engine's own token the person signed in with (the session cookie: a Strapi admin token, or the
// WordPress Basic string), or the credential governance put in place with withServiceToken (the scheduler's, for
// bookkeeping and for background jobs); inside a background job the call also names the job's owner. The control-plane
// session (C4 step 6) is the other: a call carries the workspace's service credential and a short-lived signed acting
// token; it goes in engineAuth() below, beside the legacy one. Whatever it looks like, a credential put in place with
// withServiceToken keeps winning over the person's own session.
import "server-only";
import { actingSession, serviceTokenOverride, sessionToken } from "./strapi";
import { asCmsError, controlSession, hasControlCookie, identity, type ControlSession } from "./identity";
import { CmsError } from "./cms/types";
import { schedulerStrapiToken, schedulerWpToken } from "./serviceCredentials";
import { rustChecksActing, wordpressChecksActing } from "./controlEngines";
import { workspaceCredential } from "./workspaceCredentials";
import { legacySignInOff } from "./legacySignIn";

/** The engines these credentials are for. */
export type EngineKind = "strapi" | "wordpress" | "rust";

/** Who an engine call is made for, when its credential is not that person's own: a background job's call (the scheduler's
 * credential, acting as the job's owner) and a call made for a person signed in through webx-control (C4 step 6). Not to be
 * confused with lib/strapi.ts's actingSession(), which governance reads as "inside a background job" (it switches on limits
 * meant only for jobs): a person's own calls carry an EngineActing too, but must never set that. */
export type EngineActing = {
  email: string;
  tenantKey: string;
  /** Set when the call is made by a background job. */
  jobId?: string;
  /** webx-control's signed 60-second token for this person or job (C4 step 8), when it gave one: what Strapi believes. */
  token?: string;
};

/** What a call to an engine authenticates with. */
export type EngineAuth = {
  /** Strapi: an admin bearer token. WordPress: the Basic-auth string, base64 of `user:application-password`. */
  credential: string;
  acting?: EngineActing;
};

/** The credential for engine calls made here, or null when there is none (the caller then refuses as unauthenticated).
 * `engine` is the engine the call goes to (Strapi unless said).
 *
 * C4 step 6: for a person signed in through webx-control, Studio holds no engine credential of theirs. Their calls carry the
 * scheduler's service credential and name them as the one acting, as a background job's do: Strapi believes that only from
 * the scheduler account, and only for a person on the workspace's roster with an active account of their own
 * (strapi-cms/src/index.ts, actingIdentity), then scopes and polices the call as that person. WordPress does the same from
 * C4 step 9, on webx-control's signed token alone (wordpress/mu-plugins/webx-identity.php). A session that may only set up a
 * second factor gets no credential. */
export async function engineAuth(engine: EngineKind = "strapi"): Promise<EngineAuth | null> {
  // a credential put in place with withServiceToken (bookkeeping, the release scheduler, a background job) keeps winning
  if (serviceTokenOverride()) return legacyEngineAuth();
  const cs = await controlSession();
  if (cs) return controlEngineAuth(cs, engine);
  // a webx-control cookie whose session is not good is never an engine session (fail closed)
  if (await hasControlCookie()) return null;
  // C4 step 11: a leftover engine session cookie reaches no engine once the engines' own sign-in is retired
  if (legacySignInOff()) return null;
  return legacyEngineAuth();
}

/** The credential for a session made by webx-control that the caller has already resolved: the scheduler's, naming the person and
 * the session's workspace. None for a session that may only set up a second factor.
 *
 * WordPress (C4 step 9) only where the operator says it checks webx-control's token (WEBX_WORDPRESS_CHECKS_ACTING), and only with
 * a token: WordPress knows who is acting from nothing else, so a call without one would be the scheduler's own, for every
 * workspace. Strapi refuses a missing token itself, in a workspace that signs in through webx-control (step 8). */
export async function controlEngineAuth(cs: ControlSession, engine: EngineKind = "strapi"): Promise<EngineAuth | null> {
  if (cs.scope !== "full") return null;
  if (engine === "wordpress" && !wordpressChecksActing()) return null;
  // R3: the Rust engine, on the workspace's own write token and the acting token, both required (it has no shared account)
  if (engine === "rust") {
    if (!rustChecksActing()) return null;
    const rustToken = await actingToken(`s:${cs.sid}:${cs.tenantKey}`, { sessionId: cs.sid, tenantKey: cs.tenantKey });
    let write: string | null;
    try { write = await workspaceCredential(cs.tenantKey, "rust"); } catch { return null; }
    if (!write || !rustToken) return null;
    return { credential: write, acting: { email: cs.email, tenantKey: cs.tenantKey, token: rustToken } };
  }
  const token = await actingToken(`s:${cs.sid}:${cs.tenantKey}`, { sessionId: cs.sid, tenantKey: cs.tenantKey });
  // C4 step 10: the workspace's own service account where it has one (lib/workspaceCredentials.ts), which the engines believe for
  // that workspace only and refuse without a token; one that cannot be used refuses the call rather than falling back to the shared
  // account. A workspace with none keeps the shared account
  let own: string | null;
  try {
    own = await workspaceCredential(cs.tenantKey, engine);
  } catch {
    return null;
  }
  if (own && !token) return null;
  const credential = own ?? (engine === "wordpress" ? await schedulerWpToken() : await schedulerStrapiToken());
  if (!credential) return null;
  if (engine === "wordpress" && !token) return null;
  return { credential, acting: { email: cs.email, tenantKey: cs.tenantKey, ...(token ? { token } : {}) } };
}

/** The session cookie's token, or a withServiceToken credential; inside a background job, plus the job's owner (and, C4 step 8,
 * webx-control's token for the job, where it holds the job and the workspace signs in through it). A scheduled release that has
 * fallen due is acted for the same way, with a token webx-control makes out to the person who scheduled it, from the grant they left
 * there (webx-control/src/release_grants.rs): the request names the release and the workspace, never the person. */
async function legacyEngineAuth(): Promise<EngineAuth | null> {
  const credential = await sessionToken();
  if (!credential) return null;
  const job = actingSession();
  if (!job) return { credential };
  let token: string | undefined;
  if (job.releaseId) {
    token = await actingToken(releaseTokenKey(job.tenantKey, job.releaseId, job.email), { purpose: "release", releaseId: job.releaseId, tenantKey: job.tenantKey });
  } else if (job.jobId) {
    token = await actingToken(`j:${job.jobId}`, { purpose: "job", jobId: job.jobId, ownerEmail: job.email, tenantKey: job.tenantKey });
  }
  return { credential, acting: { email: job.email, tenantKey: job.tenantKey, jobId: job.jobId, ...(token ? { token } : {}) } };
}

/** webx-control's acting tokens, one per session or job, kept until 15 seconds before they end (they last 60): one per process, as
 * the identity wiring is (Next bundles modules apart). */
const tokenHolder = globalThis as typeof globalThis & { __webxActingTokens?: Map<string, { token: string; until: number }> };

/** webx-control's signed token for an engine call (C4 step 8), or undefined when it has none to give: the switch is off here, the
 * workspace signs in through the engine's own sign-in (control acts for nobody there), or the job is not one it holds. The call
 * then names the person in the acting headers only, which Strapi believes for a workspace that does not sign in through
 * webx-control and refuses for one that does. Never thrown: Strapi is where a missing token is refused. With `strict`, a refusal
 * is thrown instead, for the one caller that must say why (releaseToken). */
async function actingToken(key: string, body: Record<string, string>, strict = false): Promise<string | undefined> {
  const w = identity();
  if (!w) {
    if (strict) throw new CmsError("Signing in through webx-control is switched off here.", 409);
    return undefined;
  }
  const tokens = (tokenHolder.__webxActingTokens ??= new Map());
  const now = Math.floor(Date.now() / 1000);
  const hit = tokens.get(key);
  if (hit && hit.until > now) return hit.token;
  try {
    const t = await w.broker.engineToken(body);
    if (typeof t?.token !== "string" || typeof t.expiresAt !== "number") {
      if (strict) throw new CmsError("webx-control gave no token for this release.", 502);
      return undefined;
    }
    if (tokens.size > 5000) tokens.clear();
    tokens.set(key, { token: t.token, until: t.expiresAt - 15 });
    return t.token;
  } catch (e) {
    if (strict) throw asCmsError(e);
    return undefined;
  }
}

/** The key a due release's token is kept under: the person is in it, so a release scheduled again by someone else within the token's
 * life is not served the first person's. */
function releaseTokenKey(tenantKey: string, releaseId: string, email: string): string {
  return `r:${tenantKey}:${releaseId}:${email}`;
}

/** Asks webx-control for the token of a scheduled release that has fallen due (made out to the person its grant names, as they stand
 * now), and throws its reason when it will not give one: the person left, lost the right to publish, the release is not due, its grant
 * ran out. The calls the release then makes find the token kept, as `legacyEngineAuth` looks for it. */
export async function releaseToken(tenantKey: string, releaseId: string, email: string): Promise<void> {
  await actingToken(releaseTokenKey(tenantKey, releaseId, email), { purpose: "release", releaseId, tenantKey }, true);
}

/** The request headers that carry `auth` on a call to `engine`: the credential in that engine's scheme and who the call is made
 * for. Strapi believes the acting headers only from a service account (strapi-cms/src/index.ts); WordPress believes only
 * webx-control's signed token, and only from a service account (C4 step 9, wordpress/mu-plugins/webx-identity.php), so it gets
 * that alone. */
export function engineAuthHeaders(engine: EngineKind, auth: EngineAuth): Record<string, string> {
  if (engine === "wordpress") {
    return { Authorization: "Basic " + auth.credential, ...(auth.acting?.token ? { "X-WebX-Acting": auth.acting.token } : {}) };
  }
  // the Rust engine believes the signed token alone, as WordPress does (rust-engine/src/acting.rs)
  if (engine === "rust") return { Authorization: "Bearer " + auth.credential, ...(auth.acting?.token ? { "X-WebX-Acting": auth.acting.token } : {}) };
  // the signed token where there is one (C4 step 8), and the acting headers beside it, for a Strapi that does not check the token
  // (which knows only them) and for a workspace on the engine's own sign-in (where Strapi believes them)
  const acting: Record<string, string> = auth.acting
    ? { "X-WebX-Acting-Email": auth.acting.email, "X-WebX-Acting-Tenant": auth.acting.tenantKey, ...(auth.acting.token ? { "X-WebX-Acting": auth.acting.token } : {}) }
    : {};
  return { Authorization: "Bearer " + auth.credential, ...acting };
}
