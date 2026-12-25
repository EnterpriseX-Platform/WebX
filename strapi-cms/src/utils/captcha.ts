/* CAPTCHA แบบเลขคณิตง่าย ๆ (ออกโจทย์ฝั่งเซิร์ฟเวอร์ ตรวจคำตอบด้วยลายเซ็น HMAC ของโจทย์เอง ไม่เก็บโจทย์ไว้ในหน่วยความจำ) */
import crypto from 'crypto';
import { sameSecret } from './governed-audit';

export const CAPTCHA_ENABLED = process.env.CAPTCHA_ENABLED !== 'false'; // ค่าเริ่มต้น: เปิด (ฟอร์ม wire ครบแล้ว)
const TTL = 5 * 60 * 1000;
/* A challenge keeps nothing in the engine until it is answered. Its id carries the time it runs out, a random part, a mark that this engine
 * gave it out and a mark of its answer, both made with a key the engine makes at each start; so a restart voids the challenges given out
 * before it, and each instance of the engine takes only its own. However many challenges anyone asks
 * for (GET /api/captcha is open to anyone, and no per-address limit counts a GET), they take no memory, and none pushes out another's. */
const KEY = crypto.randomBytes(32);
/** The challenges answered, right or wrong, by their random part, until they run out: each is answered once. Only a challenge this engine
 * gave out is kept here (a POST to a form for each, which the per-address limits count), and the ones that have run out are dropped at most
 * once a minute, when a challenge is answered. */
const answered = new Map<string, number>();
let swept = Date.now();

const mark = (...parts: (string | number)[]): string => crypto.createHmac('sha256', KEY).update(parts.join('.')).digest('hex').slice(0, 32);

export function issueCaptcha(): { id: string; question: string } {
  const a = crypto.randomInt(1, 10);
  const b = crypto.randomInt(1, 10);
  const exp = (Date.now() + TTL).toString(36);
  const nonce = crypto.randomBytes(9).toString('hex');
  return { id: [exp, nonce, mark('given', exp, nonce), mark('answer', exp, nonce, a + b)].join('.'), question: `${a} + ${b} = ?` };
}

/** How many answered challenges the engine holds (for the tests). */
export function answeredCount(): number {
  return answered.size;
}

const ID = /^([0-9a-z]{1,11})\.([0-9a-f]{18})\.([0-9a-f]{32})\.([0-9a-f]{32})$/;

/** Whether the answer is the right one to a challenge this engine gave out, within its five minutes, answered for the first time. */
export function verifyCaptcha(id: any, answer: any): boolean {
  const m = ID.exec(typeof id === 'string' ? id : '');
  if (!m) return false;
  const [, exp, nonce, given, proof] = m;
  const now = Date.now();
  const until = parseInt(exp, 36);
  if (!(until >= now && until - TTL <= now)) return false;
  if (!sameSecret(given, mark('given', exp, nonce))) return false; // not one this engine gave out: kept nowhere
  if (now - swept >= 60 * 1000) {
    for (const [k, t] of answered) if (t < now) answered.delete(k);
    swept = now;
  }
  if (answered.has(nonce)) return false; // ใช้ครั้งเดียว
  answered.set(nonce, until);
  // the answer as a person types it: one or two digits, spaces around them allowed (a number sent as JSON is read the same way)
  const text = typeof answer === 'number' ? String(answer) : typeof answer === 'string' ? answer.trim() : '';
  if (!/^\d{1,2}$/.test(text)) return false;
  const n = Number(text);
  if (n < 2 || n > 18) return false;
  return sameSecret(proof, mark('answer', exp, nonce, n));
}
