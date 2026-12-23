// State that waits in the browser between two requests and that the browser must neither read, use nor change: a value sealed with
// AES-256-GCM, under a key this server derives (HKDF-SHA256) from STRAPI_INTERNAL_SECRET, the secret every install already has (the
// compose file refuses to start without it, and it is never sent to a browser). Node's crypto only; no key of its own to set.
//
// Used for the password step of an engine sign-in whose account has a second factor (lib/mfaPending.ts), which would otherwise be
// answered with the engine's session token and refresh token in the clear, in an httpOnly cookie, to be promoted when a code came.
// httpOnly keeps a cookie from the page's scripts, not from whoever typed the password: they would read it from the response and set
// it as the session themselves, and the code would never be asked for.
//
// A sealed value is "1." + base64url(iv ‖ ciphertext ‖ tag). The ciphertext is JSON {v, id, expiresAt, data}: a random id, the moment it
// stops being good (the server's own clock, not the browser's cookie lifetime), and what the caller sealed. The purpose is a label the
// caller names ("webx-studio/mfa-pending/1"). It picks the key (HKDF info) and is authenticated with the value (GCM additional data), so a
// value sealed for one purpose does not open for another. A sealed value is no token the engine knows: it works as neither a session nor a
// refresh token.
//
// open() says "no" the same way for every reason (not sealed here, changed in any character, another purpose, another key, past its time),
// and a caller answers all of them alike. A sealed value can be used once: a caller spends its id when what it waited for has happened.
// That is kept in this process (below), so it is one use per process, not per fleet; see spend().
import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { STRAPI_INTERNAL_SECRET } from "./config";

export type SealOptions = {
  /** the moment to take as now (ms since the epoch); a test's clock. Default: Date.now() */
  now?: number;
  /** the secret to derive the key from; a test's. Default: STRAPI_INTERNAL_SECRET, else one this process makes up for itself */
  secret?: string;
};

export type Opened = { id: string; expiresAt: number; data: unknown };

const PREFIX = "1.";
const ALGO = "aes-256-gcm";
const IV_LEN = 12; // the GCM-standard 96 bits, new at random for every value
const TAG_LEN = 16;
const MAX_VALUE = 8192; // a cookie is at most about 4 KB; nothing longer is worth decoding
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SALT = Buffer.from("webx-studio sealed cookie, key derivation v1");
const AAD_PREFIX = "webx-studio sealed cookie|";

// Held once per process (on globalThis), not once per module: Next bundles route handlers apart and its dev server loads a module again
// as it compiles new routes (see lib/serviceCredentials.ts). Two copies of the key, or of the list of used ids, would be two secrets and
// two memories: a value sealed by one route could not be opened by the other.
type Held = { processSecret?: string; spent?: Map<string, number>; saidShort?: boolean };
const HELD = Symbol.for("webx.studio.sealedCookie");
const held = (): Held => ((globalThis as Record<symbol, unknown>)[HELD] ??= {}) as Held;

/** A secret shorter than this is said to be short, in production. The key is made from the secret alone, so whoever has one sealed value
 * (the password step gives one to whoever types the password) can try guesses at the secret offline: a long random secret stands against
 * that, a word does not. compose and .env.example make 24 random bytes. */
const SHORT_SECRET = 16;

/** The secret the key comes from. With none configured, this process makes one up and keeps it: never weaker in secrecy (nobody can
 * know it), only shorter-lived: a restart, or another copy of Studio behind the same address, cannot open what this one sealed, and the
 * person types the password again. */
function secretToUse(given?: string): string {
  const s = given ?? STRAPI_INTERNAL_SECRET;
  if (s) {
    if (s.length < SHORT_SECRET && process.env.NODE_ENV === "production" && !held().saidShort) {
      held().saidShort = true;
      console.warn(`[webx] STRAPI_INTERNAL_SECRET is only ${s.length} characters: a password sign-in that waits for a second factor is sealed under a key made from it, and a short secret can be guessed from one sealed value. Set a long random one (see .env.example).`);
    }
    return s;
  }
  const h = held();
  if (!h.processSecret) {
    h.processSecret = randomBytes(32).toString("base64url");
    if (process.env.NODE_ENV === "production") {
      console.warn("[webx] STRAPI_INTERNAL_SECRET is not set: a password sign-in that waits for a second factor is sealed under a key this process made up, so a restart ends it. Set the secret (see .env.example).");
    }
  }
  return h.processSecret;
}

