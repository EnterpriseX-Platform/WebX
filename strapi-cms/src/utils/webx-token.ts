/* Who is acting, as webx-control signs it (docs/c4-identity-plan.md, C4 step 8, decision D18).
 *
 * Studio calls Strapi on a service account's credential for a person signed in through webx-control, and for a background job's
 * owner. Before step 8 it named that person in two unsigned headers (X-WebX-Acting-Email, X-WebX-Acting-Tenant), which Strapi
 * believed from the service account and checked against its own roster. Now webx-control signs a 60-second token for them
 * (aud "engine", EdDSA, the key named by `kid` in its published key set), Studio sends it in X-WebX-Acting, and Strapi takes the
 * person, their workspace, their role and their custom role from it. In a workspace that signs in through webx-control only the
 * token is believed; elsewhere the old headers keep working until every workspace has switched (WEBX_LEGACY_ACTING=1 keeps them
 * everywhere, a rollback).
 *
 * Switched on by WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN (the engines' read-only credential, for the workspace's mode); with
 * either unset nothing here is used and Strapi behaves as before step 8. */
import crypto from 'node:crypto';

export type ActingConfig = { base: string; engineToken: string };

export function actingConfig(env: Record<string, string | undefined> = process.env): ActingConfig | null {
  const base = (env.WEBX_CONTROL_URL || '').trim().replace(/\/$/, '');
  const engineToken = (env.WEBX_CONTROL_ENGINE_TOKEN || '').trim();
  return base && engineToken ? { base, engineToken } : null;
}

export const ISSUER = 'webx-control';
export const AUDIENCE = 'engine';
/** Clocks differ a little between machines; webx-control's own engine-token lifetime is 60 seconds. */
export const LEEWAY_SECS = 30;
const MAX_TOKEN_LEN = 32 * 1024;
const TENANT_KEY = /^[a-z0-9-]{2,32}$/;

/** What a verified acting token says. */
export type ActingClaims = {
  email: string;
  uid: string;
  tenantKey: string;
  /** the person's base role in that workspace (roles.rs: admin, editor, author, viewer); null for a super admin with no membership */
  role: string | null;
  customRole: string | null;
  superAdmin: boolean;
  /** the session it was made for, or null for a background job */
  sid: string | null;
  job: string | null;
  exp: number;
};

export type Verified = { ok: true; claims: ActingClaims } | { ok: false; why: string };
export type KeyLookup = (kid: string) => Promise<crypto.KeyObject | null>;

/** base64url, and only in its one canonical spelling (a signature with other unused bits must not pass: the same as webx-control's
 * verify_strict and Studio's check). */
