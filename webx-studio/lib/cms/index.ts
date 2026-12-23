// Single swap point: every component imports `cms` from here. This is the
// browser client hitting WebX's own governed /api/cms/* routes (see
// lib/cms/governance.ts) — never lib/cms/strapi.ts directly, which is
// server-only and has exactly one caller, governance.ts.
import { browserAdapter } from "./browser-client";
import type { BrowserCmsAdapter } from "./types";

export const cms: BrowserCmsAdapter = browserAdapter;
export { CmsError } from "./types";
export type { CmsAdapter, BrowserCmsAdapter, EntryQuery, EntryList, ContentTypeInfo, MediaAsset, CurrentUser, AdminUser, NewUserInput, RemoveUserResult } from "./types";
