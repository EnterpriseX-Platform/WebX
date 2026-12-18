// The WebX Agent's tool registry — every tool is implemented on top of
// governed.* (lib/cms/governance.ts), so tenant scoping, custom-role gates,
// field-policy stripping, the item plan cap, and audit logging are ALL
// inherited automatically; nothing here re-implements or bypasses any of it.
// Tests swap governed.* for an in-memory CMS through ctx.cms.
//
// Covers both content-entry tools (read/search/schema/audit/write-draft/
// translate/submit) and page-building tools (get_page_blocks/insert_blocks/
// replace_block/remove_block/list_block_types — added once
// lib/blockCatalog.ts existed to share VisualBuilder.tsx's own block-type
// catalog without a second copy).
import "server-only";
import { randomUUID } from "node:crypto";
import { governed, isStudioRecordType, listGovernableContentTypes, getContentTypeSchema } from "@/lib/cms/governance";
import { CmsError } from "@/lib/cms/types";
import { structured } from "@/lib/llm";
import { toBuilder, toWire, builderType, isTemplateDialect, type Dialect } from "@/lib/blockDialect";
import { metaOf, typesFor, kindTakes, type BlockTypeMeta } from "@/lib/blockCatalog";
import { auditEntry } from "./auditRules";
import { untrustedBlock } from "./prompts";
import { validateArgs } from "./validateArgs";
import { levelAtLeast, type AgentCms, type AgentRunContext, type ToolDef, type ToolMode, type AgentProposal } from "./types";

const REVIEW_UID = "api::review.review";
const PAGE_VERSION_UID = "api::page-version.page-version";
// The 3 page-shaped content types VisualBuilder.tsx itself edits (governance.ts's
// own PAGE_LIKE_UIDS is module-private — see that file's header note on why
// every cross-cutting concern lives directly in governance.ts rather than a
// separate module reaching into its internals; this one small set is
// data, not a governance decision, so a local copy here is the right call,
// not an exception to that rule), each with its fields that hold blocks.
// `blocks` is the page itself. A landing's `variantBlocks` is its B version
// and a WordPress page's `blocks_en` its English one, and a block there is
// drawn like any other. tests/agent-tools.test.ts holds the lists to the
// models: a field of a page that can hold blocks and is missing here fails.
const PAGE_BLOCK_FIELDS: Record<string, readonly string[]> = {
  "api::page.page": ["blocks"],
  "api::landing.landing": ["blocks", "variantBlocks"],
  "wp:page": ["blocks", "blocks_en"],
};
const PAGE_UIDS = new Set(Object.keys(PAGE_BLOCK_FIELDS));
// block.embed is a real, deliberate escape hatch for a HUMAN editor (raw
// HTML/CSS/JS, gated by governance.ts's own embedCode custom-role
// permission) — never for the agent, regardless of the calling human's own
// embedCode grant. governed.update's embedCode check reflects the HUMAN's
// permission, not "should the agent specifically be allowed to inject
// arbitrary script" — a materially different question this rejects outright.
const BLOCK_TYPE_DENY = /embed/i;
// A basic script-content heuristic applied to every string value in a
// block the agent is about to write — defense in depth alongside
// governed.update's own embedCode gate and the block.embed type-level
// block above, in case some OTHER field (e.g. a rich-text body) could
// otherwise carry a script-like payload onto a live public page.
const UNSAFE_BLOCK_STRING = /<script[\s>]|javascript:|on(?:error|load|click|mouseover|focus)\s*=/i;

// governed.* by default; tests hand the tools an in-memory CMS instead.
const governedCms: AgentCms = {
  list: (uid, query) => governed.list(uid, query),
  get: (uid, id, opts) => governed.get(uid, id, opts),
  create: (uid, data) => governed.create(uid, data),
  update: (uid, id, data, opts) => governed.update(uid, id, data, opts),
  listContentTypes: (tenantKey) => listGovernableContentTypes(tenantKey),
  contentTypeSchema: (uid) => getContentTypeSchema(uid),
};
const cmsOf = (ctx: AgentRunContext): AgentCms => ctx.cms ?? governedCms;

// AgentRunContext.dialect is a plain string (governance.ts's AgentPolicy.dialect
// comes straight from the tenant's own free-form publicTemplate field, never
// validated against the 3-value union) — cast at the one seam that needs the
// literal type, same convention VisualBuilder.tsx's own `as Dialect` casts
// already use for the identical field.
const dialectOf = (ctx: AgentRunContext): Dialect => ctx.dialect as Dialect;

