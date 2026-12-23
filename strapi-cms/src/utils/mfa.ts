/* การตั้งค่า MFA หลังบ้าน + cookie ของ gate (ลงนามด้วย HMAC) */
import crypto from 'crypto';
import { hasInternalSecret } from './internal-secret';
import { hasKey } from './totp';

export const MFA_ENABLED = process.env.MFA_ENABLED !== 'false';          // ค่าเริ่มต้น: เปิด
/** The key the gate's codes are made from (base32): the deployment's own, set in .env. With none set, the gate takes no code at all: there is
 * no key that installations share, since a code made from a key that is public would open the panel to anyone; the sample key that TOTP
 * documentation publishes counts as none. The panel is then entered through Studio's server (the internal secret) only, until the deployment
 * sets a key, or switches the gate off (MFA_ENABLED=false). */
export const MFA_SECRET = process.env.MFA_SECRET || '';
/** Whether the gate has a key to check a code against: one that is set, is base32 and is not the published sample key. */
export const MFA_SECRET_SET = hasKey(MFA_SECRET);
/** What the engine's log says, at every start and at each code it refuses, while the gate is on and holds no key: why no code is taken, and
 * what to set. It names no code. */
export const NO_KEY_NOTICE = "MFA_SECRET is not set, holds no base32 key, or is the sample key that TOTP documentation publishes (anyone can make its codes): the admin gate needs a key of the deployment's own and takes no code without one, so the panel is entered through Studio's server only. Set MFA_SECRET to a key of your own, or switch the gate off with MFA_ENABLED=false.";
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
export function verifyCookie(v?: string): boolean {
  if (!v) return false;
  const parts = String(v).split('.');
  const exp = Number(parts[0]);
  if (!exp || exp < Date.now()) return false;
  const good = crypto.createHmac('sha256', COOKIE_SECRET).update(parts[0]).digest('hex').slice(0, 32);
  return parts[1] === good;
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
