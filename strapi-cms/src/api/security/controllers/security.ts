import { MFA_SECRET, MFA_SECRET_SET, NO_KEY_NOTICE, COOKIE_NAME, signCookie } from '../../../utils/mfa';
import { verifyTOTP, otpauthUri } from '../../../utils/totp';
import { issueCaptcha } from '../../../utils/captcha';
import { adminTarget, escapeAttribute } from '../../../utils/admin-target';

// Rendering the shared TOTP secret in-page lets anyone who loads this page
// once compute valid codes forever, defeating the point of MFA. Kept as an
// opt-in dev/demo convenience (so a fresh checkout can be tried without a
// separate enrollment step) but off by default in production; an operator
// running this for real should enroll the secret out-of-band and never set
// MFA_SHOW_SECRET=true on a real deployment.
const SHOW_SECRET = process.env.MFA_SHOW_SECRET === 'true' ||
  (process.env.MFA_SHOW_SECRET !== 'false' && process.env.NODE_ENV !== 'production');

// `to` is whatever the request brought: a path under /admin of this site, or /admin; written into the form as text (utils/admin-target.ts)
function mfaPage(to: unknown, error: string): string {
  const safeTo = escapeAttribute(adminTarget(to));
  const enrollmentHint = !MFA_SECRET_SET
    ? `<div class="demo">ระบบนี้ยังไม่ได้ตั้งค่า MFA_SECRET (หรือตั้งเป็นคีย์ตัวอย่างที่เผยแพร่ทั่วไป) จึงไม่รับรหัสใด ๆ — ผู้ดูแลระบบต้องตั้งคีย์ (base32) ของตนเองใน .env หรือปิดด่านนี้ด้วย MFA_ENABLED=false</div>`
    : SHOW_SECRET
    ? `<div class="demo">โหมดสาธิต — เพิ่มลงแอป Authenticator ด้วยคีย์:<br><b>${MFA_SECRET}</b><br>หรือ otpauth URI:<br>${otpauthUri(MFA_SECRET, 'admin', 'WebX-CMS')}</div>`
    : `<div class="demo">ไม่พบรหัสลงทะเบียนในแอป Authenticator? ติดต่อผู้ดูแลระบบเพื่อขอคีย์ลงทะเบียนใหม่นอกช่องทางนี้</div>`;
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ยืนยันตัวตน 2 ขั้น (MFA) — WebX CMS</title>
<style>
:root{font-family:'Kanit','Segoe UI',system-ui,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1226;color:#e8eaf2}
.card{width:min(420px,92vw);background:#171a35;border:1px solid #2a2f55;border-radius:18px;padding:30px 28px;box-shadow:0 24px 70px rgba(0,0,0,.5)}
h1{font-size:20px;margin:0 0 6px}p{color:#aab;font-size:13.5px;line-height:1.6;margin:0 0 18px}
input{width:100%;box-sizing:border-box;font-size:24px;letter-spacing:8px;text-align:center;padding:14px;border-radius:12px;border:1px solid #3a3f6b;background:#0f1226;color:#fff;margin-bottom:14px}
button{width:100%;padding:13px;border:0;border-radius:12px;background:#5b6cff;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
.err{background:#3a1320;color:#ff9bb0;border:1px solid #5e1e30;padding:9px 12px;border-radius:10px;font-size:13px;margin-bottom:14px}
.demo{margin-top:18px;padding:12px;border:1px dashed #3a3f6b;border-radius:10px;font-size:11.5px;color:#8a90c0;word-break:break-all}
.demo b{color:#cdd}
</style></head><body><form class="card" method="POST" action="/api/mfa/verify">
<h1>🔐 ยืนยันตัวตน 2 ขั้น (MFA)</h1>
<p>กรอกรหัส 6 หลักจากแอป Authenticator เพื่อเข้าสู่ระบบหลังบ้าน (Security)</p>
${error ? `<div class="err">${error}</div>` : ''}
<input name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="000000" autofocus>
<input type="hidden" name="to" value="${safeTo}">
<button type="submit">ยืนยัน</button>
${enrollmentHint}
</form></body></html>`;
}

export default {
  async mfaPage(ctx: any) {
    ctx.type = 'text/html';
    ctx.body = mfaPage(ctx.query.to, '');
  },
  async mfaVerify(ctx: any) {
    const body = ctx.request.body || {};
    const code = body.code, to = body.to;
    if (!MFA_SECRET_SET) {
      // no key of the deployment's own (none set, no base32, or the published sample key): no code is taken, whatever it is made from; the log says why, and not what the code was
      strapi.log.warn('[mfa] a code was refused: ' + NO_KEY_NOTICE);
      ctx.type = 'text/html';
      ctx.body = mfaPage(to, 'ระบบนี้ยังไม่ได้ตั้งค่า MFA_SECRET (หรือตั้งเป็นคีย์ตัวอย่างที่เผยแพร่ทั่วไป) จึงไม่รับรหัสใด ๆ');
      return;
    }
    if (verifyTOTP(MFA_SECRET, code)) {
      const exp = Date.now() + 8 * 3600 * 1000; // 8 ชม.
      ctx.cookies.set(COOKIE_NAME, signCookie(exp), { httpOnly: true, sameSite: 'lax', path: '/', overwrite: true });
      ctx.redirect(adminTarget(to));
    } else {
      ctx.type = 'text/html';
      ctx.body = mfaPage(to, 'รหัสไม่ถูกต้องหรือหมดอายุ โปรดลองใหม่');
    }
  },
  async captcha(ctx: any) {
    ctx.body = { data: issueCaptcha() };
  },
};
