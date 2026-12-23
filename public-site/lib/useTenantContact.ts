"use client";
// Client-side counterpart to getTenant() in lib/cms.ts (a server-only, build-
// time fetch) — for a page that has to be a Client Component, this is how it
// reaches the same /api/tenants/resolve data Footer.tsx already renders
// correctly.
//
// A page that shows its address/phone/email through this hook, and the
// footer, read the same fetch: two copies written as JSX literals could drift
// apart (two different official addresses on the same page).
import { useEffect, useState } from "react";

// The lookup is the WebX control plane's own route too (webx-control serves /api/tenants/resolve), so it follows
// PUBLIC_CONTROL_URL when that is set.
import { PUBLIC_RUNTIME as STRAPI } from "@/lib/publicCms";

export type TenantContact = { phone?: string; email?: string; address?: { th?: string; en?: string } };

export function useTenantContact(tenantKey: string): TenantContact | null {
  const [contact, setContact] = useState<TenantContact | null>(null);
  useEffect(() => {
    if (!STRAPI) return; // no CMS behind this copy: callers use their default copy
    let cancelled = false;
    fetch(`${STRAPI}/api/tenants/resolve?tenant=${encodeURIComponent(tenantKey)}&locale=th`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (!cancelled) setContact(j?.data?.contact ?? null); })
      .catch(() => { /* left null — callers fall back to their own default copy */ });
    return () => { cancelled = true; };
  }, [tenantKey]);
  return contact;
}
