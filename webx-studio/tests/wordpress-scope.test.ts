// The WordPress adapter's content types and the generic content routes (/api/cms/entries/...): every type the adapter serves is a
// workspace's own or is named here as one that is not, and a member of one WordPress workspace is kept from another's rows of each.
//
// Workspaces that run on WordPress share one install and are told apart by the `wtenant` taxonomy. WordPress itself narrows nothing by it
// for an Editor (core hands an Editor every author's posts, in every status asked for), so what keeps the rows apart is Studio's own rules
// (lib/cms/governance.ts) for the types in WP_SCOPED: a list asks for the caller's workspace, a read by id and every write look at the
// workspace of the row, and a create or an update stamps the caller's. A type of the adapter (POST_TYPES, lib/cms/wordpress.ts) that is
// in no list there has none of that: any member of any workspace on the install lists, reads, changes and deletes every workspace's rows
// of it through the routes. That was true of wp:event and wp:member until 15 Dec 2026 (the independent read of 2dbbf79..9426cf7, F3):
// the WordPress side had governed both from the start (wordpress/mu-plugins/custom-role-enforcement.php), Studio's lists did not name
// them, and no test sent a WordPress session through the routes, so nothing noticed.
//
// This asks again, for ever, and for the types of tomorrow:
//  - every type the adapter serves is in WP_SCOPED or is named in GLOBAL_ON_PURPOSE below (a type with no line fails the first test
//    until someone decides, which is the point at which a new type cannot slip past), and, where this checkout has the WordPress side,
//    the types Studio scopes are the ones that side keeps by workspace;
//  - then, for each workspace type, a made-up Editor of each of two workspaces goes through the routes, against a WordPress faked as
//    core answers an Editor (the statuses asked for, of every author and every workspace, narrowed only by a `wtenant` the caller sends).
// Made-up names only; nothing here reaches a network or a key.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PRODUCT, api, governance, idsOf, installFakeEngine, onFetch, removeFakeEngine, resetWorld, show, wordpressMember, world } from "./helpers/fake-engine";

const WP = "http://wp.fake.test/wp-json";
process.env.WORDPRESS_URL = WP; // lib/config.ts reads it as Studio's modules load, which installFakeEngine does in `before`

/** The WordPress types that belong to the whole install and to no workspace, on purpose: none, so far. A type goes here when its rows
 * are meant to be one set for every workspace (a shared directory, say) and a member of any workspace may read and change them. A type
 * that the WordPress side attaches the `wtenant` taxonomy to (wordpress/mu-plugins/custom-post-types.php, public-forms-post-types.php)
 * is a workspace's and never goes here: it goes in WP_SCOPED (lib/cms/governance.ts). */
const GLOBAL_ON_PURPOSE: string[] = [];

type Type = { uid: string; restBase: string };
let TYPES: Type[] = [];
const gov = () => governance();
const isWorkspaceType = (uid: string) => gov().isWorkspaceContentType(uid);

/** The names with no line (in neither list), and the names in the global list that are not types of the adapter or are workspace types. */
const unaccounted = (uids: string[], isScoped: (uid: string) => boolean, global: string[]) => uids.filter((u) => !isScoped(u) && !global.includes(u));
const staleGlobal = (uids: string[], isScoped: (uid: string) => boolean, global: string[]) => global.filter((u) => !uids.includes(u) || isScoped(u));

/** The types the WordPress side governs by workspace (webx_crp_post_type_uid_map in the backstop plugin: REST base to uid), or null where
 * this checkout has no such file (an export that carries Studio alone). */
