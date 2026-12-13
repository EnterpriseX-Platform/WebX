// What an access token says, read without checking it, for deciding where to send a request (middleware.ts: has the
// webx-control session's access token run out, so the page should refresh it first?). Never for who someone is: that is
// lib/identity.ts, which checks the signature and asks webx-control. No Node APIs, as middleware runs on the edge runtime.
export function peekClaims(token: string | undefined | null): { exp?: number; sid?: string } | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/") + "===".slice((parts[1].length + 3) % 4);
    const c = JSON.parse(atob(b64));
    if (!c || typeof c !== "object") return null;
    return {
      exp: typeof c.exp === "number" && Number.isInteger(c.exp) ? c.exp : undefined,
      sid: typeof c.sid === "string" && c.sid ? c.sid : undefined,
    };
  } catch {
    return null;
  }
}
