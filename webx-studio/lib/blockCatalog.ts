// The Visual Builder's own block-type catalog — extracted verbatim from
// components/VisualBuilder.tsx (a "use client" component the server can't
// import) so lib/agent/tools.ts's page-building tools (get_page_blocks/
// insert_blocks/replace_block/remove_block/list_block_types) can share the
// EXACT SAME definitions VisualBuilder.tsx's own palette/add/addAt/metaOf
// use — one catalog, not a second copy that could drift. VisualBuilder.tsx
// re-imports everything here; nothing about its own behavior changed by
// this extraction (confirmed via `git diff` reducing to an import swap plus
// the literal data moving, no logic changes).
//
// Pure data + one pure lookup function — no React, no "use client", safe
// for both the client (VisualBuilder.tsx) and the server (lib/agent/tools.ts)
// to import.
//
// The built-in template's block types are here, and so are the ones every
// template with a dialect of its own shares. A template's own block types
// come with its pack (lib/templatePack.ts), which the Community edition has
// none of.
import { BUILT_IN_TEMPLATE, TEMPLATE_PACKS, builtInText, packOf } from "./templatePack";

// `cat` groups the palette below into scannable sections once there were
// enough block types that a single flat grid (20+ and growing) became a
// pure scroll-and-scan exercise — see BLOCK_CATEGORIES just below.
export const TYPES = [
  { comp: "block.hero", key: "vb.hero", icon: "layout", cat: "content", fields: [{ k: "kicker" }, { k: "heading" }, { k: "headingAccent", packOnly: true, label: { en: "Highlighted second line of the title", th: "บรรทัดที่สองของหัวข้อ (เน้นสี)" } }, { k: "subheading", ta: true }, { k: "ctaLabel" }, { k: "ctaUrl" }], def: { heading: "New hero", subheading: "Describe your offer here", ctaLabel: "Get started" } },
  { comp: "block.richtext", key: "vb.richtext", icon: "doc", cat: "content", fields: [{ k: "body", rich: true }], def: { body: "<p>Write something compelling…</p>" } },
  { comp: "block.cta-banner", key: "vb.cta", icon: "cta", cat: "content", fields: [{ k: "heading" }, { k: "text", ta: true }, { k: "buttonLabel" }, { k: "buttonUrl" }], def: { heading: "Ready to start?", text: "", buttonLabel: "Get started", buttonUrl: "#" } },
  { comp: "block.image", key: "vb.image", icon: "img", cat: "content", fields: [{ k: "caption" }], def: { caption: "" } },
  { comp: "block.feature-grid", key: "vb.features", icon: "grid", cat: "grids", fields: [{ k: "heading" }], def: { heading: "Features", items: [{ title: "Feature", text: "" }, { title: "Feature", text: "" }, { title: "Feature", text: "" }] } },
  // Live-data blocks (highlights/news-panel/video-channel/awards/faq): hold
  // only framing config — the content itself is pulled at request time from
  // the tenant's own banners/articles/videos/awards/faqs collections (see
  // public-site/components/blocks/BlockRenderer.tsx), same as the legacy
  // hardcoded sections already do. Nothing to preview inline here.
  { comp: "block.highlights", key: "vb.highlights", icon: "img", cat: "live", fields: [], def: {} },
  { comp: "block.stat-row", key: "vb.statrow", icon: "grid", cat: "grids", fields: [], def: { items: [{ icon: "users", value: "0", label: "Label" }, { icon: "grid", value: "0", label: "Label" }] } },
  { comp: "block.news-panel", key: "vb.newspanel", icon: "doc", cat: "live", fields: [{ k: "newsTabLabel" }, { k: "articleTabLabel" }], def: { newsTabLabel: builtInText("news-panel.newsTabLabel", "News"), articleTabLabel: "บทความ" } },
  { comp: "block.video-channel", key: "vb.videochannel", icon: "img", cat: "live", fields: [{ k: "title" }], def: { title: builtInText("video-channel.title", "Video channel") } },
  { comp: "block.awards", key: "vb.awards", icon: "grid", cat: "live", fields: [{ k: "eyebrow" }, { k: "title" }, { k: "subtitle", ta: true }], def: { eyebrow: "ความภาคภูมิใจของเรา", title: builtInText("awards.title", "Awards"), subtitle: "" } },
  { comp: "block.faq", key: "vb.faq", icon: "doc", cat: "live", fields: [{ k: "eyebrow" }, { k: "title" }], def: { eyebrow: "ถาม–ตอบ", title: "คำถามที่พบบ่อย" } },
  // Data Hub blocks (datasets): framing config only; the numbers come from the
  // tenant's own api::dataset.dataset records at render time.
  { comp: "block.chart", key: "vb.chart", icon: "grid", cat: "data",
    fields: [
      { k: "eyebrow", label: { en: "Small label above the title", th: "ข้อความเล็กเหนือหัวข้อ" } }, { k: "title", label: { en: "Title", th: "หัวข้อ" } }, { k: "intro", ta: true, label: { en: "Intro text", th: "คำอธิบาย" } },
      { k: "datasetKey", src: "dataset", label: { en: "Dataset", th: "ชุดข้อมูล" } },
      { k: "chartType", select: ["line", "bar"], label: { en: "Chart type", th: "ชนิดกราฟ" } },
      { k: "xField", src: "datasetField", label: { en: "Horizontal axis / bar labels", th: "แกนนอน / ป้ายแท่ง" } }, { k: "yField", src: "datasetField", label: { en: "Value to plot", th: "ค่าที่แสดง" } },
      { k: "seriesField", src: "datasetField", optional: true, label: { en: "Split into lines by (optional)", th: "แยกเส้นตาม (ไม่บังคับ)" } },
      { k: "filter", label: { en: "Show only rows where (e.g. country=THA,SGP)", th: "แสดงเฉพาะแถวที่ (เช่น country=THA,SGP)" } },
      { k: "invertY", bool: true, label: { en: "Ranking scale", th: "มาตราส่วนอันดับ" }, hint: { en: "Smaller is better (ranks): 1 at the top", th: "ค่าน้อยดีกว่า (อันดับ): 1 อยู่บนสุด" } },
      { k: "showTable", bool: true, dflt: true, label: { en: "Data table", th: "ตารางข้อมูล" }, hint: { en: "Show the data table under the chart", th: "แสดงตารางข้อมูลใต้กราฟ" } }],
    def: { title: "New chart", datasetKey: "", chartType: "line", xField: "year", yField: "score", invertY: false, showTable: true } },
  { comp: "block.dataset-download", key: "vb.datasetdownload", icon: "doc", cat: "data",
    fields: [{ k: "eyebrow", label: { en: "Small label above the title", th: "ข้อความเล็กเหนือหัวข้อ" } }, { k: "title", label: { en: "Title", th: "หัวข้อ" } }, { k: "intro", ta: true, label: { en: "Intro text", th: "คำอธิบาย" } },
      { k: "datasetKeys", label: { en: "Datasets to list (keys, comma-separated; empty = all)", th: "ชุดข้อมูลที่แสดง (รหัส คั่นด้วยจุลภาค; ว่าง = ทั้งหมด)" } },
      { k: "showDictionary", bool: true, dflt: true, label: { en: "Data dictionary", th: "พจนานุกรมข้อมูล" }, hint: { en: "Show each dataset's data dictionary", th: "แสดงพจนานุกรมข้อมูลของแต่ละชุด" } }],
    def: { title: "Datasets", showDictionary: true } },
  { comp: "block.assistant", key: "vb.assistant", icon: "cta", cat: "data",
    fields: [{ k: "eyebrow", label: { en: "Small label above the title", th: "ข้อความเล็กเหนือหัวข้อ" } }, { k: "title", label: { en: "Title", th: "หัวข้อ" } }, { k: "intro", ta: true, label: { en: "Intro text", th: "คำอธิบาย" } },
      { k: "placeholder", label: { en: "Question box hint", th: "ข้อความในช่องคำถาม" } }, { k: "disclaimer", ta: true, label: { en: "AI notice (shown with generated answers)", th: "ข้อความแจ้งเรื่อง AI (แสดงกับคำตอบที่สร้างโดย AI)" } }],
    items: { key: "suggestions", scalar: true, def: "" },
    def: { eyebrow: "AI · BETA", title: "Ask about this site", suggestions: [] } },
  { comp: "block.featured-promo", key: "vb.featuredpromo", icon: "cta", cat: "promo", fields: [{ k: "eyebrow" }, { k: "title" }, { k: "description", ta: true }, { k: "primaryLabel" }, { k: "primaryUrl" }, { k: "secondaryLabel" }, { k: "secondaryUrl" }], def: { title: "New featured promo", primaryLabel: "Get started", primaryUrl: "#", items: [] } },
  // Webflow-style Embed escape hatch — raw HTML/CSS/JS, for cases the block
  // library can't cover. `html` runs as-is on the live site (see
  // BlockRenderer.tsx's EmbedBlock) — gated server-side by governance.ts's
  // embedCode custom-role permission, not by anything in this file.
  { comp: "block.embed", key: "vb.embed", icon: "code", cat: "promo", fields: [{ k: "label" }, { k: "html", code: true }], def: { label: "", html: "" } },
  // Webflow-style Collection List — binds to ANY content type (see
  // LISTABLE_UIDS below), renders a card grid, no per-type component
  // needed. Only `heading` is a plain field; the content-type + field
  // mappings get a bespoke sidebar block (see the block.collection-list
  // conditional further down), same as block.custom's dynamic form.
  { comp: "block.collection-list", key: "vb.collectionlist", icon: "card", cat: "grids", fields: [{ k: "heading" }],
    def: { heading: "", contentTypeUid: "", pluralName: "", titleField: "", imageField: "", excerptField: "", dateField: "", linkField: "", bodyField: "", linkToDetail: false,
      layout: "grid", videoUrlField: "", sortField: "createdAt", sortDir: "desc", pageSize: 12 } },
  // Public-facing forms (contact/complaint/application/registration) —
  // bound to one of a fixed, small set of write-only content types (see
  // FORM_FIELD_DEFS). Unlike block.collection-list, WHICH fields appear is
  // not admin-configurable — only the framing text below is. The
  // content-type/mode picker gets a bespoke sidebar block further down.
  { comp: "block.form", key: "vb.form", icon: "inbox", cat: "promo",
    fields: [{ k: "heading" }, { k: "consentText", ta: true }, { k: "submitLabel" }, { k: "successMessage", ta: true }],
    def: { heading: "ติดต่อเรา", contentTypeUid: "", mode: "submit",
      consentText: "ข้าพเจ้ายินยอมให้เก็บรวบรวมและใช้ข้อมูลตามนโยบายความเป็นส่วนตัว (PDPA)",
      submitLabel: "ส่งข้อมูล", successMessage: "ส่งข้อมูลเรียบร้อยแล้ว ขอบคุณที่ติดต่อเรา" } },
  // Small, self-contained blocks — same "framing block + repeatable item
  // component" shape as feature-grid/stat-row above, items edited via a
  // bespoke sidebar block further down (same convention as those two).
  { comp: "block.testimonials", key: "vb.testimonials", icon: "msg", cat: "promo", fields: [{ k: "heading" }],
    def: { heading: "เสียงจากผู้ใช้บริการ", items: [{ quote: "", author: "", role: "" }] } },
  { comp: "block.logo-cloud", key: "vb.logocloud", icon: "grid", cat: "grids", fields: [{ k: "heading" }],
    def: { heading: "", items: [] } },
  { comp: "block.team-grid", key: "vb.teamgrid", icon: "users", cat: "grids", fields: [{ k: "heading" }],
    def: { heading: "ทีมงานของเรา", items: [{ name: "", role: "" }] } },
  { comp: "block.blockquote", key: "vb.blockquote", icon: "msg", cat: "content", fields: [{ k: "quote", ta: true }, { k: "attribution" }],
    def: { quote: "", attribution: "" } },
  // No generic `fields` at all — style/size are enums, not text, so this
  // gets a small bespoke sidebar (like block.form's mode picker) instead.
  { comp: "block.spacer", key: "vb.spacer", icon: "layout", cat: "content", fields: [],
    def: { style: "space", size: "md" } },
  // Generic tabs/accordion — one item list, two display modes (b.layout).
  { comp: "block.tabs", key: "vb.tabs", icon: "layout", cat: "grids", fields: [{ k: "heading" }],
    def: { heading: "", layout: "tabs", items: [{ title: "Tab 1", body: "" }, { title: "Tab 2", body: "" }] } },
  // Parallel comparison/pricing cards — see the bespoke sidebar's own note
  // on why this isn't a synchronized row-by-row matrix.
  { comp: "block.comparison", key: "vb.comparison", icon: "grid", cat: "grids", fields: [{ k: "heading" }],
    def: { heading: "", columns: [{ name: "Plan A", features: [] }, { name: "Plan B", features: [] }] } },
];
// Shared by EVERY template that has a dialect of its own, one that brings
// no block types of its own included (it would otherwise start with an empty
// Toolbox) — see blockDialect.ts's GENERIC_WP_TYPES comment for which types
// qualify and why, and for the bug this closes (a WordPress session with no
// single home workspace cannot tell which template's prefix applies, so a
// prefixed copy of these was resolved against the wrong template). `comp` is
// the bare stored `type` string, un-prefixed — `tpl` is deliberately
// omitted; typesFor below gives these to ANY dialect but the built-in one
// instead of gating on one specific `tpl` value.
export const GENERIC_TYPES = [
  { comp: "table", key: "vb.wp.table", icon: "grid", cat: "wp-shared", generic: true,
    fields: [{ k: "eyebrow" }, { k: "heading" }, { k: "lead", ta: true }, { k: "caption" }],
    def: { heading: "", columns: [], rows: [] } },
  { comp: "faq", key: "vb.wp.faq", icon: "doc", cat: "wp-shared", generic: true,
    fields: [{ k: "eyebrow" }, { k: "heading" }, { k: "lead", ta: true }],
    items: { key: "items", fields: [{ k: "q" }, { k: "a", ta: true }], def: { q: "คำถาม", a: "" } },
    def: { heading: "", items: [] } },
  { comp: "notice", key: "vb.wp.notice", icon: "doc", cat: "wp-shared", generic: true,
    fields: [{ k: "title" }, { k: "body", ta: true }, { k: "tone", select: ["info", "warn", "success"] }],
    def: { title: "", body: "", tone: "info" } },
  // One template's own definition carried an extra `eyebrow` field another's
  // didn't — included here (harmless as an always-present optional field
  // for the other too, same convention already used throughout the catalogs).
  { comp: "cta-band", key: "vb.wp.ctaband", icon: "cta", cat: "wp-shared", generic: true,
    fields: [{ k: "eyebrow" }, { k: "heading" }, { k: "body", ta: true }],
    items: { key: "actions", fields: [{ k: "label" }, { k: "href" }, { k: "variant", select: ["", "ghost"] }], def: { label: "", href: "#" } },
    def: { heading: "", body: "", actions: [] } },
];
export const BLOCK_CATEGORIES = [
  { key: "content", labelKey: "vb.cat.content" },
  { key: "grids", labelKey: "vb.cat.grids" },
  { key: "live", labelKey: "vb.cat.live" },
  { key: "data", labelKey: "vb.cat.data" },
  { key: "promo", labelKey: "vb.cat.promo" },
  // The types every template with a dialect of its own shares show first, then each template's own types. The
  // built-in template's list holds none of either (typesFor below), so its palette draws neither heading.
  { key: "wp-shared", labelKey: "vb.cat.wpshared" },
  // One flat category for each template that has block types of its own — unlike
  // the built-in template's types, there's no live-data/promo distinction worth a
  // separate section for.
  ...TEMPLATE_PACKS.filter((p) => p.types?.length).map((p) => ({ key: p.id, labelKey: p.categoryLabel || "vb.cat.wpshared" })),
];
// Templates that draw only part of the standard block library name the
// blocks they draw in their pack. The palette offers just these to that
// template's workspaces, so an editor never adds a block the live site
// silently leaves out.
export const TEMPLATE_BLOCKS: Record<string, string[]> = Object.fromEntries(
  TEMPLATE_PACKS.filter((p) => p.blocks).map((p) => [p.id, p.blocks as string[]]),
);
// Every type across every template, flat and namespace-collision-free: a
// pack's types are named "<template>.<type>", which can never collide with
// "block.*". metaOf is the ONLY lookup that needs to search all of them —
// iconOf/labelOf/add/addAt/compName/aMeta all call metaOf and therefore need
// no changes.
export const ALL_TYPES = [...TYPES, ...GENERIC_TYPES, ...TEMPLATE_PACKS.flatMap((p) => p.types || [])];
// Explicit shape so metaOf's return type includes a pack's optional
// `items`/`tpl` fields without widening TYPES' own (much larger, pre-existing)
// literal array — TS won't infer that merge automatically across a union.
// `when(b)` — optional per-field/per-items visibility gate, keyed off the
// block's OWN current field values (e.g. FlexPanel's `layout` select).
// Omitted means always visible, same as before this existed.
export type ItemField = { k: string; ta?: boolean; select?: string[]; icon?: boolean; when?: (b: any) => boolean; bool?: boolean; dflt?: boolean; hint?: { en: string; th: string }; label?: { en: string; th: string }; src?: "dataset" | "datasetField"; optional?: boolean; packOnly?: boolean };
export type BlockTypeMeta = {
  comp: string; key: string; icon: string; cat: string; fields: ItemField[]; def: any;
  items?: { key: string; fields?: ItemField[]; def: any; scalar?: boolean; when?: (b: any) => boolean };
  tpl?: string;
  // Shown for every dialect but the built-in one regardless of `tpl` — see GENERIC_TYPES.
  generic?: boolean;
};
export const metaOf = (c: string) => ALL_TYPES.find((t) => t.comp === c) as BlockTypeMeta | undefined;

