// A workspace's administrator adds a person and names the role by an id. The route that takes it (POST /api/cms/auth/users) is called here
// as that administrator, in this process, against an engine faked by a store that remembers what it was asked to make. Made-up names only.
//
// What the fake engine does with a role id is measured, not guessed. On 15 Dec 2026, on a scratch Strapi 5.48.0 with a database of its own
// and the scheduler's Super Admin account (the one Studio makes engine calls with, so the engine itself does not stop a call that gives
// the Super Admin role), POST /admin/users with roles: [<text>] made an account holding the Super Admin role, which then signed in as
// Super Admin, for each of "01", "001", " 1", "1 ", "+1", "1.0" and "1e0"; and answered 500, making nothing, for "0x1", "1abc",
// Arabic-Indic digits and the role's name. The database reads a role id that is text as a number when it looks like one (SQLite's
// conversion of text to an integer column), so a guard that compared the id as text, "01" against "1", let it by. The first test below is
// there so the others cannot pass for want of a fake that is kinder than the engine: it asks the fake directly and gets a Super Admin.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// next/headers' cookies() needs a request scope; Next's stores are real AsyncLocalStorage instances only when this exists as they load
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.roles.test";
const STUDIO = "http://studio.roles.test";
const TENANT_UID = "api::tenant.tenant";

type Role = { id: number; name: string };
type Account = { id: number; email: string; isActive: boolean; roles: Role[] };
const SUPER: Role = { id: 1, name: "Super Admin" };
const EDITOR: Role = { id: 2, name: "Editor" };
const AUTHOR: Role = { id: 3, name: "Author" };
const ACCOUNTS: Record<string, Account> = {
  root: { id: 1, email: "root@webx.local", isActive: true, roles: [SUPER] }, // an operator, on no workspace's roster
  ann: { id: 41, email: "ann@acme.local", isActive: true, roles: [EDITOR] }, // acme's administrator
  nan: { id: 45, email: "nan@globex.local", isActive: true, roles: [EDITOR] }, // globex's administrator
  scheduler: { id: 2, email: "scheduler@webx.local", isActive: true, roles: [SUPER] }, // the account Studio makes engine calls for accounts with
};

let tenants: any[] = [];
const freshTenants = () => [
  { id: 1, documentId: "t-acme", key: "acme", name: "ACME", engine: "strapi", plan: "pro", adminEmails: ["ann@acme.local"] },
  { id: 2, documentId: "t-globex", key: "globex", name: "GLOBEX", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.local"] },
];
let roles: Role[] = [];
let rolesDown = false;
let nextId = 500;
/** every account the engine was asked to make: what it was sent as the role, and the roles the account came out with */
let made: { email: string; sent: unknown; holds: string[] }[] = [];

/** How the engine's database reads a role id: a number as it is, and text as a number when it looks like one (SQLite's conversion of
 * text to an integer: signs, leading zeros, spaces round it, a fraction of zero, an exponent), otherwise not at all. */
function readsAs(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  return /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i.test(v) ? Number(v) : null;
}

const realFetch = globalThis.fetch;
async function fakeStrapi(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(STRAPI)) return realFetch(input, init);
  const method = init?.method ?? "GET";
  const u = new URL(url);
  const auth = new Headers(init?.headers as any).get("authorization") || "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/admin/login" && method === "POST") {
    return body?.email === ACCOUNTS.scheduler.email && body?.password === "scheduler-password" ? json({ data: { token: "legacy-scheduler" } }) : json({ error: { message: "Invalid credentials" } }, 400);
  }
  // the engine's own rights: only a Super Admin lists roles or makes an account, so a call that is let through by Studio is not stopped here
  const callerIs = /^Bearer legacy-(\w+)$/.exec(auth)?.[1];
  const superCaller = !!callerIs && !!ACCOUNTS[callerIs]?.roles.some((r) => r.id === SUPER.id);
  if (!superCaller && (u.pathname === "/admin/roles" || /^\/admin\/users(\/\d+)?$/.test(u.pathname)) && method !== "GET") return json({ error: { message: "Forbidden" } }, 403);
  if (!superCaller && u.pathname === "/admin/roles") return json({ error: { message: "Forbidden" } }, 403);
  if (u.pathname === "/admin/users/me") {
    const who = /^Bearer legacy-(\w+)$/.exec(auth)?.[1];
    return who && ACCOUNTS[who] ? json({ data: ACCOUNTS[who] }) : json({ error: "no" }, 401);
  }
  if (u.pathname === "/admin/roles") return rolesDown ? json({ error: { message: "down" } }, 500) : json({ data: roles });
  if (u.pathname === "/admin/users" && method === "POST") {
    const n = readsAs(body?.roles?.[0]);
    if (n === null) return json({ error: { message: "Internal Server Error" } }, 500);
    const role = roles.find((r) => r.id === n);
    if (!role) return json({ error: { message: "role not found" } }, 400);
    const a: Account = { id: nextId++, email: body.email, isActive: false, roles: [role] };
    made.push({ email: a.email, sent: body.roles[0], holds: a.roles.map((r) => r.name) });
    return json({ data: a }, 201);
  }
  if (/^\/admin\/users\/\d+$/.test(u.pathname) && method === "PUT") return json({ data: { id: Number(u.pathname.split("/").pop()), email: made.at(-1)?.email, isActive: true, roles: [] } });
  if (u.pathname.includes(TENANT_UID)) {
    const m = new RegExp("api::tenant\\.tenant/([^/]+)$").exec(u.pathname);
    if (m && method === "PUT") {
      const t = tenants.find((x) => x.documentId === decodeURIComponent(m[1]) || String(x.id) === decodeURIComponent(m[1]));
      if (!t) return json({ error: { message: "not found" } }, 404);
      Object.assign(t, body);
      return json({ data: t });
    }
    return json({ results: tenants, pagination: { total: tenants.length, pageCount: 1 } });
  }
  return json({ results: [], data: {}, pagination: { total: 0, pageCount: 1 } });
}

