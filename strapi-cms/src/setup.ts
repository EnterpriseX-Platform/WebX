/* =====================================================================
   setup.ts — what every start needs, whatever the database holds: the Thai
   locale, a workspace for content that has none, the scheduler's account,
   and the roles' and the public's permissions. Each part writes only what is
   missing, so a restart of a site with real content changes none of it.
   Nothing that fills in, links or publishes content belongs here.
   ===================================================================== */
import { PUBLIC_DEFAULT_SCHEDULER_PASSWORD, schedulerSeedPassword } from "./utils/scheduler-credentials";
import { defaultTenant } from "./utils/default-tenant";

export async function ensureThaiLocale(strapi: any) {
  const locales = strapi.plugin("i18n").service("locales");
  const existing = await locales.findByCode("th");
  if (!existing) {
    await locales.create({ code: "th", name: "ไทย (th)" });
    strapi.log.info("[seed] created locale th");
  }
  try {
    await locales.setDefaultLocale({ code: "th" });
  } catch (e) {
    strapi.log.warn("[seed] could not set default locale th: " + (e as Error).message);
  }
}

export async function ensurePublicPermissions(strapi: any) {
  const role = await strapi
    .query("plugin::users-permissions.role")
    .findOne({ where: { type: "public" } });
  if (!role) return;

  const map: Record<string, string[]> = {
    "api::home-page.home-page": ["find", "findOne"],
    "api::article.article": ["find", "findOne"],
    "api::service.service": ["find", "findOne"],
    "api::banner.banner": ["find", "findOne"],
    "api::video.video": ["find", "findOne"],
    "api::award.award": ["find", "findOne"],
    "api::faq.faq": ["find", "findOne"],
    "api::dataset.dataset": ["find", "findOne"],
    "api::job.job": ["find", "findOne"],
    // ฟอร์มสาธารณะ: เปิดเฉพาะ create (ไม่เปิด find/findOne เพื่อกันข้อมูลรั่ว/PDPA)
    // การติดตามสถานะใช้ route /track/:ref แบบ auth:false แยกต่างหาก
    "api::complaint.complaint": ["create"],
    "api::application.application": ["create"],
    "api::registration.registration": ["create"],
    "api::consent-log.consent-log": ["create"],
    "api::contact-message.contact-message": ["create"],
    "api::download.download": ["find", "findOne"],
    "api::ebook.ebook": ["find", "findOne"],
    "api::gallery.gallery": ["find", "findOne"],
    "api::popup.popup": ["find", "findOne"],
    "api::poll.poll": ["find", "findOne"],
    "api::landing.landing": ["find", "findOne"],
    "api::page.page": ["find", "findOne"],
    "api::block-type.block-type": ["find", "findOne"],
    "api::icon.icon": ["find", "findOne"],
    "api::ab-event.ab-event": ["create"],
    "api::blog.blog": ["find", "findOne"],
    "api::catalog.catalog": ["find", "findOne"],
    "api::weblink.weblink": ["find", "findOne"],
    "api::top-graphic.top-graphic": ["find", "findOne"],
    "api::event.event": ["find", "findOne"],
    "api::location.location": ["find", "findOne"],
    "api::sitemap-node.sitemap-node": ["find", "findOne"],
    "api::menu-item.menu-item": ["find", "findOne"],
    // Breaking-news banner — fetched live by the browser (not baked into
    // static build output), so this is the ONE thing on the public site
    // that needs no build/rebuild to go live; see components/
    // BreakingNewsBanner.tsx.
    "api::breaking-news.breaking-news": ["find", "findOne"],
  };

  for (const [uid, actions] of Object.entries(map)) {
    // a type this build does not have: Strapi deletes its permissions at every start, so granting them would write each time
    if (!strapi.contentTypes[uid]) continue;
    for (const action of actions) {
      const actionId = `${uid}.${action}`;
      const found = await strapi
        .query("plugin::users-permissions.permission")
        .findOne({ where: { action: actionId, role: role.id } });
      if (!found) {
        await strapi
          .query("plugin::users-permissions.permission")
          .create({ data: { action: actionId, role: role.id } });
      }
    }
  }
  strapi.log.info("[seed] public read permissions ensured");
}

