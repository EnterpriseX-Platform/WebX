/* =====================================================================
   setup.ts — what every start needs, whatever the database holds: the Thai
   locale, a workspace for content that has none, the scheduler's account,
   and the roles' and the public's permissions. Each part writes only what is
   missing, so a restart of a site with real content changes none of it.
   Nothing that fills in, links or publishes content belongs here.
   ===================================================================== */
import { PUBLIC_DEFAULT_SCHEDULER_PASSWORD, schedulerSeedPassword } from "./utils/scheduler-credentials";
import { defaultTenant } from "./utils/default-tenant";
import { PLATFORM_TYPES } from "./utils/platform-types";
import { READ_WHOLE_WORKSPACE } from "./utils/acting-rules";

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
    // not block types: one that belongs to no workspace is an entry of the shared block library, or an operator's own
    // (src/index.ts, PLATFORM_WHEN_NO_WORKSPACE), and giving it to the default workspace would take it out of the library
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
  // api::page.page / api::landing.landing (Visual Builder pages) are
  // localized, so they are listed here: an i18n subject's permission with no
  // `locales` key is an EMPTY allow-list, not "unrestricted" (see
  // ensureEditorPublishPermissions' own comment), which would lock every
  // tenant editor out of Page/Landing ENTIRELY, not just a new locale. A
  // create/read/update/delete/publish row that exists with `properties: {}`
  // is repaired by this function alone: it goes back and merges `locales`
  // onto an EXISTING permission row, where the other ensure*Permissions
  // functions skip a row as already-present.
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

/** เติมสิทธิ์ publish (Editor) / delete (Editor, Author) ที่ขาดอยู่ของ content type ที่เปิด i18n
 * (I18N_SUBJECTS) ซึ่งต่างจาก content type อื่นที่มีสิทธิ์เต็มทุกตัว: ถ้าไม่เติม editor ของ workspace
 * จะแก้ไข/สร้างได้ปกติแต่ publish ไม่ได้เลย (403 จาก Strapi เอง ไม่ใช่จาก governance.ts). Needs
 * properties.locales populated same as create/read/update — an i18n-enabled
 * subject's permission with no locales key means an EMPTY allow-list (deny
 * all), not "unrestricted": a row with empty properties is still refused
 * (403) until locales are added here too. */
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

/** ให้สิทธิ์ Editor (create/read/update/delete/publish) แก่ api::page.page และ
 * api::landing.landing (หน้า Visual Builder no-code) — ต่างจาก
 * api::home-page.home-page ที่มีสิทธิ์เต็มจาก seed แรก. น่าจะเป็นเพราะ Strapi sync
 * default permission ให้ role Editor ครั้งเดียวตอน bootstrap แรกสุด —
 * content type ที่เพิ่มมาทีหลังไม่ถูก sync ให้อัตโนมัติ. ถ้าไม่เติม editor ของ
 * workspace จะสร้างหน้าใหม่ใน Visual Builder ไม่ได้เลย (403 ตั้งแต่ create). */
