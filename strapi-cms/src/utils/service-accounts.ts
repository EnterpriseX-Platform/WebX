/* The service accounts (C4 step 8): the engine accounts Studio calls Strapi with on someone else's behalf, the only ones whose
 * calls may name who is acting (X-WebX-Acting, or the old headers). Before step 8 that was the scheduler's account alone
 * (STRAPI_SCHEDULER_EMAIL); WEBX_SERVICE_ACCOUNTS adds more (comma-separated e-mails).
 *
 * C4 step 10: each workspace has a service account of its own, `svc-<key>@<domain>` (the domain is WEBX_SERVICE_ACCOUNT_DOMAIN,
 * svc.webx.internal unless set), whose password webx-control keeps (webx-control/src/credentials.rs). Studio calls with it only for
 * someone in that workspace, with webx-control's acting token, so Strapi believes it for its own workspace only, and refuses it
 * without a token: a workspace's credential that leaks gives nothing on its own, and never another workspace. The shared accounts
 * above stay as they were (unscoped without a token) for the operators and Studio's bookkeeping, until they are retired. */
export function serviceAccounts(env: Record<string, string | undefined> = process.env): Set<string> {
  const list = [env.STRAPI_SCHEDULER_EMAIL || 'scheduler@webx.local', ...(env.WEBX_SERVICE_ACCOUNTS || '').split(',')];
  return new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** The workspace whose own service account `email` is, or null for any other account. */
export function workspaceOfServiceAccount(email: unknown, env: Record<string, string | undefined> = process.env): string | null {
  if (typeof email !== 'string') return null;
  const domain = (env.WEBX_SERVICE_ACCOUNT_DOMAIN || 'svc.webx.internal').trim().toLowerCase();
  const m = /^svc-([a-z0-9-]{2,32})@([^@\s]+)$/.exec(email.trim().toLowerCase());
  return m && m[2] === domain ? m[1] : null;
}

export function isServiceAccount(email: unknown, env: Record<string, string | undefined> = process.env): boolean {
  if (typeof email !== 'string') return false;
  return serviceAccounts(env).has(email.trim().toLowerCase()) || workspaceOfServiceAccount(email, env) !== null;
}
