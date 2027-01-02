// A Strapi engine faked by tables of rows, and Studio's generic content routes (/api/cms/entries/...) called as a member of one workspace,
// in this process. Shared by the tests that ask what a member of one workspace reaches of another's through those routes. Made-up names
// only; nothing here reaches a network.
//
// What the fake does is measured, not guessed: against a scratch Strapi 5.48.0 with a database of its own, two workspaces and a
// row of every content type for each, the engine itself answers (its content-manager API, the caller's own token):
//  - an Editor on a workspace's roster, for a type the engine's tenant hook scopes (strapi-cms/src/index.ts, SCOPED): the own workspace's
//    rows, and 403 for the other's, in a read by id as in a list;
//  - the same Editor, for one of the platform's own record types (strapi-cms/src/utils/platform-types.ts: the registry, search embeddings,
//    page templates, page snapshots, A/B counters, the payment ledger, the agent's records, custom roles, sign-in records, audit rows, field
//    policies): a 403 for every read and every write, as for an Author and for an Editor on no roster (PLATFORM below): the engine takes the
//    content-manager actions on those types off its default roles at every start, and its hook refuses a person's own session whatever its
//    role holds, but for the own workspace's rows of the types that hold no secret;
//  - an Author (Strapi's own role) on the roster: no row at all except one she made herself, in a read by id, in a list and in a write;
//  - an Editor on no workspace's roster: not narrowed at all (every row of a scoped type), and nothing of the platform's records;
//  - a publish or an unpublish of a type with no draft and published versions: a 500, for every row (PUBLISHABLE below).
// And the account Studio makes its bookkeeping calls with (the scheduler, a Super Admin) is narrowed by nothing, so what Studio reads on
// its credential reaches the caller only as far as Studio's own rules let it. tests/generic-route-coverage.test.ts asks the fake itself
// first, so that no test passes for want of a fake that is kinder than the engine.
// Modelled on the engine's source and not measured on a running one: what the engine does with the headers that name who acts (a person
// signed in through webx-control, or a background job, reaches it on the scheduler's credential; strapi-cms/src/index.ts, actingIdentity),
// and the order and page of a list (sort=<field>:<asc|desc>, page, pageSize). The control plane faked below gives sessions and keys only.
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// next/headers' cookies() needs a request scope; Next's stores are real AsyncLocalStorage instances only when this exists as they load
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

export const STRAPI = "http://strapi.fake.test";
export const STUDIO = "http://studio.fake.test";
export const SECRET = "internal-secret-for-tests";
export const TENANT = "api::tenant.tenant";

export type Row = Record<string, any> & { documentId: string };
type Role = { id: number; name: string };
export type Account = { id: number; email: string; isActive: boolean; roles: Role[] };
const SUPER: Role = { id: 1, name: "Super Admin" };
const EDITOR: Role = { id: 2, name: "Editor" };
const AUTHOR: Role = { id: 3, name: "Author" };
export const ACCOUNTS: Record<string, Account> = {
  ann: { id: 41, email: "ann@acme.test", isActive: true, roles: [EDITOR] }, // acme's administrator, an Editor on the engine
  abe: { id: 42, email: "abe@acme.test", isActive: true, roles: [AUTHOR] }, // an Author on acme's roster
  nan: { id: 45, email: "nan@globex.test", isActive: true, roles: [EDITOR] }, // globex's administrator
  dan: { id: 47, email: "dan@nowhere.test", isActive: true, roles: [EDITOR] }, // an Editor on no workspace's roster
  root: { id: 3, email: "root@webx.test", isActive: true, roles: [SUPER] }, // the platform's own administrator: a Super Admin on no roster
  scheduler: { id: 2, email: "scheduler@webx.test", isActive: true, roles: [SUPER] }, // the account Studio makes its bookkeeping calls with
};

/** The types the engine's own tenant hook keeps to a workspace for an Editor (strapi-cms/src/index.ts, SCOPED), read from there when this
 * checkout has it and from the copy below when it does not (an export that carries Studio alone). tests/generic-route-coverage.test.ts
 * keeps the copy equal to the file. */
