/* การตั้งค่า MFA หลังบ้าน + cookie ของ gate (ลงนามด้วย HMAC) */
import crypto from 'crypto';
import { sameSecret } from './governed-audit';
import { hasInternalSecret } from './internal-secret';
import { hasKey, secretBytes } from './totp';

export const MFA_ENABLED = process.env.MFA_ENABLED !== 'false';          // ค่าเริ่มต้น: เปิด
/** The key the gate's codes are made from (base32): the deployment's own, set in .env. With none set, the gate takes no code at all: there is
 * no key that installations share, since a code made from a key that is public would open the panel to anyone; the sample key that TOTP
 * documentation publishes counts as none, and so do the key the TOTP standards test with, another key anyone can write and a key shorter
 * than 128 bits (utils/totp.ts, hasKey). The panel is then entered through Studio's server (the internal secret) only, until the deployment
 * sets a key, or switches the gate off (MFA_ENABLED=false). */
export const MFA_SECRET = process.env.MFA_SECRET || '';
/** Whether the gate has a key to check a code against: one that is set, is base32, has at least 128 bits without the zero bytes at its end,
 * and is no key anyone can write (utils/totp.ts, hasKey). */
export const MFA_SECRET_SET = hasKey(MFA_SECRET);
/** What the engine's log says while the gate is on and holds no key, at every start and, at most once a minute, at a code it refuses: why no
 * code is taken, and what to set. It names no code. */
export const NO_KEY_NOTICE = "MFA_SECRET is not set, holds no base32 key, is shorter than 128 bits not counting the zero bytes at its end (which make the same codes), or is a key anyone can write (one that holds the sample key that TOTP documentation publishes or the key RFC 4226 and RFC 6238 test with, holds a part of itself twice, runs in the order of the alphabet or of a keyboard's rows, steps up or down in its bytes, or has fewer than eight different bytes): the admin gate needs a key of the deployment's own and takes no code without one, so the panel is entered through Studio's server only. Set MFA_SECRET to a random key of your own: 32 base32 characters made from 20 random bytes, as the line in .env.production.example makes one; or switch the gate off with MFA_ENABLED=false.";
/** Wrong codes the code page takes from all clients together in ten minutes. Each client has ten tries in ten minutes of its own
 * (middlewares/rate-limit.ts), and a caller with many addresses has as many clients' worth; this is what holds the guessing of the one key to
 * a rate. Past it the page takes no code, right or wrong, until the oldest of those wrong codes is ten minutes old. Studio's server never uses
 * the page (it brings the internal secret), so only browsers wait, and of them none that brings a good pass of the gate (below): its codes
 * are counted by its pass, and stay out of these. */
export const MAX_WRONG_CODES = 30;
const WRONG_CODES_WINDOW = 10 * 60 * 1000;
const wrongCodes: number[] = []; // when each wrong code of the window came, oldest first; never more than MAX_WRONG_CODES
let closingLogged = false;
function dropOldWrongCodes(now: number): void {
  while (wrongCodes.length && now - wrongCodes[0] >= WRONG_CODES_WINDOW) wrongCodes.shift();
}
/** Whether the code page takes a code now. */
export function codePageOpen(now = Date.now()): boolean {
  dropOldWrongCodes(now);
  if (wrongCodes.length < MAX_WRONG_CODES) { closingLogged = false; return true; }
  return false;
}
/** When the code page takes a code again: when the oldest wrong code of the window is ten minutes old. */
export function codePageOpensAt(now = Date.now()): number {
  dropOldWrongCodes(now);
  return wrongCodes.length < MAX_WRONG_CODES ? now : wrongCodes[0] + WRONG_CODES_WINDOW;
}
/** Counts a wrong code, and says how many the window holds with it. */
export function countWrongCode(now = Date.now()): number {
  dropOldWrongCodes(now);
  wrongCodes.push(now);
  return wrongCodes.length;
}
/** True once for each time the page closes, so that the log says so once. */
export function firstWordOfClosing(): boolean {
  if (closingLogged) return false;
  closingLogged = true;
  return true;
}

let noKeySaid = -Infinity;
/** Whether to say again, at a code refused for want of a key, why it was refused: at most once a minute, however many codes come, so that
 * posts to the page cannot fill the log. */
