// An id goes into the address of every store that is not Strapi's or WordPress's as one plain segment (lib/cms/engineRef.ts, isPathSegment):
// the Rust engine's adapter, webx-control's records, audit and queue stores, and the sign-in broker (lib/identity-core.ts). The Keycloak
// clean-up's realm is checked in tests/keycloak-admin.test.ts, and the Rust adapter's list query in tests/rust-adapter-query.test.ts.
//
// They put an id into the address with encodeURIComponent, which leaves "." and ".." as they are, and fetch folds either into the path
// around it: an id of ".." asked for the collection's parent. It writes a slash as %2F, which fetch keeps in the segment but the Rust
// engine's and webx-control's routes decode and split again. Only ids Studio made itself reached these stores, and governed.* refuses a
// dot, but a store does not rely on its callers (left open by the independent review of the content route fix, 15 Dec 2026; none of it
// got anyone past a workspace check).
//
// Checked here, for each store: a lone dot, nothing, a slash, an escape and a control character are refused with a 400 before anything is
// sent (the fake fetch is asked nothing, not even the Rust engine's type list), and an ordinary id (a document id, a UUID, a workspace's
// key, an e-mail address, a number) goes to the address it always did. Every name below is made up; odd characters are written as escapes.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isPathSegment, pathSegment } from "../lib/cms/engineRef";
import { createRustAdapter } from "../lib/cms/rust";
import { createControlRecordsAdapter, fetchControlFile } from "../lib/cms/records-store";
import { createControlAuditAdapter } from "../lib/cms/audit-store";
import { createControlQueueAdapter } from "../lib/cms/queue-store";
import { BrokerError, createBroker } from "../lib/identity-core";
import { CmsError } from "../lib/cms/types";

/** A label for any value, including the ones JSON.stringify refuses (a bigint) or prints as nothing (undefined). */
const show = (v: unknown): string => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

/** What is not one plain segment, whatever the store. The first six are the ones the review named. */
const BAD_IDS: unknown[] = [
  ".", "..", "a/b", "%2e%2e", "", "a\u0000b",
  "../x", "x/..", "a\\b", "..\\x", "a?b", "a#b", "a%b", "%2E%2E", "%2e", ".%2e", "a%2fb", "..%2f..", "%00",
  "../api::tenant.tenant/k3s9a8b7c6d5e4f3g2h1i0j9", "../../internal/audit?pageSize=100",
  "\u0000", "a\nb", "a\rb", "\tabc", "abc\u007f", "a\u0085b", "a\u009fb", "a\u001fb",
  "a\ud800", "\udc00b", // half of a surrogate pair cannot be written as an escape
  -1, 1.5, NaN, Infinity, 2 ** 60, null, undefined, {}, [], ["abc"], true, 10n, Symbol("x"), new String("abc"), { toString: () => "abc" },
];

/** An id and the segment encodeURIComponent made of it before: what a good call must still put into the address. */
const GOOD_IDS: [unknown, string][] = [
  ["abc", "abc"],
  ["k3s9a8b7c6d5e4f3g2h1i0j9", "k3s9a8b7c6d5e4f3g2h1i0j9"],
  ["3f2504e0-4f89-11d3-9a0c-0305e82c3301", "3f2504e0-4f89-11d3-9a0c-0305e82c3301"],
  ["acme-labs", "acme-labs"], ["a_b", "a_b"], ["01", "01"], ["a.b", "a.b"], ["...", "..."], ["a..b", "a..b"], [".a", ".a"], ["a.", "a."],
  ["d 1", "d%201"],
  ["o'brien+tag@acme.test", "o'brien%2Btag%40acme.test"],
  [" Ann@Acme.Test ", "%20Ann%40Acme.Test%20"],
  ["\u0e01\u0e02", "%E0%B8%81%E0%B8%82"], // two Thai letters
  ["\ud83d\ude00", "%F0%9F%98%80"], // a whole surrogate pair is fine
  ["a:b~c", "a%3Ab~c"], ["it's (ok)! *", "it's%20(ok)!%20*"], ["a=b&c$d;e,f", "a%3Db%26c%24d%3Be%2Cf"], // the other marks an e-mail address or a name may hold
  [42, "42"], [0, "0"],
];

