import Signup from "@/components/Signup";
import { planLimitsOn } from "@/lib/plans";

// Answered for each request: the form names the plan a new workspace starts on only where there are plans (WEBX_PLAN_LIMITS,
// lib/plans.ts), and a build cannot know that.
export const dynamic = "force-dynamic";

export default function Page() {
  return <Signup showPlan={planLimitsOn()} />;
}
