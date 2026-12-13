/**
 * The default workspace: the one a request is for when it names none and its Host belongs to none, and the one whose
 * public pages are at the root of the site ("/"; every other workspace's are at "/<key>").
 *
 * It is the workspace WEBX_DEFAULT_TENANT names, when that one is in the list. Otherwise it is the first one created
 * (the lowest id), which is webx-control's rule too (registry::default_key).
 */
export const configuredDefaultKey = (): string => String(process.env.WEBX_DEFAULT_TENANT || '').trim().toLowerCase();

export function defaultTenant<T extends { key?: string; id?: unknown }>(list: T[], configured: string = configuredDefaultKey()): T | null {
  if (!list.length) return null;
  const named = configured ? list.find((x) => x.key === configured) : undefined;
  if (named) return named;
  // A list that carries no ids keeps its own order: its first entry.
  return list.reduce((first, x) => (Number(x.id) < Number(first.id) ? x : first));
}

/**
 * The first part of a reference number (REF-CMP-2569-123456): WEBX_REF_PREFIX when it is a capital letter followed by
 * 1 to 11 capitals or digits (webx-control's rule for a workspace's own prefix, form_settings.rs), else "REF".
 */
export function refPrefix(): string {
  const p = String(process.env.WEBX_REF_PREFIX || '').trim().toUpperCase();
  return /^[A-Z][A-Z0-9]{1,11}$/.test(p) ? p : 'REF';
}
