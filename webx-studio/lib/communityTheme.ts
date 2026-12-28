// Community's own theme: dark unless the person chose light, remembered in this browser. The Enterprise frame keeps its own
// choice (components/enterprise/theme.ts) and hands this one back when a person moves to a Community workspace.
export type CommunityTheme = "dark" | "light";
export const COMMUNITY_THEME_KEY = "webx_theme";

export function savedCommunityTheme(): CommunityTheme {
  try {
    return localStorage.getItem(COMMUNITY_THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function rememberCommunityTheme(theme: CommunityTheme): void {
  try {
    localStorage.setItem(COMMUNITY_THEME_KEY, theme);
  } catch {
    /* storage refused (a private window): the choice lasts until the page is left */
  }
}

/** Runs from the page the server sends, before the first paint, so a light choice never shows dark for a moment. */
export const COMMUNITY_THEME_BOOT = `(function(h){try{h.setAttribute("data-theme",localStorage.getItem("${COMMUNITY_THEME_KEY}")==="light"?"light":"dark")}catch(e){}})(document.documentElement)`;
