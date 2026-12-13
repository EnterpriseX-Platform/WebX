import AgentWorkspace from "@/components/agent/AgentWorkspace";

// The page for starting a background job. The template to open with comes from the address (?template=audit_all); a name that is
// not a template, or one this workspace's autonomy level does not allow, is left out by the page itself.
export default async function Page({ searchParams }: { searchParams: Promise<{ template?: string | string[] }> }) {
  const { template } = await searchParams;
  return <AgentWorkspace view="jobs" startJob={{ template: Array.isArray(template) ? template[0] : template }} />;
}
