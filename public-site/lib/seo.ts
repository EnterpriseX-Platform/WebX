// The public site's own addresses, for the places that must be absolute: Open Graph and canonical URLs, hreflang and
// feed links, llms.txt. Server-only (used from generateMetadata and route handlers, never sent to the client bundle).
// A template's per-page metadata is lib/pageMetadata.ts.

// Build-time base URL for resolving relative OG/canonical URLs — same
// plain-env-var convention as STRAPI_URL/WORDPRESS_URL (lib/cms.ts), just
// not inlined into the client bundle since metadataBase is server-only.
//
// Two tenants can be two genuinely different real-world domains
// (www.acme.example / www.globex.example), not one site with two paths — so a
// single global SITE_URL would resolve BOTH tenants' relative OG/
// hreflang/RSS-alternate URLs against whichever one domain happens to be
// configured, leaking that domain into the other tenant's meta tags. Each
// tenant gets its own optional env var, PUBLIC_SITE_URL_<KEY> (the key in
// capitals, any other character as "_": acme gives PUBLIC_SITE_URL_ACME);
// PUBLIC_SITE_URL stays as a shared fallback (fine for a single-domain
// staging setup) and the dev default.
export const SITE_URL = (process.env.PUBLIC_SITE_URL || "http://localhost:3100").replace(/\/$/, "");
/** The environment variable that holds a tenant's own address. */
export const siteUrlVar = (tenant: string): string => "PUBLIC_SITE_URL_" + tenant.toUpperCase().replace(/[^A-Z0-9]/g, "_");
export function siteUrlFor(tenant: string): string {
  return (process.env[siteUrlVar(tenant)] || SITE_URL).replace(/\/$/, "");
}
