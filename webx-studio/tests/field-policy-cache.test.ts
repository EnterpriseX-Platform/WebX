// The policy rows Studio keeps for a few seconds (lib/cms/governance.ts: getFieldPolicies, invalidateFieldPolicyCache), and what happens
// when the engine cannot be asked or answers while they change. An independent read of 36420b8 and d60f96c (15 Dec 2026) found that
// nothing pinned these: a read that began before a change to the rows and ended after it put the old rows back for the full 15 seconds
// (F5), no test noticed the second invalidation after a row the engine kept without its workspace is taken away (A1), the rows last
// read held a write whose read failed only by accident of how the code was written (B1), and an ownership read that failed with
// anything but "not found" was refused only because of one `.catch` (B7). Called as members of two made-up workspaces, in this process,
// against an engine faked by tables of rows (tests/helpers/fake-engine.ts), with answers held back or refused where a test needs them;
// nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { STRAPI, api, governance, idsOf, installFakeEngine, onFetch, removeFakeEngine, resetWorld, show, world } from "./helpers/fake-engine";

const FP = "api::field-policy.field-policy";
const ARTICLE = "api::article.article";
/** What Studio's reads of the policy rows are asked at (the list, with its page and sort), and what it asks about one row (its id after the slash). */
const LIST = `${STRAPI}/content-manager/collection-types/${FP}?`;
const ONE = `${STRAPI}/content-manager/collection-types/${FP}/`;

before(installFakeEngine);
after(removeFakeEngine);

