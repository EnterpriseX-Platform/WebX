/**
 * Keeps the HTTP-level tenant-resolution cache (src/middlewares/tenant.ts)
 * in sync with the actual table. Without this, a tenant created/renamed/
 * deactivated outside that middleware's own 30s refresh window stays
 * invisible (or stale) to every ?tenant=/X-Tenant/Host lookup until the
 * window expires.
 *
 * The engine's map of who belongs to whom (utils/custom-role.ts adminTenantFor, kept 30 seconds) is forgotten the same way: a roster
 * written in this process (a person added or taken off, a custom role given) is what the console, the dashboard and the hook place the
 * person by from then on, and what Studio, which asks this map where it places someone, is answered from. Another engine process reads
 * the change within those 30 seconds; this one at once.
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
