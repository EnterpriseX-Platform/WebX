// BFF proxy: client calls /api/strapi/<strapi-path> and we forward server-side,
// attaching the Bearer token from the httpOnly cookie. The browser never sees the token.
//
// This forwards with the CALLER'S OWN Strapi session token (unlike governed.*,
// which routes bookkeeping writes through a service credential) — so in
// principle a caller's own Strapi permissions and the engine's own checks
// are the only thing standing between them and whatever path they ask for.
// The engine holds its own types (api::tenant.tenant, api::audit-log.audit-log,
// api::field-policy.field-policy, ...) apart from a person's session (the Editor
// and Author roles hold no action on them, and its document service refuses a
// person's own session any change to them: strapi-cms/src/utils/platform-types.ts),
// but this proxy does not rest on that alone: an engine that has not been updated
// lets the Editor role (assigned to every self-serve/SSO login) change them
// directly, which would be the same cross-tenant write governance.ts's
// assertBookkeepingWriteAllowed() refuses on the /api/cms/* path. It
// also has no equivalent of governance.ts's custom-role view gate, so
// content-manager reads through here would ignore a view:false role.
//
// Rather than try to replicate governance.ts's per-uid logic a second time
// for an open-ended path, this allowlists the exact handful of Strapi
// routes the UI actually calls through this proxy (verified against every
// fetch("/api/strapi/...") call site) and 403s everything else — including
// admin/* and content-manager/* for any uid other than the one read-only
// exception below.
import { NextRequest, NextResponse } from "next/server";
import { controlEngineAuth, engineAuth, engineAuthHeaders } from "@/lib/engineAuth";
import { STRAPI_URL, STRAPI_INTERNAL_SECRET } from "@/lib/config";
import { controlSession, hasControlCookie, type ControlSession } from "@/lib/identity";
import { rustChecksActing, rustUrl } from "@/lib/controlEngines";
import { requireUser, resolveEffectiveTenant, workspaceEngine } from "@/lib/cms/governance";
import { CmsError } from "@/lib/cms/types";

// C4 step 6: a person signed in through webx-control has no Strapi token of their own; their calls go with the scheduler's
// credential, naming them as the one acting (lib/engineAuth.ts). Strapi narrows to them only inside its document service, so
// every route here that decides by the caller's own account or by the ?tenant= it is given is pinned to the session's
// workspace: the query is rebuilt from the workspace and the few parameters the route takes (QUERY_OF), console/context and the
// dashboard's summary are cut down to it, and the routes that write anything else, or cannot be narrowed, are refused until Strapi
// checks who is acting itself (C4 step 8).
const PINNED_TO_WORKSPACE = new Set([
  "api/analytics/summary", "api/analytics/report", "api/ai/answer", "api/search", "api/console/branding",
  "sitemap.xml", "robots.txt", "llms.txt",
]);
function controlRule(path: string[], method: string, cs: ControlSession): { refuse?: string; pin?: boolean; context?: boolean; summary?: boolean } {
  const joined = path.join("/");
  if (cs.scope !== "full") return { refuse: "Set up your second factor first." };
  if (joined === "api/console/context") return { context: true, pin: true };
  if (joined === "api/console/branding" && method !== "GET" && cs.role !== "admin" && cs.role !== "editor") {
    return { refuse: "Your role cannot change this workspace's branding." };
  }
  if (joined === "api/analytics/summary") return { summary: true, pin: true };
  if (PINNED_TO_WORKSPACE.has(joined)) return { pin: true };
  return {};
}