function assertPageUid(uid: string) {
  if (!PAGE_UIDS.has(uid)) throw new CmsError(`"${uid}" is not a page — use write_draft_fields/create_draft_entry for content entries.`, 400);
}
function assertSafeBlockContent(v: any): void {
  if (typeof v === "string") {
    if (UNSAFE_BLOCK_STRING.test(v)) throw new CmsError("Block content contains disallowed script-like text.", 400);
    return;
  }
  if (Array.isArray(v)) { v.forEach(assertSafeBlockContent); return; }
  if (v && typeof v === "object") { for (const vv of Object.values(v)) assertSafeBlockContent(vv); }
}
/** What a block's type is held to before the agent may put it on a page, whichever tool writes it: not one the agent is
 * denied, one the catalog knows, and one the page can store.
 *
 * `uid` is the page's content type. A landing takes fewer block types than a
 * page (blockCatalog.ts's PAGE_KIND_BLOCKS), and the refusal has to be here:
 * Strapi stores a block outside a model's list and then leaves it out of
 * every read, so the write would report success for a block on no page. */
function assertBlockType(uid: string, comp: string): BlockTypeMeta {
  if (BLOCK_TYPE_DENY.test(comp)) throw new CmsError(`Block type "${comp}" is not available to the agent.`, 403);
  const meta = metaOf(comp);
  if (!meta) throw new CmsError(`Unknown block type "${comp}". Call list_block_types first.`, 400);
  if (!kindTakes(uid, comp)) throw new CmsError(`"${comp}" blocks cannot be stored on ${uid}. Call list_block_types with uid "${uid}" for the block types it takes.`, 400);
  return meta;
}
/** Builds one full block object from a model-supplied {comp, fields} pair —
 * validated against the real catalog and merged onto that type's own `def`
 * template (same shape VisualBuilder.tsx's own add()/addAt() construct),
 * rather than trusting the model to hand-assemble a byte-perfect block. */
function buildBlock(uid: string, comp: string, fields: Record<string, any>): Record<string, any> {
  const meta = assertBlockType(uid, comp);
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new CmsError("fields must be an object", 400);
  const block = { __component: comp, ...JSON.parse(JSON.stringify(meta.def || {})), ...fields };
  // `fields` goes on last, so a field named like the type would replace it after the checks above: `__component` as
  // the Builder and Strapi read it, `type` as a template's dialect stores it (blockDialect.ts's toWire lets a `type`
  // among the fields win). A richtext block came out as block.embed that way. No block type has a field of either
  // name (tests/agent-tools.test.ts holds the catalog to that), so nothing real is refused.
  if (block.__component !== comp) throw new CmsError(`fields cannot change the block's type: leave "__component" out, or give "${comp}".`, 400);
  if (Object.hasOwn(block, "type")) throw new CmsError(`"type" is not a field of any block. The block's type is its comp, "${comp}".`, 400);
  assertSafeBlockContent(block);
  return block;
}
/** One block of a list the model wrote whole, held to what buildBlock holds a block it builds. Such a block names its
 * own type, so every name it carries is checked: `__component`, and in a template's dialect the `type` it is stored
 * under. Elsewhere a `type` is refused, since no block has such a field and a reader may take it for the type
 * (governance.ts's hasEmbedBlock does). */
function assertWrittenBlock(ctx: AgentRunContext, uid: string, b: any): void {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new CmsError("a block must be an object.", 400);
  const dialect = dialectOf(ctx);
  const comps: string[] = [];
  for (const key of ["__component", "type"] as const) {
    if (!Object.hasOwn(b, key)) continue;
    const name = b[key];
    if (typeof name !== "string" || !name) throw new CmsError(`"${key}" must name the block's type.`, 400);
    if (key === "__component") comps.push(name);
    else if (isTemplateDialect(dialect)) comps.push(builderType(name, dialect));
    else throw new CmsError(`"type" is not a field of any block. A block's type is its "__component".`, 400);
  }
  if (!comps.length) throw new CmsError(`the block names no type. Give its "__component", a comp from list_block_types.`, 400);
  for (const comp of comps) assertBlockType(uid, comp);
  assertSafeBlockContent(b);
}
/** A page's sections are meant to go through insert_blocks/replace_block, which build each one. write_draft_fields and
 * create_draft_entry take any field though, a page's blocks included, and pass the value on as it is. So a list of
 * blocks written through them is held to the same checks, block by block (assertWrittenBlock), in every field of the
 * page that holds blocks: otherwise the block the agent may not insert goes in as a field instead.
 *
 * Every block of the list has to pass, the ones already on the page too, because nothing here can tell which the model
 * left as they were. A page holding a block the agent may not write (a person's Custom Code block, say) is therefore
 * changed through the block tools, which leave the other blocks alone. */
