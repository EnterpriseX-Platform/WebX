// AI translate reads the entry it is sent from the engine and gives its text to the AI provider. It is called here as a member of one
// workspace, in this process, against an engine faked by tables of rows and a stand-in provider that writes down what it is sent. Made-up
// names only; nothing here reaches a network or a key.
//
// What the fake engine does is measured, not guessed. On 15 Dec 2026, on a scratch Strapi 5.48.0 with a database of its own and two
// workspaces, a request made with an Editor's own token to /content-manager/collection-types/<type>/<id> (the credential and the address
// the route read the entry with) answered:
//  - a type the engine scopes to a workspace (an article, a dataset): the Editor's own workspace's entry 200, the other workspace's 403;
//    for an account on no workspace's roster, the other workspace's entry too, whole (200);
//  - a type it does not scope (the workspace registry, a search embedding, a page template, an agent's thread, a custom role, a single
//    sign-on credential): 200 with the row, whichever workspace it belongs to;
//  - with the engine's MFA gate on (its default; MFA_ENABLED=false turns it off): 401 to every one of them unless the request carries
//    the internal secret, which every call the content adapters make carries and this route's own call did not.
// The first tests ask the fake these questions directly, so that the others cannot pass for want of a fake that is kinder than the engine.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// next/headers' cookies() needs a request scope; Next's stores are real AsyncLocalStorage instances only when this exists as they load
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.translate.test";
const LLM = "http://llm.translate.test";
const STUDIO = "http://studio.translate.test";
const SECRET = "internal-secret-for-tests";

const ARTICLE = "api::article.article";
const DATASET = "api::dataset.dataset";
const TENANT = "api::tenant.tenant";
const EMBEDDING = "api::doc-embedding.doc-embedding";
const TEMPLATE = "api::page-template.page-template";
const THREAD = "api::agent-thread.agent-thread";
const CUSTOM_ROLE = "api::custom-role.custom-role";
const SSO = "api::sso-credential.sso-credential";
const REVIEW = "api::review.review";

type Role = { id: number; name: string };
type Account = { id: number; email: string; isActive: boolean; roles: Role[] };
const SUPER: Role = { id: 1, name: "Super Admin" };
const EDITOR: Role = { id: 2, name: "Editor" };
const ACCOUNTS: Record<string, Account> = {
  ann: { id: 41, email: "ann@acme.test", isActive: true, roles: [EDITOR] }, // acme's administrator
  bob: { id: 42, email: "bob@acme.test", isActive: true, roles: [EDITOR] }, // acme, under a custom role that may not view articles
  cora: { id: 43, email: "cora@acme.test", isActive: true, roles: [EDITOR] }, // acme, under a custom role that may view them
  nan: { id: 45, email: "nan@globex.test", isActive: true, roles: [EDITOR] }, // globex's administrator
  dan: { id: 47, email: "dan@nowhere.test", isActive: true, roles: [EDITOR] }, // an Editor on no workspace's roster (taken off one while signed in)
  scheduler: { id: 2, email: "scheduler@webx.test", isActive: true, roles: [SUPER] }, // the account Studio makes its bookkeeping calls with
};