/**
 * The page kinds that take only some block types, by the content type that stores them. Each list is what that type's
 * model takes in `blocks` (content-model/api/…/schema.json). A landing is the one such kind today: its model lists fewer
 * components than the page model's. A kind that is not here takes whatever its dialect offers.
 *
 * Strapi does not refuse a block outside a model's list. It stores the block and then leaves it out of every read, so
 * the block is gone when the page is opened again and never reaches the published page. That is why the builder and
 * the assistant go by these lists and do not leave it to the engine. tests/template-packs.test.ts holds each list to
 * its model, both ways.
 */
export const PAGE_KIND_BLOCKS: Record<string, readonly string[]> = {
  "api::landing.landing": [
    "block.hero", "block.richtext", "block.image", "block.cta-banner", "block.feature-grid", "block.custom", "block.embed",
    "block.collection-list", "block.form", "block.testimonials", "block.logo-cloud", "block.spacer", "block.blockquote",
    "block.team-grid", "block.tabs", "block.comparison",
  ],
};

/** Whether a page of a kind (its content type's uid) takes a block type. A kind with no list takes any. */
export const kindTakes = (uid: string | undefined, comp: string): boolean =>
  !uid || !Object.hasOwn(PAGE_KIND_BLOCKS, uid) || PAGE_KIND_BLOCKS[uid].includes(comp);

