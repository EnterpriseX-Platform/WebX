// The Keycloak user list SSO deprovisioning acts on (lib/keycloakAdmin.ts). Whoever is missing from it is deactivated, so
// it is either the whole list or an error, never "what we got": an empty answer, a failed request and a realm bigger
// than one page used to deactivate people who were still enabled.
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

type User = { id: string; username: string; email?: string; enabled: boolean };

/** A realm of n users; `cap` is the most Keycloak will serve per request whatever `max` asks for. */
function realmOf(n: number): User[] {
  return Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, username: `user${i}`, email: `User${i}@Example.org`, enabled: true }));
}

// A realm that is not one plain segment is never looked up. The realm is read out of a workspace's own issuer address, which its
// administrator writes, and goes into the admin API's address as one segment, on the master realm's admin token. "." and ".." come
// through encodeURIComponent as they are and fetch folds them into the path around them, so the request went to somewhere else on
// Keycloak than the realm's user list.
describe("a realm that is not one plain segment", () => {
  let list: (token: string, realm: string) => Promise<Set<string>>;
  let realmFrom: (issuerUrl: string | undefined) => string | null;
  const realFetch = globalThis.fetch;
  let asked: string[];

  before(async () => {
    process.env.KEYCLOAK_URL = "http://keycloak.test";
    process.env.KEYCLOAK_ADMIN = "admin";
    process.env.KEYCLOAK_ADMIN_PASSWORD = "not-used-here";
    ({ listEnabledKeycloakEmails: list, realmFromIssuerUrl: realmFrom } = await import("../lib/keycloakAdmin"));
  });
  beforeEach(() => {
    asked = [];
    // One enabled user on the first page, nothing after it: whatever address is asked gets a good answer, so only the
    // refusal can keep a bad realm from showing as a success.
    globalThis.fetch = (async (input: any) => {
      asked.push(String(input));
      const first = new URL(String(input)).searchParams.get("first");
      return Response.json(first === "0" ? [{ id: "u1", username: "ada", email: "Ada@Acme.test", enabled: true }] : []);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  // Controls are written by escape, so this file stays plain text.
  const NOT_A_REALM = [".", "..", "a/b", "../master", "%2e%2e", "%2E%2E", "a%2Fb", "", "a\\b", "a?b", "a#b", "a%b", "a\u0000b", "a\nb", "a\tb", "a\u007fb", "a\u0085b"];

  for (const realm of NOT_A_REALM) {
    it(`listEnabledKeycloakEmails refuses ${JSON.stringify(realm)} and asks Keycloak nothing`, async () => {
      await assert.rejects(list("tok", realm), /not a realm name that can go into an address/);
      assert.deepEqual(asked, []);
    });
  }

  it("refuses what is not text at all, asking nothing", async () => {
    await assert.rejects(list("tok", undefined as any), /not a realm name/);
    await assert.rejects(list("tok", null as any), /not a realm name/);
    await assert.rejects(list("tok", { toString: () => "acme" } as any), /not a realm name/);
    assert.deepEqual(asked, []);
  });

  it("names the refused realm in the error escaped and cut short, so a log line stays one line", async () => {
    await assert.rejects(list("tok", "a\nb" + "x".repeat(500)), (e: Error) => {
      assert.ok(e.message.includes('"a\\nb'), e.message);
      assert.ok(!/[\u0000-\u001f]/.test(e.message), "no raw control character in the message");
      assert.ok(e.message.length < 200, `${e.message.length} characters`);
      return true;
    });
  });

  it("still asks about an ordinary realm, at the same address as before", async () => {
    for (const [realm, segment] of [["acme", "acme"], ["acme.v2", "acme.v2"], ["tenant realm", "tenant%20realm"], ["Acme_Corp-1", "Acme_Corp-1"], ["a'b", "a'b"]]) {
      asked = [];
      assert.deepEqual([...(await list("tok", realm))], ["ada@acme.test"]);
      assert.ok(asked[0].startsWith(`http://keycloak.test/admin/realms/${segment}/users?enabled=true&first=0&max=500`), asked[0]);
    }
  });

  it("realmFromIssuerUrl reads an ordinary realm out of an issuer address, as before", () => {
    assert.equal(realmFrom("https://sso.acme.test/realms/acme"), "acme");
    assert.equal(realmFrom("https://sso.acme.test/realms/acme/"), "acme");
    assert.equal(realmFrom("https://sso.acme.test/auth/realms/acme/protocol/openid-connect"), "acme");
    assert.equal(realmFrom("https://sso.acme.test/realms/acme.v2"), "acme.v2");
    assert.equal(realmFrom("https://sso.acme.test/realms/Acme_Corp-1"), "Acme_Corp-1");
    assert.equal(realmFrom(undefined), null);
    assert.equal(realmFrom(""), null);
    assert.equal(realmFrom("https://sso.acme.test/"), null);
    assert.equal(realmFrom("https://sso.acme.test/realms/"), null);
    assert.equal(realmFrom("https://sso.acme.test/realms//acme"), null);
  });

  it("realmFromIssuerUrl gives no realm for one that is not one plain segment, so nothing asks Keycloak, not even for its admin token", () => {
    for (const bad of [".", "..", "%2e%2e", "%2E%2E", "..%2Fmaster", "a%2Fb", "a%20b", "a?b", "a#b", "a\\b", "a\u0000b", "a\tb", "a\u007fb", "a\u0085b"]) {
      assert.equal(realmFrom("https://sso.acme.test/realms/" + bad), null, JSON.stringify(bad));
      assert.equal(realmFrom("https://sso.acme.test/realms/" + bad + "/"), null, JSON.stringify(bad + "/"));
      assert.equal(realmFrom("https://sso.acme.test/auth/realms/" + bad + "/protocol/openid-connect"), null, JSON.stringify(bad + " deeper"));
    }
    // The first "/realms/" is the one read: a second one further along does not rescue a first that is not a realm.
    assert.equal(realmFrom("https://sso.acme.test/realms/../realms/acme"), null);
    assert.deepEqual(asked, []);
  });
});

describe("listEnabledKeycloakEmails", () => {
  let list: (token: string, realm: string) => Promise<Set<string>>;
  const realFetch = globalThis.fetch;
  let calls: { url: URL; auth: string | null }[];

  before(async () => {
    process.env.KEYCLOAK_URL = "http://keycloak.test";
    process.env.KEYCLOAK_ADMIN = "admin";
    process.env.KEYCLOAK_ADMIN_PASSWORD = "not-used-here";
    ({ listEnabledKeycloakEmails: list } = await import("../lib/keycloakAdmin"));
  });
  beforeEach(() => { calls = []; });
  afterEach(() => { globalThis.fetch = realFetch; });

  /** Serves `users` the way Keycloak's admin API does: `first` is the offset, `max` the page size up to `cap`. */
  function serve(users: User[], opts: { cap?: number; fail?: (call: number) => Response | Error | null; ignoreFirst?: boolean } = {}) {
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = new URL(String(input));
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      const injected = opts.fail?.(calls.length);
      if (injected instanceof Error) throw injected;
      if (injected) return injected;
      const first = opts.ignoreFirst ? 0 : Number(url.searchParams.get("first") ?? 0);
      const max = Math.min(Number(url.searchParams.get("max") ?? 100), opts.cap ?? Infinity);
      return Response.json(users.filter((u) => u.enabled).slice(first, first + max));
    }) as typeof fetch;
  }

  it("returns the lower-cased e-mails of the enabled users of the realm that was asked for", async () => {
    serve([...realmOf(2), { id: "x", username: "no-mail", enabled: true }]);
    const got = await list("tok", "tenant realm");
    assert.deepEqual([...got].sort(), ["user0@example.org", "user1@example.org"]);
    assert.equal(calls[0].url.pathname, "/admin/realms/tenant%20realm/users");
    assert.equal(calls[0].url.searchParams.get("enabled"), "true");
    assert.equal(calls[0].auth, "Bearer tok");
  });

  it("reads every page of a realm bigger than one (1500 users)", async () => {
    serve(realmOf(1500));
    const got = await list("tok", "big");
    assert.equal(got.size, 1500);
    assert.ok(got.has("user0@example.org") && got.has("user1499@example.org") && got.has("user999@example.org") && got.has("user1000@example.org"));
    assert.ok(calls.length >= 4, "three full pages and the empty one that ends it");
    assert.deepEqual(calls.map((c) => c.url.searchParams.get("first")), ["0", "500", "1000", "1500"]);
  });

  it("is not fooled by a server that serves fewer than it was asked for", async () => {
    serve(realmOf(1500), { cap: 100 });
    assert.equal((await list("tok", "capped")).size, 1500, "a short page is not the last page");
    assert.equal(calls.length, 16);
  });

  it("is an error, not an empty set, when the realm serves no one", async () => {
    serve([]);
    await assert.rejects(list("tok", "empty"), /no enabled user with an e-mail/);
    serve(realmOf(3).map((u) => ({ ...u, enabled: false })));
    await assert.rejects(list("tok", "all-disabled"), /no enabled user/);
    serve([{ id: "1", username: "a", enabled: true }, { id: "2", username: "b", enabled: true }]);
    await assert.rejects(list("tok", "no-mails"), /no enabled user with an e-mail/);
  });

  it("is an error when any request fails, on the first page or a later one, never a partial set", async () => {
    serve(realmOf(1500), { fail: () => new Response("boom", { status: 500 }) });
    await assert.rejects(list("tok", "r"), /HTTP 500/);

    serve(realmOf(1500), { fail: (n) => (n === 2 ? new Response("{}", { status: 503 }) : null) });
    await assert.rejects(list("tok", "r"), /HTTP 503/);

    serve(realmOf(1500), { fail: () => new Response("forbidden", { status: 403 }) });
    await assert.rejects(list("tok", "r"), /HTTP 403/);

    serve(realmOf(10), { fail: () => new TypeError("fetch failed") });
    await assert.rejects(list("tok", "r"), /fetch failed/);
  });

  it("is an error when the answer is not a list", async () => {
    serve(realmOf(3), { fail: () => Response.json({ error: "unknown_error" }) });
    await assert.rejects(list("tok", "r"), /not a list/);
    serve(realmOf(3), { fail: () => new Response("<html>login</html>", { status: 200 }) });
    await assert.rejects(list("tok", "r"));
  });

  it("stops, with an error, when paging does not advance", async () => {
    serve(realmOf(600), { ignoreFirst: true, cap: 100 });
    await assert.rejects(list("tok", "stuck"), /paging did not advance/);
    assert.ok(calls.length <= 3, `read ${calls.length} pages of a server that ignores the offset`);
  });
});