function part(s: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b = Buffer.from(s, 'base64url');
  return b.toString('base64url') === s ? b : null;
}
function json(b: Buffer | null): any {
  if (!b) return null;
  try {
    const v = JSON.parse(b.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const textOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && v.length > 0);

/** Checks an acting token the way webx-control's own verify_token does (alg, kid, signature, iss, aud, times, the claims a verifier
 * relies on), with LEEWAY_SECS for the times. */
export async function verifyActingToken(token: unknown, keyFor: KeyLookup, nowSecs: number): Promise<Verified> {
  const no = (why: string): Verified => ({ ok: false, why });
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LEN) return no('not a token');
  const pieces = token.split('.');
  if (pieces.length !== 3) return no('not a token');
  const [h, c, s] = pieces;
  const header = json(part(h));
  if (!header || header.alg !== 'EdDSA') return no('unsupported algorithm');
  if (!text(header.kid)) return no('no key id');
  const key = await keyFor(header.kid);
  if (!key) return no('unknown signing key');
  const sig = part(s);
  if (!sig || sig.length !== 64) return no('bad signature');
  let good = false;
  try {
    good = crypto.verify(null, Buffer.from(`${h}.${c}`), key, sig);
  } catch {
    good = false;
  }
  if (!good) return no('bad signature');
  const cl = json(part(c));
  if (!cl) return no('not a token');
  if (cl.iss !== ISSUER) return no('wrong issuer');
  if (cl.aud !== AUDIENCE) return no('wrong audience');
  if (!Number.isInteger(cl.exp) || !Number.isInteger(cl.nbf)) return no('not a token');
  if (cl.exp + LEEWAY_SECS <= nowSecs) return no('expired');
  if (cl.nbf - LEEWAY_SECS > nowSecs) return no('not yet valid');
  if (!text(cl.sub) || !text(cl.uid) || !text(cl.jti)) return no('not a token');
  if (!text(cl.tid) || !TENANT_KEY.test(cl.tid)) return no('no workspace');
  if (!textOrNull(cl.role ?? null) || !textOrNull(cl.crole ?? null) || typeof cl.sa !== 'boolean') return no('not a token');
  const job = cl.purpose === 'job' ? cl.job : null;
  if (cl.purpose === 'job' ? !text(job) : !text(cl.sid)) return no('neither a session nor a job');
  return {
    ok: true,
    claims: {
      email: cl.sub.toLowerCase(), uid: cl.uid, tenantKey: cl.tid, role: cl.role ?? null, customRole: cl.crole ?? null, superAdmin: cl.sa,
      sid: cl.purpose === 'job' ? null : cl.sid, job, exp: cl.exp,
    },
  };
}

/** A published key set ({keys: [JWK]}) as public keys by kid: Ed25519 only, malformed entries skipped. */
export function parseJwks(body: unknown): Map<string, crypto.KeyObject> {
  const out = new Map<string, crypto.KeyObject>();
  const list = (body as any)?.keys;
  if (!Array.isArray(list)) return out;
  for (const k of list) {
    if (!k || k.kty !== 'OKP' || k.crv !== 'Ed25519' || !text(k.kid) || !text(k.x) || (k.alg !== undefined && k.alg !== 'EdDSA')) continue;
    const raw = part(k.x);
    if (!raw || raw.length !== 32) continue;
    try {
      out.set(k.kid, crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' }));
    } catch {
      /* skipped */
    }
  }
  return out;
}

/** webx-control's key set as Studio keeps it (D16's rules for a verifier): fetched again after 5 minutes, at once for a key id it
 * has not seen (at most once a minute), and kept up to a day while webx-control cannot be reached. */
export function createKeySet(fetchJwks: () => Promise<unknown>, clock: () => number = Date.now): KeyLookup {
  let keys = new Map<string, crypto.KeyObject>();
  let fetchedAt = -Infinity;
  let triedAt = -Infinity;
  let running: Promise<void> | null = null;
  const refresh = () => {
    if (running) return running;
    running = (async () => {
      triedAt = clock();
      try {
        const fresh = parseJwks(await fetchJwks());
        if (fresh.size) {
          keys = fresh;
          fetchedAt = clock();
        }
      } catch {
        /* kept as it was */
      } finally {
        running = null;
      }
    })();
    return running;
  };
  return async (kid) => {
    const age = clock() - fetchedAt;
    if (age > 5 * 60_000 || (!keys.has(kid) && clock() - triedAt > 60_000)) await refresh();
    if (clock() - fetchedAt > 24 * 3_600_000) return null; // nothing fresher than a day: nobody is believed
    return keys.get(kid) ?? null;
  };
}

/** How each workspace signs in, from webx-control's engine API, kept 30 seconds. Throws when it cannot be asked. */
export function createModeLookup(fetchMode: (tenantKey: string) => Promise<string>, clock: () => number = Date.now) {
  const seen = new Map<string, { at: number; mode: string }>();
  return async (tenantKey: string): Promise<string> => {
    const hit = seen.get(tenantKey);
    if (hit && clock() - hit.at < 30_000) return hit.mode;
    const mode = await fetchMode(tenantKey);
    if (seen.size > 5000) seen.clear();
    seen.set(tenantKey, { at: clock(), mode });
    return mode;
  };
}

type Wiring = { key: string; keyFor: KeyLookup; mode: (tenantKey: string) => Promise<string> };
let wiring: Wiring | null = null;

/** This process's key set and mode lookup for `cfg`, made once. */
export function acting(cfg: ActingConfig): Wiring {
  const key = cfg.base + ' ' + cfg.engineToken;
  if (wiring?.key === key) return wiring;
  const get = async (path: string, auth: boolean): Promise<any> => {
    const r = await fetch(cfg.base + path, { headers: auth ? { Authorization: 'Bearer ' + cfg.engineToken } : {}, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`webx-control's ${path} answered ${r.status}`);
    return r.json();
  };
  wiring = {
    key,
    keyFor: createKeySet(() => get('/.well-known/jwks.json', false)),
    mode: createModeLookup(async (t) => {
      const body: any = await get(`/engine/tenants/${encodeURIComponent(t)}/sign-in`, true);
      const mode = body?.data?.mode;
      if (mode !== 'legacy' && mode !== 'both' && mode !== 'control') throw new Error('no mode');
      return mode;
    }),
  };
  return wiring;
}

export const validTenantKey = (k: string) => TENANT_KEY.test(k);
