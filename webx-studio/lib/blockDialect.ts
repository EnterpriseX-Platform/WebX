// A template with a dialect of its own (lib/templatePack.ts) stores a page's
// layout in that dialect — a `type` discriminator + a hand-authored string
// `id` — because that is what the template's own renderer on the public site
// draws, and what that route's merges key on. The Visual Builder's internals
// key on Strapi's `__component` discriminator instead. Translate at the ONE
// seam where the Builder loads and saves a page — nowhere else in either app
// needs to know two dialects exist.
//
// The mapping is purely mechanical (`<template>.<type>`), so a template's
// next block type never needs a change here, and because every standard block
// type is namespaced "block.*", a "<template>.*" prefix can never collide
// with it.
import { BUILT_IN_TEMPLATE, TEMPLATE_PACKS, packOf } from "./templatePack";

/** "gov-portal" (standard blocks), or the id of a template that has a dialect of its own. */
export type Dialect = string;

export const isTemplateDialect = (d: Dialect): boolean => d !== BUILT_IN_TEMPLATE;

/** The first template with a dialect of its own, when there is one: a stand-in until a page's real template is known. */
export const firstTemplateDialect = (): Dialect | undefined => TEMPLATE_PACKS.find((p) => p.dialect)?.id;

/**
 * The block dialect a tenant's pages are stored in, from its publicTemplate.
 * Only a template whose pack says so has its own dialect. Every other
 * template — the built-in one, and templates that draw the same standard
 * "block.*" components in their own design — stores standard blocks, so it
 * edits as "gov-portal". Without this, an unknown template name was taken as
 * a dialect: the palette came up empty and saving would have prefixed every
 * block with the template name.
 */
export function dialectOf(publicTemplate?: string | null): Dialect {
  return publicTemplate && packOf(publicTemplate)?.dialect ? publicTemplate : BUILT_IN_TEMPLATE;
}

// Block type NAMES (the bare `type` string already stored on disk — see
// toBuilder below) that every dialect's own renderer draws identically enough
// for ONE editor-side definition to serve all of them, instead of a
// "<template>.<type>" copy per template (blockCatalog.ts's GENERIC_TYPES):
// field-for-field identical (table/faq/notice) or safely unioned (cta-band,
// where one template's extra `eyebrow` field is harmless as an always-present
// optional field for the others). This is also the fix for a real bug: a
// WordPress session with no single home tenant (a shared admin or scheduler
// account) can't resolve which template's prefix to guess, and a guessed one
// silently misresolved every block of the other template as unrecognized. A
// block whose fields genuinely diverge per template (different field names
// or shapes, not just cosmetic) stays template-prefixed; forcing those into
// one shape would drop a field a template needs or risk a stored-field-name
// mismatch.
export const GENERIC_WP_TYPES = new Set(["table", "faq", "notice", "cta-band"]);

/** The Builder's name for a block type as a template's dialect stores it: a shared type keeps its bare name, one of the
 * template's own gets the template's prefix. */
export const builderType = (type: string, template: Dialect): string => (GENERIC_WP_TYPES.has(type) ? type : template + "." + type);

// `template` defaults to "gov-portal" everywhere it's read in VisualBuilder,
// so both functions below are the identity for every workspace on standard
// blocks even if called unconditionally — that's the safety property this
// whole design leans on: nothing about the built-in path can regress.
export function toBuilder(blocks: any[], template: Dialect): any[] {
  if (!isTemplateDialect(template) || !Array.isArray(blocks)) return blocks || [];
  return blocks.map(({ type, ...rest }) => ({
    __component: builderType(type, template),
    ...rest,
  }));
}

export function toWire(blocks: any[], template: Dialect): any[] {
  if (!isTemplateDialect(template) || !Array.isArray(blocks)) return blocks || [];
  const prefix = template + ".";
  return blocks.map(({ __component, ...rest }) => {
    const c = String(__component || "");
    // `type` first in the object so the stored JSON stays diffable against
    // the template's own content files it was first written from.
    return { type: c.startsWith(prefix) ? c.slice(prefix.length) : c, ...rest };
  });
}