// What each of those routes takes of a query besides the workspace, by the names the engine reads (strapi-cms/src/api/analytics,
// search, console). The query that goes on is built, not edited: the pinned workspace, then these names, the first value of each, and
// nothing else, so the workspace is named once and as one string. A route not listed here takes the workspace and nothing more.
const QUERY_OF: Record<string, string[]> = {
  "api/analytics/summary": [],
  "api/analytics/report": ["month"],
  "api/console/context": [],
  "api/console/branding": [],
  "api/ai/answer": ["q", "locale"],
  "api/search": ["q", "types", "fileType", "from", "to", "locale", "limit"],
  "sitemap.xml": [], "robots.txt": [], "llms.txt": [],
};
// No screen sends more parameters than this through the proxy; a request with more is refused whole, before anything is read of it.
const MAX_PARAMETERS = 50;

/** console/context as the scheduler sees it lists every workspace: only the session's own, and the person, are passed on. */
function narrowContext(body: ArrayBuffer, cs: ControlSession): ArrayBuffer | null {
  try {
    const j = JSON.parse(new TextDecoder().decode(body));
    const holder = j && typeof j === "object" && j.data && typeof j.data === "object" && Array.isArray(j.data.tenants) ? j.data : j;
    if (!holder || !Array.isArray(holder.tenants)) return null;
    holder.tenants = holder.tenants.filter((t: any) => t && t.key === cs.tenantKey);
    holder.admin = { email: cs.email, firstname: cs.name || "", isSuper: false };
    return new TextEncoder().encode(JSON.stringify(j)).buffer as ArrayBuffer;
  } catch {
    return null;
  }
}

/** The dashboard's summary as the scheduler's credential gets it lists every workspace (the switcher) and says whose counts it holds: the
 * session's own are all that is passed on, and an answer that is for another workspace is not passed on at all. */
function narrowSummary(body: ArrayBuffer, cs: ControlSession): ArrayBuffer | null {
  try {
    const j = JSON.parse(new TextDecoder().decode(body));
    if (!j || typeof j !== "object" || j.scope !== cs.tenantKey || !Array.isArray(j.tenants)) return null;
    j.tenants = j.tenants.filter((t: any) => t && t.key === cs.tenantKey);
    return new TextEncoder().encode(JSON.stringify(j)).buffer as ArrayBuffer;
  } catch {
    return null;
  }
}

const ALLOWED_EXACT: Record<string, Set<string>> = {
  "api/analytics/summary": new Set(["GET"]),
  "api/analytics/report": new Set(["GET"]),
  "content-manager/collection-types/api::block-type.block-type": new Set(["GET"]),
  "content-manager/collection-types/api::icon.icon": new Set(["GET"]),
  "api/ai/answer": new Set(["GET"]),
  "api/search": new Set(["GET"]),
  "api/console/context": new Set(["GET"]),
  "api/console/branding": new Set(["GET", "PUT"]), // scopes to the caller's own tenant server-side (src/api/console/controllers/console.ts)
  "sitemap.xml": new Set(["GET"]),
  "robots.txt": new Set(["GET"]),
  "llms.txt": new Set(["GET"]),
};
// The routes above that are the engine's own admin routes (strapi-cms/src/policies/admin-only.ts): with the engine's MFA gate on, which is its
// default, they ask a request for what the gate asks of the admin panel, and what Studio's server has to show is the internal secret, as every
// other call it makes to the engine's admin surface does (lib/strapi.ts, lib/cms/strapi.ts). It goes on these four and on no other path of this
// proxy; it is the server's own, never one the browser sent (the headers below are made here), and it is not part of any answer.
const ENGINE_GATED = new Set(["api/analytics/summary", "api/analytics/report", "api/console/context", "api/console/branding"]);
// One path segment as the routes above use them: letters, digits and a few marks, never "." or "..". Next decodes each segment of
// the catch-all, so "uploads/..%2Fapi%2Fconsole%2Fexport" arrives as ["uploads", "../api/console/export"], which the uploads rule
// would let through and fetch would then resolve to /api/console/export.
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._:~@-]{1,200}$/;
function isAllowed(path: string[], method: string): boolean {
  const joined = path.join("/");
  // an own entry only: "constructor" or "__proto__" would name a function or an object here, and `.has` of that would throw a 500
  const exact = Object.prototype.hasOwnProperty.call(ALLOWED_EXACT, joined) ? ALLOWED_EXACT[joined] : undefined;
  if (exact?.has(method)) return true;
  // Uploaded media (VisualBuilder image display) — GET only, arbitrary filename.
  if (method === "GET" && path[0] === "uploads") return true;
  return false;
}

