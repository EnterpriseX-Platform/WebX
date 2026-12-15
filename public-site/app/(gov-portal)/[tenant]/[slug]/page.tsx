import type { Metadata } from "next";
import { notFound } from "next/navigation";
import PageRenderer from "@/components/PageRenderer";
import { listTenants, listPageSlugs, getTenant, getPage, getHomeData, getNavItems } from "@/lib/cms";
import { pageHref } from "@/lib/i18n";

// Every OTHER page besides a tenant's homepage — see [tenant]/page.tsx for
// that one (the root tenant's own lives at "/" instead, app/(gov-portal)/page.tsx).
// The one slug that already renders at the homepage route is excluded here
// so it doesn't also get a redundant duplicate at /[tenant]/home-blocks.
const HOMEPAGE_SLUG = "home-blocks";

export async function generateStaticParams() {
  const tenants = await listTenants();
  const govPortalTenants = tenants.filter((t) => (t.publicTemplate || "gov-portal") === "gov-portal");
  const params: { tenant: string; slug: string }[] = [];
  for (const t of govPortalTenants) {
    const slugs = await listPageSlugs(t.key);
    for (const slug of slugs) {
      if (slug !== HOMEPAGE_SLUG) params.push({ tenant: t.key, slug });
    }
  }
  // output:"export" rejects an empty list (it reads as "no generateStaticParams"), which is what a site comes to when no
  // workspace has a page besides its home yet. One placeholder path that renders notFound() keeps the build valid.
  return params.length ? params : [{ tenant: "_", slug: "_" }];
}

export async function generateMetadata({ params }: { params: Promise<{ tenant: string; slug: string }> }): Promise<Metadata> {
  const { tenant, slug } = await params;
  const page = await getPage(tenant, slug);
  if (!page) return {};
  return {
    title: page.title,
    description: page.seoDescription || undefined,
    alternates: { canonical: pageHref(tenant, "th", slug), languages: { th: pageHref(tenant, "th", slug), en: pageHref(tenant, "en", slug) } },
  };
}

export default async function Page({ params }: { params: Promise<{ tenant: string; slug: string }> }) {
  const { tenant: tenantKey, slug } = await params;
  const tenantData = await getTenant(tenantKey);
  const page = tenantData?.engine !== "wordpress" ? await getPage(tenantKey, slug) : null;
  if (!page?.blocks?.length) return notFound();
  const data = await getHomeData(tenantKey, tenantData?.engine);
  const navItems = await getNavItems(tenantKey);
  const tenant = tenantData || { key: tenantKey, name: tenantKey };
  return <PageRenderer tenant={tenant} tenantKey={tenantKey} blocks={page.blocks} homeData={data} navItems={navItems} path={pageHref(tenantKey, "th", slug)} />;
}
