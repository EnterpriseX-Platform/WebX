// A content type and an entry go into an engine's address as one plain segment each (lib/cms/engineRef.ts). The content, media and
// user routes take them from the address of the request, which Next decodes a segment at a time: an entry id of
// "../api::tenant.tenant/<id>" would reach lib/cms/strapi.ts as one string and fold into the workspace registry's address, on a
// credential that sees every workspace. Checked here: the two checks on their
// own; every call of the three adapters that puts an id into an address refuses a path, a query or an escape before the engine is
// asked, and sends the address built from a good one; every governed content call refuses first; the role a new person is given
// is the id the engine lists; and a scan keeps a new raw id out of the adapters.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { contentTypeUid, editorRoleOf, engineId, isEngineId, resolveEngineRole } from "../lib/cms/engineRef";

/** A label for any value, including the ones JSON.stringify refuses (a bigint) or prints as nothing (undefined). */
const show = (v: unknown): string => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

// see tests/engine-auth.test.ts: next/headers' cookies() needs a request scope, and Next's stores are real AsyncLocalStorage instances
// only when the global exists as they load
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const STRAPI = "http://strapi.test";
const WORDPRESS = "http://wordpress.test/wp-json";

const GOOD_UIDS = ["api::tenant.tenant", "api::field-policy.field-policy", "api::sso-credential.sso-credential", "api::page.page", "wp:post", "wp:org-unit"];
const BAD_UIDS: unknown[] = [
  "", "api::tenant.tenant/", "api::tenant.tenant/../x", "../api::tenant.tenant", "api::tenant.tenant?x=1", "api::tenant.tenant#x",
  "api::tenant.tenant%2f..", "api::TENANT.tenant", "api::tenant", "api::tenant.tenant.x", "plugin::upload.file", "admin::user",
  "api::tenant.tenant\n", " api::tenant.tenant", "api::tenant.tenant\u0000", "wp:post/../x", "wp:", "api::" + "a".repeat(65) + ".b",
  "API::tenant.tenant", "api::tenant.tenant\r", "api::tenant.tenant\u2028", "api::tenant.tenant%0a",
  7, null, undefined, {}, [], ["api::tenant.tenant"], new String("api::tenant.tenant"), { toString: () => "api::tenant.tenant" }, 10n,
];
const GOOD_IDS: unknown[] = ["abc", "k3s9a8b7c6d5e4f3g2h1i0j9", "42", 42, 0, "0", "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "a_b-c", "A1", "01", "a".repeat(64)];
const BAD_IDS: unknown[] = [
  "", ".", "..", "../x", "a/b", "a\\b", "../api::tenant.tenant/k3s9a8b7c6d5e4f3g2h1i0j9", "..%2f..", "a%2fb", "a?b", "a#b", "a b", "a.b", "a:b",
  "abc\n", "abc\r", "abc\u2028", "\tabc", "a".repeat(65), "%2e%2e", "%2E", "\uff11\uff12\uff13", "\u0e51\u0e52", "a\u0000b",
  -1, 1.5, NaN, Infinity, 2 ** 60, null, undefined, {}, [], ["abc"], new String("abc"), { toString: () => "abc" }, 10n, true,
];
// an id that carries the address of another record: as one string it would fold into the workspace registry's address
const CARRIER = "../api::tenant.tenant/k3s9a8b7c6d5e4f3g2h1i0j9";

describe("what may stand for a content type and for an id", () => {
  it("every content type the code names is accepted", () => {
    for (const uid of GOOD_UIDS) assert.equal(contentTypeUid(uid), uid);
  });
  it("a path, a query, an escape, another kind of name or anything that is not text is not a content type", () => {
    for (const uid of BAD_UIDS) assert.throws(() => contentTypeUid(uid), (e: any) => e.status === 400, show(uid));
  });
  it("an id is one plain segment: letters, digits, dash, underscore", () => {
    for (const id of GOOD_IDS) { assert.equal(isEngineId(id), true, String(id)); assert.equal(engineId(id), String(id)); }
  });
  it("no path, query, escape, dot, space, sign, fraction or non-text value is an id", () => {
    for (const id of BAD_IDS) { assert.equal(isEngineId(id), false, show(id)); assert.throws(() => engineId(id), (e: any) => e.status === 400, show(id)); }
  });
});

describe("the role a new person is given is the id the engine lists", () => {
  const roles = [{ id: 1, name: "Super Admin" }, { id: 2, name: "Editor" }, { id: 3, name: "Author" }];
  const isSuper = (name: string) => name === "Super Admin" || name.toLowerCase() === "administrator";

  it("a role is found by its id, as a number or as text, and the engine's own id goes on", () => {
    assert.equal(resolveEngineRole(roles, "2", isSuper, true).id, 2);
    assert.equal(resolveEngineRole(roles, 3, isSuper, true).id, 3);
    assert.equal(resolveEngineRole(roles, "1", isSuper, false).id, 1, "an operator may give the engine's Super Admin role");
  });
  it("a workspace administrator may not give the all-workspaces role, by either spelling of its id", () => {
    for (const asked of ["1", 1]) assert.throws(() => resolveEngineRole(roles, asked, isSuper, true), (e: any) => e.status === 403, String(asked));
  });
  it("a spelling the engine would read as the Super Admin role's number is no role at all: it never reaches the engine", () => {
    for (const asked of ["01", "001", "1.0", "1e0", "0x1", " 1", "1 ", "+1", "1\n", [1], ["1"], { id: 1 }, true, null, undefined, ""]) {
      assert.throws(() => resolveEngineRole(roles, asked, isSuper, true), (e: any) => e.status === 400, show(asked));
      assert.throws(() => resolveEngineRole(roles, asked, isSuper, false), (e: any) => e.status === 400, "even for an operator: " + show(asked));
    }
  });
  it("WordPress names its roles by slug, and its administrator counts as the all-workspaces role", () => {
    const wp = [{ id: "administrator", name: "Administrator" }, { id: "editor", name: "Editor" }];
    assert.equal(resolveEngineRole(wp, "editor", isSuper, true).id, "editor");
    assert.throws(() => resolveEngineRole(wp, "administrator", isSuper, true), (e: any) => e.status === 403);
  });
  it("roles the engine could not list are a 502, not a guess", () => {
    assert.throws(() => resolveEngineRole([], "2", isSuper, true), (e: any) => e.status === 502);
  });
});

describe("the Editor role is found by its name, and the engine's first role is never put in its place", () => {
  it("finds it in either case, wherever it stands in the list", () => {
    assert.equal(editorRoleOf([{ id: 1, name: "Super Admin" }, { id: 2, name: "Editor" }, { id: 3, name: "Author" }])?.id, 2);
    assert.equal(editorRoleOf([{ id: "administrator", name: "Administrator" }, { id: "editor", name: "editor" }])?.id, "editor");
    assert.equal(editorRoleOf([{ id: 9, name: "EDITOR" }])?.id, 9);
  });
  it("is null when the engine has none, even though the first role is its Super Admin", () => {
    assert.equal(editorRoleOf([{ id: 1, name: "Super Admin" }, { id: 3, name: "Author" }]), null);
    assert.equal(editorRoleOf([{ id: 1, name: "Super Admin" }]), null);
    assert.equal(editorRoleOf([]), null);
  });
  it("takes no part of a name for the whole of it", () => {
    assert.equal(editorRoleOf([{ id: 1, name: "Super Admin" }, { id: 2, name: "Editorial" }, { id: 3, name: "Chief Editor" }, { id: 4, name: " Editor" }]), null);
  });
});

type Lib = {
  cms: typeof import("../lib/cms/strapi");
  wp: typeof import("../lib/cms/wordpress");
  gov: typeof import("../lib/cms/governance");
  types: typeof import("../lib/cms/types");
  NextRequest: typeof import("next/server").NextRequest;
  workAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
  workUnitAsyncStorage: { run<T>(store: unknown, fn: () => T): T };
};
let lib: Lib;

function inRequest<T>(cookie: string, fn: () => Promise<T>): Promise<T> {
  const cookies = new lib.NextRequest("http://studio.test/", { headers: cookie ? { cookie } : {} }).cookies;
  return lib.workAsyncStorage.run({ route: "/test", page: "/test" }, () =>
    lib.workUnitAsyncStorage.run({ type: "request", phase: "render", cookies }, fn));
}

type Call = { url: string; method: string };
let calls: Call[] = [];
let respond: (call: Call) => unknown = () => ({});
const realFetch = globalThis.fetch;
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const call = { url: String(input instanceof Request ? input.url : input), method: init?.method ?? "GET" };
  calls.push(call);
  const out = respond(call);
  return out instanceof Response ? out : new Response(JSON.stringify(out ?? {}), { status: 200, headers: { "content-type": "application/json" } });
}

