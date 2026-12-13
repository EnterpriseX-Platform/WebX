// Public templates beyond the built-in one ("gov-portal") come as packs: plain data an edition adds through
// "@edition/templatePacks". The Community edition adds none, so there the built-in template is the only one.
//
// A pack describes one template, by the id a workspace's `publicTemplate` stores. Nothing else in Studio names a pack's
// template: the block catalogue (blockCatalog.ts), the block dialects (blockDialect.ts), the strings (i18n.ts) and the
// Visual Builder's preview all read the packs.
//
// Pure data, with no React and no "use client": the client (the Visual Builder) and the server (the agent's page tools)
// both import it.
import packs from "@edition/templatePacks";
import type { BlockTypeMeta } from "./blockCatalog";

export type TemplatePack = {
  /** The template's id: what a workspace's `publicTemplate` holds. */
  id: string;
  /**
   * A template with a dialect of its own stores a page's blocks under a `type` each (blockDialect.ts) and has block types
   * of its own, `types`. Without one the template draws the standard "block.*" blocks in its own design.
   */
  dialect?: boolean;
  /** The dialect's block types: `comp` is "<id>.<type>", `tpl` and `cat` are the id. */
  types?: BlockTypeMeta[];
  /** The palette's heading over `types`: the key of one of `strings`. */
  categoryLabel?: string;
  /** A template that draws only some of the standard blocks names them, and the palette offers just these. */
  blocks?: string[];
  /** Fields of standard blocks that only some templates draw (blockCatalog.ts marks them `packOnly`): the ones this one does, by block. */
  fields?: Record<string, string[]>;
  /**
   * The public site's route that draws unsaved blocks in the template's own design, by language (`th` when there is no
   * `en`). `canvas`: the route is the editing canvas as well as the preview, and a click on a block there selects it.
   */
  preview?: { th: string; en?: string; canvas?: boolean };
  /** The strings the pack's block types and heading use, as i18n.ts's DICT holds them. */
  strings?: Record<string, { en: string; th: string }>;
  /**
   * What the template's renderer on the public site shows where a block leaves a text empty, by "<block>.<field>": the
   * preview shows the same, and a new block starts with it. A pack may give these for the built-in template, under its id.
   */
  texts?: Record<string, string>;
};

/** The template every workspace has unless it names another, and the dialect of standard blocks. */
export const BUILT_IN_TEMPLATE = "gov-portal";

export const TEMPLATE_PACKS: TemplatePack[] = packs;

export const packOf = (template?: string | null): TemplatePack | undefined => TEMPLATE_PACKS.find((p) => p.id === template);

/** A text of the built-in template's renderer where an edition's pack gives one (`texts`), else this edition's own. */
export const builtInText = (key: string, fallback: string): string => packOf(BUILT_IN_TEMPLATE)?.texts?.[key] ?? fallback;

/** The route that previews a template's pages in a language, when the template has one. */
export function previewPathOf(template?: string | null, locale?: string): string | undefined {
  const p = packOf(template)?.preview;
  return p ? (locale === "en" && p.en) || p.th : undefined;
}