describe("what is one plain segment", () => {
  it("is every id an ordinary caller has, and the segment is what encodeURIComponent always made of it", () => {
    for (const [id, segment] of GOOD_IDS) {
      assert.equal(isPathSegment(id), true, show(id));
      assert.equal(pathSegment(id), segment, show(id));
      assert.equal(segment, encodeURIComponent(String(id)), "the table says what encodeURIComponent made of " + show(id));
    }
  });
  it("is not a lone dot, nothing, a slash, a backslash, a query, a hash, a percent sign, a control character or anything that is not text or a whole number", () => {
    for (const id of BAD_IDS) {
      assert.equal(isPathSegment(id), false, show(id));
      assert.throws(() => pathSegment(id), (e: any) => e instanceof CmsError && e.status === 400, show(id));
    }
  });
});

type Call = { method: string; url: string };
let calls: Call[] = [];
const realFetch = globalThis.fetch;
/** A fake fetch that writes down each request and answers `answer(call)` as JSON. */
function fakeFetch(answer: (call: Call) => unknown = () => ({ data: {} })): typeof fetch {
  return (async (input: any, init?: any) => {
    const call = { method: String(init?.method ?? "GET"), url: String(input instanceof Request ? input.url : input) };
    calls.push(call);
    return new Response(JSON.stringify(answer(call)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
beforeEach(() => { calls = []; globalThis.fetch = fakeFetch(); });
afterEach(() => { globalThis.fetch = realFetch; });

const refused = (e: any) => e instanceof CmsError && e.status === 400;
const asked = () => calls.map((c) => c.method + " " + c.url);

describe("the Rust adapter's ids", () => {
  const ENGINE = "http://engine.test";
  const UID = "api::faq.faq";
  const adapter = () => createRustAdapter({ baseUrl: ENGINE + "/", token: () => "tok" });
  const answer = (call: Call) => call.url.endsWith("/write/_types")
    ? { data: [{ uid: UID, name: "faq", api: "faq", pluralName: "faqs", attributes: [], localized: true }] }
    : { data: { id: 1, documentId: "x", url: "/u", mime: "image/png", name: "n" } };

  it("refuses a bad id for every call that names an entry or a file, and asks the engine nothing, not even for its types", async () => {
    globalThis.fetch = fakeFetch(answer);
    const a = adapter();
    for (const id of BAD_IDS) {
      const label = show(id);
      await assert.rejects(a.entries.get(UID, id as string), refused, "get " + label);
      await assert.rejects(a.entries.update(UID, id as string, { a: 1 }), refused, "update " + label);
      await assert.rejects(a.entries.remove(UID, id as string), refused, "remove " + label);
      await assert.rejects(a.publish.publish(UID, id as string), refused, "publish " + label);
      await assert.rejects(a.publish.unpublish(UID, id as string), refused, "unpublish " + label);
      await assert.rejects(a.media.update(id as string, { caption: "x" }), refused, "media.update " + label);
      await assert.rejects(a.media.remove(id as string), refused, "media.remove " + label);
    }
    assert.deepEqual(asked(), []);
  });

  it("the carrier that was once an entry id for the Strapi adapter is refused here too", async () => {
    globalThis.fetch = fakeFetch(answer);
    await assert.rejects(adapter().entries.get(UID, "../api::tenant.tenant/k3s9a8b7c6d5e4f3g2h1i0j9"), refused);
    await assert.rejects(adapter().entries.get(UID, ".."), refused);
    assert.deepEqual(asked(), []);
  });

  it("a good id goes to the address it always did", async () => {
    globalThis.fetch = fakeFetch(answer);
    const a = adapter();
    await a.entries.get(UID, "k3s9a8b7c6d5e4f3g2h1i0j9", { locale: "en" });
    await a.entries.update(UID, "d 1", { a: 1 });
    await a.entries.remove(UID, 42 as unknown as string);
    await a.publish.publish(UID, "a.b");
    await a.publish.unpublish(UID, "3f2504e0-4f89-11d3-9a0c-0305e82c3301", { locale: "th" });
    await a.media.update("17", { caption: "x" });
    await a.media.remove("3f2504e0-4f89-11d3-9a0c-0305e82c3301");
    assert.deepEqual(asked(), [
      "GET " + ENGINE + "/write/_types",
      "GET " + ENGINE + "/write/faqs/k3s9a8b7c6d5e4f3g2h1i0j9?locale=en",
      "PUT " + ENGINE + "/write/faqs/d%201",
      "DELETE " + ENGINE + "/write/faqs/42",
      "POST " + ENGINE + "/write/faqs/a.b/publish",
      "POST " + ENGINE + "/write/faqs/3f2504e0-4f89-11d3-9a0c-0305e82c3301/unpublish?locale=th",
      "PUT " + ENGINE + "/write/_media/17",
      "DELETE " + ENGINE + "/write/_media/3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    ]);
  });
});

describe("webx-control's records store's ids", () => {
  const cfg = { baseUrl: "http://c:1400", token: "tok" };
  const TEMPLATE = "api::page-template.page-template";
  const VERSION = "api::page-version.page-version";
  const MENU = "api::menu-item.menu-item";
  const adapter = () => createControlRecordsAdapter(cfg, { [TEMPLATE]: "page-template", [VERSION]: "page-version", [MENU]: "menu-item" });

  it("refuses a bad id for get, update, remove, publish and unpublish, and for a file's, with nothing sent", async () => {
    const a = adapter();
    for (const id of BAD_IDS) {
      const label = show(id);
      await assert.rejects(a.entries.get(TEMPLATE, id as string), refused, "get " + label);
      await assert.rejects(a.entries.update(VERSION, id as string, { label: "x" }), refused, "update " + label);
      await assert.rejects(a.entries.remove(TEMPLATE, id as string), refused, "remove " + label);
      await assert.rejects(a.publish.publish(MENU, id as string), refused, "publish " + label);
      await assert.rejects(a.publish.unpublish(MENU, id as string), refused, "unpublish " + label);
      await assert.rejects(fetchControlFile(cfg, id as string), refused, "fetchControlFile " + label);
    }
    assert.deepEqual(asked(), []);
  });

  it("a good id goes to the address it always did", async () => {
    const a = adapter();
    await a.entries.get(TEMPLATE, "d1");
    await a.entries.update(VERSION, "d 1", { label: "x" });
    await a.entries.remove(TEMPLATE, "3f2504e0-4f89-11d3-9a0c-0305e82c3301");
    await a.publish.publish(MENU, "m.1");
    await a.publish.unpublish(MENU, "m1");
    await a.entries.get(TEMPLATE, 7 as unknown as string);
    await fetchControlFile(cfg, "f 1");
    const R = "http://c:1400/internal/records/";
    assert.deepEqual(asked(), [
      "GET " + R + "page-template/d1",
      "PUT " + R + "page-version/d%201",
      "DELETE " + R + "page-template/3f2504e0-4f89-11d3-9a0c-0305e82c3301",
      "PUT " + R + "menu-item/m.1",
      "PUT " + R + "menu-item/m1",
      "GET " + R + "page-template/7",
      "GET http://c:1400/internal/files/f%201",
    ]);
  });
});

describe("webx-control's audit store's ids", () => {
  const cfg = { baseUrl: "http://control:1400", token: "svc" };
  it("refuses a bad id for a row, with nothing sent", async () => {
    for (const id of BAD_IDS) await assert.rejects(createControlAuditAdapter(cfg).entries.get("x", id as string), refused, "get " + show(id));
    assert.deepEqual(asked(), []);
  });
  it("a good id goes to the address it always did", async () => {
    const a = createControlAuditAdapter(cfg);
    await a.entries.get("x", "d1");
    await a.entries.get("x", "3f2504e0-4f89-11d3-9a0c-0305e82c3301");
    await a.entries.get("x", 12 as unknown as string);
    assert.deepEqual(asked(), [
      "GET http://control:1400/internal/audit/d1",
      "GET http://control:1400/internal/audit/3f2504e0-4f89-11d3-9a0c-0305e82c3301",
      "GET http://control:1400/internal/audit/12",
    ]);
  });
});

describe("webx-control's queue store's ids", () => {
  const cfg = { baseUrl: "http://c:1400", token: "tok" };
  const JOB = "api::agent-job.agent-job";
  const SCHEDULE = "api::agent-schedule.agent-schedule";
  it("refuses a bad id for a job's or a schedule's get, and a schedule's update and remove, with nothing sent", async () => {
    const a = createControlQueueAdapter(cfg);
    for (const id of BAD_IDS) {
      const label = show(id);
      await assert.rejects(a.entries.get(JOB, id as string), refused, "get job " + label);
      await assert.rejects(a.entries.get(SCHEDULE, id as string), refused, "get schedule " + label);
      await assert.rejects(a.entries.update(SCHEDULE, id as string, { name: "x" }), refused, "update " + label);
      await assert.rejects(a.entries.remove(SCHEDULE, id as string), refused, "remove " + label);
    }
    assert.deepEqual(asked(), []);
  });
  it("a refused id is an error, never the null that a job which does not exist is", async () => {
    globalThis.fetch = fakeFetch(() => ({ data: { documentId: "j1" } }));
    await assert.rejects(createControlQueueAdapter(cfg).entries.get(JOB, ".."), refused);
    assert.equal(await createControlQueueAdapter(cfg).entries.get(JOB, "j1").then((r) => (r as any).documentId), "j1");
  });
  it("a good id goes to the address it always did", async () => {
    const a = createControlQueueAdapter(cfg);
    await a.entries.get(JOB, "j1");
    await a.entries.get(SCHEDULE, "3f2504e0-4f89-11d3-9a0c-0305e82c3301");
    await a.entries.update(SCHEDULE, "s 1", { name: "New" });
    await a.entries.remove(SCHEDULE, "s1");
    assert.deepEqual(asked(), [
      "GET http://c:1400/internal/jobs/j1",
      "GET http://c:1400/internal/schedules/3f2504e0-4f89-11d3-9a0c-0305e82c3301",
      "PUT http://c:1400/internal/schedules/s%201",
      "DELETE http://c:1400/internal/schedules/s1",
    ]);
  });
});

describe("the sign-in broker's ids", () => {
  const cfg = { mode: "both" as const, baseUrl: "http://control.test", token: "broker" };
  const broker = () => createBroker(cfg, fakeFetch());
  const badId = (e: any) => e instanceof BrokerError && e.status === 400 && e.reason === "bad_id";

  // each place a value goes into an address, with the value as the argument
  const KEYS: [string, (b: ReturnType<typeof broker>, v: any) => Promise<unknown>][] = [
    ["workspace", (b, v) => b.workspace(v)],
    ["settings", (b, v) => b.settings(v)],
    ["saveSettings", (b, v) => b.saveSettings(v, "tok", { mfaRequired: true })],
    ["members", (b, v) => b.members(v)],
    ["member", (b, v) => b.member(v, "ann@acme.test")],
    ["saveMember", (b, v) => b.saveMember(v, "ann@acme.test", "tok", { role: "editor" })],
    ["removeMember", (b, v) => b.removeMember(v, "ann@acme.test", "tok")],
    ["saveReleaseGrant", (b, v) => b.saveReleaseGrant(v, "r1", "tok", { scheduledAt: "2026-12-16T00:00:00.000Z" })],
    ["releaseGrant", (b, v) => b.releaseGrant(v, "r1")],
    ["removeReleaseGrant", (b, v) => b.removeReleaseGrant(v, "r1")],
    ["engineCredential", (b, v) => b.engineCredential(v, "rust")],
  ];
  const SESSIONS: [string, (b: ReturnType<typeof broker>, v: any) => Promise<unknown>][] = [
    ["switchTo", (b, v) => b.switchTo(v, "globex")],
    ["end", (b, v) => b.end(v)],
    ["status", (b, v) => b.status(v)],
  ];
  const EMAILS: [string, (b: ReturnType<typeof broker>, v: any) => Promise<unknown>][] = [
    ["member", (b, v) => b.member("acme", v)],
    ["saveMember", (b, v) => b.saveMember("acme", v, "tok", { role: "editor" })],
    ["removeMember", (b, v) => b.removeMember("acme", v, "tok")],
  ];
  const RELEASES: [string, (b: ReturnType<typeof broker>, v: any) => Promise<unknown>][] = [
    ["saveReleaseGrant", (b, v) => b.saveReleaseGrant("acme", v, "tok", { scheduledAt: "2026-12-16T00:00:00.000Z" })],
    ["releaseGrant", (b, v) => b.releaseGrant("acme", v)],
    ["removeReleaseGrant", (b, v) => b.removeReleaseGrant("acme", v)],
  ];
  const KINDS: [string, (b: ReturnType<typeof broker>, v: any) => Promise<unknown>][] = [
    ["engineCredential", (b, v) => b.engineCredential("acme", v)],
  ];

  it("refuses a bad workspace key, session id, e-mail address, release id or engine kind with a 400 and sends nothing", async () => {
    const b = broker();
    for (const [what, table] of [["workspace key", KEYS], ["session id", SESSIONS], ["e-mail address", EMAILS], ["release id", RELEASES], ["engine kind", KINDS]] as const) {
      for (const [name, run] of table) {
        for (const v of BAD_IDS) await assert.rejects(run(b, v), badId, `${name}, ${what} ${show(v)}`);
      }
    }
    assert.deepEqual(asked(), []);
  });

  it("a workspace key typed into a sign-in page and an address typed into a sign-in form cannot fold the address", async () => {
    const b = broker();
    // /internal/tenants/../identity would be /internal/identity, and /internal/tenants/acme/members/.. would be /internal/tenants/acme
    await assert.rejects(b.workspace(".."), badId);
    await assert.rejects(b.settings("."), badId);
    await assert.rejects(b.member("acme", ".."), badId);
    await assert.rejects(b.member("..", "ann@acme.test"), badId);
    assert.deepEqual(asked(), []);
  });

  it("a good id goes to the address it always did", async () => {
    const b = broker();
    const SID = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    const MAIL = "O'Brien+Ann@Acme.Test";
    await b.workspace("acme");
    await b.switchTo(SID, "globex");
    await b.end(SID);
    await b.status(SID);
    await b.settings("acme-labs");
    await b.saveSettings("acme-labs", "tok", { mfaRequired: true });
    await b.members("initech");
    await b.member("acme", MAIL);
    await b.saveMember("acme", MAIL, "tok", { role: "editor" });
    await b.removeMember("acme", " " + MAIL + " ", "tok");
    await b.saveReleaseGrant("acme", "k3s9a8b7c6d5e4f3g2h1i0j9", "tok", { scheduledAt: "2026-12-16T00:00:00.000Z" });
    await b.releaseGrant("acme", "r.1");
    await b.removeReleaseGrant("acme", "k3s9a8b7c6d5e4f3g2h1i0j9");
    await b.engineCredential("acme", "strapi");
    await b.engineCredential("hooli", "wordpress");
    await b.engineCredential("umbrella", "rust");
    const C = "http://control.test/internal/";
    assert.deepEqual(asked(), [
      "GET " + C + "tenants/acme/identity",
      "POST " + C + "sessions/" + SID + "/switch",
      "DELETE " + C + "sessions/" + SID,
      "GET " + C + "sessions/" + SID,
      "GET " + C + "tenants/acme-labs/settings",
      "PUT " + C + "tenants/acme-labs/settings",
      "GET " + C + "tenants/initech/members",
      "GET " + C + "tenants/acme/members/O'Brien%2BAnn%40Acme.Test",
      "PUT " + C + "tenants/acme/members/O'Brien%2BAnn%40Acme.Test",
      "DELETE " + C + "tenants/acme/members/%20O'Brien%2BAnn%40Acme.Test%20",
      "PUT " + C + "tenants/acme/release-grants/k3s9a8b7c6d5e4f3g2h1i0j9",
      "GET " + C + "tenants/acme/release-grants/r.1",
      "DELETE " + C + "tenants/acme/release-grants/k3s9a8b7c6d5e4f3g2h1i0j9",
      "GET " + C + "engines/acme/credential/strapi",
      "GET " + C + "engines/hooli/credential/wordpress",
      "GET " + C + "engines/umbrella/credential/rust",
    ]);
  });

  it("the broker's other calls, which carry no id in the address, are as they were", async () => {
    const b = broker();
    await b.signIn({ issuer: "https://idp.test", subject: "s", email: "ann@acme.test", emailVerified: true, amr: [], tenantKey: "acme" });
    await b.completeMfa("p1", "123456");
    await b.refresh("rt1");
    await b.engineToken({ sessionId: "s1", tenantKey: "acme" });
    await b.mfa("tok", "status");
    assert.deepEqual(asked(), [
      "POST http://control.test/internal/sessions",
      "POST http://control.test/internal/sessions/mfa",
      "POST http://control.test/internal/sessions/refresh",
      "POST http://control.test/internal/engine-token",
      "GET http://control.test/api/auth/mfa/status",
    ]);
  });
});

describe("the source keeps a bare encodeURIComponent out of these stores' addresses", () => {
  const root = path.join(__dirname, "..");
  // the files may be checked out with Windows line ends
  const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

  it("no address is built from encodeURIComponent(id): a segment goes through pathSegment, or segment() in the broker", () => {
    for (const file of ["lib/cms/rust.ts", "lib/cms/records-store.ts", "lib/cms/audit-store.ts", "lib/cms/queue-store.ts", "lib/identity-core.ts"]) {
      const source = read(file);
      // a path segment: after a slash in a template or a string, or after the address of a collection
      const raw = [...source.matchAll(/(?:\/\$\{|\/" \+ |\+ "\/" \+ )encodeURIComponent\(/g)];
      assert.deepEqual(raw.map((m) => m[0]), [], `${file}: an address is built with encodeURIComponent where a path segment goes`);
    }
    assert.match(read("lib/identity-core.ts"), /function segment\(v: unknown\): string \{\n  if \(!isPathSegment\(v\)\) throw new BrokerError\(400, "bad_id"/, "the broker's segment() checks first");
  });
});