type Row = Record<string, any> & { documentId: string };
let tenants: Row[] = [];
let tables: Record<string, Row[]> = {};
const freshTenants = (): Row[] => [
  {
    id: 1, documentId: "t-acme", key: "acme", name: "ACME Agency", engine: "strapi", plan: "pro",
    adminEmails: ["ann@acme.test", "bob@acme.test", "cora@acme.test"],
    customRoleAssignments: { "bob@acme.test": "no-articles", "cora@acme.test": "article-reader" },
  },
  { id: 2, documentId: "t-globex", key: "globex", name: "GLOBEX Agency", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.test"] },
];
const freshTables = (registry: Row[]): Record<string, Row[]> => ({
  [TENANT]: registry,
  [ARTICLE]: [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours", excerpt: "Open every weekday.", body: "<p>ACME is open from nine to five.</p>" },
    { documentId: "art-acme-empty", locale: "en", tenant: "acme", slug: "nothing-to-say" },
    { documentId: "art-globex-1", locale: "en", tenant: "globex", title: "GLOBEX layoff plan", excerpt: "Quarter four headcount.", body: "<p>GLOBEX will let a third of its staff go.</p>" },
  ],
  [DATASET]: [
    { documentId: "ds-acme-1", tenant: "acme", title: "ACME branches", description: "Where ACME has an office." },
    { documentId: "ds-globex-1", tenant: "globex", title: "GLOBEX clients", description: "Who GLOBEX works for." },
  ],
  [EMBEDDING]: [
    { documentId: "emb-acme-1", tenantKey: "acme", title: "ACME search entry about opening hours" },
    { documentId: "emb-globex-1", tenantKey: "globex", title: "GLOBEX search entry about the merger" },
  ],
  [TEMPLATE]: [
    { documentId: "tpl-acme-1", tenantKey: "acme", name: "ACME landing", description: "A page for ACME." },
    { documentId: "tpl-globex-1", tenantKey: "globex", name: "GLOBEX private template", description: "Not for anyone else." },
  ],
  [THREAD]: [
    { documentId: "thr-acme-1", tenantKey: "acme", title: "Draft the ACME notice" },
    { documentId: "thr-globex-1", tenantKey: "globex", title: "Draft the GLOBEX layoff notice" },
  ],
  [CUSTOM_ROLE]: [
    { id: 71, documentId: "cr-acme-1", tenantKey: "acme", roleKey: "no-articles", name: "ACME no articles", permissions: { [ARTICLE]: { view: false } } },
    { id: 72, documentId: "cr-acme-2", tenantKey: "acme", roleKey: "article-reader", name: "ACME article reader", permissions: { [ARTICLE]: { view: true } } },
    { id: 73, documentId: "cr-globex-1", tenantKey: "globex", roleKey: "secret", name: "GLOBEX secret role", permissions: {} },
  ],
  [SSO]: [
    { documentId: "sso-acme-1", tenantKey: "acme", name: "ACME single sign-on" },
    { documentId: "sso-globex-1", tenantKey: "globex", name: "GLOBEX single sign-on" },
  ],
  [REVIEW]: [],
});

/** What the engine's own tenant hook keeps to a workspace for an Editor (strapi-cms/src/index.ts, SCOPED); the rest it does not. */
const SCOPED_BY_ENGINE = new Set([ARTICLE, DATASET, REVIEW]);

type Seen = { method: string; path: string; search: string; headers: Record<string, string>; body?: any };
let seen: Seen[] = []; // every call made to the engine
let providerSaw: any[] = []; // every request the AI provider was sent
let mfaGate = false; // the engine's MFA gate
let providerDown = false;
let override: ((call: Seen) => Response | undefined) | null = null;
let nextId = 900;

function provider(init?: RequestInit): Response {
  const body = JSON.parse(String(init?.body));
  providerSaw.push(body);
  if (providerDown) return new Response("down", { status: 500 });
  // the route sends "Translate these fields to Thai:\n<the fields as JSON>"; the stand-in "translates" by putting [th] before each value
  const prompt: string = body.messages[body.messages.length - 1].content;
  const source = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
  const fields = Object.fromEntries(Object.entries(source).map(([k, v]) => [k, "[th] " + v]));
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ fields }) } }] }), { status: 200, headers: { "content-type": "application/json" } });
}

