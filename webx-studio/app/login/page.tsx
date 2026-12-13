// The sign-in page. Its look can follow the plan of the workspace its link names (/login?tenant=<key>), and nobody is signed in yet,
// so it is decided here on the server, before anything is sent, which also means no page of the wrong look shows for a moment.
// lib/signInPlan.ts says what that tells a stranger.
import Login from "@edition/Login";
import { planBehindSignIn } from "@/lib/signInPlan";

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams;
  const tenant = Array.isArray(q.tenant) ? q.tenant[0] : q.tenant;
  const plan = tenant ? await planBehindSignIn(tenant).catch(() => undefined) : undefined;
  return <Login plan={plan} />;
}