/** The headers an uploaded file goes out with, from either engine: it is shown, never run, since a page or drawing opened
 * from this address would otherwise act as Studio (anyone can upload one: the public forms take attachments). A PDF is left
 * alone, since browsers will not open a sandboxed one. */
function uploadHeaders(type: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": type, "X-Content-Type-Options": "nosniff" };
  if (type !== "application/pdf") headers["Content-Security-Policy"] = "sandbox";
  return headers;
}

/** One uploaded file from an engine, as it is. `path` has passed SEGMENT, so it names a file under /uploads and nothing else. */
async function upload(base: string, path: string[]) {
  try {
    const r = await fetch(`${base}/${path.join("/")}`, { cache: "no-store" });
    const type = r.headers.get("content-type") || "application/octet-stream";
    return new NextResponse(await r.arrayBuffer(), { status: r.status, headers: uploadHeaders(type) });
  } catch {
    return NextResponse.json({ error: "Upstream unreachable" }, { status: 502 });
  }
}

async function handle(req: NextRequest, path: string[]) {
  if (!path.length || !path.every((seg) => SEGMENT.test(seg))) return NextResponse.json({ error: "Not allowed through this proxy" }, { status: 400 });
  if (Array.from(req.nextUrl.searchParams.keys()).length > MAX_PARAMETERS) return NextResponse.json({ error: "Too many parameters" }, { status: 400 });
  // A session made by webx-control is looked at once, and everything below follows from that one answer: a second look that came
  // back empty would forward the scheduler's credential without the session's limits. Its cookie with no good session behind it is
  // a 401, never an engine session.
  const cs = await controlSession();
  if (!cs && (await hasControlCookie())) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  // a Rust workspace's pictures and files are on its engine (R3), where they are public, as Strapi's are on Strapi: every screen
  // asks for them here. No credential goes with the request
  if (cs?.scope === "full" && req.method === "GET" && path[0] === "uploads" && rustChecksActing() && (await workspaceEngine(cs.tenantKey)) === "rust") {
    return upload(rustUrl(), path);
  }
  const auth = cs ? await controlEngineAuth(cs) : await engineAuth();
  if (!auth) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  if (!isAllowed(path, req.method)) return NextResponse.json({ error: "Not allowed through this proxy" }, { status: 403 });

  const rule = cs ? controlRule(path, req.method, cs) : {};
  if (rule.refuse) return NextResponse.json({ error: rule.refuse }, { status: 403 });
  // A session the engine opened itself (a password's, or a workspace's single sign-on provider's) goes on with the person's own engine
  // token, which the engine narrows to the one workspace it places them in. Who that is, and whether this session may act there, is
  // decided here as every other route of Studio decides it (requireUser): a person no roster lists, a session another workspace's
  // provider opened (the person is placed elsewhere now), an account the engine does not place where Studio does, are refused before
  // anything is sent. The uploaded files are public: nothing of a workspace's is in them.
  let pinTo = cs && rule.pin ? cs.tenantKey : undefined;
  if (!cs && !(req.method === "GET" && path[0] === "uploads")) {
    try {
      const user = await requireUser();
      if (!user.isSuperAdmin) {
        const placed = await resolveEffectiveTenant(user.email);
        if (!placed) throw new CmsError("This account belongs to no workspace.", 403);
        // the branding is an administrator's or an Editor's to change, as for a session webx-control made (controlRule)
        if (path.join("/") === "api/console/branding" && req.method !== "GET" && !user.roles.some((r) => String(r).toLowerCase() === "editor")) {
          throw new CmsError("Your role cannot change this workspace's branding.", 403);
        }
        // what decides by the workspace the request names is asked for their own: only an operator names one
        if (PINNED_TO_WORKSPACE.has(path.join("/")) || path.join("/") === "api/console/context") pinTo = placed.key;
      }
    } catch (e) {
      if (e instanceof CmsError) return NextResponse.json({ error: e.message }, { status: e.status || 401 });
      // anything else is the engine (or something between) not answering, not a person the engine turned down: a refusal is 401, and a
      // down engine is 502, as the call below says it, so a screen does not sign a person out because the engine is restarting
      return NextResponse.json({ error: "Upstream unreachable" }, { status: 502 });
    }
  }
  // the query is passed on as sent, except on a route that is for the session's own workspace: there it is the workspace and what the
  // route takes (QUERY_OF), whatever else was sent
  let query = req.nextUrl.search;
  if (pinTo) {
    const search = new URLSearchParams({ tenant: pinTo });
    for (const name of QUERY_OF[path.join("/")] ?? []) {
      const sent = req.nextUrl.searchParams.get(name);
      if (sent !== null) search.set(name, sent);
    }
    query = "?" + search.toString();
  }
  const target = `${STRAPI_URL}/${path.join("/")}${query}`;
  // and the URL fetch will ask for is that path, not one it resolves to something else
  if (new URL(target).pathname !== new URL(STRAPI_URL).pathname.replace(/\/$/, "") + "/" + path.join("/")) {
    return NextResponse.json({ error: "Not allowed through this proxy" }, { status: 400 });
  }
  const headers: Record<string, string> = engineAuthHeaders("strapi", auth);
  if (STRAPI_INTERNAL_SECRET && ENGINE_GATED.has(path.join("/"))) headers["X-Internal-Secret"] = STRAPI_INTERNAL_SECRET;
  const ct = req.headers.get("content-type");
  if (ct) headers["Content-Type"] = ct; // preserve multipart boundary for file uploads
  const init: RequestInit = { method: req.method, headers, cache: "no-store" };
  if (!["GET", "HEAD"].includes(req.method)) {
    // arrayBuffer preserves binary (file uploads); text() would corrupt it.
    const buf = await req.arrayBuffer();
    if (buf.byteLength) init.body = buf;
  }

  try {
    const r = await fetch(target, init);
    // arrayBuffer (not text) so binary responses — uploaded images, files — pass
    // through intact; text() would UTF-8-decode and corrupt them. JSON is unaffected.
    let body = await r.arrayBuffer();
    if (cs && rule.context && r.ok) {
      const narrowed = narrowContext(body, cs);
      if (!narrowed) return NextResponse.json({ error: "Unexpected answer from the engine" }, { status: 502 });
      body = narrowed;
    }
    if (cs && rule.summary && r.ok) {
      const narrowed = narrowSummary(body, cs);
      if (!narrowed) return NextResponse.json({ error: "Unexpected answer from the engine" }, { status: 502 });
      body = narrowed;
    }
    // Audit logging is handled server-side by the Strapi document-service middleware
    // (src/index.ts), which captures every admin write incl. content-manager + super admin.
    const type = r.headers.get("content-type") || "application/json";
    return new NextResponse(body, {
      status: r.status,
      headers: path[0] === "uploads" ? uploadHeaders(type) : { "Content-Type": type },
    });
  } catch {
    return NextResponse.json({ error: "Upstream unreachable" }, { status: 502 });
  }
}

type Ctx = { params: Promise<{ path: string[] }> };
export async function GET(req: NextRequest, { params }: Ctx) { return handle(req, (await params).path); }
export async function POST(req: NextRequest, { params }: Ctx) { return handle(req, (await params).path); }
export async function PUT(req: NextRequest, { params }: Ctx) { return handle(req, (await params).path); }
export async function PATCH(req: NextRequest, { params }: Ctx) { return handle(req, (await params).path); }
export async function DELETE(req: NextRequest, { params }: Ctx) { return handle(req, (await params).path); }
