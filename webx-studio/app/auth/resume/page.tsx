"use client";
// C4 step 6: where middleware.ts sends a page request whose webx-control access token has run out. The refresh cookie is sent
// to /api/auth only, and never on a request another site started, so the refresh is made from here, a page of Studio's own;
// then back to the page that was asked for, or to the sign-in page when the session is over.
import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { sameSitePath } from "@/lib/safePath";

function safePath(next: string | null): string {
  return sameSitePath(next, window.location.origin) ?? "/dashboard";
}

function Resume() {
  const params = useSearchParams();
  useEffect(() => {
    const next = safePath(params.get("next"));
    const toLogin = () => window.location.replace("/login?next=" + encodeURIComponent(next));
    // a refresh that does not stick (a clock far off, a cookie the browser will not keep) would bring the page straight back
    // here: after three times in a minute, sign in again instead of going round
    let tries: number[] = [];
    try { tries = JSON.parse(sessionStorage.getItem("webx_resume") || "[]").filter((t: number) => Date.now() - t < 60_000); } catch {}
    if (tries.length >= 3) { try { sessionStorage.removeItem("webx_resume"); } catch {} toLogin(); return; }
    try { sessionStorage.setItem("webx_resume", JSON.stringify([...tries, Date.now()])); } catch {}
    // the sign-in service briefly down or busy (503, 429) is tried again a few times before sending anyone to sign in; a refusal
    // (401: the session is over) goes there at once
    const attempt = (left: number) => {
      fetch("/api/auth/refresh", { method: "POST" })
        .then((r) => {
          if (r.ok) window.location.replace(next);
          else if ((r.status === 503 || r.status === 429) && left > 0) setTimeout(() => attempt(left - 1), 2_000);
          else toLogin();
        })
        .catch(() => (left > 0 ? setTimeout(() => attempt(left - 1), 2_000) : toLogin()));
    };
    attempt(3);
  }, [params]);
  return <div className="auth"><p className="sub">Signing you back in…</p></div>;
}

export default function ResumePage() {
  return (
    <Suspense fallback={null}>
      <Resume />
    </Suspense>
  );
}