export const ENGINE_SCOPED_COPY = [
  "api::home-page.home-page", "api::article.article", "api::service.service", "api::faq.faq", "api::job.job", "api::banner.banner",
  "api::video.video", "api::award.award", "api::complaint.complaint", "api::application.application", "api::registration.registration",
  "api::consent-log.consent-log", "api::download.download", "api::ebook.ebook", "api::gallery.gallery", "api::popup.popup", "api::poll.poll",
  "api::landing.landing", "api::page.page", "api::blog.blog", "api::catalog.catalog", "api::weblink.weblink", "api::top-graphic.top-graphic",
  "api::event.event", "api::location.location", "api::sitemap-node.sitemap-node", "api::menu-item.menu-item", "api::contact-message.contact-message",
  "api::breaking-news.breaking-news", "api::dataset.dataset", "api::search-stat.search-stat", "api::block-type.block-type", "api::icon.icon",
  "api::release.release", "api::review.review",
];
/** The platform's own record types, as the engine keeps them (strapi-cms/src/utils/platform-types.ts): a person's own session changes none
 * of them and reads, at most, the own workspace's rows of those that hold no secret. Read from there when this checkout has it and from the
 * copy below when it does not. tests/generic-route-coverage.test.ts keeps the copy equal to the file. */
export const ENGINE_PLATFORM_COPY = [
  "api::tenant.tenant", "api::field-policy.field-policy", "api::custom-role.custom-role", "api::audit-log.audit-log", "api::page-template.page-template",
  "api::page-version.page-version", "api::doc-embedding.doc-embedding", "api::agent-thread.agent-thread", "api::agent-job.agent-job",
  "api::agent-schedule.agent-schedule", "api::mfa-enrollment.mfa-enrollment", "api::sso-credential.sso-credential",
  "api::stripe-webhook-event.stripe-webhook-event", "api::ab-event.ab-event",
];
export const PRODUCT = path.resolve(__dirname, "..", "..", "..");
export function enginePlatformFromSource(): string[] | null {
  const file = path.join(PRODUCT, "strapi-cms", "src", "utils", "platform-types.ts");
  if (!fs.existsSync(file)) return null;
  const body = /export const PLATFORM_TYPES[^=]*= \{([\s\S]*?)\n\};/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
  return [...body.matchAll(/'(api::[a-z-]+\.[a-z-]+)': \{\s*workspace:/g)].map((m) => m[1]);
}
export const PLATFORM = new Set(enginePlatformFromSource() ?? ENGINE_PLATFORM_COPY);
export function engineScopedFromSource(): string[] | null {
  const file = path.join(PRODUCT, "strapi-cms", "src", "index.ts");
  if (!fs.existsSync(file)) return null;
  const set = /export const SCOPED = new Set\(\[([\s\S]*?)\]\);/.exec(fs.readFileSync(file, "utf8"))?.[1].replace(/\/\/.*$/gm, "") ?? "";
  return [...set.matchAll(/'(api::[a-z-]+\.[a-z-]+)'/g)].map((m) => m[1]);
}
export const ENGINE_SCOPED = new Set(engineScopedFromSource() ?? ENGINE_SCOPED_COPY);
/** The types an Author reads every entry of in their workspace, changing only those they made (strapi-cms/src/utils/acting-rules.ts,
 * READ_WHOLE_WORKSPACE), read from there when this checkout has it and from the copy below when it does not; tests/entry-access.test.ts
 * keeps the copy equal to the file. */
export const AUTHOR_READS_WHOLE_COPY = ["api::block-type.block-type", "api::icon.icon"];
export function authorReadsWholeFromSource(): string[] | null {
  const file = path.join(PRODUCT, "strapi-cms", "src", "utils", "acting-rules.ts");
  if (!fs.existsSync(file)) return null;
  const set = /export const READ_WHOLE_WORKSPACE[^=]*= new Set\(\[([\s\S]*?)\]\);/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? "";
  return [...set.matchAll(/'(api::[a-z-]+\.[a-z-]+)'/g)].map((m) => m[1]);
}
export const AUTHOR_READS_WHOLE = new Set(authorReadsWholeFromSource() ?? AUTHOR_READS_WHOLE_COPY);
/** The types that have a draft and a published version, read from the content model (which every checkout and export has). The engine
 * answers a publish or an unpublish of any other type with a 500, whoever asks and whichever workspace the row is in (measured). */
export const PUBLISHABLE = new Set<string>((() => {
  const root = path.join(PRODUCT, "content-model", "api");
  if (!fs.existsSync(root)) return [] as string[];
  const out: string[] = [];
  for (const api of fs.readdirSync(root, { withFileTypes: true })) {
    if (!api.isDirectory()) continue;
    for (const type of fs.readdirSync(path.join(root, api.name), { withFileTypes: true })) {
      const schema = path.join(root, api.name, type.name, "schema.json");
      if (type.isDirectory() && fs.existsSync(schema) && JSON.parse(fs.readFileSync(schema, "utf8")).options?.draftAndPublish === true) out.push(`api::${api.name}.${type.name}`);
    }
  }
  return out;
})());

/** `maxPageSize`: the most rows the engine gives to a page whatever size is asked for (Strapi's content-manager gives 100); none by default.
 * `lacks`: an engine whose type does not have an attribute yet (an image older than the Studio calling it): a create or an update that
 * sends the key has it dropped without a word, as Strapi's content-manager drops a key its type does not have (`how: "drop"`), or is
 * refused with a 400 (`how: "reject"`); none by default. */
export const world: { tenants: Row[]; tables: Record<string, Row[]>; maxPageSize?: number; lacks?: { uid: string; key: string; how: "drop" | "reject" } } = { tenants: [], tables: {} };
export type Seen = { method: string; path: string; search: string; headers: Record<string, string>; body?: any };
export let seen: Seen[] = []; // every call made to the engine
let nextId = 900;

/** Two workspaces, each with its people: acme (an administrator and an Author) and globex. */
export function freshTenants(): Row[] {
  return [
    { id: 1, documentId: "t-acme", key: "acme", name: "ACME Agency", engine: "strapi", plan: "pro", adminEmails: ["ann@acme.test", "abe@acme.test"] },
    { id: 2, documentId: "t-globex", key: "globex", name: "GLOBEX Agency", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.test"] },
  ];
}

let lib: Lib;
type Lib = {
  gov: typeof import("../../lib/cms/governance");
  strapi: typeof import("../../lib/strapi");
  config: typeof import("../../lib/config");
  NextRequest: typeof import("next/server").NextRequest;
  work: { run<T>(store: unknown, fn: () => T): T };
  unit: { run<T>(store: unknown, fn: () => T): T };
  list: typeof import("../../app/api/cms/entries/[uid]/route");
  one: typeof import("../../app/api/cms/entries/[uid]/[id]/route");
  publish: typeof import("../../app/api/cms/entries/[uid]/[id]/publish/route");
  unpublish: typeof import("../../app/api/cms/entries/[uid]/[id]/unpublish/route");
};
export const governance = () => lib.gov;

/** The workspace a row's `tenant` relation names: a key (what the tables of a test hold) or the registry id Studio stamps a relation with
 * (tenantStamp); the engine answers both as the one workspace, and so does this. */
const keyOfTenant = (v: unknown): string | undefined => (typeof v === "number" ? world.tenants.find((t) => t.id === v)?.key : typeof v === "string" ? v : undefined);
/** The workspace key a call's row belongs to, whichever way its type names it. */
export const ownerOf = (row: Row | undefined): string | undefined => keyOfTenant(row?.tenant) ?? row?.tenantKey;
const tenantIdOf = (v: unknown) => world.tenants.find((t) => t.key === keyOfTenant(v))?.id;
/** A field of a row as a filter names it: `tenant.key` and `tenant.id` are the relation to the workspace. */
function valueAt(row: Row, field: string): unknown {
  if (field === "tenant.key") return keyOfTenant(row.tenant);
  if (field === "tenant.id") return tenantIdOf(row.tenant);
  return field.split(".").reduce<any>((v, k) => (v == null ? v : v[k]), row);
}
function matchesFilters(row: Row, params: URLSearchParams): boolean {
  for (const [name, raw] of params.entries()) {
    const m = /^filters((?:\[[A-Za-z0-9_]+\])+)\[\$(eq|ne|contains|gte|lte)\]$/.exec(name);
    if (!m) continue;
    const field = [...m[1].matchAll(/\[([A-Za-z0-9_]+)\]/g)].map((x) => x[1]).join(".");
    const have = valueAt(row, field);
    const want = raw;
    const s = have == null ? "" : String(have);
    if (m[2] === "eq" && s !== want) return false;
    if (m[2] === "ne" && s === want) return false;
    if (m[2] === "contains" && !s.includes(want)) return false;
    if (m[2] === "gte" && !(s >= want)) return false;
    if (m[2] === "lte" && !(s <= want)) return false;
  }
  return true;
}

function engine(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  const h = new Headers(init?.headers as any);
  const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
  seen.push({ method, path: u.pathname, search: u.search, headers: Object.fromEntries(h.entries()), body });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const refuse = (status: number, name: string, message: string) => json({ error: { status, name, message } }, status);
  if (u.pathname === "/admin/login" && method === "POST") {
    return body?.email === ACCOUNTS.scheduler.email && body?.password === "scheduler-password" ? json({ data: { token: "legacy-scheduler" } }) : json({ error: { message: "Invalid credentials" } }, 400);
  }
  const who = /^Bearer legacy-(\w+)$/.exec(h.get("authorization") || "")?.[1];
  let account = who ? ACCOUNTS[who] : undefined;
  const carrier = account; // the account the call came on, whoever it then acts for
  // A person signed in through webx-control, or a background job, reaches the engine on the scheduler's credential and names who is acting
  // in headers; the engine believes them from a service account only, for a person on the named workspace's roster who has an account of
  // their own, and then scopes and polices the call as that person (strapi-cms/src/index.ts, actingIdentity). Modelled on that source, not
  // measured on a running engine (the signed token of C4 step 8 is not made here: the unsigned headers are what a workspace that signs in
  // with the engine's own token is acted for with).
  const actingEmail = (h.get("x-webx-acting-email") || "").toLowerCase(), actingTenant = h.get("x-webx-acting-tenant") || "";
  if (account?.email === ACCOUNTS.scheduler.email && (actingEmail || actingTenant)) {
    const roster = world.tenants.find((t) => t.key === actingTenant);
    const person = Object.values(ACCOUNTS).find((a) => a.email === actingEmail);
    if (!roster || !(roster.adminEmails || []).includes(actingEmail) || !person || !person.isActive) {
      return refuse(403, "ForbiddenError", "The acting user does not belong to this workspace.");
    }
    account = person;
  }
  // Studio's own question of the engine: who owns this row of a type the engine scopes (strapi-cms/src/api/internal)
  if (u.pathname === "/api/internal/tenant-of") {
    if (h.get("x-internal-secret") !== SECRET) return json({ error: "unauthorized" }, 401);
    const uid = u.searchParams.get("uid") ?? "";
    if (!ENGINE_SCOPED.has(uid)) return json({ error: "uid is not a tenant-scoped content type" }, 400);
    const row = (world.tables[uid] ?? []).find((r) => r.documentId === u.searchParams.get("id"));
    const key = keyOfTenant(row?.tenant);
    return json({ tenant: key ? { key, id: tenantIdOf(key) } : null });
  }
  if (u.pathname === "/admin/users/me") return account ? json({ data: account }) : json({ error: "no" }, 401);
  const m = /^\/content-manager\/collection-types\/([^/]+)(?:\/([^/]+))?(?:\/actions\/(publish|unpublish))?$/.exec(u.pathname);
  if (!m) return json({ results: [], data: {}, pagination: { total: 0, pageCount: 1 } });
  const uid = decodeURIComponent(m[1]);
  const id = m[2] === undefined ? undefined : decodeURIComponent(m[2]);
  if (!account) return refuse(401, "UnauthorizedError", "Missing or invalid credentials.");
  const isSuper = account.roles.some((r) => r.id === SUPER.id);
  const isAuthor = account.roles.some((r) => r.id === AUTHOR.id);
  // the workspace the engine's hook narrows this caller to: the one whose roster lists them; none for a Super Admin, and none for an
  // account that is on no roster (which is why that account is not narrowed at all)
  const mine = isSuper ? null : (world.tenants.find((t) => (t.adminEmails || []).includes(account.email))?.key ?? null);
  const rows = world.tables[uid] ?? [];
  // one of the platform's own record types asked with a person's own token (the shared account keeps its rules, whoever it acts for): the
  // engine's default roles hold no content-manager action on them, so a person's own call is refused whatever it asks (a custom role that
  // an operator gave one reads the own workspace's rows of the types that hold no secret, which the engine's own tests ask, not this fake)
  if (PLATFORM.has(uid) && carrier?.email !== ACCOUNTS.scheduler.email && !isSuper) return refuse(403, "ForbiddenError", "Policy Failed");
  // what the caller's engine role lets them see of a table: an Author, only what they made, besides a read of every entry of their workspace
  // of the types a page is built from; an Editor, all, narrowed by the hook where it applies
  const reaches = (r: Row): boolean => {
    if (isSuper) return true;
    if (isAuthor) return r.createdBy === account.id || (method === "GET" && AUTHOR_READS_WHOLE.has(uid) && mine !== null && keyOfTenant(r.tenant) === mine);
    return !(ENGINE_SCOPED.has(uid) && mine && keyOfTenant(r.tenant) !== mine);
  };
  // an engine that does not have the attribute: the key is refused, or dropped from what is kept (the call that was recorded above keeps what was sent)
  const lacking = world.lacks && world.lacks.uid === uid ? world.lacks : null;
  if (lacking && body && lacking.key in body && (method === "POST" || method === "PUT") && lacking.how === "reject") {
    return refuse(400, "ValidationError", "Invalid key " + lacking.key);
  }
  const keptOf = (b: any) => { if (!lacking || !b) return b; const { [lacking.key]: _dropped, ...rest } = b; return rest; };
  if (method === "POST" && !id) {
    if (!isSuper && !isAuthor && ENGINE_SCOPED.has(uid) && mine) body.tenant = mine; // the hook stamps the caller's workspace
    const row: Row = { documentId: "new-" + nextId++, createdBy: account.id, ...keptOf(body) };
    world.tables[uid] = [...rows, row];
    return json({ data: row }, 201);
  }
  if (id === undefined) {
    const visible = rows.filter((r) => reaches(r) && matchesFilters(r, u.searchParams));
    // sort=<field>:<asc|desc>, as Strapi's list takes it, and the page asked for (page and pageSize), with the total of what matched
    const [sortField, sortDir = "asc"] = (u.searchParams.get("sort") || "").split(":");
    if (sortField) visible.sort((a, b) => (String(valueAt(a, sortField) ?? "") < String(valueAt(b, sortField) ?? "") ? -1 : String(valueAt(a, sortField) ?? "") > String(valueAt(b, sortField) ?? "") ? 1 : 0) * (sortDir.toLowerCase() === "desc" ? -1 : 1));
    const size = Math.min(Number(u.searchParams.get("pageSize") || 25), world.maxPageSize ?? Infinity), at = Number(u.searchParams.get("page") || 1);
    const paged = visible.slice((at - 1) * size, at * size);
    return json({ results: paged, pagination: { total: visible.length, pageCount: Math.max(1, Math.ceil(visible.length / size)) } });
  }
  const locale = u.searchParams.get("locale");
  const row = rows.find((r) => r.documentId === id && (!locale || (r.locale ?? "en") === locale));
  if (!row) return refuse(404, "NotFoundError", "Not Found");
  if (!reaches(row)) return refuse(403, "ForbiddenError", "Forbidden");
  if (m[3]) return PUBLISHABLE.has(uid) ? json({ data: row }) : json({ error: { status: 500, name: "InternalServerError", message: "Internal Server Error" } }, 500);
  if (method === "PUT") {
    // the hook re-stamps an update with the caller's workspace and refuses another's row (above, by `reaches`)
    Object.assign(row, keptOf(body));
    return json({ data: row });
  }
  if (method === "DELETE") {
    world.tables[uid] = rows.filter((r) => r !== row);
    return json({ data: row });
  }
  return json({ data: row });
}

const realFetch = globalThis.fetch;
/** More places a test fakes, besides the engine (the control plane, say): the first whose prefix the address starts with answers. */
const routes: { prefix: string; handler: (url: string, init?: RequestInit) => Response | Promise<Response> }[] = [];
export function onFetch(prefix: string, handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void { routes.push({ prefix, handler }); }
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  for (const r of routes) if (url.startsWith(r.prefix)) return r.handler(url, init);
  if (url.startsWith(STRAPI)) return engine(url, init);
  throw new Error("a call to somewhere this test does not fake: " + url);
}

/** Sets the environment, loads Studio's modules and puts the fake engine behind `fetch`. Call from `before`. */
export async function installFakeEngine(): Promise<void> {
  // PUBLIC_SITE_AUTO_REBUILD: a publish asks for a build of the public site, with a timer of its own; none here
  Object.assign(process.env, { STRAPI_URL: STRAPI, STRAPI_INTERNAL_SECRET: SECRET, STRAPI_SCHEDULER_EMAIL: ACCOUNTS.scheduler.email, STRAPI_SCHEDULER_PASSWORD: "scheduler-password", PUBLIC_SITE_AUTO_REBUILD: "off" });
  for (const name of ["WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE", "WEBX_LEGACY_SIGN_IN", "WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_HOLDS", "WEBX_CONTROL_QUEUE", "WEBX_CONTROL_REBUILDS", "LITELLM_URL"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    gov: await import("../../lib/cms/governance"),
    strapi: await import("../../lib/strapi"),
    config: await import("../../lib/config"),
    NextRequest: (await import("next/server")).NextRequest,
    work: work.workAsyncStorage as unknown as Lib["work"],
    unit: unit.workUnitAsyncStorage as unknown as Lib["unit"],
    list: await import("../../app/api/cms/entries/[uid]/route"),
    one: await import("../../app/api/cms/entries/[uid]/[id]/route"),
    publish: await import("../../app/api/cms/entries/[uid]/[id]/publish/route"),
    unpublish: await import("../../app/api/cms/entries/[uid]/[id]/unpublish/route"),
  };
  globalThis.fetch = fakeFetch as typeof fetch;
}
export function removeFakeEngine(): void { globalThis.fetch = realFetch; }

/** The two workspaces and no rows but theirs; call from `beforeEach`, then put the rows a test needs into `world.tables`. */
export function resetWorld(): void {
  world.tenants = freshTenants();
  world.tables = { [TENANT]: world.tenants };
  world.maxPageSize = undefined;
  world.lacks = undefined;
  routes.length = 0;
  controlSessions.clear();
  controlCookies.clear();
  seen = [];
  nextId = 900;
  lib.gov.invalidateTenantCache();
  lib.gov.invalidateFieldPolicyCache?.(); // the policies a test left are not the next test's
}

// ---- a person signed in through webx-control: a control plane faked here, which signs session tokens as the real one does (EdDSA, its key set
// published as JWKS, a status for each session), and a session cookie of such a person that `api` and `asMember` take for `who` ----------------
export const CONTROL = "http://control.fake.test";
export const CONTROL_TOKEN = "broker-token-for-tests";
const signing = crypto.generateKeyPairSync("ed25519");
const SIGNING_KID = "fake-signing-key";
const controlSessions = new Map<string, Record<string, unknown>>();
const controlCookies = new Map<string, string>();
let sessionSeq = 0;
function controlPlaneFake(url: string): Response {
  const u = new URL(url);
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/.well-known/jwks.json") return json({ keys: [{ ...signing.publicKey.export({ format: "jwk" }), kid: SIGNING_KID, alg: "EdDSA", use: "sig" }] });
  if (u.pathname === "/internal/audit") return json({ data: {} }, 201); // an audit row, taken and kept by no one here
  const session = /^\/internal\/sessions\/([^/]+)$/.exec(u.pathname);
  if (session) {
    const status = controlSessions.get(decodeURIComponent(session[1]));
    return status ? json({ data: status }) : json({ error: { message: "no such session" } }, 404);
  }
  // no sign-in settings for any workspace (every workspace also signs in with the engine's own sign-in), and no acting token to give:
  // the engine is told who acts in the headers
  return json({ error: { message: "this fake gives sessions and keys only" } }, 404);
}
/** Switches sign-in through webx-control on, against the control plane faked here; call from `beforeEach`, after resetWorld. */
export function installFakeControl(): void {
  Object.assign(process.env, { WEBX_CONTROL_IDENTITY: "both", WEBX_CONTROL_URL: CONTROL, WEBX_CONTROL_AUTH_TOKEN: CONTROL_TOKEN });
  onFetch(CONTROL, controlPlaneFake);
}
export function removeFakeControl(): void {
  for (const name of ["WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_AUTH_TOKEN"]) delete process.env[name];
}
/** A person with a session made by webx-control in workspace `tenantKey`, under the name `name` (which `api` and `asMember` then take for
 * `who`); their roles are `role` there (webx-control's own: admin, editor, author or viewer). Their engine account is the one of ACCOUNTS
 * with their e-mail address, as Studio looks for it. */
export function controlMember(name: string, person: { email: string; tenantKey: string; role?: string; superAdmin?: boolean }): string {
  const sid = "fake-session-" + ++sessionSeq;
  const role = person.role ?? "editor", sa = person.superAdmin === true, uid = "u-" + person.email;
  controlSessions.set(sid, { active: true, reason: null, tenantKey: person.tenantKey, scope: "full", mfa: false, uid, role, crole: null, sa, workspaces: [{ key: person.tenantKey, role }] });
  const now = Math.floor(Date.now() / 1000);
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = part({ alg: "EdDSA", kid: SIGNING_KID, typ: "JWT" });
  const body = part({
    iss: "webx-control", aud: "webx-studio", sub: person.email, uid, name: null, sid, tid: person.tenantKey, role, crole: null, sa, mfa: false, amr: [],
    scope: "full", iat: now, nbf: now, exp: now + 900, jti: "j-" + sid,
  });
  const signature = crypto.sign(null, Buffer.from(`${head}.${body}`), signing.privateKey).toString("base64url");
  controlCookies.set(name, `${lib.config.CONTROL_ACCESS_COOKIE}=${head}.${body}.${signature}`);
  return name;
}
/** A person signed in to a workspace that runs on WordPress, with an application password (the engine's own token, a Basic string of the
 * WordPress user's name), under the name `name`, which `api` and `asMember` then take for `who`. The WordPress they ask is the test's own
 * (onFetch), which answers by that user name; their workspace is the one whose roster lists the e-mail address it gives. */
export function wordpressMember(name: string, wordpressUser: string): string {
  const basic = Buffer.from(wordpressUser + ":app-password").toString("base64");
  controlCookies.set(name, `${lib.config.SESSION_COOKIE}=${basic}; ${lib.config.ENGINE_COOKIE}=wordpress`);
  return name;
}

/** The cookie header of `who`: a key of ACCOUNTS (the engine's own token) or a name made by controlMember or wordpressMember. */
const cookieFor = (who: string) => controlCookies.get(who) ?? "webx_session=legacy-" + who;

/** Runs `fn` as `who` (a key of ACCOUNTS, signed in with the engine's own token, or a name made by controlMember): inside a
 * request, as a route handler is. */
export async function asMember<T>(who: string, fn: () => Promise<T>): Promise<T> {
  const cookie = cookieFor(who);
  const cookies = new lib.NextRequest(STUDIO + "/", { headers: { cookie } }).cookies;
  return lib.work.run({ route: "/test", page: "/test" }, () => lib.unit.run({ type: "request", phase: "render", cookies }, fn));
}

/** Runs `fn` as a background job of `who` (a key of ACCOUNTS, on a workspace's roster): no request, no cookie, the scheduler's credential,
 * and the person named as acting, as lib/cms/governance.ts's runAsJobOwner makes it. */
export async function asJob<T>(who: string, tenantKey: string, fn: () => Promise<T>): Promise<T> {
  const account = ACCOUNTS[who];
  const user = { id: String(account.id), email: account.email, roles: account.roles.map((r) => r.name), isSuperAdmin: false, customRole: null };
  return lib.strapi.withServiceToken("legacy-scheduler", () => lib.strapi.withActingSession({ engine: "strapi", tenantKey, email: account.email, user, jobId: "job-" + who }, fn));
}

type Answer = { status: number; json: any };
async function call(who: string, make: (cookie: string) => Promise<Response>): Promise<Answer> {
  const res = await asMember(who, () => make(cookieFor(who)));
  return { status: res.status, json: await res.json().catch(() => null) };
}
type Query = { page?: number; pageSize?: number; sort?: string; filter?: { field: string; op: "eq" | "ne" | "contains" | "gte" | "lte"; value: string }[]; access?: boolean };
const search = (q?: Query) => {
  const p = new URLSearchParams();
  if (q?.access) p.set("access", "1");
  if (q?.page) p.set("page", String(q.page));
  if (q?.pageSize) p.set("pageSize", String(q.pageSize));
  if (q?.sort) p.set("sort", q.sort);
  if (q?.filter) p.set("filter", JSON.stringify(q.filter));
  return p.toString() ? "?" + p.toString() : "";
};
const jsonBody = (cookie: string, method: string, body: unknown) => ({ method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });

/** The generic content routes, as `who` calls them. */
export const api = {
  list: (who: string, uid: string, q?: Query) =>
    call(who, (cookie) => lib.list.GET(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}${search(q)}`, { headers: { cookie } }), { params: Promise.resolve({ uid }) })),
  get: (who: string, uid: string, id: string) =>
    call(who, (cookie) => lib.one.GET(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}/${id}`, { headers: { cookie } }), { params: Promise.resolve({ uid, id }) })),
  post: (who: string, uid: string, data: unknown) =>
    call(who, (cookie) => lib.list.POST(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}`, jsonBody(cookie, "POST", data)), { params: Promise.resolve({ uid }) })),
  put: (who: string, uid: string, id: string, data: unknown) =>
    call(who, (cookie) => lib.one.PUT(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}/${id}`, jsonBody(cookie, "PUT", data)), { params: Promise.resolve({ uid, id }) })),
  del: (who: string, uid: string, id: string) =>
    call(who, (cookie) => lib.one.DELETE(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}/${id}`, { method: "DELETE", headers: { cookie } }), { params: Promise.resolve({ uid, id }) })),
  publish: (who: string, uid: string, id: string) =>
    call(who, (cookie) => lib.publish.POST(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}/${id}/publish`, jsonBody(cookie, "POST", {})), { params: Promise.resolve({ uid, id }) })),
  unpublish: (who: string, uid: string, id: string) =>
    call(who, (cookie) => lib.unpublish.POST(new lib.NextRequest(`${STUDIO}/api/cms/entries/${uid}/${id}/unpublish`, jsonBody(cookie, "POST", {})), { params: Promise.resolve({ uid, id }) })),
};

export const show = (v: unknown) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
/** The ids of the rows an answer to a list holds. */
export const idsOf = (a: Answer): string[] => (a.json?.data ?? a.json?.results ?? []).map((r: Row) => r.documentId);
/** The calls the engine was asked, for one content type. */
export const callsFor = (uid: string) => seen.filter((c) => c.path.startsWith("/content-manager/collection-types/" + uid));