/** acme holds its Authors to a policy that hides `seo`. */
const seed = () => [{ documentId: "fp-acme-author", role: "Author", contentType: ARTICLE, hidden: ["seo"], readonly: [], tenantKey: "acme" }];
beforeEach(() => {
  resetWorld();
  world.tables[FP] = seed();
  world.tables[ARTICLE] = [];
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
/** The answer to a list of the policy rows: these, in one page. */
const listOf = (rows: unknown[]) => json({ results: rows, pagination: { total: rows.length, pageCount: 1 } });

const FIELDS = { title: "T", seo: "S", slug: "x" };
/** The article `who` makes with these fields, as stored: what the policy rows held them to is in what is missing. */
async function made(who: string, fields: Record<string, string> = FIELDS): Promise<Record<string, unknown>> {
  const before = world.tables[ARTICLE].length;
  const r = await api.post(who, ARTICLE, fields);
  assert.equal(r.status, 200, `${who} create of an article: ${show(r.json).slice(0, 200)}`);
  assert.equal(world.tables[ARTICLE].length, before + 1, "one article was made");
  return world.tables[ARTICLE][world.tables[ARTICLE].length - 1];
}
const kept = (r: Record<string, unknown>) => Object.keys(FIELDS).filter((f) => f in r).sort();

describe("the policy rows are read again at once after a change, whatever was being read at the time", () => {
  it("a write that is held to the old rows while a policy is made does not leave the old rows in place for the next one", { timeout: 20_000 }, async () => {
    // abe, an Author of acme, writes an article: Studio reads the policy rows for it, and the engine holds that answer back. The rows it
    // reads are as they are when the call arrives: acme has no policy yet.
    world.tables[FP] = [];
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    let arrived!: () => void;
    const reading = new Promise<void>((ok) => { arrived = ok; });
    let calls = 0;
    onFetch(LIST, async () => {
      const rows = structuredClone(world.tables[FP]);
      if (++calls === 1) { arrived(); await gate; }
      return listOf(rows);
    });
    const first = api.post("abe", ARTICLE, FIELDS);
    await reading;

    // meanwhile acme's administrator makes the policy that hides `seo` from its Authors
    const policy = await api.post("ann", FP, { role: "Author", contentType: ARTICLE, hidden: ["seo"], readonly: [] });
    assert.equal(policy.status, 200, show(policy.json).slice(0, 200));
    assert.equal(world.tables[FP].length, 1, "the policy is made");

    // the held answer arrives, with the rows as they were before the policy; abe's own write began before the policy and may go either way
    release();
    assert.equal((await first).status, 200);
    world.tables[ARTICLE] = [];

    // the next write is held to the policy at once, not 15 seconds from now
    assert.deepEqual(kept(await made("abe")), ["slug", "title"], "seo is hidden from an Author of acme: the old rows were not put back");
    assert.equal(calls >= 3, true, `the rows were read again after the change (${calls} reads)`);
  });

  it("a policy removed while a read is held is not applied to the next write either", { timeout: 20_000 }, async () => {
    // the other direction: the old rows hold a policy that was taken away while they were being read
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    let arrived!: () => void;
    const reading = new Promise<void>((ok) => { arrived = ok; });
    let calls = 0;
    onFetch(LIST, async () => {
      const rows = structuredClone(world.tables[FP]);
      if (++calls === 1) { arrived(); await gate; }
      return listOf(rows);
    });
    const first = api.post("abe", ARTICLE, FIELDS);
    await reading;
    assert.equal((await api.del("ann", FP, "fp-acme-author")).status, 200);
    assert.equal(world.tables[FP].length, 0, "the policy is gone");
    release();
    assert.equal((await first).status, 200);
    world.tables[ARTICLE] = [];
    assert.deepEqual(kept(await made("abe")), ["seo", "slug", "title"], "the policy that was taken away holds no one any more");
  });
});

describe("a write whose policy rows cannot be read is held to the rows last read", () => {
  it("the engine fails after the rows were read, and the Author is still held to what held her; when it answers again, the rows it gives are the ones that hold", async () => {
    // read once: the rows are held
    assert.deepEqual(kept(await made("abe")), ["slug", "title"], "seo is hidden from her");
    governance().invalidateFieldPolicyCache?.(); // the seconds ran out: the rows are asked for again
    let asked = 0;
    onFetch(LIST, () => { asked++; return json({ error: { status: 500 } }, 500); });
    world.tables[ARTICLE] = [];
    assert.deepEqual(kept(await made("abe")), ["slug", "title"], "a read that fails keeps the rows last read: they go on holding her");
    assert.equal(asked >= 1, true, "and the engine was asked");

    // the engine answers again, with the policy gone: it is asked again and none holds her
    resetWorld();
    world.tables[FP] = [];
    world.tables[ARTICLE] = [];
    assert.deepEqual(kept(await made("abe")), ["seo", "slug", "title"], "none holds her once the engine says there is none");
  });
});

describe("a policy the engine kept without its workspace does not stay in the cache once it is taken away", () => {
  it("someone else reading the rows between the making and the taking away is not held to it afterwards", { timeout: 20_000 }, async () => {
    // an engine from before policies named a workspace: it keeps ann's policy for acme without the key, which makes it the platform's, and
    // Studio takes it away again and says so (assertPolicyKeyKept). The taking away is held back here, as a slow engine would
    world.lacks = { uid: FP, key: "tenantKey", how: "drop" };
    let taking!: () => void;
    const started = new Promise<void>((ok) => { taking = ok; });
    let proceed!: () => void;
    const go = new Promise<void>((ok) => { proceed = ok; });
    onFetch(ONE, async (url, init) => {
      if ((init?.method ?? "GET").toUpperCase() !== "DELETE") return json({ error: { status: 404 } }, 404);
      taking();
      await go;
      const id = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
      world.tables[FP] = world.tables[FP].filter((r) => r.documentId !== id);
      return json({ data: {} });
    });
    const making = api.post("ann", FP, { role: "Editor", contentType: ARTICLE, hidden: ["title"], readonly: [] });
    await started;

    // while the bogus row is there, globex's administrator asks for the policy rows, a request of its own: Studio reads them, with it among them
    const listed = idsOf(await api.list("nan", FP));
    assert.equal(listed.length, 1, `globex sees the platform's rows, and the bogus one is: ${listed.join(",")}`);
    assert.notEqual(listed[0], "fp-acme-author");
    proceed();
    const answer = await making;
    assert.equal(answer.status, 502, show(answer.json).slice(0, 200));
    assert.match(String(answer.json?.error), /Nothing was saved/);
    assert.equal(world.tables[FP].filter((r) => r.role === "Editor").length, 0, "the row is taken away");

    // globex's Editor is not held to a policy that was never made: the rows are read again after the taking away
    assert.deepEqual(kept(await made("nan")), ["seo", "slug", "title"], "title is not hidden from globex's Editor");
  });
});

describe("a policy row that cannot be shown to be the workspace's own is not changed", () => {
  it("an ownership read that fails with anything but not-found refuses the change, and the engine is never asked to make it", async () => {
    const before = structuredClone(world.tables[FP]);
    const sent: string[] = [];
    // the engine fails when Studio asks whose the row is; if the write went on, it would reach the engine as a change
    onFetch(ONE, (_url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") return json({ error: { status: 500, name: "InternalServerError", message: "Internal Server Error" } }, 500);
      sent.push(method);
      return json({ data: {} });
    });
    for (const [what, call] of [
      ["update", () => api.put("ann", FP, "fp-acme-author", { hidden: [], readonly: [] })],
      ["delete", () => api.del("ann", FP, "fp-acme-author")],
    ] as const) {
      const r = await call();
      assert.equal(r.status, 403, `${what}: ${show(r.json).slice(0, 200)}`);
    }
    assert.deepEqual(sent, [], "no change reached the engine");
    assert.deepEqual(world.tables[FP], before, "and the row is as it was");
  });
});
