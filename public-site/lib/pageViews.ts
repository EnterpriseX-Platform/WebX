// The public site's half of the page-view counter (docs/page-views.md): one request to the WebX control plane for each page load, which
// adds one to the workspace's total for the day (webx-control/src/page_views.rs). Plain functions with the browser handed in, so that
// what is sent, and when nothing is, can be tested without one (tests/pageViews.test.ts); components/PageViewBeacon.tsx is the one place
// that touches the real browser.
//
// OFF unless the build says on: PUBLIC_PAGE_VIEWS=on (lib/publicCmsRule.mjs, handed to the browser's code by next.config.mjs), and the
// control plane's address is set (PUBLIC_CONTROL_URL, because the counter is the control plane's: the CMS has no such route). Until both
// are, nothing here sends anything, on any site.
//
// What is sent: a POST with no body, no header of its own, no cookie, and not the page's path: the control plane is told the workspace's
// key (it is in the address the request goes to) and that a page was loaded. A visitor who has asked not to be tracked (Do Not Track,
// Global Privacy Control) sends nothing at all. The page's own language, address and the visitor's agent are not read here.

/** Is the counter switched on in this build? next.config.mjs inlines the one setting; anything but exactly "on" is off. */
export const PAGE_VIEWS_ON: boolean = process.env.PUBLIC_PAGE_VIEWS === "on";

/** What the browser says about the visitor's wish not to be tracked; the real `navigator` and `window` fit, and so do fakes. */
export type Facts = {
  navigator?: { doNotTrack?: unknown; msDoNotTrack?: unknown; globalPrivacyControl?: unknown } | null;
  window?: { doNotTrack?: unknown; globalPrivacyControl?: unknown } | null;
};

/**
 * Has the visitor asked not to be counted? Do Not Track is a string ("1", or the older "yes", is on; "0", "unspecified" and nothing are
 * not), kept on `navigator` and, in older browsers, on `window` or as `msDoNotTrack`; Global Privacy Control is `true` on `navigator`.
 * (components/site/searchAnalytics.ts looks for GPC on `window`; the specification puts it on `navigator`. Left as it is: not this file's business.)
 * A browser that cannot even be asked is treated as one that said yes: not counting a visitor is the safe mistake.
 */
export function asksNotToBeCounted(facts: Facts): boolean {
  try {
    const n = facts.navigator, w = facts.window;
    const dnt = (v: unknown) => v === "1" || v === "yes";
    return dnt(n?.doNotTrack) || dnt(n?.msDoNotTrack) || dnt(w?.doNotTrack) || n?.globalPrivacyControl === true || w?.globalPrivacyControl === true;
  } catch {
    return true;
  }
}

/**
 * The workspace a page belongs to, from its path: the first segment, after the English prefix if there is one, else the workspace at "/"
 * (`rootTenant`, "" when none is named, which the control plane files under its first workspace). The same rule as the cookie banner's
 * (components/CookieConsent.tsx), which files each visitor's choice under the page's workspace in the same way.
 */
export function tenantOfPath(pathname: string, rootTenant: string): string {
  const segs = pathname.split("/").filter(Boolean);
  const seg = segs[0] === "en" ? segs[1] : segs[0];
  return seg || rootTenant;
}

/** The address a page load is reported to, "" when there is no control plane to report to. Only the workspace's key goes in it. */
export function beaconUrl(control: string, tenant: string): string {
  const base = control.replace(/\/+$/, "");
  if (!base) return "";
  return base + "/api/page-views" + (tenant ? "?tenant=" + encodeURIComponent(tenant) : "");
}

/** Whether this document has been dealt with. Module state is one browser document's: a new page load starts with a new one. */
export type Load = { done: boolean };
const THIS_DOCUMENT: Load = { done: false };

export type Counting = {
  /** the build's setting (PAGE_VIEWS_ON) */
  on: boolean;
  /** the control plane's address as the visitor's browser reaches it (PUBLIC_CONTROL), "" when none */
  control: string;
  pathname: string;
  rootTenant: string;
  facts: Facts;
  /** the page, for the browser that is drawing it ahead of being opened (it is not a load until it is) */
  document: { prerendering?: boolean; addEventListener(type: "prerenderingchange", listener: () => void, options: { once: boolean }): void } | null;
  /** makes the one request (components/PageViewBeacon.tsx) */
  send: (url: string) => void;
};

/** What `countThisLoad` did, for the tests and for anyone reading: nothing sent (`off`, `declined`, `already`), one to be sent when the page is opened (`waiting`), or sent (`counted`). */
export type Outcome = "off" | "declined" | "already" | "waiting" | "counted";

/**
 * Reports this page load, once. Nothing is sent when the counter is off, when there is no control plane, when the visitor has asked not
 * to be counted, or when this document was reported already (a second call for the same page, such as the one React's development mode
 * makes). A page the browser only drew ahead of time is reported when the visitor opens it, not before.
 */
export function countThisLoad(c: Counting, load: Load = THIS_DOCUMENT): Outcome {
  if (!c.on || !c.control) return "off";
  if (load.done) return "already";
  if (asksNotToBeCounted(c.facts)) return "declined";
  load.done = true;
  const url = beaconUrl(c.control, tenantOfPath(c.pathname, c.rootTenant));
  if (c.document?.prerendering) {
    c.document.addEventListener("prerenderingchange", () => c.send(url), { once: true });
    return "waiting";
  }
  c.send(url);
  return "counted";
}