function engine(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  const h = new Headers(init?.headers as any);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const call: Seen = { method, path: u.pathname, search: u.search, headers: Object.fromEntries(h.entries()), body };
  seen.push(call);
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/admin/login" && method === "POST") {
    return body?.email === ACCOUNTS.scheduler.email && body?.password === "scheduler-password" ? json({ data: { token: "legacy-scheduler" } }) : json({ error: { message: "Invalid credentials" } }, 400);
  }
  const who = /^Bearer legacy-(\w+)$/.exec(h.get("authorization") || "")?.[1];
  const account = who ? ACCOUNTS[who] : undefined;
  if (u.pathname === "/admin/users/me") return account ? json({ data: account }) : json({ error: "no" }, 401);
  const m = /^\/content-manager\/collection-types\/([^/]+)(?:\/([^/]+))?$/.exec(u.pathname);
  if (!m) return json({ results: [], data: {}, pagination: { total: 0, pageCount: 1 } });
  const uid = decodeURIComponent(m[1]);
  const id = m[2] === undefined ? undefined : decodeURIComponent(m[2]);
  if (mfaGate && h.get("x-internal-secret") !== SECRET) {
    return json({ error: { status: 401, name: "MfaRequiredError", message: "Complete MFA at /api/mfa before using the admin API." } }, 401);
  }
  if (!account) return json({ error: { status: 401, name: "UnauthorizedError", message: "Missing or invalid credentials." } }, 401);
  if (override) { const o = override(call); if (o) return o; }
  // the workspace the engine's hook narrows this caller to: the one whose roster lists them; none for a Super Admin, and none for
  // an account that is on no roster (which is why that account is not narrowed at all)
  const mine = account.roles.some((r) => r.id === SUPER.id) ? null : (tenants.find((t) => (t.adminEmails || []).includes(account.email))?.key ?? null);
  const rows = tables[uid] ?? [];
  if (method === "POST") {
    const row: Row = { documentId: "new-" + nextId++, ...body };
    tables[uid] = [...rows, row];
    return json({ data: row }, 201);
  }
  if (id === undefined) {
    const visible = SCOPED_BY_ENGINE.has(uid) && mine ? rows.filter((r) => r.tenant === mine) : rows;
    return json({ results: visible, pagination: { total: visible.length, pageCount: 1 } });
  }
  const locale = u.searchParams.get("locale");
  const row = rows.find((r) => r.documentId === id && (!locale || (r.locale ?? "en") === locale));
  if (!row) return json({ error: { status: 404, name: "NotFoundError", message: "Not Found" } }, 404);
  if (SCOPED_BY_ENGINE.has(uid) && mine && row.tenant !== mine) return json({ error: { status: 403, name: "ForbiddenError", message: "Forbidden" } }, 403);
  return json({ data: row });
}

const realFetch = globalThis.fetch;
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(LLM)) return provider(init);
  if (url.startsWith(STRAPI)) return engine(url, init);
  throw new Error("a call to somewhere this test does not fake: " + url);
}

