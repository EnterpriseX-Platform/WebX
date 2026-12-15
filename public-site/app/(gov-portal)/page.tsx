import HomePage from "@/components/HomePage";
import NotSetUp from "@/components/NotSetUp";
import { getRootTenantKey } from "@/lib/cms";

// The root tenant (lib/edition.ts: the workspace WEBX_DEFAULT_TENANT names, else
// this edition's own, else the first one created) — a direct render rather
// than a redirect to /<tenant>, since static export has no server to redirect
// with at request time. A fresh install with no workspace gets a plain page.
export default async function Page() {
  const key = await getRootTenantKey();
  return key ? <HomePage tenantKey={key} /> : <NotSetUp locale="th" />;
}
