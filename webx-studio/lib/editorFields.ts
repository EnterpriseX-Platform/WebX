// Which of an entry's fields the entry editor (components/EntryEditor.tsx) offers an editor to type into, and as what.
// Pure, so the rules are tested (tests/editor-fields.test.ts): the editor offers every text and number field an entry has, so
// a key an engine puts on an entry that is not a field it stores would be offered as one, and what was typed there lost.

export type FieldKind = "input" | "textarea" | "rich";
export type EditorField = { key: string; value: string; initial: string; kind: FieldKind; options?: string[]; required?: boolean };
/** A content type's attribute as the engine lists it (GET _types / schema.listContentTypes): what the form needs of it. */
export type FieldAttribute = { type?: string; required?: boolean; enum?: unknown };

/** Keys the engine fills in itself: never offered. */
export const SYS = new Set([
  "id", "documentId", "createdAt", "updatedAt", "publishedAt", "locale", "status",
  "createdBy", "updatedBy", "localizations", "strapi_stage", "strapi_assignee",
]);
const RICH = new Set(["body", "content", "contentHtml"]);
const LONG = new Set(["excerpt", "description", "answer", "summary", "detail"]);
const KIND_ORDER: FieldKind[] = ["input", "textarea", "rich"];
// Attribute types typed as text in the form. Relations, media, components, dynamic zones, JSON and booleans have editors of their
// own (or none), so an entry's value for one of them, such as the Rust engine's `tenant: 1`, is not offered as text.
const TYPED = new Set(["string", "text", "uid", "enumeration", "email", "date", "datetime", "time", "integer", "biginteger", "decimal", "float", "richtext", "customField"]);
// A bound no content type reaches: a WordPress complaint with an attachment has the most, 13, and a bound of 12 would leave its
// last one (the slug, which comes after the custom fields) unoffered.
const MAX_FIELDS = 20;

/**
 * The entry's text and number fields as the editor offers them: at most 20, plain inputs first, then long text, then rich text.
 *
 * `tenantKey` is the WordPress adapter's own (the workspace the entry's wtenant term names, which governance checks to keep
 * workspaces apart), not a field WordPress stores, so it is offered only for a content type that declares it as an attribute
 * (`declaresTenantKey`: Strapi's page templates, page versions and so on, where it is a real field). Offered for a WordPress
 * entry, it would be an input that WordPress ignores on save.
 */
export function editorFields(
  entry: Record<string, any>,
  opts: { declaresTenantKey?: boolean; attributes?: Record<string, FieldAttribute> } = {},
): EditorField[] {
  const attrs = opts.attributes && typeof opts.attributes === "object" ? opts.attributes : null;
  const typed = (k: string) => !attrs || !attrs[k] || TYPED.has(String(attrs[k].type));
  // With the type's attributes, every field it declares is offered, empty ones too: a new entry carries only what was filled in
  // when it was made, and a required field it lacks (an article's kind) could otherwise never be filled, so never published.
  const declared = attrs ? Object.keys(attrs).filter((k) => !SYS.has(k) && TYPED.has(String(attrs[k]?.type)) && entry[k] == null) : [];
  const fields = [...Object.keys(entry)
    .filter((k) =>
      !SYS.has(k)
      && (k !== "tenantKey" || opts.declaresTenantKey === true)
      && typed(k)
      && (typeof entry[k] === "string" || typeof entry[k] === "number" || (RICH.has(k) && entry[k] == null))), ...declared]
    .filter((k, i, all) => all.indexOf(k) === i)
    .slice(0, MAX_FIELDS)
    .map((k): EditorField => {
      // Phase 10 — ACF number fields (year/order/etc, see wordpress.ts's normalizePost) round-trip as plain JS numbers;
      // editing them as text is fine since WP/ACF coerces a numeric string back on save.
      const v = typeof entry[k] === "number" ? String(entry[k]) : typeof entry[k] === "string" ? (entry[k] as string) : "";
      const a = attrs?.[k];
      const rich = RICH.has(k) || a?.type === "richtext" || (a?.type === "customField" && RICH.has(k));
      const kind: FieldKind = rich ? "rich" : (LONG.has(k) || a?.type === "text" || v.length > 100 || v.includes("\n")) ? "textarea" : "input";
      const options = a?.type === "enumeration" && Array.isArray(a.enum) ? a.enum.filter((o): o is string => typeof o === "string") : undefined;
      return { key: k, value: v, initial: v, kind, ...(options?.length ? { options } : {}), ...(a?.required ? { required: true } : {}) };
    });
  fields.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  return fields;
}
