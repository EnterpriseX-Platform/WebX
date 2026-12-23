import { gateEvidence } from '../utils/mfa';

/**
 * global::admin-only — อนุญาตเฉพาะผู้ที่ล็อกอินเป็น Strapi Admin เท่านั้น
 * Strapi 5.48 ใช้ session token แบบ opaque (ไม่ใช่ JWT) → ตรวจด้วยการเรียก
 * /admin/users/me ของ Strapi เองพร้อม Bearer เดิม ถ้าคืน 200 = เป็น admin จริง
 * (ทนทุกเวอร์ชัน ไม่ผูกกับวิธี sign token) — ใช้กับ analytics ที่นับข้อมูลฟอร์ม (PDPA)
 *
 * The second factor. The routes this guards are under /api/, which the MFA gate (middlewares/admin-mfa.ts) leaves open, so the gate has
 * asked this request for nothing by the time it gets here, while the call to /admin/users/me below is a request of its own, to a path the
 * gate does guard. The two are made to agree in one place: the request is asked for the evidence the gate asks of /admin/* (utils/mfa.ts,
 * gateEvidence: the internal secret, which only Studio's own server sends, or a good cookie of the gate; nothing where MFA is off), and a
 * request that brought none is refused here, before its token is looked at. The call to /admin/users/me then carries that same evidence,
 * exactly as the request brought it and nothing else, so the gate lets it through for the reason it let the request through. At the
 * engine's own door a request with a token alone is refused, as for the panel itself; the gate is as strong as its code (MFA_SECRET), which a
 * deployment sets to its own. It says nothing of Studio, which asks for the person's session as it does for every screen and sends the
 * secret on the routes it passes on. The engine never adds the secret it holds to a call for a request that did not bring it.
 */
export default async (policyCtx: any, _config: any, { strapi }: { strapi: any }) => {
  const authz = policyCtx.request?.header?.authorization || '';
  if (!authz.startsWith('Bearer ')) return false;
  const evidence = gateEvidence(policyCtx);
  if (!evidence) return false;
  try {
    const port = strapi.config.get('server.port', 1337);
    const res = await fetch(`http://127.0.0.1:${port}/admin/users/me`, {
      headers: { ...evidence.headers, Authorization: authz, Accept: 'application/json' },
    });
    if (!res.ok) return false;
    const body: any = await res.json();
    const u = body?.data;
    if (!u || u.isActive === false || u.blocked === true) return false;
    policyCtx.state.adminUser = u;
    return true;
  } catch {
    return false;
  }
};
