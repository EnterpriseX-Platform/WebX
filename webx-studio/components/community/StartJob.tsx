"use client";
import JobsView from "@/components/agent/jobs/JobsView";

// The door's fallback for the page that starts a background job: in Studio a job is started from the Jobs tab, so this is that tab,
// whichever template the address names. `template` is for a page that opens with one chosen; this one does not.
export default function StartJob({ onOpenSettings }: { template?: string; onOpenSettings?: () => void }) {
  return <JobsView onOpenSettings={onOpenSettings} />;
}
