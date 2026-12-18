// The docked panel's own "what can I do right now" check — deliberately
// separate from GET/PUT /api/agent/policy (that route is the SETTINGS
// screen: getAgentPolicy, which any member of the workspace may read, and
// saveAgentPolicy, which only its administrators may call; it returns
// AgentTenantSettings with no `reason` field at all). Any authenticated user
// needs to resolve their OWN runtime AgentPolicy (governance.ts's
// resolveAgentPolicy — level/tools/contentTypes/model, AND `reason`, which
// the empty state needs to explain itself) regardless of whether they
// administer this workspace. Found live while wiring AgentProvider: it had
// been calling the settings route by mistake, which omits `reason`.
// Also says whether background jobs are available (`background`), for the
// Jobs tab, the jobs indicator and "Continue in background", and whether
// this person is one of the workspace's administrators (`admin`), so a
// screen leaves out the link to what only they may change.
import { requireUser, resolveAgentStatus } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => resolveAgentStatus(await requireUser()));
}
