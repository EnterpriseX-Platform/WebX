// Where to go after signing in, as a path of this site that cannot be read as another host, or null. Used by the sign-in
// routes (lib/identity.ts safeNext), the /auth/resume page and the sign-in page: one rule, in the server and the browser.
// Checked on the path as the URL parser resolves it, which is what a redirect is built from: "/.//evil.example",
// "/%2e//evil.example" and "/a/..//evil.example" all resolve to the path "//evil.example", which a redirect would read as
// another host (found in the C4 step 6 review, 2026-12-01).
export function sameSitePath(next: string | null | undefined, origin: string): string | null {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return null;
  try {
    const own = new URL(origin).origin;
    const u = new URL(next, own);
    const path = u.pathname + u.search + u.hash;
    if (u.origin !== own || !path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return null;
    // the path, read again on its own, still lands on this site
    return new URL(path, own).origin === own ? path : null;
  } catch {
    return null;
  }
}
