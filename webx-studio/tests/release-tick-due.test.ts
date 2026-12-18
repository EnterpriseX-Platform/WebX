// The scheduler's tick used to read ONE page of 50 releases whose state is "scheduled", due or not, in no order. Anyone who writes
// releases can file 50 of them dated far ahead; then no other workspace's due release was ever read, and scheduled publishing stopped
// for every workspace (found by the independent read of 2dbbf79..9426cf7). The tick now asks for the releases that are due, the oldest
// first, page after page, up to what one tick takes. And a release's time is kept as the one text that orders as the time does,
// which is what the control plane compares: a time written another way would stand at the wrong place in the line.
//
// Real Studio code and routes (tests/helpers/fake-engine.ts), the engine faked. Made-up workspaces only.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { api, governance, installFakeEngine, removeFakeEngine, resetWorld, seen, show, world } from "./helpers/fake-engine";

const ARTICLE = "api::article.article";
const RELEASE = "api::release.release";
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const FAR = "2099-01-01T00:00:00.000Z";

before(installFakeEngine);
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  world.tables[ARTICLE] = [
    { documentId: "art-acme-1", locale: "en", tenant: "acme", title: "ACME opening hours" },
    { documentId: "art-acme-2", locale: "en", tenant: "acme", title: "ACME second article" },
    { documentId: "art-acme-3", locale: "en", tenant: "acme", title: "ACME third article" },
    { documentId: "art-globex-1", locale: "en", tenant: "globex", title: "GLOBEX launch post" },
  ];
  world.tables[RELEASE] = [];
});

const item = (documentRef: string) => ({ contentType: ARTICLE, documentRef });
const release = (over: Record<string, unknown>) => ({ documentId: "rel-1", name: "A release", state: "scheduled", scheduledAt: ago(60_000), items: [], ...over });
const tick = () => governance().processDueReleases();
const published = () => seen.filter((c) => c.path.endsWith("/actions/publish")).map((c) => c.path.replace("/content-manager/collection-types/", "").replace("/actions/publish", ""));
const row = (id: string) => world.tables[RELEASE].find((r) => r.documentId === id);
/** The tick's reads of the release list, as the engine was asked. */
const listCalls = () => seen.filter((c) => c.method === "GET" && c.path === `/content-manager/collection-types/${RELEASE}`);
const asked = (c: { path: string; search?: string }) => new URL("http://x" + c.path + (c.search ?? "")).searchParams;

describe("the tick reaches a due release behind releases that are not due", () => {
  for (const holders of [49, 50, 120]) {
    it(`reaches globex's due release behind ${holders} that a member of acme dated far ahead`, async () => {
      for (let i = 0; i < holders; i++) {
        const made = await api.post("abe", RELEASE, { name: `hold ${i}`, state: "scheduled", scheduledAt: FAR, items: [] });
        assert.ok(made.status < 300, show(made.json));
      }
      const made = await api.post("nan", RELEASE, { name: "globex launch", state: "scheduled", scheduledAt: ago(60_000), items: [item("art-globex-1")] });
      assert.ok(made.status < 300, show(made.json));
      assert.deepEqual(await tick(), { processed: 1, failed: 0 });
      assert.deepEqual(published(), [`${ARTICLE}/art-globex-1`]);
      assert.equal(world.tables[RELEASE].find((r) => r.name === "globex launch")?.state, "done");
      const held = world.tables[RELEASE].filter((r) => String(r.name).startsWith("hold "));
      assert.equal(held.length, holders);
      assert.ok(held.every((r) => r.state === "scheduled" && !r.note), "what is not due is left as it was");
    });
  }

  it("leaves alone what is not due: a time ahead, no time, and a release that is not scheduled", async () => {
    world.tables[RELEASE] = [
      release({ documentId: "rel-ahead", tenant: "acme", scheduledAt: FAR, items: [item("art-acme-1")] }),
      release({ documentId: "rel-no-time", tenant: "acme", scheduledAt: undefined, items: [item("art-acme-2")] }),
      release({ documentId: "rel-draft", tenant: "acme", state: "draft", items: [item("art-acme-3")] }),
      release({ documentId: "rel-due", tenant: "acme", items: [] }),
    ];
    assert.deepEqual(await tick(), { processed: 1, failed: 0 });
    assert.deepEqual(published(), []);
    assert.deepEqual(world.tables[RELEASE].map((r) => [r.documentId, r.state]), [["rel-ahead", "scheduled"], ["rel-no-time", "scheduled"], ["rel-draft", "draft"], ["rel-due", "done"]]);
  });

  it("leaves alone a release whose time sorts as due but is not, as one written before times were kept in one form can be", async () => {
    // the same moment as 13 hours from now, written with the offset of a zone: as text it is earlier than now, as a time it is later
    const digits = new Date(Date.now() - HOUR).toISOString().slice(0, 19);
    world.tables[RELEASE] = [release({ documentId: "rel-odd", tenant: "acme", scheduledAt: `${digits}-14:00`, items: [item("art-acme-1")] })];
    assert.deepEqual(await tick(), { processed: 0, failed: 0 });
    assert.deepEqual(published(), []);
    assert.equal(row("rel-odd")?.state, "scheduled");
  });
});

