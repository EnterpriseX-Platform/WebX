// A workspace's own engine credential (docs/c4-identity-plan.md, C4 step 10; webx-control/src/credentials.rs). Studio used to call
// every engine for everyone on one shared account (the scheduler's Strapi super admin and WordPress administrator). A workspace that
// has a service account of its own now gets that one for the calls Studio makes there for someone (a person signed in through
// webx-control, or a background job's owner), always with webx-control's acting token: the engines believe such an account for its
// own workspace only, and refuse it without a token. A workspace with none keeps the shared account, as before (the rollback is
// removing its credential in webx-control). Studio's bookkeeping stays on the shared account.
//
// Kept per workspace and engine, once per process (on globalThis, as the scheduler's): a Strapi session for 20 minutes (its own
// lasts 30), a WordPress application password for 2 (so a rotated one is taken up before the old one is withdrawn: the rotation
// tool waits longer than that), and "none" for 2 as well.
import "server-only";
import { identity } from "./identity";
import { strapiLogin } from "./strapi";

type Held = { until: number; credential: string | null };
type State = { held: Map<string, Held>; pending: Map<string, Promise<string | null>> };
const holder = globalThis as typeof globalThis & { __webxWorkspaceCredentials?: State };
const state: State = (holder.__webxWorkspaceCredentials ??= { held: new Map(), pending: new Map() });

/** Thrown when a workspace has a credential of its own that cannot be used (webx-control cannot be asked, or the engine turns it
 * down): the call is refused, never made on the shared account instead. */
export class WorkspaceCredentialUnavailable extends Error {}

/** The credential for `engine` calls in `tenantKey` made for someone: a Strapi admin token or a WordPress Basic-auth string of the
 * workspace's own service account, or null when the workspace has none (the shared account serves). */
export async function workspaceCredential(tenantKey: string, engine: "strapi" | "wordpress" | "rust"): Promise<string | null> {
  const w = identity();
  if (!w) return null;
  const key = `${engine}:${tenantKey}`;
  const hit = state.held.get(key);
  if (hit && hit.until > Date.now()) return hit.credential;
  const running = state.pending.get(key);
  if (running) return running;
  const p = (async () => {
    try {
      let c: { principal: string; secret: string } | null;
      try {
        c = await w.broker.engineCredential(tenantKey, engine);
      } catch {
        throw new WorkspaceCredentialUnavailable("webx-control cannot be asked for this workspace's engine credential");
      }
      let credential: string | null = null;
      let ttl = 2 * 60_000;
      if (c && engine === "strapi") {
        const r = await strapiLogin(c.principal, c.secret);
        if (!r.ok) throw new WorkspaceCredentialUnavailable("Strapi turns this workspace's service account down");
        credential = r.token;
        ttl = 20 * 60_000;
      } else if (c && engine === "rust") {
        credential = c.secret; // the workspace's own write token (R3: there is no shared one)
      } else if (c) {
        credential = Buffer.from(`${c.principal}:${c.secret}`).toString("base64");
      }
      if (state.held.size > 5000) state.held.clear();
      state.held.set(key, { until: Date.now() + ttl, credential });
      return credential;
    } finally {
      state.pending.delete(key);
    }
  })();
  state.pending.set(key, p);
  return p;
}

/** Forget what is kept for a workspace (an engine turned it down: it may have been rotated). */
export function forgetWorkspaceCredential(tenantKey: string, engine: "strapi" | "wordpress" | "rust"): void {
  state.held.delete(`${engine}:${tenantKey}`);
}
