"use client";
// Reports this page load to the WebX control plane, once, when the site's build has switched the page-view counter on (PUBLIC_PAGE_VIEWS=on
// together with PUBLIC_CONTROL_URL). The rules are in lib/pageViews.ts, what the control plane keeps is in docs/page-views.md. Draws nothing,
// and with the counter off (the default) does nothing at all.
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { PUBLIC_CONTROL } from "@/lib/publicCms";
import { rootTenantKey } from "@/lib/edition";
import { countThisLoad, PAGE_VIEWS_ON, type Facts } from "@/lib/pageViews";

/**
 * The request: a POST with nothing in it. No body, no header of its own, no cookie (credentials are left out), the page's own address cut
 * back to its origin whatever the page's referrer policy is, and it need not be answered, so a browser that is leaving the page still
 * sends it. A failure is nobody's business: counting must never disturb the page.
 */
function send(url: string) {
  try {
    fetch(url, { method: "POST", mode: "no-cors", credentials: "omit", referrerPolicy: "origin", keepalive: true }).catch(() => {});
  } catch { /* see above */ }
}

export default function PageViewBeacon() {
  const pathname = usePathname();
  useEffect(() => {
    countThisLoad({
      on: PAGE_VIEWS_ON,
      control: PUBLIC_CONTROL,
      pathname: pathname || "/",
      rootTenant: rootTenantKey(),
      facts: { navigator, window: window as unknown as Facts["window"] },
      document,
      send,
    });
  }, [pathname]);
  return null;
}