export async function ensurePageBuilderEditorPermissions(strapi: any) {
  // Authors are deliberately NOT granted — building a page is an Editor's
  // action, and widening this function's role coverage would also silently
  // hand authors page/landing rights they don't have. The Builder's saved
  // page templates are not granted to anyone: they are one of the platform's
  // own record types (utils/platform-types.ts), which Studio reads and writes
  // with the shared account, and removePlatformTypeAccessFromPersonRoles
  // takes any grant of them off the Editor and Author roles.
  // api::icon.icon is here for the same reason: the Icon Manager's own
  // content-manager fetch (webx-studio's loadIcons) is refused (403) for
  // every non-super-admin without it, so the icon picker would silently show
  // nothing. api::icon.icon is granted to the PUBLIC role
  // (ensurePublicPermissions' find/findOne, for the public REST API), but
  // that is not the admin Editor role, which is what the content-manager
  // endpoint actually checks. The Author role's read of icons is
  // ensureAuthorsReadWholeWorkspace's.
  // Only the types this build has: Strapi deletes a missing type's permissions
  // at every start, so granting them would write at each one.
  const SUBJECTS = ["api::page.page", "api::landing.landing", "api::icon.icon"]
    .filter((uid) => strapi.contentTypes[uid]);
  const ACTIONS = ["create", "read", "update", "delete", "publish"];
  // page.page/landing.landing are i18n-enabled — an i18n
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

/** Same class as ensurePageBuilderEditorPermissions above —
 * api::breaking-news.breaking-news carries no admin permissions for Editor
 * or Author unless they are granted here, so without them an Editor/Author
 * on a Strapi-engine tenant cannot create, edit, or publish a breaking-news
 * alert at all — a silent 403 from the very first attempt, same shape as
 * the page/landing case this function's neighbor handles. Same role split
 * as every other content type here: Editor gets publish, Author doesn't. */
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

/** เติม visualElements ใน properties.fields ของ create/read/update ของ
 * api::block-type.block-type สำหรับ role Editor/Author — สิทธิ์เหล่านี้ถูก seed
 * ด้วย properties.fields แบบ allowlist ตายตัว
 * (["key","name","icon","fieldsSchema","template","tenant"]) เมื่อมี
 * attribute ใหม่ (visualElements, ใช้กับ Visual-mode composer ของ
 * BlockTypeEditor.tsx) ใน schema.json role strapi-super-admin เอง
 * sync fields list ให้อัตโนมัติทุกครั้งที่ Strapi boot (ผ่าน content-manager
 * plugin's syncConfigurations) แต่ role ที่กำหนด properties.fields เองแบบนี้
 * (Editor/Author) ไม่ถูก sync ตามไปด้วย — เขียน/อ่านฟิลด์ใหม่ผ่าน role เหล่านี้
 * จึงถูก Strapi เงียบ ๆ ตัดทิ้งทั้งขาเขียนและขาอ่าน (ไม่ error, แค่หายไป):
 * fieldsSchema/template บันทึกได้ปกติ (อยู่ใน allowlist) แต่ visualElements
 * หายทุกครั้ง ไม่ว่าจะ restart Strapi กี่รอบก็ตาม เพราะ allowlist ไม่ถูกอัปเดต
 * เอง ไม่ใช่ปัญหา cache/timing */
export async function ensureBlockTypeFieldPermissions(strapi: any) {
  const SUBJECT = "api::block-type.block-type";
  const ACTIONS = new Set(["plugin::content-manager.explorer.create", "plugin::content-manager.explorer.read", "plugin::content-manager.explorer.update"]);
  // sharedFrom and sharedKey are not added: they mark an entry of the shared block library, which only the platform's service account
  // writes (webx-studio lib/cms/governance.ts, blockLibrary). The hook drops a workspace person's write of them whatever the role's
  // fields hold (src/index.ts, LIBRARY_MARKS): Strapi gives its default roles every field of a type at their first start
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

/** The fields an Author reads of each type they read whole (src/utils/acting-rules.ts, READ_WHOLE_WORKSPACE): every field of the type
 * but a block type's sharedFrom and sharedKey, which mark an entry of the shared block library. A read the start makes names these, as
 * the reads Strapi gives its own roles name their fields. */
export const AUTHOR_READ_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "api::block-type.block-type": ["key", "name", "icon", "fieldsSchema", "template", "tenant", "visualElements"],
  "api::icon.icon": ["key", "name", "svg", "viewBox", "image", "tenant"],
};

/** An Author reads every block type and icon of their workspace, not only the ones they made: they place the workspace's block types and
 * icons in the pages they build, whoever made them. The same rule holds for a person acting on webx-control's token
 * (src/utils/acting-rules.ts, READ_WHOLE_WORKSPACE). Strapi gives its Author role the read of a type with the is-creator condition and
 * the type's fields of that time, and only at the first start that has the type. So at every start, for each of these types, this makes
 * the Author role's read where the role has none, takes the condition off it, and adds the fields it misses (an icon's svg and viewBox,
 * on a role older than them). What the role holds to change or delete them is left as it is: an Author changes what they made. Which
 * workspace's entries are read is the hook's to say (src/index.ts), whatever the role holds. Returns how many permissions it wrote. */
export async function ensureAuthorsReadWholeWorkspace(strapi: any): Promise<number> {
  const READ = "plugin::content-manager.explorer.read";
  const role = await strapi.db.query("admin::role").findOne({ where: { code: "strapi-author" } });
  if (!role) return 0;
  let wrote = 0;
  for (const subject of READ_WHOLE_WORKSPACE) {
    const want = AUTHOR_READ_FIELDS[subject];
    if (!want || !strapi.contentTypes[subject]) continue;
    const perms = await strapi.db.query("admin::permission").findMany({ where: { role: role.id, subject } });
    const read = perms.find((p: any) => p.action === READ);
    if (!read) {
      await strapi.db.query("admin::permission").create({
        data: { action: READ, actionParameters: {}, subject, properties: { fields: [...want] }, conditions: [], role: role.id },
      });
      strapi.log.info(`[seed] the Author role reads every entry of ${subject} in its workspace (a read made)`);
      wrote++;
      continue;
    }
    const props = read.properties || {};
    // a read that names no fields reads them all
    const fields: string[] | null = Array.isArray(props.fields) ? props.fields : null;
    const missing = fields ? want.filter((f) => !fields.includes(f)) : [];
    const conditioned = !(Array.isArray(read.conditions) && read.conditions.length === 0);
    if (!conditioned && !missing.length) continue;
    await strapi.db.query("admin::permission").update({
      where: { id: read.id },
      data: { conditions: [], ...(missing.length ? { properties: { ...props, fields: [...(fields ?? []), ...missing] } } : {}) },
    });
    strapi.log.info(`[seed] the Author role reads every entry of ${subject} in its workspace (${[conditioned ? "the read's conditions taken off" : "", missing.length ? "fields added: " + missing.join(", ") : ""].filter(Boolean).join("; ")})`);
    wrote++;
  }
  return wrote;
}

/** The content-manager actions on the platform's own record types (utils/platform-types.ts) are taken off the Editor and Author roles at every
 * start, so the admin panel does not offer them: Studio's server keeps those rows with the shared account, and the hook (src/index.ts) refuses a
 * person's own session whatever its role holds. Strapi gives its default roles a type's actions only at the very first start, so a database whose
 * roles are older than a type holds none of that type's, and there is nothing to take off. A role the operator made is the operator's. Returns how
 * many permissions were taken off. */
export async function removePlatformTypeAccessFromPersonRoles(strapi: any): Promise<number> {
  const subjects = new Set(Object.keys(PLATFORM_TYPES));
  const roles = await strapi.db.query("admin::role").findMany({ where: { code: { $in: ["strapi-editor", "strapi-author"] } } });
  let removed = 0;
  for (const role of roles) {
    const perms = await strapi.db.query("admin::permission").findMany({ where: { role: role.id } });
    const drop = perms.filter((p: any) => subjects.has(p.subject) && typeof p.action === "string" && p.action.startsWith("plugin::content-manager.explorer."));
    for (const p of drop) await strapi.db.query("admin::permission").delete({ where: { id: p.id } });
    if (drop.length) strapi.log.info(`[seed] took ${drop.length} content-manager permissions on the platform's own record types off role ${role.code}`);
    removed += drop.length;
  }
  return removed;
}

/* ---------- Scheduler service account (Phase 5) ----------
 * webx-studio's release scheduler (lib/cms/governance.ts's
 * processDueReleases, triggered via POST /api/internal/releases/process-due)
 * runs with no browser session to read a token from, so it logs in as this
 * dedicated account instead. Needs Super Admin so effectiveTenant() resolves
 * it as unscoped (sees/publishes across every tenant) — the same "unscoped
 * system caller" convention this file's own effectiveTenant() uses
 * for seeding. Set STRAPI_SCHEDULER_EMAIL/PASSWORD in webx-studio's env to
 * match whatever this seeds. The password falls back to a fixed dev value
 * only when STRAPI_SCHEDULER_PASSWORD isn't set AND this isn't production
 * (utils/scheduler-credentials.ts): in production the account is NOT created
 * without a real password, since every instance would otherwise ship the same
 * well-known super-admin credential (this repo is public). docker-compose.yml's
 * `strapi` service requires the variable. */
export async function seedScheduler(strapi: any) {
  const email = 'scheduler@webx.local';
  const existing = await strapi.db.query('admin::user').findOne({ where: { email } });
  if (existing) {
    // An existing account that still has the public default password: say so loudly at every boot.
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
