/**
 * Keeps the HTTP-level tenant-resolution cache (src/middlewares/tenant.ts)
 * in sync with the actual table. Without this, a tenant created/renamed/
 * deactivated outside that middleware's own 30s refresh window stays
 * invisible (or stale) to every ?tenant=/X-Tenant/Host lookup until the
 * window expires — see WebX-handoff-2026-09-11.md #1.
 *
 * The engine's map of who belongs to whom (utils/custom-role.ts adminTenantFor, kept 30 seconds) is forgotten the same way. It was cleared
 * by nothing, so a roster written in this process (a person added or taken off, a custom role given) was served by the old map for up to
 * half a minute: the console, the dashboard and the hook placed the person where they were, and Studio, which asks this map where it
 * places someone, refused or accepted them on it (independent read of 18 Dec 2026, L1). Another engine process reads the change within
 * those 30 seconds; this one at once.
 */
import { invalidateTenantCache } from '../../../../middlewares/tenant';
import { invalidateAdminTenants } from '../../../../utils/custom-role';

const forget = () => { invalidateTenantCache(); invalidateAdminTenants(); };

export default {
  async afterCreate() {
    forget();
  },
  async afterUpdate() {
    forget();
  },
  async afterDelete() {
    forget();
  },
};