type Lib = {
  users: typeof import("../app/api/cms/auth/users/route");
  gov: typeof import("../lib/cms/governance");
  NextRequest: typeof import("next/server").NextRequest;
  work: { run<T>(store: unknown, fn: () => T): T };
  unit: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

before(async () => {
  Object.assign(process.env, { STRAPI_URL: STRAPI, STRAPI_INTERNAL_SECRET: "internal-secret-for-tests" });
  // the scheduler's account is the one that lists roles and makes accounts, as in a real install; the people sign in with the engine's own tokens
  Object.assign(process.env, { STRAPI_SCHEDULER_EMAIL: ACCOUNTS.scheduler.email, STRAPI_SCHEDULER_PASSWORD: "scheduler-password" });
  for (const name of ["WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE", "WEBX_LEGACY_SIGN_IN", "WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_HOLDS"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    users: await import("../app/api/cms/auth/users/route"),
    gov: await import("../lib/cms/governance"),
    NextRequest: (await import("next/server")).NextRequest,
    work: work.workAsyncStorage as unknown as Lib["work"],
    unit: unit.workUnitAsyncStorage as unknown as Lib["unit"],
  };
  globalThis.fetch = fakeStrapi as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => {
  tenants = freshTenants();
  roles = [SUPER, EDITOR, AUTHOR];
  rolesDown = false;
  nextId = 500;
  made = [];
  lib.gov.invalidateTenantCache();
});

/** Adds a person to acme as `who` (a key of ACCOUNTS), naming the role by `roleId` (left out when undefined). */
async function add(who: string, roleId: unknown, tenant = "acme") {
  const cookie = "webx_session=legacy-" + who;
  const payload = JSON.stringify({ email: "zed@acme.local", firstname: "Zed", lastname: "Acme", ...(roleId === undefined ? {} : { roleId }) });
  const req = new lib.NextRequest(STUDIO + "/api/cms/auth/users?tenant=" + tenant, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: payload });
  const cookies = new lib.NextRequest(STUDIO + "/", { headers: { cookie } }).cookies;
  const res: Response = await lib.work.run({ route: "/test", page: "/test" }, () =>
    lib.unit.run({ type: "request", phase: "render", cookies }, () => lib.users.POST(req)));
  return { status: res.status, json: await res.json().catch(() => null) };
}
const show = (v: unknown) => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

/** What the engine reads as the Super Admin role's number, though it is not that number's text. */
const SPELLINGS_OF_ONE = ["01", "001", " 1", "1 ", "+1", "1.0", "1e0", "1.", "\t1", "1\n", "0001"];

/** the engine is asked as the scheduler asks: a Super Admin, so the engine's own rights do not stand in the way */
const SCHEDULER = { authorization: "Bearer legacy-scheduler" };

describe("the fake engine reads a role id the way the real one does", () => {
  it("makes a Super Admin of each spelling of the number 1, and of no other text", async () => {
    for (const spelling of ["1", ...SPELLINGS_OF_ONE]) {
      made = [];
      const r = await fetch(STRAPI + "/admin/users", { method: "POST", headers: SCHEDULER, body: JSON.stringify({ email: "x@acme.local", roles: [spelling] }) });
      assert.equal(r.status, 201, show(spelling));
      assert.deepEqual(made[0].holds, ["Super Admin"], show(spelling));
    }
    for (const other of ["0x1", "1abc", "Super Admin", "", " ", "one"]) {
      made = [];
      const r = await fetch(STRAPI + "/admin/users", { method: "POST", headers: SCHEDULER, body: JSON.stringify({ email: "x@acme.local", roles: [other] }) });
      assert.equal(r.status, 500, show(other));
      assert.deepEqual(made, []);
    }
  });
});

describe("a workspace's administrator adds a person: the role is the engine's own id", () => {
  it("gives the Editor role named by its id, as a number or as text, and sends the engine the id it listed", async () => {
    for (const asked of [2, "2"]) {
      made = [];
      const r = await add("ann", asked);
      assert.equal(r.status, 200, show(asked) + " " + show(r.json));
      assert.equal(made.length, 1, show(asked));
      assert.equal(String(made[0].sent), "2", show(asked));
      assert.deepEqual(made[0].holds, ["Editor"], show(asked));
    }
  });

  it("refuses the engine's Super Admin role, named by its id in either form, and makes nothing", async () => {
    for (const asked of [1, "1"]) {
      const r = await add("ann", asked);
      assert.equal(r.status, 403, show(asked) + " " + show(r.json));
      assert.match(r.json.error, /Super Admin/);
      assert.deepEqual(made, [], show(asked));
    }
  });

  it("refuses every spelling the engine would read as that role's number, and makes nothing", async () => {
    for (const asked of SPELLINGS_OF_ONE) {
      const r = await add("ann", asked);
      assert.equal(r.status, 400, show(asked) + " " + show(r.json));
      assert.deepEqual(made, [], "the engine was asked to make nothing: " + show(asked));
    }
    assert.equal(made.some((m) => m.holds.includes("Super Admin")), false);
  });

  it("refuses a role that is no role of the engine's, or not an id at all, before the engine is asked", async () => {
    for (const asked of [undefined, null, "", " ", "0x1", "1abc", "Super Admin", "Editor", "4", 4, 0, -1, 1.5, [2], ["2"], { id: 2 }, true]) {
      const r = await add("ann", asked);
      assert.equal(r.status, 400, show(asked) + " " + show(r.json));
      assert.deepEqual(made, [], show(asked));
    }
  });

  it("holds as well for another workspace's administrator, and for another workspace's name", async () => {
    assert.equal((await add("nan", "01", "globex")).status, 400);
    assert.equal((await add("nan", "1", "globex")).status, 403);
    assert.equal((await add("nan", 2, "globex")).status, 200);
    assert.deepEqual(made.map((m) => m.holds), [["Editor"]]);
  });

  it("does not make a Super Admin of anyone when the engine's roles cannot be listed", async () => {
    rolesDown = true;
    for (const asked of [2, "2", "01", 1, "1", undefined]) {
      const r = await add("ann", asked);
      assert.equal(r.status, 502, show(asked) + " " + show(r.json));
      assert.deepEqual(made, [], show(asked));
    }
  });

  it("does not put a custom role's person on the engine's first role when it has no Editor role", async () => {
    roles = [SUPER, AUTHOR]; // the engine's first role is its Super Admin
    const r = await add("ann", "custom:reviewer");
    assert.notEqual(r.status, 200, show(r.json));
    assert.equal(made.some((m) => m.holds.includes("Super Admin")), false, "nobody was made a Super Admin");
    assert.deepEqual(made, [], "and the engine was asked to make nothing");
  });

  it("makes the base account of a custom role an Editor", async () => {
    const r = await add("ann", "custom:reviewer");
    assert.equal(r.status, 200, show(r.json));
    assert.deepEqual(made.map((m) => m.holds), [["Editor"]]);
  });
});

describe("an operator, who belongs to no workspace", () => {
  it("may give the Super Admin role, by its id as the engine lists it", async () => {
    for (const asked of [1, "1"]) {
      made = [];
      const r = await add("root", asked);
      assert.equal(r.status, 200, show(asked) + " " + show(r.json));
      assert.deepEqual(made.map((m) => m.holds), [["Super Admin"]], show(asked));
    }
  });

  it("is told that a spelling of an id is no role, as anyone is: nothing is read into it", async () => {
    for (const asked of SPELLINGS_OF_ONE) {
      const r = await add("root", asked);
      assert.equal(r.status, 400, show(asked) + " " + show(r.json));
      assert.deepEqual(made, [], show(asked));
    }
  });
});
