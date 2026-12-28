"use client";
// Real PDPA consent collection: this banner writes the
// api::consent-log.consent-log rows that webx-studio's ConsentLog.tsx audit
// table reads. consent-log is tenant-scoped like any other SCOPED content
// type (see strapi-cms/src/index.ts), so posting with ?tenant=<key> is all a
// write needs; the Public role has create permission on it
// (strapi-cms/src/seed/seed.ts's ensurePublicPermissions).
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { pathLocale } from "@/lib/i18n";
import { rootTenantKey } from "@/lib/edition";

// CONSENT_BOOT in app/layout.tsx reads the same key before first paint.
const STORAGE_KEY = "webx_consent";
// The consent log is the WebX control plane's route when PUBLIC_CONTROL_URL is set (webx-control's visitors.rs),
// Strapi's own otherwise: same path, same body.
import { PUBLIC_RUNTIME as STRAPI } from "@/lib/publicCms";

/** Every template segment's own tenant, mirrored from the app/ route
 * structure (a template's own literal segment, app/(gov-portal)/[tenant], with "/"
 * itself serving the root tenant) — there's no shared per-request tenant context here
 * since this is a static export with no server component tree to read one
 * from, so the banner (a client component) derives it from the URL like any
 * other client-side code in this app already has to. */
function tenantFromPath(pathname: string): string {
  // English pages live under /en (/en, /en/<tenant>): skip that
  // prefix, or every English visitor's consent would be filed under a tenant
  // named "en", which Strapi then resolves to its default tenant.
  const segs = pathname.split("/").filter(Boolean);
  const seg = segs[0] === "en" ? segs[1] : segs[0];
  if (!seg) return rootTenantKey(); // "" when none is named: the CMS then answers for its default tenant
  return seg; // a template's own segment, or gov-portal's [tenant] segment
}

type Consent = { necessary: true; analytics: boolean; marketing: boolean };

async function logConsent(tenant: string, action: string, categories: Consent) {
  // No CMS behind this copy of the site: the choice is still saved in the
  // browser, only the server-side consent log is skipped.
  if (!STRAPI) return;
  try {
    await fetch(`${STRAPI}/api/consent-logs${tenant ? `?tenant=${encodeURIComponent(tenant)}` : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: {
          consentId: crypto.randomUUID(),
          action,
          categories,
          language: document.documentElement.lang || "th",
          path: window.location.pathname,
          userAgent: navigator.userAgent,
        },
      }),
    });
  } catch {
    // A logging failure must never block the visitor from using the site —
    // the choice is still saved locally either way (see save() below).
  }
}

export default function CookieConsent() {
  const pathname = usePathname();
  // The banner is in the static HTML, so it paints with the page instead of
  // after the JavaScript has loaded (on a slow phone it was the page's largest
  // paint, ~4 s late). Whether it shows before then is decided by CSS: the
  // CONSENT_BOOT script in app/layout.tsx adds html.webx-consent-ask only when
  // no choice is stored, and without JavaScript it stays hidden as before.
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY)) setVisible(false);
    } catch {
      // no localStorage access (e.g. privacy mode) — still ask, just won't remember
    }
  }, []);

  function save(action: string, categories: Consent) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ action, categories, at: new Date().toISOString() }));
    } catch { /* see logConsent's own comment — non-fatal either way */ }
    void logConsent(tenantFromPath(pathname || "/"), action, categories);
    document.documentElement.classList.remove("webx-consent-ask");
    setVisible(false);
  }

  if (!visible) return null;
  const en = pathLocale(pathname || "/") === "en";

  return (
    <>
    <style href="webx-consent" precedence="webx">{`.webx-consent{display:none}html.webx-consent-ask .webx-consent{display:flex}`}</style>
    <div
      className="webx-consent"
      role="region"
      aria-label={en ? "Cookies" : "การใช้คุกกี้"}
      style={{
        position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 9999,
        background: "#14171f", color: "#f2f3f6",
        borderTop: "1px solid rgba(255,255,255,0.12)",
        padding: "16px 20px",
        flexWrap: "wrap", gap: 14, alignItems: "center", justifyContent: "space-between",
        fontFamily: "'IBM Plex Sans Thai', 'Noto Sans Thai', system-ui, sans-serif",
        fontSize: 14, lineHeight: 1.55,
        boxShadow: "0 -4px 20px rgba(0,0,0,0.25)",
      }}
    >
      {/* `color` is repeated here rather than left to inherit from the
          banner above: a template's base.css may carry a global `p { color:
          var(--ink-soft) }`, and an explicit declaration on the element
          always beats an inherited one no matter how specific the ancestor
          rule is — so without it this notice would render dark-grey on the
          near-black banner at 2.36:1. */}
      <p style={{ margin: 0, flex: "1 1 380px", maxWidth: 680, color: "#f2f3f6" }}>
        {en
          ? "This site uses cookies to improve your experience and to measure visits. You can accept all cookies or only the necessary ones ("
          : "เว็บไซต์นี้ใช้คุกกี้เพื่อพัฒนาประสบการณ์การใช้งานและวิเคราะห์การเข้าชม คุณสามารถเลือกยอมรับทั้งหมดหรือเฉพาะคุกกี้ที่จำเป็นได้ ("}
        <a href="/privacy" style={{ color: "#9fd3ff", textDecoration: "underline" }}>{en ? "privacy policy" : "นโยบายความเป็นส่วนตัว"}</a>
        )
      </p>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <button
          onClick={() => save("reject", { necessary: true, analytics: false, marketing: false })}
          style={{
            background: "transparent", color: "#f2f3f6", border: "1px solid rgba(255,255,255,0.35)",
            borderRadius: 8, padding: "9px 16px", fontSize: 13.5, cursor: "pointer",
          }}
        >
          {en ? "Necessary only" : "เฉพาะที่จำเป็น"}
        </button>
        <button
          onClick={() => save("accept_all", { necessary: true, analytics: true, marketing: true })}
          style={{
            // Accessibility (WCAG) — white on #2f7dff is 3.81:1, under
            // WCAG AA's 4.5:1 floor; a still-clearly-blue #0f56c4 gives 6.67:1.
            background: "#0f56c4", color: "#fff", border: "none",
            borderRadius: 8, padding: "9px 18px", fontSize: 13.5, fontWeight: 600, cursor: "pointer",
          }}
        >
          {en ? "Accept all" : "ยอมรับทั้งหมด"}
        </button>
      </div>
    </div>
    </>
  );
}
