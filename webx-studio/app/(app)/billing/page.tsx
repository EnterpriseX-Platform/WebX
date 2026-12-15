import { notFound } from "next/navigation";
import Billing from "@/components/Billing";
import { planLimitsOn } from "@/lib/plans";

// Answered for each request: with the plan limits off (WEBX_PLAN_LIMITS, lib/plans.ts) there is no Plans & Billing page, and that
// is not something a build can know.
export const dynamic = "force-dynamic";

export default function Page() {
  if (!planLimitsOn()) notFound();
  return <Billing />;
}