/* ---------- Backfill: content that has no workspace yet is given to the default one (idempotent) ---------- */
export async function backfillTenant(strapi: any) {
  const all = await strapi.db.query("api::tenant.tenant").findMany({ select: ["id", "key"], limit: 1000 });
  const first = defaultTenant(all as { id: number; key: string }[]);
  if (!first) return;
  const uids = [
    "api::home-page.home-page",
    "api::article.article", "api::service.service", "api::faq.faq", "api::job.job",
    "api::banner.banner", "api::video.video", "api::award.award",
    "api::complaint.complaint", "api::application.application", "api::registration.registration",
    "api::download.download", "api::ebook.ebook", "api::gallery.gallery", "api::popup.popup", "api::poll.poll",
    "api::landing.landing",
    "api::blog.blog", "api::catalog.catalog", "api::weblink.weblink", "api::top-graphic.top-graphic",
    "api::event.event", "api::location.location", "api::sitemap-node.sitemap-node",
    "api::menu-item.menu-item", "api::contact-message.contact-message",
  ];
  for (const uid of uids) {
    const rows = await strapi.db.query(uid).findMany({ where: { tenant: null }, select: ["id"], limit: 10000 });
    for (const r of rows) {
      await strapi.db.query(uid).update({ where: { id: r.id }, data: { tenant: first.id } });
    }
    if (rows.length) strapi.log.info(`[seed] backfilled tenant=${first.key} on ${rows.length} rows of ${uid}`);
  }
}

/* ---------- ให้สิทธิ์ทุก locale แก่ role editor/author ---------- */
/* locale ที่สร้างทีหลัง (เช่น th) จะไม่ถูกผูกให้ role เดิมอัตโนมัติ → content-manager
   จะ filter locale:{$in:[]} ทำให้ editor มองไม่เห็นเนื้อหาเลย ต้องเติม locales ให้ permission */
export async function grantLocalesToEditorRoles(strapi: any) {
  let locales: string[] = [];
  try {
    const list = await strapi.plugin("i18n").service("locales").find();
    locales = (list || []).map((l: any) => l.code);
  } catch (e) { return; }
  if (!locales.length) return;

  // content type ที่เปิด i18n (ต้องมี dimension locale ใน permission)
  // api::page.page / api::landing.landing joined 2026-09-14 when Visual
  // Builder pages became i18n-enabled — WITHOUT this, the exact same bug
  // ensureEditorPublishPermissions' own comment documents (an i18n subject's
  // permission with no `locales` key is an EMPTY allow-list, not
  // "unrestricted") would lock every tenant editor out of Page/Landing
  // ENTIRELY, not just the new English locale: ensurePageBuilderEditorPermissions
  // already created their create/read/update/delete/publish rows with
  // `properties: {}` back when these types weren't localized, and this is
  // the only function that goes back and merges `locales` onto an EXISTING
  // permission row rather than skipping it as already-present.
  const I18N_SUBJECTS = new Set([
    "api::home-page.home-page", "api::article.article", "api::service.service", "api::faq.faq",
    "api::job.job", "api::banner.banner", "api::video.video", "api::award.award",
    "api::page.page", "api::landing.landing",
  ]);
  const roles = await strapi.db.query("admin::role").findMany({ where: { code: { $in: ["strapi-editor", "strapi-author"] } } });
  for (const role of roles) {
    const perms = await strapi.db.query("admin::permission").findMany({ where: { role: role.id } });
    let changed = 0;
    for (const p of perms) {
      const isCM = typeof p.action === "string" && p.action.startsWith("plugin::content-manager.explorer");
      if (!isCM || !I18N_SUBJECTS.has(p.subject)) continue;
      const props = p.properties || {};
      const cur: string[] = Array.isArray(props.locales) ? props.locales : [];
      const merged = Array.from(new Set([...cur, ...locales]));
      if (merged.length !== cur.length) {
        await strapi.db.query("admin::permission").update({ where: { id: p.id }, data: { properties: { ...props, locales: merged } } });
        changed++;
      }
    }
    if (changed) strapi.log.info(`[seed] granted locales [${locales.join(",")}] to role ${role.code} (${changed} perms)`);
  }
}

/** ปิดช่องโหว่: content type ที่เปิด i18n (I18N_SUBJECTS ด้านบน) ไม่เคยได้รับสิทธิ์
 * publish (Editor) / delete (Editor, Author) มาตั้งแต่แรก — ต่างจาก content type
 * อื่นที่มีสิทธิ์เต็มทุกตัว (พบตอนทดสอบ publish ของ Phase 6 ที่ editor ของ workspace แก้ไข/สร้าง
 * ได้ปกติแต่ publish ไม่ได้เลย, 403 จาก Strapi เอง ไม่ใช่จาก governance.ts). Needs
 * properties.locales populated same as create/read/update — an i18n-enabled
 * subject's permission with no locales key means an EMPTY allow-list (deny
 * all), not "unrestricted"; confirmed by testing: an empty-properties row
 * still 403'd until locales were added here too. */
