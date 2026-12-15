// One Stripe client, server-only — every billing route imports this instead
// of constructing its own, same convention lib/llm.ts uses for the AI
// gateway client. STRIPE_SECRET_KEY unset means billing is disabled (the
// checkout route's own 503 branch already handles that); callers here can
// assume it's set once they've imported this successfully in a code path
// gated the same way.
import "server-only";
import Stripe from "stripe";
import { STRIPE_SECRET_KEY } from "./config";
import { planLimitsOn } from "./plans";

let client: Stripe | null = null;

export function stripe(): Stripe {
  if (!STRIPE_SECRET_KEY) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!client) client = new Stripe(STRIPE_SECRET_KEY, { apiVersion: "2025-02-24.acacia" });
  return client;
}

/** Whether this server sells plans: a Stripe key, and the plan limits on (WEBX_PLAN_LIMITS, lib/plans.ts). Every billing route and
 * the Stripe webhook ask this first, so with the limits off they answer exactly as they do with no key at all: "Billing is not
 * configured" for the routes that act, an empty answer for the ones that list, and nothing written to a workspace, whatever
 * Stripe sends and however it is signed. */
export const billingConfigured = (): boolean => planLimitsOn() && Boolean(STRIPE_SECRET_KEY);