type Lib = {
  translate: typeof import("../app/api/ai/translate/route");
  gov: typeof import("../lib/cms/governance");
  NextRequest: typeof import("next/server").NextRequest;
  work: { run<T>(store: unknown, fn: () => T): T };
  unit: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

before(async () => {
  Object.assign(process.env, { STRAPI_URL: STRAPI, STRAPI_INTERNAL_SECRET: SECRET, LITELLM_URL: LLM });
  Object.assign(process.env, { STRAPI_SCHEDULER_EMAIL: ACCOUNTS.scheduler.email, STRAPI_SCHEDULER_PASSWORD: "scheduler-password" });
  for (const name of ["WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE", "WEBX_LEGACY_SIGN_IN", "WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_HOLDS", "WEBX_CONTROL_QUEUE", "WEBX_CONTROL_REBUILDS"]) delete process.env[name];
  // lib/llm.ts reads LITELLM_URL once, as it loads: set above, before the route is imported
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    translate: await import("../app/api/ai/translate/route"),
    gov: await import("../lib/cms/governance"),
    NextRequest: (await import("next/server")).NextRequest,
    work: work.workAsyncStorage as unknown as Lib["work"],
    unit: unit.workUnitAsyncStorage as unknown as Lib["unit"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  tenants = freshTenants();
  tables = freshTables(tenants);
  seen = [];
  providerSaw = [];
  mfaGate = false;
  providerDown = false;
  override = null;
  nextId = 900;
  lib.gov.invalidateTenantCache();
});

/** Posts to the route as `who` (a key of ACCOUNTS), who is signed in with the engine's own token as before; `cookie` for no sign-in at all. */
async function translate(who: string, body: unknown, cookie = "webx_session=legacy-" + who) {
  const req = new lib.NextRequest(STUDIO + "/api/ai/translate", { method: "POST", headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json" }, body: JSON.stringify(body) });
  const cookies = new lib.NextRequest(STUDIO + "/", { headers: cookie ? { cookie } : {} }).cookies;
  const res: Response = await lib.work.run({ route: "/test", page: "/test" }, () =>
    lib.unit.run({ type: "request", phase: "render", cookies }, () => lib.translate.POST(req)));
  return { status: res.status, json: await res.json().catch(() => null) };
}
const show = (v: unknown) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };
const good = (docId = "art-acme-1") => ({ uid: ARTICLE, docId, locale: "en", targetLocale: "th" });
/** the calls that asked the engine for one entry (not the registry, not a list) */
const entryReads = () => seen.filter((c) => c.method === "GET" && /^\/content-manager\/collection-types\/[^/]+\/[^/]+$/.test(c.path));
const providerText = () => JSON.stringify(providerSaw);
const reviews = () => tables[REVIEW] ?? [];
/** a refused request: the provider was sent nothing at all, and no review was filed */
function nothingWent() {
  assert.equal(providerSaw.length, 0, "the provider was sent something: " + providerText());
  assert.equal(reviews().length, 0, "a review was filed");
}

describe("the fake engine answers as the measured engine did", () => {
  const ask = (who: string, uid: string, id: string, secret = true) =>
    fetch(STRAPI + "/content-manager/collection-types/" + uid + "/" + id, { headers: { authorization: "Bearer legacy-" + who, ...(secret ? { "x-internal-secret": SECRET } : {}) } });
  const OTHER_WORKSPACES_ROWS: [string, string][] = [[TENANT, "t-globex"], [EMBEDDING, "emb-globex-1"], [TEMPLATE, "tpl-globex-1"], [THREAD, "thr-globex-1"], [CUSTOM_ROLE, "cr-globex-1"], [SSO, "sso-globex-1"]];

  it("keeps an Editor to their own workspace in the types it scopes, and gives the others whole, whichever workspace has them", async () => {
    assert.equal((await ask("ann", ARTICLE, "art-acme-1")).status, 200);
    assert.equal((await ask("ann", ARTICLE, "art-globex-1")).status, 403);
    assert.equal((await ask("ann", DATASET, "ds-globex-1")).status, 403);
    for (const [uid, id] of OTHER_WORKSPACES_ROWS) assert.equal((await ask("ann", uid, id)).status, 200, uid);
  });

  it("does not narrow an account that is on no workspace's roster at all", async () => {
    assert.equal((await ask("dan", ARTICLE, "art-globex-1")).status, 200);
    assert.equal((await ask("dan", ARTICLE, "art-acme-1")).status, 200);
  });

  it("with its MFA gate on, turns down every call that does not carry the internal secret, and answers as before to one that does", async () => {
    mfaGate = true;
    for (const [uid, id] of [[ARTICLE, "art-acme-1"], ...OTHER_WORKSPACES_ROWS]) {
      assert.equal((await ask("ann", uid, id, false)).status, 401, uid);
      assert.equal((await ask("ann", uid, id, true)).status, 200, uid);
    }
    assert.equal((await ask("ann", ARTICLE, "art-globex-1", true)).status, 403);
  });
});

describe("AI translate: an entry of the caller's own workspace", () => {
  it("is translated: the provider is given its text, and a review is filed for the caller's workspace", async () => {
    const r = await translate("ann", good());
    assert.equal(r.status, 200, show(r.json));
    assert.deepEqual(r.json.fields, { title: "[th] ACME opening hours", excerpt: "[th] Open every weekday.", body: "[th] <p>ACME is open from nine to five.</p>" });
    assert.equal(r.json.targetLocale, "th");
    assert.ok(r.json.reviewId, show(r.json));
    // the provider was given that entry's text, once, and nothing of anyone else's
    assert.equal(providerSaw.length, 1);
    assert.match(providerText(), /ACME opening hours/);
    assert.doesNotMatch(providerText(), /GLOBEX/);
    // the engine was asked for the entry at the address it always was, with the caller's own token; and once more, with no language, when
    // the review was filed: a review names only an entry its writer can read (tests/review-gate-scope.test.ts), asked of governed.get
    const reads = entryReads();
    assert.equal(reads.length, 2);
    assert.equal(reads[0].path, "/content-manager/collection-types/api::article.article/art-acme-1");
    assert.equal(reads[0].search, "?locale=en");
    assert.equal(reads[0].headers.authorization, "Bearer legacy-ann");
    assert.equal(reads[1].path, reads[0].path);
    assert.equal(reads[1].search, "");
    assert.equal(reads[1].headers.authorization, "Bearer legacy-ann");
    // the review is acme's (its id in the registry), and says what it is a translation of
    assert.equal(reviews().length, 1);
    assert.equal(reviews()[0].tenant, 1);
    assert.equal(reviews()[0].documentRef, "art-acme-1");
    assert.equal(reviews()[0].contentType, ARTICLE);
    assert.equal(reviews()[0].kind, "translation");
    assert.equal(reviews()[0].stage, "in_review");
    assert.deepEqual(reviews()[0].payload, { targetLocale: "th", sourceLocale: "en", fields: r.json.fields });
  });

  it("is translated when the engine's MFA gate is on, as every call Studio makes is: the call carries the internal secret", async () => {
    mfaGate = true;
    const r = await translate("ann", good());
    assert.equal(r.status, 200, show(r.json));
    assert.equal(entryReads()[0].headers["x-internal-secret"], SECRET);
    assert.equal(reviews().length, 1);
  });

  it("includes the site's datasets", async () => {
    const r = await translate("ann", { uid: DATASET, docId: "ds-acme-1", targetLocale: "th" });
    assert.equal(r.status, 200, show(r.json));
    assert.deepEqual(r.json.fields, { title: "[th] ACME branches", description: "[th] Where ACME has an office." });
    assert.equal(reviews()[0].contentType, DATASET);
  });

  it("is translated for a person whose custom role may view that type", async () => {
    const r = await translate("cora", good());
    assert.equal(r.status, 200, show(r.json));
    assert.equal(providerSaw.length, 1);
    assert.equal(reviews().length, 1);
  });

  it("is asked of the engine in the locale it was sent in, and in none when it was sent none", async () => {
    // the entry has no Thai version: the engine's own answer comes back, and it was asked for Thai (the fake answers 404 only then)
    assert.equal((await translate("ann", { ...good(), locale: "th" })).status, 404);
    nothingWent();
    for (const locale of ["", undefined, null]) {
      seen = [];
      const r = await translate("ann", { uid: ARTICLE, docId: "art-acme-1", targetLocale: "th", ...(locale === undefined ? {} : { locale }) });
      assert.equal(r.status, 200, show(locale) + " " + show(r.json));
      assert.equal(entryReads()[0].search, "", show(locale));
    }
  });

  it("is a 400 when the locale is not text, before the engine is asked anything", async () => {
    for (const locale of [7, true, { code: "en" }, ["en"]]) {
      const r = await translate("ann", { ...good(), locale });
      assert.deepEqual([r.status, r.json], [400, { error: "locale is not valid" }], show(locale));
    }
    assert.equal(seen.length, 0);
    nothingWent();
  });
});

describe("AI translate: what belongs to another workspace", () => {
  it("is refused for an entry of a type the engine scopes, and the provider is sent nothing", async () => {
    for (const body of [good("art-globex-1"), { uid: DATASET, docId: "ds-globex-1", targetLocale: "th" }]) {
      const r = await translate("ann", body);
      assert.equal(r.status, 403, show(body) + " " + show(r.json));
      assert.doesNotMatch(show(r.json), /GLOBEX/);
    }
    nothingWent();
  });

  // The engine hands every one of these to any Editor whole, whichever workspace has the row (measured, above). governed.get refuses the
  // registry row and the page template of another workspace and the types that have their own screens (the agent's threads, custom roles,
  // single sign-on credentials), but not a search embedding, and all of them are not content to translate: so the route says which types
  // it takes.
  const OTHER: [string, string][] = [
    [TENANT, "t-globex"], [EMBEDDING, "emb-globex-1"], [TEMPLATE, "tpl-globex-1"], [THREAD, "thr-globex-1"], [CUSTOM_ROLE, "cr-globex-1"], [SSO, "sso-globex-1"],
  ];
  it("is refused for every row of a type the engine does not scope, and the provider is sent nothing", async () => {
    const answers: [string, { status: number; json: any }][] = [];
    for (const [uid, docId] of OTHER) answers.push([uid, await translate("ann", { uid, docId, targetLocale: "th" })]);
    // what matters first: not a word of the other workspace went to the provider, or came back
    nothingWent();
    assert.doesNotMatch(show(answers), /GLOBEX/);
    for (const [uid, r] of answers) assert.deepEqual([r.status, r.json], [403, { error: "This content type cannot be translated here" }], uid);
    assert.equal(entryReads().length, 0, "the engine was not asked for any of them");
  });

  it("is refused for those types in the caller's own workspace too: they are not content", async () => {
    const answers: [string, { status: number; json: any }][] = [];
    for (const [uid, docId] of [[TENANT, "t-acme"], [EMBEDDING, "emb-acme-1"], [TEMPLATE, "tpl-acme-1"], [THREAD, "thr-acme-1"], [CUSTOM_ROLE, "cr-acme-1"], [SSO, "sso-acme-1"]]) {
      answers.push([uid, await translate("ann", { uid, docId, targetLocale: "th" })]);
    }
    nothingWent();
    for (const [uid, r] of answers) assert.equal(r.status, 403, uid + " " + show(r.json));
  });

  it("is refused for an account on no workspace's roster, whatever the entry, and the provider is sent nothing", async () => {
    for (const docId of ["art-globex-1", "art-acme-1"]) {
      const r = await translate("dan", good(docId));
      assert.equal(r.status, 403, docId + " " + show(r.json));
      assert.match(r.json.error, /belongs to no workspace/);
    }
    for (const [uid, docId] of OTHER) assert.equal((await translate("dan", { uid, docId, targetLocale: "th" })).status, 403, uid);
    nothingWent();
  });

  it("is refused, and not sent to the provider, when the caller's custom role may not view the type; the engine is not asked for the entry", async () => {
    const r = await translate("bob", good());
    assert.equal(r.status, 403, show(r.json));
    assert.match(r.json.error, /does not permit viewing/);
    assert.equal(entryReads().length, 0);
    nothingWent();
  });

  it("is refused for the other workspace's administrator as well, by the same rule from the other side", async () => {
    const article = await translate("nan", good("art-acme-1"));
    const embedding = await translate("nan", { uid: EMBEDDING, docId: "emb-acme-1", targetLocale: "th" });
    nothingWent();
    assert.deepEqual([article.status, embedding.status], [403, 403]);
    assert.doesNotMatch(show([article.json, embedding.json]), /ACME/);
    const own = await translate("nan", good("art-globex-1"));
    assert.equal(own.status, 200, show(own.json));
    assert.match(providerText(), /GLOBEX layoff plan/);
    assert.doesNotMatch(providerText(), /ACME/);
  });
});

describe("AI translate: what may go into the engine's address", () => {
  it("is a 400 for a content type or an entry that could change the call, and the engine is asked nothing", async () => {
    const BAD = [
      { uid: ARTICLE + "/../../admin/users", docId: "art-acme-1" },
      { uid: ARTICLE + "?x=1", docId: "art-acme-1" },
      { uid: ARTICLE, docId: "art-acme-1#x" },
      { uid: ARTICLE, docId: "a/b" },
      { uid: ARTICLE, docId: "../api::tenant.tenant/t-globex" },
      { uid: ARTICLE, docId: "art-globex-1/../../api::tenant.tenant/t-globex" },
      { uid: ARTICLE, docId: "%2e%2e/t-globex" },
      { uid: ARTICLE, docId: ["art-acme-1"] },
      { uid: 7, docId: "art-acme-1" },
      { uid: "wp:post", docId: "art-acme-1" },
    ];
    for (const body of BAD) {
      const r = await translate("ann", { ...body, targetLocale: "th" });
      assert.deepEqual([r.status, r.json], [400, { error: "uid or docId is not valid" }], show(body));
    }
    assert.equal(seen.length, 0);
    nothingWent();
  });

  it("is a 401 for nobody signed in, and a 400 when something is missing, before the engine is asked anything", async () => {
    assert.equal((await translate("ann", good(), "")).status, 401);
    assert.equal((await translate("ann", { uid: ARTICLE, docId: "art-acme-1" })).status, 400);
    assert.equal((await translate("ann", { uid: ARTICLE, targetLocale: "th" })).status, 400);
    assert.equal(seen.length, 0);
    nothingWent();
  });
});

describe("which content types are workspace content", () => {
  it("says yes to what an editor's entry screen works on and the site's datasets, and no to anything else", () => {
    for (const uid of [ARTICLE, DATASET, "api::faq.faq", "api::page.page", "api::home-page.home-page", "wp:post", "wp:page"]) {
      assert.equal(lib.gov.isWorkspaceContentType(uid), true, uid);
    }
    // the registry, what the engine does not scope to a workspace, sign-in records, the agent's rows, a plugin's types, and not a type at all
    for (const uid of [TENANT, EMBEDDING, TEMPLATE, THREAD, CUSTOM_ROLE, SSO, "api::audit-log.audit-log", "api::field-policy.field-policy", "api::mfa-enrollment.mfa-enrollment",
      "api::page-version.page-version", "api::agent-job.agent-job", "plugin::users-permissions.user", "", "article", undefined, null, 7, {}, [ARTICLE]]) {
      assert.equal(lib.gov.isWorkspaceContentType(uid), false, show(uid));
    }
  });
});

describe("AI translate: the rest of the route is as it was", () => {
  it("passes the engine's own refusal of a missing entry on, and sends the provider nothing", async () => {
    const r = await translate("ann", good("art-acme-9"));
    assert.equal(r.status, 404, show(r.json));
    nothingWent();
  });

  it("says 502 for an engine that fails, with the status it gave, and for one that does not answer", async () => {
    override = (c) => (/^\/content-manager\/collection-types\/[^/]+\/[^/]+$/.test(c.path) ? new Response("{}", { status: 500 }) : undefined);
    const r = await translate("ann", good());
    assert.deepEqual([r.status, r.json], [502, { error: "Could not load source entry (HTTP 500)" }]);
    override = (c) => { if (/^\/content-manager\/collection-types\/[^/]+\/[^/]+$/.test(c.path)) throw new Error("connection refused"); return undefined; };
    const down = await translate("ann", good());
    assert.deepEqual([down.status, down.json], [502, { error: "Could not load source entry" }]);
    nothingWent();
  });

  it("says 422 for an entry with no text to translate, and does not call the provider", async () => {
    const r = await translate("ann", good("art-acme-empty"));
    assert.deepEqual([r.status, r.json], [422, { error: "No translatable text fields on this entry" }]);
    nothingWent();
  });

  it("says 502 when the provider fails, and files no review", async () => {
    providerDown = true;
    const r = await translate("ann", good());
    assert.deepEqual([r.status, r.json], [502, { error: "Translation failed" }]);
    assert.equal(providerSaw.length, 1);
    assert.equal(reviews().length, 0);
  });
});
