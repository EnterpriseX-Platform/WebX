// The workspace's own record (api::tenant.tenant) as the Brand and Footer screens read and change it.
//
// A Strapi workspace keeps it in Strapi, and the screens use Strapi's console routes (console/context, console/branding), which merge a
// partial `brand` into the stored one and request the public site's rebuild. A Rust workspace has no Strapi behind it: its record is the
// one Studio's own content routes reach (/api/cms/entries, governance.ts's tenantStore: the control plane's once it owns it), and the
// public site reads it from there (webx-control's /api/tenants/resolve lays its public fields over the stored answer). A PUT there
// replaces each field it names whole, so `brand` is merged here, from the record as it is just before the save: the Brand screen
// changes the colour and the Footer screen the organisation's name, and neither may drop the other's.
import { cms } from "@/lib/cms";

const UID = "api::tenant.tenant";

export type WorkspaceRecord = Record<string, any> & { documentId?: string; key?: string; brand?: Record<string, any> };

/** The record of the workspace with this key, or null when there is none to read. */
export async function readWorkspaceRecord(key: string): Promise<WorkspaceRecord | null> {
  const { data } = await cms.entries.list<WorkspaceRecord>(UID, { pageSize: 1, filter: [{ field: "key", op: "eq", value: key }] });
  return data?.[0] ?? null;
}

/** The fields a save sends: `brand` is the stored one with the patch's keys laid over it; every other field is sent as given. */
export function mergedPatch(current: WorkspaceRecord, patch: WorkspaceRecord): WorkspaceRecord {
  const out: WorkspaceRecord = { ...patch };
  if (patch.brand) out.brand = { ...(current.brand || {}), ...patch.brand };
  return out;
}

/** Saves the patch onto the workspace's record (read again first, so `brand` merges into what is stored now). */
export async function saveWorkspaceRecord(key: string, patch: WorkspaceRecord): Promise<void> {
  const current = await readWorkspaceRecord(key);
  if (!current?.documentId) throw new Error("This workspace's record was not found.");
  await cms.entries.update(UID, current.documentId, mergedPatch(current, patch));
}