export function sayNoKeyAgain(now = Date.now()): boolean {
  if (now - noKeySaid < 60 * 1000) return false;
  noKeySaid = now;
  return true;
}

/** At every start: one line in the log while the gate is on and has no key to check a code against. */
export function noteMissingKey(log: { warn: (message: string) => unknown }): void {
  if (MFA_ENABLED && !MFA_SECRET_SET) log.warn('[mfa] ' + NO_KEY_NOTICE);
}
const COOKIE_SECRET = process.env.MFA_COOKIE_SECRET || process.env.ADMIN_JWT_SECRET || 'webx-mfa-cookie-secret';
export const COOKIE_NAME = 'webx_mfa';

export function signCookie(exp: number): string {
  const sig = crypto.createHmac('sha256', COOKIE_SECRET).update(String(exp)).digest('hex').slice(0, 32);
  return exp + '.' + sig;
}
/** Whether a cookie is one the gate wrote and has not run out: its time and its signature, as signCookie writes them, and nothing more. The
 * signature is compared by sameSecret, which hashes both sides, so the time an answer takes says nothing of how much of a made-up one was
 * right, or of its length. */
export function verifyCookie(v?: string): boolean {
  if (!v) return false;
  const parts = String(v).split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || exp < Date.now()) return false;
  const good = crypto.createHmac('sha256', COOKIE_SECRET).update(parts[0]).digest('hex').slice(0, 32);
  return sameSecret(parts[1], good);
}

/** A browser that passed the gate keeps a pass for ninety days: a cookie of its own, sent only to the code page (path /api/mfa), that holds
 * when it runs out and an id of its own, signed under a label of its own, so that neither cookie is ever taken for the other. With a good
 * pass the code page takes the browser's codes whatever other clients sent: its wrong codes count toward neither the ceiling of all clients
 * (MAX_WRONG_CODES) nor the ten tries of its address (middlewares/rate-limit.ts), and each pass has a count of its own,
 * MAX_PASS_WRONG_CODES wrong codes in ten minutes, so a pass that someone else holds guesses no faster than that. A pass is written only
 * at a right code, and a new one only at the first right code of a time step to come in (newPassFor), so that one code, seen or sent
 * again, makes no more than one pass. A pass is signed with a key made from the gate cookie's secret and the gate's key, so that changing either (MFA_SECRET,
 * or MFA_COOKIE_SECRET, or ADMIN_JWT_SECRET while MFA_COOKIE_SECRET is unset) voids every pass; changing the cookie secret also voids
 * every gate cookie. */
export const PASS_COOKIE_NAME = 'webx_mfa_pass';
export const PASS_PATH = '/api/mfa';
export const PASS_DAYS = 90;
export const MAX_PASS_WRONG_CODES = 5;
const PASS_WINDOW = 10 * 60 * 1000;

// the key a pass is signed with: made from the gate cookie's secret and every byte of the gate's key, under a label of its own
const PASS_KEY = crypto.createHmac('sha256', COOKIE_SECRET).update('webx-mfa-pass.').update(secretBytes(MFA_SECRET)).digest();
function passSignature(exp: string, id: string): string {
  return crypto.createHmac('sha256', PASS_KEY).update(exp + '.' + id).digest('hex').slice(0, 32);
}
/** A pass that runs out at `exp`: the pass `id` again, or a new one when none is given. */
export function signPass(exp: number, id: string = crypto.randomBytes(16).toString('hex')): string {
  return exp + '.' + id + '.' + passSignature(String(exp), id);
}
/** The id of a pass the gate wrote and that has not run out, or null: its time, its id and its signature as signPass writes them, and
 * nothing more. The signature is compared by sameSecret, as the gate cookie's is. */
export function verifyPass(v?: string): string | null {
  if (!v) return null;
  const parts = String(v).split('.');
  if (parts.length !== 3) return null;
  const [exp, id, sig] = parts;
  if (!/^\d{1,15}$/.test(exp) || !/^[0-9a-f]{32}$/.test(id)) return null;
  if (Number(exp) < Date.now()) return null;
  return sameSecret(sig, passSignature(exp, id)) ? id : null;
}
/** The id of the good pass a request brought, or null. */
export function passOf(ctx: any): string | null {
  return verifyPass(cookieOf(ctx, PASS_COOKIE_NAME));
}