function assertPageBlockFields(ctx: AgentRunContext, uid: string, fields: Record<string, any>): void {
  if (!Object.hasOwn(PAGE_BLOCK_FIELDS, uid)) return;
  // WordPress keeps a page's blocks in ACF fields, and its adapter sends a caller's own `acf` object on as it is
  // (lib/cms/wordpress.ts's splitAcfFields moves the named fields into one and leaves any other key alone). That
  // object would carry `blocks` past the checks below, so the agent gives a page's fields by their own names.
  if (uid.startsWith("wp:") && Object.hasOwn(fields, "acf")) {
    throw new CmsError(`"acf" is not a field of a page. Give the page's fields by their own names, as get_content_type_schema lists them.`, 400);
  }
  for (const key of PAGE_BLOCK_FIELDS[uid]) {
    if (!Object.hasOwn(fields, key) || fields[key] == null) continue;
    const blocks = fields[key];
    if (!Array.isArray(blocks)) throw new CmsError(`"${key}" must be a list of blocks.`, 400);
    blocks.forEach((b, i) => {
      try {
        assertWrittenBlock(ctx, uid, b);
      } catch (e) {
        if (!(e instanceof CmsError)) throw e;
        const blockTools = key === "blocks" ? " To change one block of a page and leave the others as they are, use insert_blocks, replace_block or remove_block." : "";
        throw new CmsError(`${key}[${i}]: ${e.message}${blockTools}`, e.status);
      }
    });
  }
}
/** translate_fields's CAND list only ever matched Page/Landing's own
 * `title` — everything else a Visual Builder page actually says lives
 * inside `blocks[]`, so "translate this page" translated almost nothing.
 * Walks each block's own field list from blockCatalog.ts (metaOf) — the
 * SAME registry buildBlock() above uses, not a second copy — and returns
 * translatable string values keyed "blocks.<index>.<field>". Deliberately
 * shallow: only the top-level fields metaOf lists, not nested item arrays
 * (e.g. feature-grid's items[].title) — a real gap, left for later rather
 * than silently claimed as complete. `code` fields (block.embed's raw
 * html) are never translated — that's script content, not copy. */
export function extractBlockTranslatable(blocks: any[]): Record<string, string> {
  const out: Record<string, string> = {};
  blocks.forEach((b, i) => {
    const meta = metaOf(b?.__component);
    if (!meta) return;
    for (const f of meta.fields || []) {
      if ((f as any).code) continue;
      const v = b[f.k];
      if (typeof v === "string" && v.trim()) out[`blocks.${i}.${f.k}`] = v;
    }
  });
  return out;
}
/** The inverse of extractBlockTranslatable — writes translated values back
 * onto a copy of the builder-shape blocks array at the same paths. */
export function applyBlockTranslations(blocks: any[], translated: Record<string, string>): any[] {
  const next = blocks.map((b) => ({ ...b }));
  for (const [path, v] of Object.entries(translated)) {
    const m = /^blocks\.(\d+)\.(.+)$/.exec(path);
    if (!m) continue;
    const i = Number(m[1]);
    if (next[i]) next[i][m[2]] = v;
  }
  return next;
}
/** A page-version snapshot BEFORE the agent's own edit — the exact same
 * safety net VisualBuilder.tsx's own saveVersion() creates before a human's
 * save, labelled so it's identifiable in the History panel. Never blocks
 * the real edit it's protecting if the snapshot itself fails. */
async function snapshotPageVersion(ctx: AgentRunContext, uid: string, id: string, title: string, blocks: any[]): Promise<void> {
  try {
    await cmsOf(ctx).create(PAGE_VERSION_UID, {
      documentRef: id, contentType: uid, tenantKey: ctx.tenantKey,
      label: "agent:" + ctx.runId, data: { title, blocks },
    });
  } catch { /* best-effort safety net, not a precondition for the edit */ }
}
const MAX_BLOCKS_RETURNED = 40;

// The level a tool's own `mode` requires to be OFFERED to the model at all.
// "draft" tools still get downgraded to a proposal at exactly "suggest" (or
// whenever the client's own context says an editor is open — applyLocally)
// — see shouldPropose() below; MODE_MIN_LEVEL only gates whether the tool
// exists in this turn's tool list in the first place.
const MODE_MIN_LEVEL: Record<ToolMode, "read" | "suggest" | "draft_submit"> = {
  read: "read", draft: "suggest", submit: "draft_submit",
};

// Defense in depth — checked again here even though no tool in this
// registry implements any of these, so a future tool addition can't
// accidentally reintroduce one without this also being edited (and reviewed).
const DENY_NAME = /publish|unpublish|delete|remove_entry|permission|role|token|rebuild|tenant/i;

function titleOf(e: any): string {
  return e?.title || e?.name || e?.subject || e?.question || e?.heading || "";
}
function bodyOf(e: any): string {
  return [e?.body, e?.content, e?.answer, e?.description].find((x) => typeof x === "string") || "";
}

/** A draft-mode tool writes for real only at "draft"/"draft_submit" AND when
 * no editor holds unsaved local state for this exact target — otherwise the
 * caller (client) gets a proposal back to apply itself. See
 * AgentContextRef's own doc comment in types.ts for why applyLocally exists. */
function shouldPropose(ctx: AgentRunContext): boolean {
  if (ctx.level === "suggest") return true;
  const ref = ctx.ref;
  return (ref.kind === "page" || ref.kind === "entry") && Boolean(ref.applyLocally);
}

