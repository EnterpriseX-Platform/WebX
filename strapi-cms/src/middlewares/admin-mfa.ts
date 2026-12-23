/* admin-mfa — กั้นพื้นที่หลังบ้านทั้งหมดด้วย MFA (TOTP) ก่อนใช้งาน
   ครอบคลุมทุก path ยกเว้น /api/* (content API สาธารณะ ซึ่งรวม /api/mfa เอง)
   และ /uploads/* (ไฟล์สื่อสาธารณะ) — ไม่ใช่แค่การเปิดหน้า HTML เพราะ
   /admin/login (JSON POST) และ endpoint อื่นของแผงหลังบ้าน (/content-manager,
   /content-type-builder, /upload, /users-permissions ฯลฯ) ก็ต้องผ่านด่านนี้
   เช่นกัน มิฉะนั้นผู้ที่มีรหัสผ่านหรือ token ที่ถูกขโมยจะเรียก endpoint เหล่านี้
   ตรงๆ โดยไม่ต้องผ่าน MFA เลย

   The routes under /api/ that act for an admin account (the policy global::admin-only) are not covered here, since this gate leaves /api/*
   to the public API: they ask the request for the same evidence themselves, with gateEvidence (utils/mfa.ts), which says what this gate
   lets through: the internal secret, or a good cookie, or nothing where MFA is off.

   webx-studio's own backend is exempt (X-Internal-Secret, same shared
   secret/header the rest of this system already uses for trusted
   server-to-server calls — see rate-limit.ts's own /api/internal/*
   exemption for the established pattern). It is not a way around the
   gate: someone with a stolen Strapi admin password or session token has
   no way to produce this header, since it's never sent to a browser. It's
   required because webx-studio's server IS the
   normal, first-party way every real user authenticates and does every
   content operation — it calls /admin/login on a user's behalf after they
   authenticate through webx-studio's own login page, then calls
   /content-manager/* for every read/write the Visual Builder and content
   screens make. Without this exemption, every real login and every
   content operation through webx-studio would 401. */
import { MFA_ENABLED, COOKIE_NAME, verifyCookie } from '../utils/mfa';
import { hasInternalSecret } from '../utils/internal-secret';

export default (_config: any, _ctx: any) => {
  return async (ctx: any, next: any) => {
    if (!MFA_ENABLED) return next();
    // the one place the engine asks who has the internal secret: compared with sameSecret, which hashes both sides, so that neither where
    // a guess first goes wrong nor the secret's length shows
    if (hasInternalSecret(ctx)) return next();
    const p = ctx.path || '';
    const isPublic = p.indexOf('/api/') === 0 || p.indexOf('/uploads/') === 0;
    if (isPublic) return next();
    if (verifyCookie(ctx.cookies.get(COOKIE_NAME))) return next();
    const wantsHtml = ctx.method === 'GET' && String(ctx.headers.accept || '').indexOf('text/html') >= 0;
    if (wantsHtml) return ctx.redirect('/api/mfa?to=' + encodeURIComponent(p));
    ctx.status = 401;
    ctx.body = { error: { status: 401, name: 'MfaRequiredError', message: 'Complete MFA at /api/mfa before using the admin API.' } };
  };
};