export async function ensureEditorPublishPermissions(strapi: any) {
  let locales: string[] = [];
  try {
    const list = await strapi.plugin("i18n").service("locales").find();
    locales = (list || []).map((l: any) => l.code);
  } catch (e) { /* no i18n plugin / no locales yet — fall back to no locale restriction below */ }

  const I18N_SUBJECTS = [
    "api::home-page.home-page", "api::article.article", "api::service.service", "api::faq.faq",
    "api::job.job", "api::banner.banner", "api::video.video", "api::award.award",
    "api::page.page", "api::landing.landing",
  ];
  const WANT: Record<string, string[]> = {
    "strapi-editor": ["delete", "publish"],
    "strapi-author": ["delete"],
  };
  const roles = await strapi.db.query("admin::role").findMany({ where: { code: { $in: Object.keys(WANT) } } });
  for (const role of roles) {
    const existing = await strapi.db.query("admin::permission").findMany({ where: { role: role.id } });
    const have = new Set(existing.map((p: any) => p.action + "|" + p.subject));
    let created = 0;
    for (const subject of I18N_SUBJECTS) {
      for (const action of WANT[role.code]) {
        const key = `plugin::content-manager.explorer.${action}|${subject}`;
        if (have.has(key)) continue;
        await strapi.db.query("admin::permission").create({
          data: {
            action: `plugin::content-manager.explorer.${action}`, actionParameters: {}, subject,
            properties: locales.length ? { locales } : {}, conditions: [], role: role.id,
          },
        });
        created++;
      }
    }
    if (created) strapi.log.info(`[seed] granted ${created} missing delete/publish perms to role ${role.code}`);
  }
}

/** ปิดช่องโหว่อีกจุด: api::page.page และ api::landing.landing (หน้า Visual
 * Builder no-code) ไม่เคยได้รับสิทธิ์ Editor เลยสักตัว (create/read/update/
 * delete/publish) — ต่างจาก api::home-page.home-page ที่มีสิทธิ์เต็มมาตั้งแต่
 * seed แรก. คาดว่าเป็นเพราะสองตัวนี้ถูกเพิ่มเข้ามาทีหลัง หลัง Strapi sync
 * default permission ให้ role Editor ไปแล้วครั้งเดียวตอน bootstrap แรกสุด —
 * content type ใหม่ที่เพิ่มมาทีหลังไม่ได้ sync ย้อนหลังให้อัตโนมัติ. พบตอน
 * ทดสอบ editor ของ workspace สร้างหน้าใหม่ใน Visual Builder ไม่ได้เลย (403 ตั้งแต่ create). */
export async function ensurePageBuilderEditorPermissions(strapi: any) {
  // api::page-template.page-template joins this list for exactly the same
  // reason the two above are here: it was added long after the one-time
  // bootstrap sync, so an Editor would get a silent 403 the first time they
  // opened the Builder's Templates tab or hit "Save as template". Authors
  // are deliberately NOT granted — templates are a page-building action, and
  // widening this function's role coverage would also silently hand authors
  // page/landing rights they don't have today.
  // api::icon.icon is here for the same reason, found by stress-testing the
  // Builder as a seeded Editor: the Icon Manager's own content-manager fetch
  // (webx-studio's loadIcons) returned 403 for every non-super-admin, so the
  // icon picker silently showed nothing. api::icon.icon HAD been granted to
  // the PUBLIC role (ensurePublicPermissions' find/findOne, for the public
  // REST API) — but never to the admin Editor role, which is what the
  // content-manager endpoint actually checks.
  // Only the types this build has: Strapi deletes a missing type's permissions
  // at every start, so granting them would write at each one (api::icon.icon
  // was missing until its folder was added to the repository).
  const SUBJECTS = ["api::page.page", "api::landing.landing", "api::page-template.page-template", "api::icon.icon"]
    .filter((uid) => strapi.contentTypes[uid]);
  const ACTIONS = ["create", "read", "update", "delete", "publish"];
  // page.page/landing.landing became i18n-enabled 2026-09-14 — an i18n
  // subject's permission with no `locales` key is an EMPTY allow-list (deny
  // all), same gotcha ensureEditorPublishPermissions' own comment documents.
  // This function runs AFTER grantLocalesToEditorRoles in the bootstrap
  // sequence (see index.ts) and is the one that actually creates page.page's
  // create/read/update rows in the first place — on a fresh install (or the
  // first boot after enabling i18n on a new subject) grantLocalesToEditorRoles
  // never sees them, since they don't exist yet when IT runs. Populating
  // locales here too, not just in the other two ensure*Permissions functions,
  // is what makes one boot enough instead of needing a second restart to
  // self-heal via grantLocalesToEditorRoles finding these rows next time.
  let locales: string[] = [];
  try {
    const list = await strapi.plugin("i18n").service("locales").find();
    locales = (list || []).map((l: any) => l.code);
  } catch (e) { /* no i18n plugin / no locales yet */ }
  const I18N_SUBJECTS = new Set(["api::page.page", "api::landing.landing"]);
  const role = await strapi.db.query("admin::role").findOne({ where: { code: "strapi-editor" } });
  if (!role) return;
  const existing = await strapi.db.query("admin::permission").findMany({ where: { role: role.id } });
  const have = new Set(existing.map((p: any) => p.action + "|" + p.subject));
  let created = 0;
  for (const subject of SUBJECTS) {
    for (const action of ACTIONS) {
      const key = `plugin::content-manager.explorer.${action}|${subject}`;
      if (have.has(key)) continue;
      const properties = I18N_SUBJECTS.has(subject) && locales.length ? { locales } : {};
      await strapi.db.query("admin::permission").create({
        data: { action: `plugin::content-manager.explorer.${action}`, actionParameters: {}, subject, properties, conditions: [], role: role.id },
      });
      created++;
    }
  }
  if (created) strapi.log.info(`[seed] granted ${created} missing page-builder perms (page/landing) to role ${role.code}`);
}