const BACKSTOP = path.join(PRODUCT, "wordpress", "mu-plugins", "custom-role-enforcement.php");
function governedByWordpress(): string[] | null {
  if (!fs.existsSync(BACKSTOP)) return null;
  const body = /function webx_crp_post_type_uid_map\(\)[^{]*\{([\s\S]*?)\r?\n\}/.exec(fs.readFileSync(BACKSTOP, "utf8"))?.[1] ?? "";
  return [...body.matchAll(/'[a-z_-]+'\s*=>\s*'(wp:[a-z-]+)'/g)].map((m) => m[1]);
}

// ---- a WordPress faked as core answers an Editor: posts by REST base, with the `wtenant` terms they carry ---------------------------------
type Post = { id: number; status: string; title: { raw: string; rendered: string }; excerpt: { raw: string; rendered: string }; content: { raw: string; rendered: string }; wtenant: number[]; date: string; modified: string; slug: string; acf: Record<string, unknown> };
type Call = { method: string; path: string; params: URLSearchParams; body: any };
const ACME = 6, GLOBEX = 7;
const TERMS = [{ id: ACME, slug: "acme", name: "acme" }, { id: GLOBEX, slug: "globex", name: "globex" }];
const PEOPLE: Record<string, { id: number; email: string; roles: string[] }> = {
  ann: { id: 11, email: "ann@acme.test", roles: ["editor"] }, // on acme's roster in the fake engine's world
  nan: { id: 12, email: "nan@globex.test", roles: ["editor"] }, // on globex's
};
const post = (id: number, status: string, title: string, wtenant: number[]): Post => ({
  id, status, title: { raw: title, rendered: title }, excerpt: { raw: "", rendered: "" }, content: { raw: "", rendered: "" },
  wtenant, date: "2026-12-01T09:00:00", modified: "2026-12-01T09:00:00", slug: "p" + id, acf: {},
});
let tables: Record<string, Post[]> = {};
let calls: Call[] = [];
let nextPostId = 5000;

function wp(url: string, init?: RequestInit): Response {
  const u = new URL(url);
  const method = (init?.method ?? "GET").toUpperCase();
  const who = Buffer.from((new Headers(init?.headers as any).get("authorization") ?? "").replace(/^Basic /, ""), "base64").toString().split(":")[0];
  const reply = (b: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...h } });
  if (!PEOPLE[who]) return reply({ code: "rest_not_logged_in" }, 401);
  const route = u.pathname.replace(/^\/wp-json/, "");
  const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: route, params: u.searchParams, body });
  if (route === "/wp/v2/users/me") return reply(PEOPLE[who]);
  if (route === "/wp/v2/wtenant") return reply(TERMS);
  const m = /^\/wp\/v2\/([a-z-]+)(?:\/(\d+))?$/.exec(route);
  const table = m ? tables[m[1]] : undefined;
  if (!m || !table) return reply({ code: "rest_no_route" }, 404);
  if (!m[2]) {
    if (method === "POST") { // a create: whatever terms the body names, and none when it names none
      const row = post(nextPostId++, body?.status ?? "draft", String(body?.title ?? ""), Array.isArray(body?.wtenant) ? body.wtenant : []);
      table.push(row);
      return reply(row, 201);
    }
    const statuses = (u.searchParams.get("status") ?? "publish").split(",");
    const term = u.searchParams.get("wtenant");
    const rows = table.filter((r) => statuses.includes(r.status) && (term === null || r.wtenant.includes(Number(term))));
    return reply(rows, 200, { "X-WP-Total": String(rows.length), "X-WP-TotalPages": "1" });
  }
  const row = table.find((r) => r.id === Number(m[2]));
  if (!row) return reply({ code: "rest_post_invalid_id" }, 404);
  if (method === "DELETE") { tables[m[1]] = table.filter((r) => r !== row); return reply({ deleted: true, previous: row }); }
  if (method === "POST" || method === "PUT") { // a partial update, as WordPress takes it
    if (typeof body?.status === "string") row.status = body.status;
    if (typeof body?.title === "string") row.title = { raw: body.title, rendered: body.title };
    if (Array.isArray(body?.wtenant)) row.wtenant = body.wtenant;
  }
  return reply(row);
}

