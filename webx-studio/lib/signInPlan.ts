// The plan of the workspace a sign-in link names (/login?tenant=<key>), for the sign-in page. The page looks different by plan, and
// before anyone has signed in this is the only way to know the plan.
//
// It is answered only for a workspace that already has a sign-in of its own: those are the workspaces that /api/auth/sso/status
// already describes to a stranger (that they have single sign-on, and their name), by the same test, so this tells a stranger one
// thing more about a workspace they were already told about. A key that names nothing, and a workspace with only a password
// sign-in, are told nothing at all, and the page looks as it does for everyone.

export type SignInPlanSources = {
  /** how webx-control signs this workspace in, or null when it has no settings there (or this Studio does not use webx-control) */
  control: (tenantKey: string) => Promise<{ mode: string } | null>;
  /** the workspace's own single sign-on */
  sso: (tenantKey: string) => Promise<{ enabled: boolean }>;
  /** the plan of each workspace, by key, from the registry */
  plans: (keys: string[]) => Promise<Record<string, string>>;
};

// loaded when asked, so a test of the rule above does not load the whole of Studio's server side
const real: SignInPlanSources = {
  async control(tenantKey) {
    const { identity } = await import("@/lib/identity");
    const w = identity();
    return w ? w.broker.workspace(tenantKey).catch(() => null) : null;
  },
  async sso(tenantKey) {
    const { ssoLoginAvailable } = await import("@/lib/cms/governance");
    return ssoLoginAvailable(tenantKey).catch(() => ({ enabled: false }));
  },
  async plans(keys) {
    const { workspacePlans } = await import("@/lib/cms/governance");
    return workspacePlans(keys).catch(() => ({}));
  },
};

export async function planBehindSignIn(tenantKey: string, from: SignInPlanSources = real): Promise<string | undefined> {
  const key = tenantKey.trim();
  if (!key || key.length > 128) return undefined;
  const ws = await from.control(key).catch(() => null);
  const hasSignIn = Boolean(ws && ws.mode !== "legacy") || (await from.sso(key).catch(() => ({ enabled: false }))).enabled;
  if (!hasSignIn) return undefined;
  const plan = (await from.plans([key]).catch(() => ({} as Record<string, string>)))[key];
  return typeof plan === "string" && plan ? plan : undefined;
}