/** Same recurring bug class as ensurePageBuilderEditorPermissions above —
 * api::breaking-news.breaking-news had ZERO admin permissions for either
 * Editor or Author (confirmed empirically against a real running instance
 * during a full-codebase audit, 2026-09-12; a static schema/permission
 * cross-reference had flagged 14 candidate content types missing from
 * every ensure*Permissions function, but only this one turned out to
 * actually be missing anything live — the other 13 already had full
 * permissions, likely added early enough to catch Strapi's one-time
 * default-role sync). Editor/Author on a Strapi-engine tenant
 * could not create, edit, or publish a breaking-news alert at all — a
 * silent 403 from the very first attempt, same shape as the page/landing
 * bug this function's neighbor already fixed. Same role split as every
 * other content type here: Editor gets publish, Author doesn't. */
export async function ensureBreakingNewsPermissions(strapi: any) {
  const SUBJECT = "api::breaking-news.breaking-news";
  const WANT: Record<string, string[]> = {
    "strapi-editor": ["create", "read", "update", "delete", "publish"],
    "strapi-author": ["create", "read", "update", "delete"],
  };
  const roles = await strapi.db.query("admin::role").findMany({ where: { code: { $in: Object.keys(WANT) } } });
  for (const role of roles) {
    const existing = await strapi.db.query("admin::permission").findMany({ where: { role: role.id } });
    const have = new Set(existing.map((p: any) => p.action + "|" + p.subject));
    let created = 0;
    for (const action of WANT[role.code]) {
      const key = `plugin::content-manager.explorer.${action}|${SUBJECT}`;
      if (have.has(key)) continue;
      await strapi.db.query("admin::permission").create({
        data: { action: `plugin::content-manager.explorer.${action}`, actionParameters: {}, subject: SUBJECT, properties: {}, conditions: [], role: role.id },
      });
      created++;
    }
    if (created) strapi.log.info(`[seed] granted ${created} missing breaking-news perms to role ${role.code}`);
  }
}

/** ปิดช่องโหว่อีกจุด: create/read/update ของ api::block-type.block-type สำหรับ
 * role Editor/Author ถูก seed ไว้ตั้งแต่แรกด้วย properties.fields แบบ allowlist
 * ตายตัว (["key","name","icon","fieldsSchema","template","tenant"]) — เมื่อเพิ่ม
 * attribute ใหม่ (visualElements, ใช้กับ Visual-mode composer ของ
 * BlockTypeEditor.tsx) เข้าไปใน schema.json แล้ว role strapi-super-admin เอง
 * sync fields list ให้อัตโนมัติทุกครั้งที่ Strapi boot (ผ่าน content-manager
 * plugin's syncConfigurations) แต่ role ที่กำหนด properties.fields เองแบบนี้
 * (Editor/Author) ไม่ถูก sync ตามไปด้วย — เขียน/อ่านฟิลด์ใหม่ผ่าน role เหล่านี้
 * จึงถูก Strapi เงียบ ๆ ตัดทิ้งทั้งขาเขียนและขาอ่าน (ไม่ error, แค่หายไป) พบตอน
 * ทดสอบบันทึก block type ที่สร้างด้วย Visual-mode composer — fieldsSchema/
 * template บันทึกได้ปกติ (อยู่ใน allowlist เดิม) แต่ visualElements หายทุกครั้ง
 * ไม่ว่าจะ restart Strapi กี่รอบก็ตาม เพราะ allowlist ไม่เคยถูกอัปเดต ไม่ใช่
 * ปัญหา cache/timing */
