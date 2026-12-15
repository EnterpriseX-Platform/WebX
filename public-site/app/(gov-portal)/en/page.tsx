import HomePage from "@/components/HomePage";
import NotSetUp from "@/components/NotSetUp";
import { getRootTenantKey } from "@/lib/cms";

// English homepage of the root tenant (Thai lives at "/").
export default async function Page() {
  const key = await getRootTenantKey();
  return key ? <HomePage tenantKey={key} locale="en" /> : <NotSetUp locale="en" />;
}