describe("the tick asks for the due releases, the oldest first", () => {
  it("names the state, the time it is due by and the order in its question to the engine", async () => {
    const from = Date.now();
    await tick();
    const calls = listCalls();
    assert.ok(calls.length >= 1, "the release list was not read");
    const q = asked(calls[0]);
    assert.equal(q.get("filters[state][$eq]"), "scheduled");
    const bound = q.get("filters[scheduledAt][$lte]");
    assert.ok(bound && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(bound), `a time to be due by, in the one form: ${bound}`);
    assert.ok(Date.parse(bound) >= from && Date.parse(bound) <= Date.now(), `from now, not from another time: ${bound}`);
    assert.equal(q.get("sort"), "scheduledAt:asc");
  });

  it("publishes the due releases oldest first, whatever order they were made in", async () => {
    world.tables[RELEASE] = [
      release({ documentId: "rel-b", tenant: "acme", scheduledAt: ago(2 * HOUR), items: [item("art-acme-2")] }),
      release({ documentId: "rel-c", tenant: "acme", scheduledAt: ago(HOUR), items: [item("art-acme-3")] }),
      release({ documentId: "rel-a", tenant: "acme", scheduledAt: ago(3 * HOUR), items: [item("art-acme-1")] }),
    ];
    assert.deepEqual(await tick(), { processed: 3, failed: 0 });
    assert.deepEqual(published(), [`${ARTICLE}/art-acme-1`, `${ARTICLE}/art-acme-2`, `${ARTICLE}/art-acme-3`]);
  });

  it("reads every page of what is due, as many as the engine gives at a time", async () => {
    world.maxPageSize = 100; // Strapi's content-manager gives no more than 100 a page whatever is asked for
    world.tables[RELEASE] = Array.from({ length: 230 }, (_, i) => release({ documentId: `rel-${i}`, tenant: "acme", scheduledAt: ago((230 - i) * 1000) }));
    assert.deepEqual(await tick(), { processed: 230, failed: 0 });
    assert.equal(world.tables[RELEASE].filter((r) => r.state === "done").length, 230);
    assert.deepEqual(listCalls().map((c) => asked(c).get("page")), ["1", "2", "3"], "each page is read once, before the first release is published");
  });

  it("takes at most RELEASES_PER_TICK a tick, the oldest first, and the rest at the next", async () => {
    const limit = governance().RELEASES_PER_TICK;
    const count = limit + 1;
    world.maxPageSize = 100;
    // rel-0 is the oldest and the last is the newest, all due
    world.tables[RELEASE] = Array.from({ length: count }, (_, i) => release({ documentId: `rel-${i}`, tenant: "acme", scheduledAt: ago((count - i) * 1000 + 1000) }));
    assert.deepEqual(await tick(), { processed: limit, failed: 0 });
    assert.deepEqual(world.tables[RELEASE].filter((r) => r.state === "scheduled").map((r) => r.documentId), [`rel-${count - 1}`], "the newest is the one left");
    assert.deepEqual(await tick(), { processed: 1, failed: 0 });
    assert.ok(world.tables[RELEASE].every((r) => r.state === "done"));
  });

  it("reaches a release behind one that failed, and reads neither again", async () => {
    // a due release whose publishing fails is marked failed, so it is out of the next read; what is behind it is reached in the same tick
    world.tables[RELEASE] = [
      release({ documentId: "rel-old", tenant: "acme", scheduledAt: ago(2 * HOUR), items: [item("art-nowhere")] }),
      release({ documentId: "rel-new", tenant: "globex", scheduledAt: ago(HOUR), items: [item("art-globex-1")] }),
    ];
    assert.deepEqual(await tick(), { processed: 1, failed: 1 });
    assert.equal(row("rel-old")?.state, "failed");
    assert.equal(row("rel-new")?.state, "done");
    assert.deepEqual(await tick(), { processed: 0, failed: 0 }, "neither is read again");
  });
});

