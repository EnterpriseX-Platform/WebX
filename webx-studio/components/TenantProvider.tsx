"use client";
import { createContext, useContext, useEffect, useState } from "react";

export type Tenant = { key: string; name: string; plan?: string; brand?: { primaryColor?: string; color?: string } };
type Engine = "strapi" | "wordpress";
/** `onRust`: the workspace's content is on the Rust engine. The screens treat it as `engine` "strapi" (the same content types
 * and calls); this is for naming it where Studio says which engine it is connected to. */
/** `planLimits`: the plan limits, the plan names and the Plans & Billing page apply on this server (WEBX_PLAN_LIMITS, lib/plans.ts).
 * The browser has no environment to read, so the layout passes the answer down; whatever shows a limit, a plan name or a way to
 * the billing page asks here. */
type Ctx = { tenants: Tenant[]; currentKey: string; setCurrentKey: (k: string) => void; current: Tenant | null; engine: Engine; onRust: boolean; planLimits: boolean };

const TenantCtx = createContext<Ctx>({ tenants: [], currentKey: "", setCurrentKey: () => {}, current: null, engine: "strapi", onRust: false, planLimits: true });

/** `switchVia="control"` (C4 step 6): the person signed in through webx-control, whose session is in one workspace
 * (`activeKey`). Choosing another moves the session there (/api/auth/switch) and reloads, since everything on the page belongs
 * to the workspace it was in; webx-control may send them to sign in there instead (another provider). Otherwise the choice is
 * kept in the browser, as before. */
export function TenantProvider({ tenants, engine = "strapi", onRust = false, planLimits = true, activeKey, switchVia, children }: {
  tenants: Tenant[]; engine?: Engine; onRust?: boolean; planLimits?: boolean; activeKey?: string; switchVia?: "control"; children: React.ReactNode;
}) {
  const control = switchVia === "control";
  const [currentKey, setCurrentKeyState] = useState(control && activeKey ? activeKey : tenants[0]?.key ?? "");
  const current = tenants.find((t) => t.key === currentKey) ?? tenants[0] ?? null;

  // restore selection across navigations
  useEffect(() => {
    if (control) return;
    try { const s = localStorage.getItem("webx_tenant"); if (s && tenants.some((t) => t.key === s)) setCurrentKeyState(s); } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function moveSession(k: string) {
    if (k === currentKey) return;
    try {
      const r = await fetch("/api/auth/switch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tenantKey: k }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { window.location.reload(); return; }
      if (typeof j.signIn === "string" && j.signIn.startsWith("/login")) { window.location.assign(j.signIn); return; }
      if (r.status === 401) { window.location.assign("/login"); return; }
      window.alert(j.error || "This workspace could not be opened.");
    } catch {
      window.alert("Cannot reach the server.");
    }
  }

  const setCurrentKey = (k: string) => {
    if (control) { void moveSession(k); return; }
    setCurrentKeyState(k);
    try { localStorage.setItem("webx_tenant", k); } catch {}
  };

  // WebX Studio keeps one identity for every tenant — an admin managing
  // several sites should never see the tool itself change colour when
  // switching workspaces (the tenant's own brand colour only appears in the
  // Branding page's public-site preview, scoped to --psite-accent there).

  return <TenantCtx.Provider value={{ tenants, currentKey, setCurrentKey, current, engine, onRust, planLimits }}>{children}</TenantCtx.Provider>;
}

export const useTenant = () => useContext(TenantCtx);