// Strapi's real uids are always "api::<singular>.<singular>"; WordPress's
// are always "wp:<slug>". Cheap, no network call — but it catches a real
// failure mode found live: the model sees list_content_types return
// {"uid":"api::page.page", ...} and then, on the very next call, guesses a
// SHORTENED form ("page") for search_content instead of copying the exact
// string. Without this check that reaches Strapi and 404s with a bare "list
// failed" — no signal for what went wrong — and the model just keeps
// guessing different short forms turn after turn (observed: 8 guesses in a
// row — "page", "pages", "site_page", "web_page", "gov_page",
// "content_page" — before the run gave up, having never once retried
// list_content_types' own exact string it already had). This message is
// specific enough that the model corrects on the very next turn instead.
const CONTENT_TYPE_UID_RE = /^(api::[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*|wp:[a-z][a-z0-9-]*)$/;
function assertContentTypeAllowed(ctx: AgentRunContext, uid: string) {
  if (!CONTENT_TYPE_UID_RE.test(uid)) {
    throw new CmsError(
      `"${uid}" is not a valid content-type uid. Use the EXACT "uid" string a prior list_content_types call returned (e.g. "api::page.page", "api::landing.landing", "wp:page") — never a shortened, guessed, or pluralized form.`,
      400
    );
  }
  if (ctx.allowedContentTypes && !ctx.allowedContentTypes.includes(uid)) {
    throw new CmsError(`The agent is not allowed to work with ${uid} in this workspace.`, 403);
  }
  // Studio's own records (page versions, the search index, the A/B counters, the payment ledger, the workspace registry, ...) are no
  // content. With no list of allowed types (the default) any uid a model named got as far as governed.*, which scopes or refuses each
  // of them too; this is the one place that says the agent does not take them from a model's words at all (tests/agent-path-scope.test.ts).
  // The agent's own page snapshot and review filing name their types themselves (cmsOf(ctx).create below) and do not come through here.
  if (isStudioRecordType(uid)) {
    throw new CmsError(`${uid} holds Studio's own records, not content: the agent does not work with it.`, 403);
  }
}

const TOOLS: ToolDef[] = [
  {
    name: "list_content_types",
    mode: "read",
    description: "List the content types (SCOPED for this tenant's engine) the agent can read or write in this workspace. Pass each uid to other tools exactly as returned.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async run(ctx) {
      const types = await cmsOf(ctx).listContentTypes(ctx.tenantKey || "");
      const allowed = ctx.allowedContentTypes ? types.filter((t) => ctx.allowedContentTypes!.includes(t.uid)) : types;
      return { summary: `${allowed.length} content type(s)`, data: allowed };
    },
  },
  {
    name: "get_content_type_schema",
    mode: "read",
    description: "Get the exact fields of one content type: type, whether required, allowed values, length limits, and whether you may set each field. Call it before creating entries of a type you have not created in this conversation, instead of reading existing entries to guess field shapes.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid"],
      properties: { uid: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      const schema = await cmsOf(ctx).contentTypeSchema(args.uid);
      if (!schema) throw new CmsError(`Unknown content type "${args.uid}". Use an exact uid from list_content_types.`, 404);
      const required = schema.fields.filter((f) => f.required).map((f) => f.name);
      return { summary: `${schema.fields.length} field(s)` + (required.length ? `; required: ${required.join(", ")}` : ""), data: schema };
    },
  },
  {
    name: "search_content",
    mode: "read",
    description: "Search or list entries of one content type by keyword. Returns lightweight summaries (id, title, updatedAt), not full bodies.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid"],
      properties: { uid: { type: "string" }, q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 20 } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      const { data, total } = await cmsOf(ctx).list<any>(args.uid, { q: args.q, pageSize: Math.min(Number(args.limit) || 10, 20) });
      const rows = data.map((e: any) => ({ id: String(e.documentId ?? e.id), title: titleOf(e) || "(untitled)", updatedAt: e.updatedAt || null }));
      return { summary: `${rows.length} of ${total} match(es)`, data: rows };
    },
  },
  {
    name: "get_entry",
    mode: "read",
    description: "Fetch one entry in full by id.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id"],
      properties: { uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.locale });
      if (!e) throw new CmsError("Entry not found", 404);
      const readable: Record<string, any> = {};
      for (const [k, v] of Object.entries(e)) {
        if (typeof v === "string" && v.length > 4000) { readable[k] = untrustedBlock(`entry:${args.uid}:${args.id}:${k}`, v); continue; }
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) readable[k] = v;
      }
      return { summary: titleOf(e) || String(args.id), data: readable };
    },
  },
  {
    name: "audit_entry",
    mode: "read",
    description: "Run accessibility / SEO / freshness / PDPA checks against one entry. Read-only.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id"],
      properties: { uid: { type: "string" }, id: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      const e: any = await cmsOf(ctx).get(args.uid, args.id);
      if (!e) throw new CmsError("Entry not found", 404);
      const findings = auditEntry({
        title: titleOf(e), body: bodyOf(e),
        meta: e.seoDescription || e.excerpt || e.description || e.metaDescription || "",
        updatedAt: e.updatedAt,
      });
      return { summary: findings.length ? `${findings.length} finding(s)` : "No issues found", data: findings };
    },
  },
  {
    name: "write_draft_fields",
    mode: "draft",
    description: "Write field values onto an entry as a DRAFT. When an editor is already open for this exact entry, or the agent's level is \"suggest\", this returns a proposal for a human to apply instead of writing directly. On a content type with a real per-locale copy (check get_content_type_schema's `localized`), passing a `locale` this entry doesn't have yet CREATES that locale (e.g. add an English version of an existing Thai page) — call this once with at least `title` before insert_blocks can add that locale's blocks. A page's sections go through insert_blocks, replace_block and remove_block: a list of blocks written here as a field is held to the same rules, every block of it.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id", "fields"],
      properties: { uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" }, fields: { type: "object" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      if (!args.fields || typeof args.fields !== "object" || Array.isArray(args.fields)) throw new CmsError("fields must be an object", 400);
      assertPageBlockFields(ctx, args.uid, args.fields);
      const proposal: AgentProposal = {
        id: randomUUID(), kind: "fields", target: { uid: args.uid, id: args.id, locale: args.locale },
        title: "Field changes", fields: args.fields,
      };
      if (shouldPropose(ctx)) return { summary: `Proposed ${Object.keys(args.fields).length} field change(s)`, proposal };
      await cmsOf(ctx).update(args.uid, args.id, args.fields, { locale: args.locale });
      return { summary: `Wrote ${Object.keys(args.fields).length} field(s) as a draft`, data: { uid: args.uid, id: args.id } };
    },
  },
  {
    name: "create_draft_entry",
    mode: "draft",
    description: "Create a new entry as a DRAFT (never published). For a content type you have not created in this conversation, call get_content_type_schema first. Downgrades to a proposal under the same rules as write_draft_fields. For a page, create it first and add its sections with insert_blocks: a list of blocks given here is held to the same rules, every block of it.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "fields"],
      properties: { uid: { type: "string" }, fields: { type: "object" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      if (!args.fields || typeof args.fields !== "object" || Array.isArray(args.fields)) throw new CmsError("fields must be an object", 400);
      assertPageBlockFields(ctx, args.uid, args.fields);
      if (shouldPropose(ctx)) {
        return {
          summary: "Proposed a new draft entry",
          proposal: { id: randomUUID(), kind: "fields", target: { uid: args.uid, id: "" }, title: titleOf(args.fields) || "New entry", fields: args.fields },
        };
      }
      const created: any = await cmsOf(ctx).create(args.uid, args.fields);
      return { summary: `Created a draft ${args.uid}`, data: { uid: args.uid, id: String(created?.documentId ?? created?.id ?? "") } };
    },
  },
  {
    name: "translate_fields",
    mode: "draft",
    description: "Translate an entry's text fields into another locale, including a page's own blocks[] content (headings, body text, CTA labels — not nested item-grid text yet). Never writes the entry directly — files a translation review a human applies from the Reviews board (or, at \"suggest\" level, returns a preview only).",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id", "targetLocale"],
      properties: { uid: { type: "string" }, id: { type: "string" }, sourceLocale: { type: "string" }, targetLocale: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      // Applying a translation review calls update(uid, id, fields, {locale})
      // (ReviewBoard.tsx's applyTranslation) — on a content type with no real
      // per-locale copy (Strapi's i18n plugin off, e.g. Page/Landing, which
      // Visual Builder pages use) that just overwrites the SAME single entry
      // instead of writing a second-language version. Refuse up front rather
      // than let a human "Apply" a translation that destroys the original.
      const schema = await cmsOf(ctx).contentTypeSchema(args.uid);
      if (!schema?.localized) {
        throw new CmsError(`"${args.uid}" has no separate per-locale copy (i18n isn't enabled for it), so a translation would overwrite the only copy instead of adding a second language. Create a new, separate entry with the translated content instead.`, 422);
      }
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.sourceLocale });
      if (!e) throw new CmsError("Entry not found", 404);
      const CAND = ["title", "name", "subject", "question", "categoryLabel", "excerpt", "summary", "description", "answer", "body", "content"];
      const source: Record<string, string> = {};
      for (const k of CAND) { const v = e[k]; if (typeof v === "string" && v.trim()) source[k] = v; }
      // Page/Landing's own real content lives in blocks[], not the flat CAND
      // list above (their only CAND match is `title`) — walk it too, in the
      // SAME builder shape get_page_blocks/insert_blocks use, keyed
      // "blocks.<index>.<field>" so it round-trips through one flat
      // translation call alongside the plain fields above.
      const blockList = Array.isArray(e.blocks) ? toBuilder(e.blocks, dialectOf(ctx)) : null;
      if (blockList) Object.assign(source, extractBlockTranslatable(blockList));
      if (!Object.keys(source).length) throw new CmsError("No translatable text fields on this entry", 422);
      const langName = String(args.targetLocale).toLowerCase().startsWith("en") ? "English" : "Thai";
      const out = await structured<{ fields: Record<string, string> }>({
        system: `You are a professional translator for public-sector web content. Translate each field value into ${langName}, preserving meaning, a formal public-sector tone, and any HTML tags exactly. Do NOT translate proper nouns or acronyms. Return the same JSON keys with translated values only.`,
        prompt: "Translate these fields to " + langName + ":\n" + JSON.stringify(source),
        schema: { type: "object", additionalProperties: false, required: ["fields"], properties: { fields: { type: "object", additionalProperties: { type: "string" } } } },
        cache: true,
      }).catch(() => null);
      const translated: Record<string, string> = {};
      for (const k of Object.keys(source)) { const v = out?.fields?.[k]; if (typeof v === "string" && v.trim()) translated[k] = v; }
      if (!Object.keys(translated).length) throw new CmsError("Translation produced nothing usable", 502);
      // Reassemble: plain top-level keys go straight onto `fields`; any
      // "blocks.N.key" entries get folded back into a real blocks[] array
      // (wire shape, via toWire) as a single `fields.blocks` value — a
      // translation review's payload has to be a normal fields object
      // ReviewBoard.tsx's applyTranslation can update() with directly, not
      // the dotted intermediate shape used only for the LLM round trip.
      const fields: Record<string, any> = {};
      const blockTranslations: Record<string, string> = {};
      for (const [k, v] of Object.entries(translated)) {
        if (k.startsWith("blocks.")) blockTranslations[k] = v; else fields[k] = v;
      }
      if (blockList && Object.keys(blockTranslations).length) {
        fields.blocks = toWire(applyBlockTranslations(blockList, blockTranslations), dialectOf(ctx));
      }
      if (ctx.level === "suggest") {
        return {
          summary: `Translated ${Object.keys(translated).length} field(s) to ${args.targetLocale} (preview only)`,
          proposal: { id: randomUUID(), kind: "fields", target: { uid: args.uid, id: args.id, locale: args.targetLocale }, title: "Translation preview", fields },
        };
      }
      const title = "[" + String(args.targetLocale).toUpperCase() + "] " + (source.title || source.name || args.id.slice(0, 8));
      await cmsOf(ctx).create(REVIEW_UID, {
        documentRef: args.id, contentType: args.uid, title, stage: "in_review", kind: "translation",
        requestedBy: ctx.user.email || "agent",
        note: "Agent draft translation -> " + args.targetLocale + ". Review, then Apply to write the " + args.targetLocale + " locale.",
        payload: { targetLocale: args.targetLocale, sourceLocale: args.sourceLocale || "", fields },
        history: [{ to: "in_review", by: ctx.user.email || "agent", at: new Date().toISOString() }],
      });
      return { summary: `Filed a translation review for ${args.targetLocale}`, data: { uid: args.uid, id: args.id, targetLocale: args.targetLocale } };
    },
  },
  {
    name: "submit_for_review",
    mode: "submit",
    description: "Submit an entry for human review. This is the ONLY way content the agent touched can move toward publish — the agent itself can never publish.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id"],
      properties: { uid: { type: "string" }, id: { type: "string" }, title: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      const title = args.title || args.id.slice(0, 8);
      const entry = { from: "draft", to: "in_review", by: ctx.user.email || "agent", at: new Date().toISOString() };
      const created: any = await cmsOf(ctx).create(REVIEW_UID, {
        documentRef: args.id, contentType: args.uid, title, stage: "in_review", requestedBy: ctx.user.email || "agent", history: [entry],
      });
      return { summary: "Submitted for review", data: { reviewId: String(created?.documentId ?? created?.id ?? "") } };
    },
  },

  // ---- page-building tools ----
  {
    name: "list_block_types",
    mode: "read",
    description: "List the page-section block types available for this workspace's own site design, each with a sample field shape. Pass the page's content type as `uid`: a landing takes fewer block types than a page, and the list then holds only the ones that page can store. Without `uid` the list is for the page open in the editor, when there is one. Call this before insert_blocks/replace_block if you don't already know which block types exist.",
    parameters: {
      type: "object", additionalProperties: false,
      properties: { uid: { type: "string", description: "The page's content type, exactly as list_content_types returned it." } },
    },
    async run(ctx, args) {
      if (args.uid !== undefined) { assertContentTypeAllowed(ctx, args.uid); assertPageUid(args.uid); }
      // The page's kind: the one named, else the open page's. The builder's palette narrows by it the same way.
      const uid: string | undefined = args.uid ?? (ctx.ref.kind === "page" ? ctx.ref.uid : undefined);
      const types = typesFor(ctx.dialect, uid);
      const data = types.map((ty: any) => ({ comp: ty.comp, category: ty.cat, sampleFields: ty.def }));
      return { summary: `${data.length} block type(s) for "${ctx.dialect}"` + (uid ? ` on ${uid}` : ""), data };
    },
  },
  {
    name: "get_page_blocks",
    mode: "read",
    description: "Read a page's current blocks (sections) in order, each with its index and field values. Use the index to target replace_block/remove_block.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id"],
      properties: { uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      assertPageUid(args.uid);
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.locale });
      if (!e) throw new CmsError("Page not found", 404);
      const blocks = toBuilder((e.blocks ?? []) as any[], dialectOf(ctx)).map((b: any, index: number) => ({ index, ...b }));
      const truncated = blocks.length > MAX_BLOCKS_RETURNED;
      return {
        summary: `${blocks.length} block(s)` + (truncated ? ` (showing first ${MAX_BLOCKS_RETURNED})` : ""),
        data: { title: titleOf(e), blocks: truncated ? blocks.slice(0, MAX_BLOCKS_RETURNED) : blocks },
      };
    },
  },
  {
    name: "insert_blocks",
    mode: "draft",
    description: "Insert one or more new blocks (sections) into a page at a given position. Provide each block's type (from list_block_types, called with this page's uid) and field values — fields you don't set get that type's own sensible defaults. When an editor is already open for this exact page, this returns a proposal for a human to apply instead of writing directly. `locale` must already exist for this page (write_draft_fields creates a new locale; this tool never does) — it fails with \"Page not found\" otherwise.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id", "at", "blocks"],
      properties: {
        uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" },
        at: { type: "integer", minimum: 0, description: "Position to insert at — 0 inserts before the first existing block." },
        blocks: {
          type: "array", minItems: 1, maxItems: 6,
          items: { type: "object", additionalProperties: false, required: ["comp"], properties: { comp: { type: "string" }, fields: { type: "object" } } },
        },
      },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      assertPageUid(args.uid);
      const newBlocks = args.blocks.map((b: any) => buildBlock(args.uid, b.comp, b.fields || {}));
      if (shouldPropose(ctx)) {
        return {
          summary: `Proposed inserting ${newBlocks.length} block(s) at position ${args.at}`,
          proposal: { id: randomUUID(), kind: "blocks", target: { uid: args.uid, id: args.id, locale: args.locale }, title: `Insert ${newBlocks.length} block(s)`, blocks: newBlocks, at: args.at },
        };
      }
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.locale });
      if (!e) throw new CmsError("Page not found", 404);
      const current = toBuilder((e.blocks ?? []) as any[], dialectOf(ctx));
      const at = Math.max(0, Math.min(args.at, current.length));
      const next = [...current.slice(0, at), ...newBlocks, ...current.slice(at)];
      await snapshotPageVersion(ctx, args.uid, args.id, titleOf(e), current);
      await cmsOf(ctx).update(args.uid, args.id, { blocks: toWire(next, dialectOf(ctx)) }, { locale: args.locale });
      return { summary: `Inserted ${newBlocks.length} block(s) at position ${at}`, data: { uid: args.uid, id: args.id } };
    },
  },
  {
    name: "replace_block",
    mode: "draft",
    description: "Replace one existing block on a page (by its index from get_page_blocks) with a new block, of a type list_block_types gives for this page's uid.",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id", "index", "comp"],
      properties: { uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" }, index: { type: "integer", minimum: 0 }, comp: { type: "string" }, fields: { type: "object" } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      assertPageUid(args.uid);
      const newBlock = buildBlock(args.uid, args.comp, args.fields || {});
      if (shouldPropose(ctx)) {
        return {
          summary: `Proposed replacing block ${args.index}`,
          proposal: { id: randomUUID(), kind: "blocks", target: { uid: args.uid, id: args.id, locale: args.locale }, title: `Replace block ${args.index}`, blocks: [newBlock], replace: args.index },
        };
      }
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.locale });
      if (!e) throw new CmsError("Page not found", 404);
      const current = toBuilder((e.blocks ?? []) as any[], dialectOf(ctx));
      if (args.index < 0 || args.index >= current.length) throw new CmsError(`No block at index ${args.index} (page has ${current.length}).`, 400);
      const next = current.map((b: any, i: number) => (i === args.index ? newBlock : b));
      await snapshotPageVersion(ctx, args.uid, args.id, titleOf(e), current);
      await cmsOf(ctx).update(args.uid, args.id, { blocks: toWire(next, dialectOf(ctx)) }, { locale: args.locale });
      return { summary: `Replaced block ${args.index}`, data: { uid: args.uid, id: args.id } };
    },
  },
  {
    name: "remove_block",
    mode: "draft",
    description: "Remove one existing block from a page by its index (from get_page_blocks).",
    parameters: {
      type: "object", additionalProperties: false, required: ["uid", "id", "index"],
      properties: { uid: { type: "string" }, id: { type: "string" }, locale: { type: "string" }, index: { type: "integer", minimum: 0 } },
    },
    async run(ctx, args) {
      assertContentTypeAllowed(ctx, args.uid);
      assertPageUid(args.uid);
      if (shouldPropose(ctx)) {
        return {
          summary: `Proposed removing block ${args.index}`,
          proposal: { id: randomUUID(), kind: "blocks", target: { uid: args.uid, id: args.id, locale: args.locale }, title: `Remove block ${args.index}`, blocks: [], replace: args.index },
        };
      }
      const e: any = await cmsOf(ctx).get(args.uid, args.id, { locale: args.locale });
      if (!e) throw new CmsError("Page not found", 404);
      const current = toBuilder((e.blocks ?? []) as any[], dialectOf(ctx));
      if (args.index < 0 || args.index >= current.length) throw new CmsError(`No block at index ${args.index} (page has ${current.length}).`, 400);
      const next = current.filter((_: any, i: number) => i !== args.index);
      await snapshotPageVersion(ctx, args.uid, args.id, titleOf(e), current);
      await cmsOf(ctx).update(args.uid, args.id, { blocks: toWire(next, dialectOf(ctx)) }, { locale: args.locale });
      return { summary: `Removed block ${args.index}`, data: { uid: args.uid, id: args.id } };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Tool list offered to the model THIS turn — filtered by the resolved level
 * and the tenant/role's own allowlist, so a disallowed tool is never even
 * visible to the model, not just rejected if called. */
export function availableTools(ctx: AgentRunContext) {
  return TOOLS.filter((t) => {
    if (DENY_NAME.test(t.name)) return false; // unreachable given the registry above, kept as a real assertion, not a comment
    if (!levelAtLeast(ctx.level, MODE_MIN_LEVEL[t.mode])) return false;
    if (ctx.allowedTools && !ctx.allowedTools.includes(t.name)) return false;
    return true;
  });
}

export function toolSpecs(ctx: AgentRunContext) {
  return availableTools(ctx).map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/** Whether a tool can change content. The engine records a write as started
 * before running it, so a crash mid-write is reported to the model as an
 * unknown outcome instead of being retried blindly. */
export function toolIsWrite(name: string): boolean {
  const t = TOOL_BY_NAME.get(name);
  return Boolean(t && t.mode !== "read");
}

const MAX_RESULT_BYTES = 8 * 1024;
export function capResult(s: string): string {
  return s.length > MAX_RESULT_BYTES ? s.slice(0, MAX_RESULT_BYTES) + "\n…(truncated)" : s;
}

// Strapi's validation message says what was wrong; it doesn't say where the
// model can find what's right (bug 4: the model moved on to another content
// type instead of fixing the fields).
const SCHEMA_HINT_TOOLS = new Set(["create_draft_entry", "write_draft_fields"]);
function withSchemaHint(name: string, args: Record<string, any>, e: CmsError): string {
  const status = e.status ?? 0;
  if (!SCHEMA_HINT_TOOLS.has(name) || (status !== 400 && status !== 422) || typeof args.uid !== "string" || !/ failed: /.test(e.message)) return e.message;
  return `${e.message} — call get_content_type_schema with {"uid":"${args.uid}"} for the exact fields and allowed values.`;
}

/** Executes one tool call by name, re-checking everything the tool list was
 * already filtered by (a stale tool list from an earlier turn, or a model
 * hallucinating a disallowed call, must still be caught here — this is the
 * actual enforcement point, availableTools() is only what's offered). */
export async function executeTool(
  ctx: AgentRunContext, name: string, argsJson: string,
): Promise<{ ok: boolean; summary: string; data?: any; proposal?: AgentProposal; retryable?: boolean }> {
  if (DENY_NAME.test(name)) return { ok: false, summary: "This action is not available to the agent." };
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return { ok: false, summary: `Unknown tool "${name}".` };
  if (!levelAtLeast(ctx.level, MODE_MIN_LEVEL[tool.mode])) return { ok: false, summary: "This action requires a higher autonomy level than this workspace has granted the agent." };
  if (ctx.allowedTools && !ctx.allowedTools.includes(name)) return { ok: false, summary: "This tool is not enabled for the agent in this workspace." };
  let args: Record<string, any>;
  try { args = argsJson ? JSON.parse(argsJson) : {}; } catch { return { ok: false, summary: "Malformed tool arguments." }; }
  if (JSON.stringify(args).length > MAX_RESULT_BYTES) return { ok: false, summary: "Tool arguments too large." };
  const problems = validateArgs(tool.parameters, args);
  if (problems.length) return { ok: false, summary: `Invalid arguments for ${name}: ${problems.join("; ")}.` };
  try {
    const r = await tool.run(ctx, args);
    return { ok: true, summary: capResult(r.summary), data: r.data, proposal: r.proposal };
  } catch (e: any) {
    if (e instanceof CmsError) return { ok: false, summary: capResult(withSchemaHint(name, args, e)), retryable: (e.status ?? 0) >= 500 };
    return { ok: false, summary: "Tool failed unexpectedly.", retryable: true };
  }
}
