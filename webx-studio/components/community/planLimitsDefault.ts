// What this build does about plan limits and the billing page when WEBX_PLAN_LIMITS is not set (lib/plans.ts reads the switch).
// "auto": plan limits, plan badges and the Plans & Billing page exist only where billing is set up (STRIPE_SECRET_KEY). A
// self-hosted install without a Stripe key therefore has no limits at all, and one that sets Stripe up gets them without
// another setting. Set WEBX_PLAN_LIMITS to on or off to decide it by hand.
const mode = "auto" as const;

export default mode;