/** One row of acme's and two of globex's (published, and a draft) for each type, with ids that no two types share, as WordPress's are not. */
const idsFor = (i: number) => ({ acme: 1001 + i * 10, globex: 1002 + i * 10, draft: 1003 + i * 10 });
function seed(): void {
  tables = {};
  TYPES.forEach((t, i) => {
    const id = idsFor(i);
    tables[t.restBase] = [
      post(id.acme, "publish", `acme row of ${t.uid}`, [ACME]),
      post(id.globex, "publish", `globex row of ${t.uid}`, [GLOBEX]),
      post(id.draft, "draft", `globex draft of ${t.uid}`, [GLOBEX]),
    ];
  });
}

before(async () => {
  await installFakeEngine();
  const types = await (await import("../lib/cms/wordpress")).wordpressAdapter.schema.listContentTypes();
  TYPES = types.map((t) => ({ uid: t.uid, restBase: t.api as string }));
});
after(removeFakeEngine);
beforeEach(() => {
  resetWorld();
  for (const t of world.tenants) t.engine = "wordpress";
  onFetch(WP, wp);
  wordpressMember("wp-ann", "ann");
  wordpressMember("wp-nan", "nan");
  calls = [];
  nextPostId = 5000;
  seed();
});

/** What a test finds wrong across every type, said all at once: a line for each type and thing, not the first only. */
class Found {
  private lines: string[] = [];
  note(uid: string, ok: boolean, what: string): void { if (!ok) this.lines.push(`${uid}: ${what}`); }
  none(message: string): void { assert.deepEqual(this.lines, [], message); }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a: string[]) => [...a].sort();
/** Every type the adapter serves but those named global on purpose, each with the ids of its three rows. Not "the types in WP_SCOPED": a
 * type that is in no list is the case this exists for, and it is held to the same behaviour here until someone names it global. */
const cases = () => TYPES.map((t, i) => ({ ...t, ids: idsFor(i) })).filter((t) => !GLOBAL_ON_PURPOSE.includes(t.uid));
/** The first call to WordPress after `mark` that `pick` takes. */
const callAfter = (mark: number, pick: (c: Call) => boolean) => calls.slice(mark).find(pick);
const FOREIGN_SAYS = /globex/i;

describe("every type the WordPress adapter serves is accounted for", () => {
  it("is a workspace type (WP_SCOPED, lib/cms/governance.ts) or is named in GLOBAL_ON_PURPOSE", () => {
    assert.ok(TYPES.length >= 18, "only " + TYPES.length + " types read from the adapter");
    assert.deepEqual(unaccounted(TYPES.map((t) => t.uid), isWorkspaceType, GLOBAL_ON_PURPOSE), [],
      "a WordPress content type is in neither WP_SCOPED (lib/cms/governance.ts) nor GLOBAL_ON_PURPOSE: any member of any workspace on the install would list, read, change and delete every workspace's rows of it through the generic routes. Add it to WP_SCOPED when its rows carry the wtenant term (they do where wordpress/mu-plugins attaches the taxonomy to it), or name it here with the reason");
  });

  it("names, as global on purpose, only types of the adapter that are not workspace types", () => {
    assert.deepEqual(staleGlobal(TYPES.map((t) => t.uid), isWorkspaceType, GLOBAL_ON_PURPOSE), [],
      "GLOBAL_ON_PURPOSE names a type the adapter no longer serves, or one that WP_SCOPED already scopes");
  });

  it("the table can tell: a type with no line, and a line with no type, are found", () => {
    const scoped = (u: string) => u === "wp:page";
    assert.deepEqual(unaccounted(["wp:page", "wp:invoice"], scoped, []), ["wp:invoice"]);
    assert.deepEqual(unaccounted(["wp:page", "wp:invoice"], scoped, ["wp:invoice"]), []);
    assert.deepEqual(staleGlobal(["wp:page", "wp:invoice"], scoped, ["wp:gone", "wp:invoice"]), ["wp:gone"]);
    assert.deepEqual(staleGlobal(["wp:page", "wp:invoice"], scoped, ["wp:page"]), ["wp:page"]);
  });

  it("events and members, which the WordPress side keeps by workspace, are workspace types", () => {
    for (const uid of ["wp:event", "wp:member"]) {
      assert.ok(TYPES.some((t) => t.uid === uid), uid + " is not a type of the adapter");
      assert.ok(isWorkspaceType(uid), `${uid} is in no workspace list of Studio's, though the WordPress side attaches the wtenant taxonomy to it`);
    }
  });

  it("the types Studio scopes are the ones the WordPress side keeps by workspace, when this checkout has it", () => {
    const governed = governedByWordpress();
    if (!governed) return; // an export that carries Studio alone
    assert.ok(governed.length >= 18, "only " + governed.length + " types read from the WordPress side");
    assert.deepEqual(sorted(TYPES.map((t) => t.uid).filter(isWorkspaceType)), sorted(governed),
      "Studio's WP_SCOPED and webx_crp_post_type_uid_map() (wordpress/mu-plugins/custom-role-enforcement.php) name different types");
  });
});

