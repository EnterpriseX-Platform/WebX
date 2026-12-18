import { redirect } from "next/navigation";
import { sessionEngine, strapiMe, strapiGet } from "@/lib/strapi";
import { engineAuth } from "@/lib/engineAuth";
import { wordpressMe } from "@/lib/wordpress";
import { resolveMyTenant, mfaEnforcementStatus, controlWorkspaces, workspaceEngine, workspacePlans, sessionIsForAnotherWorkspace } from "@/lib/cms/governance";
import { controlSession, hasControlCookie } from "@/lib/identity";
import { planLimitsOn } from "@/lib/plans";
// Studio's frame. "@edition/" is components/enterprise when that folder is there and components/community when it is not
// (tsconfig.json), so the same line builds either edition.
import Shell from "@edition/EditionShell";
import SessionKeeper from "@/components/SessionKeeper";
import { TenantProvider } from "@/components/TenantProvider";
import { AgentProvider } from "@/components/agent/AgentProvider";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // C4 step 6: a person signed in through webx-control. Who they are, their workspace and whether they still have to set up a
  // second factor come from their session, never from an engine (their engine calls carry the service credential, which would
  // answer "who am I" with the service account). The switcher lists the workspaces webx-control lets them move to, and moving
  // is a call to /api/auth/switch, not a choice kept in the browser.
  const cs = await controlSession();
  if (cs) {
    const workspaces = await controlWorkspaces(cs).catch(() => []);
    const tenants = workspaces.length
      ? workspaces.map((t) => ({ key: t.key, name: t.name || t.key, plan: t.plan || "Workspace", brand: t.brand ?? {} }))
      : [{ key: cs.tenantKey, name: cs.tenantKey, plan: "Workspace", brand: {} }];
    const user = { email: cs.email, name: cs.name || cs.email };
    // "enroll": the workspace requires a second factor, its grace period is over and this person has none. webx-control already
    // refuses this session everything else; the overlay says why, and the Security screen sets one up there (C4 step 7). Before the
    // deadline the reminder comes from webx-control's own answer; if it cannot be asked, the scope alone decides.
    const fallback = cs.scope === "enroll" ? { required: true, enrolled: false, deadline: null, overdue: true } : null;
    const mfa = await mfaEnforcementStatus().catch(() => fallback);
    // the workspace's own engine: a WordPress workspace is opened this way where WordPress checks the acting token (C4 step 9)
    const own = await workspaceEngine(cs.tenantKey).catch(() => null);
    const engine = own === "wordpress" ? "wordpress" : "strapi";
    return (
      <TenantProvider tenants={tenants} engine={engine} onRust={own === "rust"} planLimits={planLimitsOn()} activeKey={cs.tenantKey} switchVia="control">
        <AgentProvider>
          <SessionKeeper />
          <Shell user={user} connected mfaEnforcement={mfa}>{children}</Shell>
        </AgentProvider>
      </TenantProvider>
    );
  }
  // a webx-control cookie that is no longer good (ended, moved in another tab, expired): the middleware tries a refresh first,
  // and this is where that did not help
  if (await hasControlCookie()) redirect("/login");

  const auth = await engineAuth();
  const engine = await sessionEngine();
  const wp = engine === "wordpress";
  const me = auth ? await (wp ? wordpressMe(auth.credential) : strapiMe(auth.credential)) : null;
  if (!me) redirect("/login");
  // E2: a session a workspace's single sign-on provider opened is that workspace's; where the person is another's now (removed from it,
  // listed by a newer one) every question this page asks would be refused: they sign in again instead (lib/providerSession.ts)
  if (!wp && me.email && (await sessionIsForAnotherWorkspace(String(me.email)).catch(() => false))) redirect("/login");

  // Tenants come from the WebX console endpoint when present; otherwise a
  // single workspace. The console endpoint is Strapi-admin-session-only
  // (multi-tenant switching only works within one engine — see the Phase 6
  // plan) — a WordPress session always gets the single-workspace fallback,
  // now resolved to that org's real tenant record rather than a placeholder.
  const ctx = wp || !auth ? null : await strapiGet<any>("/api/console/context", auth.credential);
  const rawTenants = ctx?.tenants ?? ctx?.data?.tenants ?? [];
  let tenants =
    Array.isArray(rawTenants) && rawTenants.length
      ? rawTenants.map((t: any, i: number) => ({
          key: t.key ?? t.slug ?? String(t.id ?? i),
          name: t.name ?? t.label ?? `Tenant ${i + 1}`,
          plan: t.plan ?? "Workspace",
          brand: t.brand ?? {},
        }))
      : [];
  if (!tenants.length) {
    const mine = wp ? await resolveMyTenant() : null;
    tenants = [
      mine
        ? { key: mine.key, name: mine.name || mine.key, plan: "Connected to WordPress", brand: mine.brand ?? {} }
        : { key: "workspace", name: "My Workspace", plan: wp ? "Connected to WordPress" : "Connected to Strapi", brand: {} },
    ];
  }
  // The plan each workspace is on, from Studio's own registry: neither engine's answer above carries one. Nothing on the
  // screens reads it except the frame, which shows the Enterprise edition to a workspace on the Enterprise plan where
  // that edition is installed. If the registry cannot be read the labels above stay, and the frame is the usual one.
  const plans = await workspacePlans(tenants.map((t) => t.key)).catch(() => ({}) as Record<string, string>);
  tenants = tenants.map((t) => (plans[t.key] ? { ...t, plan: plans[t.key] } : t));

  const user = {
    email: me.email ?? me.name ?? "",
    name: wp ? (me.name || me.email || "Admin") : ([me.firstname, me.lastname].filter(Boolean).join(" ") || me.email || "Admin"),
  };

  // Per-tenant "require MFA" (default off — see governance.ts's own
  // module comment). Strapi-engine only: a WordPress session has no TOTP
  // enrollment path here at all. Failure fails open (never locks anyone
  // out over a transient lookup error) — the same call, if it fails, will
  // simply fail again on the next page load.
  const mfa = wp ? null : await mfaEnforcementStatus().catch(() => null);

  return (
    <TenantProvider tenants={tenants} engine={engine} planLimits={planLimitsOn()}>
      <AgentProvider>
        <SessionKeeper />
        {/* Under WordPress there's no equivalent "extra" console endpoint to
            probe — reaching this point already proves the session is valid. */}
        <Shell user={user} connected={wp ? true : Boolean(ctx)} mfaEnforcement={mfa}>{children}</Shell>
      </AgentProvider>
    </TenantProvider>
  );
}