before(async () => {
  process.env.STRAPI_URL = STRAPI;
  process.env.WORDPRESS_URL = WORDPRESS;
  for (const name of ["STRAPI_SCHEDULER_EMAIL", "STRAPI_SCHEDULER_PASSWORD", "LITELLM_URL", "WEBX_SESSION_COOKIE", "WEBX_ENGINE_COOKIE", "STRAPI_INTERNAL_SECRET"]) delete process.env[name];
  const work = await import("next/dist/server/app-render/work-async-storage.external");
  const workUnit = await import("next/dist/server/app-render/work-unit-async-storage.external");
  lib = {
    cms: await import("../lib/cms/strapi"),
    wp: await import("../lib/cms/wordpress"),
    gov: await import("../lib/cms/governance"),
    types: await import("../lib/cms/types"),
    NextRequest: (await import("next/server")).NextRequest,
    workAsyncStorage: work.workAsyncStorage as unknown as Lib["workAsyncStorage"],
    workUnitAsyncStorage: workUnit.workUnitAsyncStorage as unknown as Lib["workUnitAsyncStorage"],
  };
  globalThis.fetch = fakeFetch as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { calls = []; respond = () => ({}); });

const refused = (e: any) => e instanceof lib.types.CmsError && e.status === 400;

describe("the Strapi adapter sends an address for a plain content type and id, and nothing else", () => {
  const A = () => lib.cms.strapiAdapter;
  const UID = "api::field-policy.field-policy";
  const ID = "k3s9a8b7c6d5e4f3g2h1i0j9";

  it("the carrier id is refused for every call that names an entry, before the engine is asked", async () => {
    const attempts: [string, () => Promise<unknown>][] = [
      ["get", () => A().entries.get(UID, CARRIER)],
      ["update", () => A().entries.update(UID, CARRIER, { a: 1 })],
      ["remove", () => A().entries.remove(UID, CARRIER)],
      ["publish", () => A().publish.publish(UID, CARRIER)],
      ["unpublish", () => A().publish.unpublish(UID, CARRIER)],
    ];
    await inRequest("webx_session=alpha-token", async () => {
      for (const [name, run] of attempts) await assert.rejects(run(), refused, name);
    });
    assert.deepEqual(calls, []);
  });

  it("every bad id is refused for each of them, every bad content type for each of the seven", async () => {
    await inRequest("webx_session=alpha-token", async () => {
      for (const id of BAD_IDS) {
        const label = show(id);
        await assert.rejects(A().entries.get(UID, id as string), refused, "get " + label);
        await assert.rejects(A().entries.update(UID, id as string, {}), refused, "update " + label);
        await assert.rejects(A().entries.remove(UID, id as string), refused, "remove " + label);
        await assert.rejects(A().publish.publish(UID, id as string), refused, "publish " + label);
        await assert.rejects(A().publish.unpublish(UID, id as string), refused, "unpublish " + label);
      }
      for (const uid of BAD_UIDS) {
        const label = show(uid);
        await assert.rejects(A().entries.list(uid as string), refused, "list " + label);
        await assert.rejects(A().entries.create(uid as string, {}), refused, "create " + label);
        await assert.rejects(A().entries.get(uid as string, ID), refused, "get " + label);
        await assert.rejects(A().entries.update(uid as string, ID, {}), refused, "update " + label);
        await assert.rejects(A().entries.remove(uid as string, ID), refused, "remove " + label);
        await assert.rejects(A().publish.publish(uid as string, ID), refused, "publish " + label);
        await assert.rejects(A().publish.unpublish(uid as string, ID), refused, "unpublish " + label);
      }
    });
    assert.deepEqual(calls, []);
  });

  it("a media file's or an account's id is one plain segment as well", async () => {
    await inRequest("webx-session=none", async () => {
      for (const id of [CARRIER, "../../admin/users/1", "1/../2", "a?b", "..", ""]) {
        await assert.rejects(A().media.update(id, { caption: "x" }), refused, "media.update " + id);
        await assert.rejects(A().media.remove(id), refused, "media.remove " + id);
        await assert.rejects(A().auth.remove(id), refused, "auth.remove " + id);
      }
    });
    assert.deepEqual(calls, []);
  });

  it("a good one goes to the address built from it", async () => {
    respond = () => ({ data: { documentId: ID } });
    await inRequest("webx_session=alpha-token", async () => {
      await A().entries.list("api::tenant.tenant", { pageSize: 5 });
      await A().entries.create("api::tenant.tenant", { a: 1 });
      await A().entries.get("api::tenant.tenant", ID, { locale: "en" });
      await A().entries.update("api::tenant.tenant", ID, { a: 1 });
      await A().entries.remove("api::tenant.tenant", 42 as unknown as string);
      await A().publish.publish("api::tenant.tenant", ID);
      await A().publish.unpublish("api::tenant.tenant", ID);
      await A().media.update(ID, { caption: "x" });
      await A().media.remove("17");
      await A().auth.remove(9);
    });
    const base = STRAPI + "/content-manager/collection-types/api::tenant.tenant";
    assert.deepEqual(calls.map((c) => c.method + " " + c.url), [
      "GET " + base + "?pageSize=5",
      "POST " + base,
      "GET " + base + "/" + ID + "?locale=en",
      "PUT " + base + "/" + ID,
      "DELETE " + base + "/42",
      "POST " + base + "/" + ID + "/actions/publish",
      "POST " + base + "/" + ID + "/actions/unpublish",
      "PUT " + STRAPI + "/api/media-meta/" + ID,
      "DELETE " + STRAPI + "/api/media-meta/17",
      "DELETE " + STRAPI + "/admin/users/9",
    ]);
  });
});

describe("the WordPress adapter's media and account ids are one plain segment too", () => {
  it("a path in the id is refused before WordPress is asked", async () => {
    await inRequest("webx_session=alpha-token", async () => {
      for (const id of [CARRIER, "../../users/1", "1/../2", "a?b", "..", ""]) {
        await assert.rejects(lib.wp.wordpressAdapter.media.update(id, { caption: "x" }), refused, "media.update " + id);
        await assert.rejects(lib.wp.wordpressAdapter.media.remove(id), refused, "media.remove " + id);
        await assert.rejects(lib.wp.wordpressAdapter.entries.get("wp:post", id), refused, "get " + id);
        await assert.rejects(lib.wp.wordpressAdapter.entries.remove("wp:post", id), refused, "remove " + id);
      }
    });
    assert.deepEqual(calls.filter((c) => /\/wp\/v2\/(media|posts)\//.test(c.url)), []);
  });
});

describe("a governed content call refuses a bad content type or id first, before any rule or engine", () => {
  const G = () => lib.gov.governed;

  it("each of the seven refuses the carrier id and every bad name, with no call made", async () => {
    for (const id of [CARRIER, ...BAD_IDS]) {
      const label = show(id);
      await assert.rejects(G().get("api::field-policy.field-policy", id as string), refused, "get " + label);
      await assert.rejects(G().update("api::field-policy.field-policy", id as string, {}), refused, "update " + label);
      await assert.rejects(G().remove("api::field-policy.field-policy", id as string), refused, "remove " + label);
      await assert.rejects(G().publish("api::field-policy.field-policy", id as string), refused, "publish " + label);
      await assert.rejects(G().unpublish("api::field-policy.field-policy", id as string), refused, "unpublish " + label);
    }
    for (const uid of BAD_UIDS) {
      const label = show(uid);
      await assert.rejects(G().list(uid as string), refused, "list " + label);
      await assert.rejects(G().create(uid as string, {}), refused, "create " + label);
      await assert.rejects(G().get(uid as string, "abc"), refused, "get " + label);
      await assert.rejects(G().update(uid as string, "abc", {}), refused, "update " + label);
      await assert.rejects(G().remove(uid as string, "abc"), refused, "remove " + label);
      await assert.rejects(G().publish(uid as string, "abc"), refused, "publish " + label);
      await assert.rejects(G().unpublish(uid as string, "abc"), refused, "unpublish " + label);
    }
    assert.deepEqual(calls, []);
  });

  it("a media file's id and an API token's id are checked first as well", async () => {
    for (const id of [CARRIER, "../../admin/users/1", "a?b", ".."]) {
      await assert.rejects(G().media.update(id, { caption: "x" }), refused, "media.update " + id);
      await assert.rejects(G().media.remove(id), refused, "media.remove " + id);
    }
    for (const id of [NaN, -1, 1.5, Infinity, 2 ** 60]) await assert.rejects(lib.gov.deleteApiToken(id), refused, "token " + id);
    assert.deepEqual(calls, []);
  });

  it("so is the id of a form submission's file, which goes to the control plane's address", async () => {
    for (const id of [".", "..", CARRIER, "a/b", "a?b", "a%2fb", ""]) await assert.rejects(G().formFile(id), refused, "formFile " + id);
    assert.deepEqual(calls, []);
  });
});

describe("the routes answer 400 to the carrier id, and no engine is asked", () => {
  it("entries, publish, unpublish, media and API tokens", async () => {
    const entry = await import("../app/api/cms/entries/[uid]/[id]/route");
    const list = await import("../app/api/cms/entries/[uid]/route");
    const publish = await import("../app/api/cms/entries/[uid]/[id]/publish/route");
    const unpublish = await import("../app/api/cms/entries/[uid]/[id]/unpublish/route");
    const media = await import("../app/api/cms/media/[id]/route");
    const token = await import("../app/api/cms/tokens/[id]/route");
    const ctx = <P extends Record<string, string>>(p: P) => ({ params: Promise.resolve(p) });
    const req = (method: string, body?: unknown) => new lib.NextRequest("http://studio.test/api/cms/x", {
      method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    // as Next hands them over: the segments decoded, so the id is one string with slashes in it
    const UID = "api::field-policy.field-policy";
    const withId = { uid: UID, id: CARRIER };
    const withBadType = { uid: "api::field-policy.field-policy/../tenant", id: "abc" };
    const answers = await inRequest("webx_session=alpha-token", async () => [
      await entry.GET(req("GET"), ctx(withId)),
      await entry.PUT(req("PUT", { plan: "enterprise" }), ctx(withId)),
      await entry.DELETE(req("DELETE"), ctx(withId)),
      await publish.POST(req("POST"), ctx(withId)),
      await unpublish.POST(req("POST"), ctx(withId)),
      await entry.GET(req("GET"), ctx(withBadType)),
      await list.GET(req("GET"), ctx({ uid: withBadType.uid })),
      await list.POST(req("POST", { a: 1 }), ctx({ uid: withBadType.uid })),
      await media.PUT(req("PUT", { caption: "x" }), ctx({ id: CARRIER })),
      await media.DELETE(req("DELETE"), ctx({ id: CARRIER })),
      await token.DELETE(req("DELETE"), ctx({ id: CARRIER })),
    ]);
    assert.deepEqual(answers.map((a) => a.status), answers.map(() => 400));
    assert.deepEqual(calls, []);
  });
});

describe("the source keeps a new raw id out of the adapters and the entry points", () => {
  const root = path.join(__dirname, "..");
  // the files may be checked out with Windows line ends
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

  it("each governed content call starts with the check, and each media call with the id's", () => {
    const source = read("lib/cms/governance.ts");
    for (const [name, check] of [["list", "assertContentType"], ["create", "assertContentType"], ["get", "assertEntryRef"], ["update", "assertEntryRef"], ["remove", "assertEntryRef"], ["publish", "assertEntryRef"], ["unpublish", "assertEntryRef"]]) {
      const head = new RegExp(`\\n  async ${name}(?:<[^>]*>)?\\([^)]*\\)[^{]*\\{\\n    ${check}\\(`);
      assert.match(source, head, `governed.${name} starts with ${check}(`);
    }
    for (const name of ["update", "remove"]) {
      assert.match(source, new RegExp(`\\n    async ${name}\\(id: string[\\s\\S]{0,200}?\\{\\n      engineId\\(id\\);`), `governed.media.${name} starts with engineId(id)`);
    }
    assert.match(source, /resolveEngineRole\(roles, input\.roleId, isEngineSuperRole, Boolean\(eff\)\)/, "a new person's role is found by the engine's own id");
    assert.doesNotMatch(source, /String\(r\.id\) === String\(input\.roleId\)/, "no comparison of role ids as text is left");
    assert.match(source, /\n  async formFile\(id: string\)[^{]*\{\n    engineId\(id\);/, "governed.formFile starts with engineId(id)");
  });

  it("no new person is given the engine's first role for want of an Editor role", () => {
    const source = read("lib/cms/governance.ts");
    assert.doesNotMatch(source, /\?\?\s*roles\[0\]/, "no `?? roles[0]` is left: on Strapi the first role is the Super Admin");
    assert.equal(source.match(/editorRoleOf\(roles\)/g)?.length, 3, "sign-up, a first single sign-on sign-in and a custom role's base account each look for the Editor role by name");
  });

  it("a scheduled release's item fails by itself: a name that is no content type is found inside the try, not before it", () => {
    const source = read("lib/cms/governance.ts");
    assert.doesNotMatch(source, /adapterFor\(it\.contentType\)/, "adapterFor is never given an item's content type as it stands");
    assert.match(source, /try \{\n(?:\s*\/\/[^\n]*\n)+\s*const adapter = adapterFor\(contentTypeUid\(it\.contentType\)\);/, "the item's content type is checked inside the try");
  });

  it("the Strapi proxy asks its table of allowed paths for its own entries only", () => {
    assert.match(read("app/api/strapi/[...path]/route.ts"), /hasOwnProperty\.call\(ALLOWED_EXACT, joined\)/);
  });

  it("an address in the Strapi and WordPress adapters is built from a checked id, an encoded value or a fixed table", () => {
    for (const file of ["lib/cms/strapi.ts", "lib/cms/wordpress.ts"]) {
      const source = read(file);
      const found = [...source.matchAll(/\bBASE \+ "([^"]*)" \+ ([A-Za-z_][A-Za-z0-9_.?]*)/g)];
      assert.ok(found.length >= 6, `${file}: the scan found ${found.length} addresses`);
      for (const [text, literal, token] of found) {
        const ok = token === "engineId" || token === "contentTypeUid" || token === "encodeURIComponent" || token.startsWith("params") || token === "restBase";
        assert.ok(ok, `${file}: an address is built from "${literal}" + ${token} without a check: ${text}`);
      }
    }
  });
});
