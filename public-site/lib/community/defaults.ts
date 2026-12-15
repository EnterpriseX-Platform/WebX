// The Community edition's values for lib/edition.ts: nothing is made up. There is no default workspace (the one
// WEBX_DEFAULT_TENANT names, else the first created, is at "/"), no stand-in tenants, no default words or figures on the
// built-in template's home page, and a plain mark for a tenant that has no logo of its own.
import type { EditionDefaults } from "@/lib/edition";

const defaults: EditionDefaults = {
  rootTenant: "",
  fallbackTenants: [],
  themeKey: "webx-theme",
  logo: "/assets/logo-placeholder.svg",
  hero: null,
  stats: [],
  texts: {
    "news-panel.newsTabLabel": "News",
    "video-channel.title": "Video channel",
    "awards.title": "Awards",
    "awards.eyebrow": "",
    "awards.subtitle": "",
    "form.refPlaceholder": "REF-XXX-YYYY-NNNNNN",
  },
};

export default defaults;
