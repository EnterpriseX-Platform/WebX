"use client";
import { useEffect } from "react";

// Silently renews the admin session before the short Strapi access token
// expires, so logged-in users aren't bounced to the login screen while working.
//
// A session made by webx-control (C4 step 6) has a 15-minute access token: the refresh answer says when the new one expires,
// and the next refresh is set for two minutes before that.
export default function SessionKeeper() {
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { if (document.visibilityState === "visible") ping(); else schedule(30_000); }, Math.max(15_000, ms));
    };
    const ping = () => {
      if (!alive) return;
      fetch("/api/auth/refresh", { method: "POST" })
        .then(async (r) => {
          // a session a workspace's provider opened ends when the person is another workspace's: the cookies are gone, and so is this page
          if (r.status === 401 && (await r.json().catch(() => null))?.reason === "workspace_changed") { window.location.assign("/login"); return null; }
          return r.ok ? r.json() : null;
        })
        .then((j) => {
          if (!alive) return;
          const exp = typeof j?.expiresAt === "number" ? j.expiresAt * 1000 : null;
          schedule(exp ? exp - Date.now() - 120_000 : 10 * 60 * 1000); // two minutes before expiry, or every 10 min
        })
        .catch(() => { if (alive) schedule(60_000); });
    };
    ping(); // refresh on load
    const onVis = () => { if (document.visibilityState === "visible") ping(); }; // and when the tab is re-focused
    document.addEventListener("visibilitychange", onVis);
    return () => { alive = false; if (timer) clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, []);
  return null;
}
