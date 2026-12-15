// What an edition chooses for the public site, as opposed to what a tenant's content says: which workspace is at "/",
// the words and pictures the built-in template ("gov-portal") shows where the CMS gives it nothing, the picture of a
// tenant that has no logo, and the key of a visitor's light/dark choice. Each value is plain data.
//
// The values come from "@edition/defaults" (tsconfig.json): lib/enterprise/defaults.ts when this edition has one, which
// the compiler tries first, else lib/community/defaults.ts, which is neutral and is the one in the Community repository.
import defaults from "@edition/defaults";

export type EditionDefaults = {
  /** The workspace whose pages are at "/" when the deployment names none (WEBX_DEFAULT_TENANT); "" for the first one created. */
  rootTenant: string;
  /** The tenants a build uses when the CMS answers that it has none yet (a fresh install). */
  fallbackTenants: { key: string; publicTemplate?: string }[];
  /** The key under which a visitor's light/dark choice is kept in the browser. */
  themeKey: string;
  /** The picture of a tenant that has no logo of its own (header, footer, mobile menu). */
  logo: string;
  /**
   * What the built-in template's home page shows where a workspace has no `home-blocks` page and the CMS leaves a text of
   * the hero empty, and the hero's search box. `null`: nothing is made up, and the hero shows only what the CMS has.
   */
  hero: {
    slides: string[];
    kicker: string;
    headingLine1: string;
    headingAccent: string;
    lead: string;
    searchPlaceholder: string;
  } | null;
  /** The figures band of that home page. Empty: no band. */
  stats: { icon: string; value: string; label: string }[];
  /**
   * What a block of the built-in template shows where it leaves a text empty, by "<block>.<field>". Studio's template
   * packs give the same keys (webx-studio/lib/templatePack.ts, `texts`), so its preview and this renderer agree.
   */
  texts: Record<string, string>;
};

export const edition: EditionDefaults = defaults;

/** A text of the built-in template where a block leaves one empty. */
export const textOf = (key: string): string => edition.texts[key] ?? "";

/**
 * The workspace whose public pages are at "/" (every other workspace's are at "/<key>"): the one WEBX_DEFAULT_TENANT
 * names, else this edition's own, else none, and then "/" shows the first workspace created (getRootTenantKey in cms.ts)
 * and every workspace also has its own address. The CMS (strapi-cms/src/utils/default-tenant.ts) and the control plane
 * use the same environment variable. next.config.mjs hands it to the browser's bundle too.
 */
export const rootTenantKey = (): string => String(process.env.WEBX_DEFAULT_TENANT || "").trim().toLowerCase() || edition.rootTenant;
