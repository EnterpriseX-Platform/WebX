import { notFound } from "next/navigation";
import HomePage, { homeMetadata } from "@/components/HomePage";
import { listTenants } from "@/lib/cms";
import { rootTenantKey } from "@/lib/edition";

// English twin of app/(gov-portal)/[tenant]/page.tsx — same tenants, served at
// /en/<tenant>. A template with its own literal /en/<key> routes keeps them
// (a static segment wins over this dynamic one).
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
  return tenant === "_" ? {} : homeMetadata(tenant, "en");
}

export default async function Page({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  if (tenant === "_") return notFound();
  return <HomePage tenantKey={tenant} locale="en" />;
}