/** Whether a page of a kind takes every one of some blocks, as the builder holds them: a saved page template's, say. */
export const kindTakesAll = (uid: string | undefined, blocks: any[] | undefined): boolean =>
  (blocks || []).every((b) => kindTakes(uid, String(b?.__component || "")));

/**
 * The block types offered to a page in a dialect (blockDialect.ts), and of a kind when `uid` names one. A shared type
 * (`generic`) goes to every dialect but the built-in one. Any other type goes to its own template's dialect, which is the
 * built-in one when it names none. A kind that takes only some block types (PAGE_KIND_BLOCKS) gets only those.
 *
 * The built-in template's list is the standard "block.*" types and nothing else, because a page on it is stored as it
 * is built (blockDialect.ts's toWire changes nothing) in the page model's `blocks`, which takes "block.*" components
 * only. The shared types name no template either, and this list once held them for that reason: a page with one could
 * not be saved. tests/template-packs.test.ts holds the list to the page model.
 */
export const typesFor = (dialect: string, uid?: string) =>
  ALL_TYPES.filter((ty: any) => (ty.generic ? dialect !== BUILT_IN_TEMPLATE : (ty.tpl || BUILT_IN_TEMPLATE) === dialect) && kindTakes(uid, ty.comp));

/** Whether the builder shows a field: one marked `packOnly` only to a workspace on a template whose pack names it. */
export const fieldShown = (field: ItemField, comp: string, template: string, block: any): boolean =>
  (!field.when || field.when(block)) && (!field.packOnly || !!packOf(template)?.fields?.[comp]?.includes(field.k));