// each pass's wrong codes of the last ten minutes, oldest first, never more than MAX_PASS_WRONG_CODES: a new pass is written only at the
// first right code of a time step (newPassFor, below), so the map holds no more passes than steps whose code was taken, and it drops a
// pass, at most once a minute, once it has had no wrong code for ten minutes
const passWrongCodes = new Map<string, number[]>();
let passesSwept = Date.now();
function passTimes(id: string, now: number): number[] {
  if (now - passesSwept >= 60 * 1000) {
    passesSwept = now;
    for (const [k, times] of passWrongCodes) if (!times.length || now - times[times.length - 1] >= PASS_WINDOW) passWrongCodes.delete(k);
  }
  const times = passWrongCodes.get(id) ?? [];
  while (times.length && now - times[0] >= PASS_WINDOW) times.shift();
  return times;
}
/** How long until a pass may send a code again: 0 while it has had fewer than MAX_PASS_WRONG_CODES wrong codes in ten minutes, and
 * otherwise until the oldest of them is ten minutes old. */
export function passWait(id: string, now = Date.now()): number {
  const times = passTimes(id, now);
  return times.length < MAX_PASS_WRONG_CODES ? 0 : times[0] + PASS_WINDOW - now;
}
/** Counts a wrong code of a pass, and says how many its window holds with it. */
export function countPassWrongCode(id: string, now = Date.now()): number {
  const times = passTimes(id, now);
  times.push(now);
  passWrongCodes.set(id, times);
  return times.length;
}
/** How many passes the count holds (for the tests). */
export function passesCounted(): number {
  return passWrongCodes.size;
}

// the time steps whose code has come in, each with the time from which no code of it is taken: a code gives a new pass only to the first
// browser that brings it, and none when that browser brings a good pass (it is given the same pass again, whatever the step), so that one
// code, seen or sent again while it is taken (about ninety seconds, utils/totp.ts), makes no more than one pass
const stepsUsed = new Map<number, number>();
/** Whether a right code of the time step `step` (utils/totp.ts, matchTOTP) is the first of its step to come in, which may give a new pass.
 * It records the step either way. */
export function newPassFor(step: number, now = Date.now()): boolean {
  for (const [s, until] of stepsUsed) if (until <= now) stepsUsed.delete(s);
  if (stepsUsed.has(step)) return false;
  stepsUsed.set(step, (step + 2) * 30 * 1000); // a code of the step is taken until the step after it ends
  return true;
}
/** How many time steps the record holds (for the tests). */
export function stepsRemembered(): number {
  return stepsUsed.size;
}

/** The value of the cookie `name` as the request's Cookie header gives it: the first of that name, without its quotes, which is how Koa's
 * own cookie reader reads it (the gate uses that one). It is read from the header because the context Strapi hands a policy keeps only
 * the own properties of a Koa context, and `cookies` is not one of them. */
function cookieOf(ctx: any, name: string): string | undefined {
  const header = ctx?.request?.header?.cookie;
  if (typeof header !== 'string') return undefined;
  const found = header.match(new RegExp('(?:^|;) *' + name.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '=([^;]*)'));
  if (!found) return undefined;
  return found[1][0] === '"' ? found[1].slice(1, -1) : found[1];
}

/** What a request brought that the gate (middlewares/admin-mfa.ts) lets through, and the headers that would show exactly that to another
 * request; null when it brought none. The gate leaves everything under /api/ open, so a route there that acts for an admin account asks
 * for the same evidence itself (policies/admin-only.ts): the internal secret, which only Studio's own server sends, or a good cookie of the
 * gate, or nothing where MFA is switched off. `headers` hold what the request brought and no more: the secret as it was sent, or the one
 * cookie. A secret that the engine holds is never put in them for a request that did not bring it. */
export type GateEvidence = { by: 'off' | 'secret' | 'cookie'; headers: Record<string, string> };
export function gateEvidence(ctx: any): GateEvidence | null {
  if (!MFA_ENABLED) return { by: 'off', headers: {} };
  if (hasInternalSecret(ctx)) return { by: 'secret', headers: { 'X-Internal-Secret': ctx.request.header['x-internal-secret'] } };
  const cookie = cookieOf(ctx, COOKIE_NAME);
  if (verifyCookie(cookie)) return { by: 'cookie', headers: { Cookie: COOKIE_NAME + '=' + cookie } };
  return null;
}