describe("a release's time is kept in one form", () => {
  const forms: [string, string][] = [
    ["2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"],
    ["2099-01-01T00:00:00Z", "2099-01-01T00:00:00.000Z"],
    ["2099-01-01T07:00:00+07:00", "2099-01-01T00:00:00.000Z"],
    ["2098-12-31T10:00:00-14:00", "2099-01-01T00:00:00.000Z"],
    ["2099-01-01", "2099-01-01T00:00:00.000Z"],
  ];
  for (const [written, kept] of forms) {
    it(`keeps ${written} as ${kept}, when a release is made and when it is changed`, async () => {
      const made = await api.post("ann", RELEASE, { name: "made", state: "scheduled", scheduledAt: written, items: [] });
      assert.ok(made.status < 300, show(made.json));
      assert.equal(world.tables[RELEASE].find((r) => r.name === "made")?.scheduledAt, kept);
      world.tables[RELEASE].push({ documentId: "rel-chg", name: "changed", state: "draft", tenant: "acme", items: [] });
      const changed = await api.put("ann", RELEASE, "rel-chg", { state: "scheduled", scheduledAt: written });
      assert.ok(changed.status < 300, show(changed.json));
      assert.equal(row("rel-chg")?.scheduledAt, kept);
    });
  }

  for (const bad of ["tomorrow", "2099-13-45T00:00:00Z", "1969-12-31T23:59:59.999Z", "+275760-09-13T00:00:00.000Z", "-000001-01-01T00:00:00.000Z", 4102444800000, { at: FAR }, true]) {
    it(`refuses ${JSON.stringify(bad)} as a time, when a release is made and when it is changed`, async () => {
      const made = await api.post("ann", RELEASE, { name: "made", state: "scheduled", scheduledAt: bad, items: [] });
      assert.equal(made.status, 400, show(made.json));
      assert.match(made.json.error, /A release's time is a date and a time, in ISO 8601, from 1970 to the year 9999\./);
      assert.deepEqual(world.tables[RELEASE], [], "nothing was stored");
      world.tables[RELEASE] = [{ documentId: "rel-chg", name: "changed", state: "scheduled", tenant: "acme", scheduledAt: FAR, items: [] }];
      const changed = await api.put("ann", RELEASE, "rel-chg", { scheduledAt: bad });
      assert.equal(changed.status, 400, show(changed.json));
      assert.equal(row("rel-chg")?.scheduledAt, FAR, "the release kept the time it had");
    });
  }

  it("lets a time be cleared, as the Releases screen does when it takes a release off its schedule", async () => {
    world.tables[RELEASE] = [{ documentId: "rel-chg", name: "changed", state: "scheduled", tenant: "acme", scheduledAt: FAR, items: [] }];
    const changed = await api.put("ann", RELEASE, "rel-chg", { state: "draft", scheduledAt: null });
    assert.ok(changed.status < 300, show(changed.json));
    assert.equal(row("rel-chg")?.state, "draft");
    assert.equal(row("rel-chg")?.scheduledAt, null);
  });

  it("leaves a change that names no time without one", async () => {
    world.tables[RELEASE] = [{ documentId: "rel-chg", name: "changed", state: "scheduled", tenant: "acme", scheduledAt: FAR, items: [] }];
    const changed = await api.put("ann", RELEASE, "rel-chg", { name: "renamed" });
    assert.ok(changed.status < 300, show(changed.json));
    assert.equal(row("rel-chg")?.scheduledAt, FAR);
    assert.equal(row("rel-chg")?.name, "renamed");
  });
});