export async function ensureBlockTypeFieldPermissions(strapi: any) {
  const SUBJECT = "api::block-type.block-type";
  const ACTIONS = new Set(["plugin::content-manager.explorer.create", "plugin::content-manager.explorer.read", "plugin::content-manager.explorer.update"]);
  const ADD_FIELD = "visualElements";
  const roles = await strapi.db.query("admin::role").findMany({ where: { code: { $in: ["strapi-editor", "strapi-author"] } } });
  for (const role of roles) {
    const perms = await strapi.db.query("admin::permission").findMany({ where: { role: role.id, subject: SUBJECT } });
    let changed = 0;
    for (const p of perms) {
      if (!ACTIONS.has(p.action)) continue;
      const props = p.properties || {};
      const cur: string[] = Array.isArray(props.fields) ? props.fields : [];
      if (cur.includes(ADD_FIELD)) continue;
      await strapi.db.query("admin::permission").update({ where: { id: p.id }, data: { properties: { ...props, fields: [...cur, ADD_FIELD] } } });
      changed++;
    }
    if (changed) strapi.log.info(`[seed] added ${ADD_FIELD} to ${changed} block-type field allowlists for role ${role.code}`);
  }
}

/* ---------- Scheduler service account (Phase 5) ----------
 * webx-studio's release scheduler (lib/cms/governance.ts's
 * processDueReleases, triggered via POST /api/internal/releases/process-due)
 * runs with no browser session to read a token from, so it logs in as this
 * dedicated account instead. Needs Super Admin so effectiveTenant() resolves
 * it as unscoped (sees/publishes across every tenant) — the same "unscoped
 * system caller" convention this file's own effectiveTenant() already uses
 * for seeding. Set STRAPI_SCHEDULER_EMAIL/PASSWORD in webx-studio's env to
 * match whatever this seeds. The password falls back to a fixed dev value
 * only when STRAPI_SCHEDULER_PASSWORD isn't set AND this isn't production
 * (utils/scheduler-credentials.ts): in production the account is NOT created
 * without a real password, since every instance would otherwise ship the same
 * well-known super-admin credential (this repo is public). docker-compose.yml's
 * `strapi` service already requires the variable. */
export async function seedScheduler(strapi: any) {
  const email = 'scheduler@webx.local';
  const existing = await strapi.db.query('admin::user').findOne({ where: { email } });
  if (existing) {
    // An account made earlier, while the public default was the fallback, still has it: say so loudly at every boot.
    if (process.env.NODE_ENV === 'production') {
      try {
        const stillPublic = await strapi.service('admin::auth').validatePassword(PUBLIC_DEFAULT_SCHEDULER_PASSWORD, existing.password);
        if (stillPublic) {
          strapi.log.error(`[seed] SECURITY: ${email} (a Super Admin) still has the public default password from the repository. Anyone can sign in as it at /admin. Change its password now and set the same value in STRAPI_SCHEDULER_PASSWORD here and on webx-studio.`);
        }
      } catch { /* a check that cannot run must not stop the boot */ }
    }
    return;
  }
  const password = schedulerSeedPassword(process.env);
  if (!password) {
    strapi.log.error(`[seed] scheduler account ${email} NOT created: in production STRAPI_SCHEDULER_PASSWORD must be set to a private value (the built-in default is public). Scheduled releases, background jobs and SSO checks cannot sign in until it is.`);
    return;
  }
  const role = await strapi.db.query('admin::role').findOne({ where: { code: 'strapi-super-admin' } });
  if (!role) {
    strapi.log.warn('[seed] super-admin role not found — skip scheduler account seeding');
    return;
  }
  try {
    await strapi.service('admin::user').create({
      email, firstname: 'Release', lastname: 'Scheduler', password, roles: [role.id], isActive: true,
    });
    strapi.log.info(`[seed] scheduler service account ${email} created (role=Super Admin)`);
  } catch (err: any) {
    strapi.log.warn(`[seed] could not create scheduler account: ${err.message}`);
  }
}
