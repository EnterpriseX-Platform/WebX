import { notFound } from "next/navigation";
import HomePage, { homeMetadata } from "@/components/HomePage";
import { listTenants } from "@/lib/cms";
import { rootTenantKey } from "@/lib/edition";

// One static page per gov-portal-template tenant, generated at build time —
// this is what replaces the old client-side tenant-detect-then-rebrand-
// after-load hack: the right tenant's HTML is served directly, nothing
// re-brands after paint. Tenants of other templates (Phase 8) have their own
// distinct design and their own literal routes instead of going through this
// dynamic segment.
export async function generateStaticParams() {
  const tenants = await listTenants();
  const params = tenants
    .filter((t) => t.key !== rootTenantKey() && (t.publicTemplate || "gov-portal") === "gov-portal")
    .map((t) => ({ tenant: t.key }));
  // output:"export" rejects an empty list (it reads as "no generateStaticParams"), which is what a site comes to when its
  // only workspace is the one at "/" (or it has none yet). One placeholder path that renders notFound() keeps the build valid.
  return params.length ? params : [{ tenant: "_" }];
}

export async function generateMetadata({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return tenant === "_" ? {} : homeMetadata(tenant, "th");
}

export default async function Page({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  if (tenant === "_") return notFound();
  return <HomePage tenantKey={tenant} />;
}
