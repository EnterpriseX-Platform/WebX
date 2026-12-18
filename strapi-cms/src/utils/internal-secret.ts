import { sameSecret } from './governed-audit';

/**
 * Whether this request carries the shared secret Studio and the engine's own jobs call the internal routes with (`X-Internal-Secret`, the
 * same value as WEBX_INTERNAL_SECRET). Compared in a time that does not show how much of a guess was right (sameSecret hashes both sides
 * first, so the length does not show either), where a plain `!==` stops at the first byte that differs. Without WEBX_INTERNAL_SECRET set
 * nobody has it, and a header that is not a single string (a repeated one) is not it.
 */
export function hasInternalSecret(ctx: any): boolean {
  const secret = process.env.WEBX_INTERNAL_SECRET;
  const given = ctx?.request?.header?.['x-internal-secret'];
  return Boolean(secret) && typeof given === 'string' && sameSecret(given, secret as string);
}
