/* TOTP (RFC 6238) — ใช้กับ MFA หลังบ้าน เข้ากันได้กับ Google Authenticator/Authy */
import crypto from 'crypto';

function base32Decode(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(s).toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
  let bits = '';
  for (const c of clean) {
    const v = alphabet.indexOf(c);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

export function totp(secret: string, t = Date.now(), step = 30, digits = 6): string {
  const key = base32Decode(secret);
  let counter = Math.floor(t / 1000 / step);
  const buf = Buffer.alloc(8);
  for (let i = 7; i >= 0; i--) { buf[i] = counter & 0xff; counter = Math.floor(counter / 256); }
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return (code % Math.pow(10, digits)).toString().padStart(digits, '0');
}

/** The sample key that TOTP documentation and libraries publish. Anyone can make its codes, so a deployment that is set to it has no key of its own. */
const PUBLISHED_SAMPLE_KEY = 'JBSWY3DPEHPK3PXP';

/** The fewest bytes a key may have: 16, that is 128 bits, what RFC 4226 (section 4, R6) requires of the key of an HOTP code, which TOTP
 * (RFC 6238) is. 26 base32 characters hold them only when the last byte is not zero (see keyBytes); a key of 32 characters, made from 20
 * random bytes, is the one to set. */
export const MIN_KEY_BYTES = 16;

/** A secret's bytes as they count for its codes. HMAC-SHA1 pads a key shorter than its block (64 bytes) with zero bytes, so a key and the same
 * key followed by zero bytes make the same codes, and a key of zero bytes only makes the codes of a key of none. So a key is judged by its
 * bytes without the zero bytes at its end. (A key longer than the block is hashed first, and there the zero bytes do change the codes; it is
 * judged the same way, so that a short key padded out with zero bytes past the block counts as the short key it is.) */
function keyBytes(secret: string): Buffer {
  const b = base32Decode(secret);
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end);
}

/** The bytes a secret spells in base32, whatever its letter case, spaces and padding: all of them, zero bytes at the end too, so that any
 * other key has other bytes. What a pass of the gate is bound to (utils/mfa.ts). */
export function secretBytes(secret: string): Buffer {
  return base32Decode(secret);
}

/** Whether the secret is the published sample key, however it is written: base32 reads upper and lower case alike, and skips spaces, padding
 * and every character that is not in its alphabet; and zero bytes after it (`A`s, in base32) make the same codes. */
export function isSampleKey(secret: string): boolean {
  return keyBytes(secret).equals(base32Decode(PUBLISHED_SAMPLE_KEY));
}

/** Keys that the documents of TOTP print, which anyone can write, as bytes: the ASCII digits 1234567890 (the key RFC 4226 and RFC 6238 test
 * with is these over and over: 20, 32 and 64 bytes of them) and the sample key. */
const PRINTED_KEYS = [Buffer.from('1234567890'), base32Decode(PUBLISHED_SAMPLE_KEY)];
/** The same two keys as a person copies them, in base32 characters: the sample key, and the RFC key's first sixteen characters. */
const PRINTED_TEXT = [PUBLISHED_SAMPLE_KEY, 'GEZDGNBVGY3TQOJQ'];
/** Characters in an order a person types them in: the base32 alphabet, and a keyboard's rows of letters one after another. */
const TYPED_ORDERS = ['ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 'QWERTYUIOPASDFGHJKLZXCVBNM'];
/** How long a run is before it counts: nine characters (45 bits), six bytes (48 bits) that come twice, eight bytes in steps. */
const RUN_CHARACTERS = 9;
const REPEATED_BYTES = 6;
const STEPPED_BYTES = 8;
/** Every run of RUN_CHARACTERS characters in a typed order, forwards and backwards. */
const TYPED_RUNS = new Set<string>();
for (const order of TYPED_ORDERS) {
  for (const line of [order, [...order].reverse().join('')]) {
    for (let i = 0; i + RUN_CHARACTERS <= line.length; i++) TYPED_RUNS.add(line.slice(i, i + RUN_CHARACTERS));
  }
}

/** A secret's characters as base32 reads them: in upper case, without what it skips (spaces, padding, characters not in its alphabet), and
 * without the `A`s at its end, the zero bits that keyBytes leaves out. */
function keyText(secret: string): string {
  return String(secret).toUpperCase().replace(/[^A-Z2-7]/g, '').replace(/A+$/, '');
}

/** Whether a key is a pattern that a person can write, read by its bytes (without the zero bytes at its end) and by its characters, so that
 * a part that starts inside a byte is seen too. It is one when it
 * - holds a printed key anywhere, as bytes or as characters (the digits 1234567890, the sample key);
 * - holds six bytes, or nine characters, twice (a key written twice, or followed by a part of itself);
 * - holds eight bytes that step up or down by one amount (0x00 0x01 0x02 …, the ASCII digits or letters in order, one byte eight times);
 * - holds nine characters in the order of the base32 alphabet or of a keyboard's rows, forwards or backwards;
 * - has fewer than eight different bytes.
 * Nothing here tells words from random characters, so a key is made by a generator and never typed. A key of 16 or of 20 random bytes is
 * one of these patterns less than once in 10^10 draws. */
function isPattern(b: Buffer, text: string): boolean {
  if (PRINTED_KEYS.some((p) => b.includes(p)) || PRINTED_TEXT.some((p) => text.includes(p))) return true;
  const sixes = new Set<number>();
  for (let i = 0; i + REPEATED_BYTES <= b.length; i++) {
    const six = b.readUIntBE(i, REPEATED_BYTES);
    if (sixes.has(six)) return true;
    sixes.add(six);
  }
  let stepped = Math.min(b.length, 2);
  for (let i = 2; i < b.length; i++) {
    stepped = ((b[i] - b[i - 1]) & 255) === ((b[i - 1] - b[i - 2]) & 255) ? stepped + 1 : 2;
    if (stepped >= STEPPED_BYTES) return true;
  }
  const runs = new Set<string>();
  for (let i = 0; i + RUN_CHARACTERS <= text.length; i++) {
    const run = text.slice(i, i + RUN_CHARACTERS);
    if (runs.has(run) || TYPED_RUNS.has(run)) return true;
    runs.add(run);
  }
  return new Set(b).size < 8;
}

/** Whether the secret makes a key to check a code against: one of at least 128 bits (MIN_KEY_BYTES) without the zero bytes at its end, and
 * no pattern that a person can write (isPattern). A key of no bytes still makes codes (HMAC takes it), and anyone can make the same ones; so
 * can anyone make a printed key's, and guess a pattern's; and a key shorter than 128 bits is shorter than RFC 4226 allows. A secret that is
 * empty, has no base32 character, is made of zero bytes only, is too short or is such a pattern is never one to check a code against. */
export function hasKey(secret: string): boolean {
  const b = keyBytes(secret);
  return b.length >= MIN_KEY_BYTES && !isPattern(b, keyText(secret));
}

/** The time step (of thirty seconds, counted from 1970) whose code `token` is, among the `window` steps either side of now (±1, for
 * clocks that drift), or null when it is the code of none of them or the secret is no key: what verifyTOTP checks, with the step it found.
 * The gate gives a new pass once for each step (utils/mfa.ts, newPassFor). */
export function matchTOTP(secret: string, token: string, window = 1): number | null {
  const tok = String(token || '').trim();
  if (!/^\d{6}$/.test(tok)) return null;
  if (!hasKey(secret)) return null;
  const now = Date.now();
  for (let w = -window; w <= window; w++) {
    if (totp(secret, now + w * 30000) === tok) return Math.floor((now + w * 30000) / 30000);
  }
  return null;
}

/** ยอมรับ ±1 หน้าต่างเวลา (กันนาฬิกาเหลื่อม) */
export function verifyTOTP(secret: string, token: string, window = 1): boolean {
  return matchTOTP(secret, token, window) !== null;
}

export function otpauthUri(secret: string, label = 'admin', issuer = 'WebX-CMS'): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&period=30&digits=6`;
}