function keyFor(purpose: string, given?: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secretToUse(given), "utf8"), SALT, Buffer.from("sealed-cookie|" + purpose, "utf8"), 32));
}

/** Whether `value` is of the form this module writes (not whether it opens: that is open()'s say). A caller that keeps a sealed value and a
 * plain one in the same cookie tells them apart by this, so that one that is sealed and does not open is never read as a plain one. */
export function isSealedValue(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Seal `data` (anything JSON holds) for `purpose`, to be good for `ttlSeconds` from now. `id` is what spend() takes. */
export function seal(purpose: string, data: unknown, ttlSeconds: number, o: SealOptions = {}): { value: string; id: string; expiresAt: number } {
  if (!purpose) throw new Error("a sealed value needs a purpose");
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new Error("a sealed value needs a lifetime");
  const id = randomBytes(16).toString("base64url");
  const expiresAt = (o.now ?? Date.now()) + Math.ceil(ttlSeconds * 1000);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, keyFor(purpose, o.secret), iv, { authTagLength: TAG_LEN });
  cipher.setAAD(Buffer.from(AAD_PREFIX + purpose, "utf8"));
  const ct = Buffer.concat([cipher.update(JSON.stringify({ v: 1, id, expiresAt, data }), "utf8"), cipher.final()]);
  return { value: PREFIX + Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64url"), id, expiresAt };
}

/** What `value` holds, or null: not made by this server for this purpose, changed (in any character), made under another secret, or
 * past its time. Which of them it was is not said. It does not look at whether the value was used (isSpent). */
export function open(purpose: string, value: unknown, o: SealOptions = {}): Opened | null {
  if (typeof value !== "string" || value.length > MAX_VALUE || !value.startsWith(PREFIX)) return null;
  const body = value.slice(PREFIX.length);
  if (!BASE64URL.test(body)) return null;
  const raw = Buffer.from(body, "base64url");
  // another spelling of the same bytes (an unused trailing bit, padding) is not a value this server wrote
  if (raw.toString("base64url") !== body) return null;
  if (raw.length < IV_LEN + TAG_LEN + 1) return null;
  let env: any;
  try {
    const decipher = createDecipheriv(ALGO, keyFor(purpose, o.secret), raw.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
    decipher.setAAD(Buffer.from(AAD_PREFIX + purpose, "utf8"));
    decipher.setAuthTag(raw.subarray(raw.length - TAG_LEN));
    env = JSON.parse(Buffer.concat([decipher.update(raw.subarray(IV_LEN, raw.length - TAG_LEN)), decipher.final()]).toString("utf8"));
  } catch {
    return null;
  }
  if (!env || typeof env !== "object" || env.v !== 1 || typeof env.id !== "string" || !env.id || !Number.isFinite(env.expiresAt) || !("data" in env)) return null;
  if ((o.now ?? Date.now()) >= env.expiresAt) return null;
  return { id: env.id, expiresAt: env.expiresAt, data: env.data };
}

// ---- used once ---------------------------------------------------------------------------------------------------------------------------
// The ids spent so far and when each stops mattering (the value is past its time then, and open() says no on its own). In this process's
// memory: a restart, or a second copy of Studio, starts empty. What that leaves: a value taken from a browser can finish its sign-in a
// second time, in the minutes it is good for, in a process that did not see it spent, and only with a code that is still good, which
// takes the person's authenticator: whoever has both is that person.
const MAX_SPENT = 10_000; // far more sign-ins than five minutes hold; the oldest goes first if ever it is reached

/** Has this id been spent? */
export function isSpent(purpose: string, id: string): boolean {
  return held().spent?.has(purpose + "\u0000" + id) ?? false;
}

/** Spend an id: true for the one call that does it, false for every call after. Nothing is awaited between the check and the mark, so of
 * two requests that carry one value at once, one is let through. */
export function spend(purpose: string, id: string, expiresAt: number, o: Pick<SealOptions, "now"> = {}): boolean {
  const h = held();
  const used = (h.spent ??= new Map<string, number>());
  const key = purpose + "\u0000" + id;
  if (used.has(key)) return false;
  const now = o.now ?? Date.now();
  for (const [k, until] of used) if (until <= now) used.delete(k);
  while (used.size >= MAX_SPENT) used.delete(used.keys().next().value as string);
  used.set(key, expiresAt);
  return true;
}
