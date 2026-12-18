// Subscription-level detail Billing.tsx needs that isn't on the tenant
// record itself (cancel_at_period_end / the renewal date) — plan and
// subscriptionStatus already come from the tenant entry directly, so this
// stays a small, separate lookup rather than duplicating those onto the
// tenant row too.
// Any member may read it (the plan card shows the renewal date to everyone).
// With it goes whether this person may change what the workspace pays for
// (`mayChange`, and `why: "sign-in"` when it is the way they signed in that
// stands in the way): the checks the billing actions make themselves, which
// is what the Billing screen goes by to leave their buttons out.
import { NextResponse } from "next/server";
import { billingAccess, requireUser, resolveEffectiveTenant } from "@/lib/cms/governance";
import { stripe, billingConfigured } from "@/lib/stripe";

export async function GET() {
  const user = await requireUser().catch(() => null);
  if (!user) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  if (!billingConfigured()) return NextResponse.json({ subscription: null });

  const eff = await resolveEffectiveTenant(user.email);
  const access = await billingAccess(user, eff);
  if (!eff?.stripeSubscriptionId) return NextResponse.json({ subscription: null, ...access });

  try {
    const sub = await stripe().subscriptions.retrieve(eff.stripeSubscriptionId);
    return NextResponse.json({
      subscription: {
        cancelAtPeriodEnd: sub.cancel_at_period_end,
        currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
      },
      ...access,
    });
  } catch (e) {
    console.error("[billing] subscription lookup failed:", e);
    return NextResponse.json({ subscription: null, ...access });
  }
}