describe("through the generic routes, a member of one WordPress workspace is kept from another's rows", () => {
  it("a list asks WordPress for the caller's workspace and holds none of the other's rows, drafts included", async () => {
    const found = new Found();
    for (const t of cases()) {
      const mark = calls.length;
      const mine = await api.list("wp-ann", t.uid);
      found.note(t.uid, mine.status === 200, `ann's list answered ${mine.status}: ${show(mine.json).slice(0, 160)}`);
      found.note(t.uid, same(sorted(idsOf(mine)), [String(t.ids.acme)]), `ann's list holds ${show(idsOf(mine))}, not her workspace's row alone`);
      const asked = callAfter(mark, (c) => c.method === "GET" && c.path === "/wp/v2/" + t.restBase);
      found.note(t.uid, asked?.params.get("wtenant") === String(ACME), `the request to WordPress named no workspace for ann: ${asked?.params.toString()}`);
      // and the other workspace's own Editor gets both of its rows, the draft too: the lists are scoped, not empty
      const back = await api.list("wp-nan", t.uid);
      found.note(t.uid, same(sorted(idsOf(back)), sorted([String(t.ids.globex), String(t.ids.draft)])), `nan's list holds ${show(idsOf(back))}, not her workspace's two rows`);
    }
    found.none("a list through the generic route is not kept to the caller's workspace");
  });

  it("a row of another workspace is not read by id, its draft included, and the refusal does not say what it holds", async () => {
    const found = new Found();
    for (const t of cases()) {
      const own = await api.get("wp-ann", t.uid, String(t.ids.acme));
      found.note(t.uid, own.status === 200, `her own workspace's row was refused: ${show(own.json).slice(0, 160)}`);
      for (const [what, id] of [["published", t.ids.globex], ["draft", t.ids.draft]] as const) {
        const r = await api.get("wp-ann", t.uid, String(id));
        found.note(t.uid, r.status === 403, `the other workspace's ${what} row was read by id (${r.status}): ${show(r.json).slice(0, 160)}`);
        found.note(t.uid, !FOREIGN_SAYS.test(JSON.stringify(r.json)), `a refusal of the ${what} row says what it holds`);
      }
      const back = await api.get("wp-nan", t.uid, String(t.ids.acme));
      found.note(t.uid, back.status === 403, `the first workspace's row was read by id by the second's Editor (${back.status})`);
    }
    found.none("a read by id through the generic route is not kept to the caller's workspace");
  });

  it("another workspace's row is not changed, published, unpublished or deleted, and WordPress is not asked to", async () => {
    const found = new Found();
    for (const t of cases()) {
      const before = structuredClone(tables[t.restBase]);
      const mark = calls.length;
      for (const [what, id] of [["published", t.ids.globex], ["draft", t.ids.draft]] as const) {
        const attempts: [string, () => Promise<{ status: number }>][] = [
          ["update", () => api.put("wp-ann", t.uid, String(id), { title: "changed by acme" })],
          ["publish", () => api.publish("wp-ann", t.uid, String(id))],
          ["unpublish", () => api.unpublish("wp-ann", t.uid, String(id))],
          ["delete", () => api.del("wp-ann", t.uid, String(id))],
        ];
        for (const [verb, attempt] of attempts) {
          const r = await attempt();
          found.note(t.uid, r.status === 403, `${verb} of the other workspace's ${what} row answered ${r.status}`);
        }
      }
      const wrote = calls.slice(mark).filter((c) => c.method !== "GET");
      found.note(t.uid, wrote.length === 0, `WordPress was asked to change something: ${show(wrote.map((c) => c.method + " " + c.path))}`);
      found.note(t.uid, same(tables[t.restBase], before), "the other workspace's rows were changed");
    }
    found.none("a write through the generic route reached another workspace's row");
  });

  it("her own workspace's row is changed, unpublished, published and deleted, as before, and stays hers", async () => {
    const found = new Found();
    for (const t of cases()) {
      const own = String(t.ids.acme), address = `/wp/v2/${t.restBase}/${own}`;
      const mark = calls.length;
      const changed = await api.put("wp-ann", t.uid, own, { title: "renamed by ann" });
      found.note(t.uid, changed.status === 200, `an update of her own row answered ${changed.status}: ${show(changed.json).slice(0, 160)}`);
      found.note(t.uid, tables[t.restBase].find((r) => r.id === t.ids.acme)?.title.raw === "renamed by ann", "the update did not reach her row");
      found.note(t.uid, same(callAfter(mark, (c) => c.method === "POST" && c.path === address)?.body?.wtenant, [ACME]), "the update did not carry her workspace's term");
      found.note(t.uid, (await api.unpublish("wp-ann", t.uid, own)).status === 200 && tables[t.restBase].find((r) => r.id === t.ids.acme)?.status === "draft", "her own row was not unpublished");
      found.note(t.uid, (await api.publish("wp-ann", t.uid, own)).status === 200 && tables[t.restBase].find((r) => r.id === t.ids.acme)?.status === "publish", "her own row was not published");
      found.note(t.uid, (await api.del("wp-ann", t.uid, own)).status === 200 && !tables[t.restBase].some((r) => r.id === t.ids.acme), "her own row was not deleted");
    }
    found.none("a member's own workspace's rows are no longer reachable through the generic routes");
  });

  it("a create and an update are stamped with the caller's workspace, whatever the body says of one", async () => {
    const found = new Found();
    for (const t of cases()) {
      for (const sent of [{ title: "made by ann" }, { title: "planted by ann", wtenant: [GLOBEX], tenant: "globex" }]) {
        const mark = calls.length;
        const made = await api.post("wp-ann", t.uid, sent);
        found.note(t.uid, made.status === 200 || made.status === 201, `a create answered ${made.status}: ${show(made.json).slice(0, 160)}`);
        const sentToWp = callAfter(mark, (c) => c.method === "POST" && c.path === "/wp/v2/" + t.restBase);
        found.note(t.uid, same(sentToWp?.body?.wtenant, [ACME]), `a create was sent to WordPress with the workspace ${show(sentToWp?.body?.wtenant)} (body ${show(sent)}), not hers`);
        found.note(t.uid, same(tables[t.restBase].find((r) => r.title.raw === sent.title)?.wtenant, [ACME]), "the new row is not in her workspace");
      }
      // an update of her own row cannot move it to the other workspace either
      const mark = calls.length;
      const moved = await api.put("wp-ann", t.uid, String(t.ids.acme), { title: "moved by ann", wtenant: [GLOBEX], tenant: "globex" });
      found.note(t.uid, moved.status === 200, `an update answered ${moved.status}: ${show(moved.json).slice(0, 160)}`);
      found.note(t.uid, same(callAfter(mark, (c) => c.method === "POST" && c.path === `/wp/v2/${t.restBase}/${t.ids.acme}`)?.body?.wtenant, [ACME]), "an update was sent to WordPress with another workspace's term");
      found.note(t.uid, same(tables[t.restBase].find((r) => r.id === t.ids.acme)?.wtenant, [ACME]), "her row was moved out of her workspace");
    }
    found.none("a write through the generic route is not stamped with the caller's workspace");
  });
});
