// Handing the platform's field policies to the workspaces: what is decided (field-policy-assign.mjs), and the tool that does it
// (assign-field-policies.mjs) against a stand-in Strapi and a stand-in webx-control.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { plan, isPlatform } from "./field-policy-assign.mjs";
import { parseArgs, run } from "./assign-field-policies.mjs";

const ART = "api::article.article";
const KEYS = ["acme", "globex", "hooli"];
/** The tenants table's rows for these keys (the ones named are not active) */
const tenantsOf = (keys, inactive = []) => keys.map((key, i) => ({ id: i + 1, documentId: `t${i + 1}`, key, name: key, active: !inactive.includes(key) }));
let n = 0;
const row = (tenantKey, role, contentType, hidden, readonly) => ({ id: ++n, documentId: `d${n}`, role, contentType, hidden, readonly, ...(tenantKey === undefined ? {} : { tenantKey }) });
const sorted = (a) => [...a].sort();

test("a row that names no workspace, or an empty one, is the platform's", () => {
  assert.equal(isPlatform({}), true);
  assert.equal(isPlatform({ tenantKey: null }), true);
  assert.equal(isPlatform({ tenantKey: "" }), true);
  assert.equal(isPlatform({ tenantKey: "acme" }), false);
});

test("each workspace gets a copy of what held it, and the platform's rows go once every workspace holds them", () => {
  const rows = [row(undefined, "Editor", ART, ["seo"], ["title"]), row(null, "Author", ART, [], ["slug"])];
  const p = plan(rows, KEYS);
  assert.equal(p.create.length, 6);
  assert.deepEqual(p.create.filter((c) => c.tenantKey === "globex").map((c) => [c.role, c.hidden, c.readonly]), [["Editor", ["seo"], ["title"]], ["Author", [], ["slug"]]]);
  assert.deepEqual(sorted([...new Set(p.create.map((c) => c.tenantKey))]), KEYS);
  assert.deepEqual(p.update, []);
  assert.deepEqual(p.remove.map((r) => r.documentId), rows.map((r) => r.documentId));
  assert.deepEqual(p.notes, []);
});

test("a workspace's own row for the same role and content type keeps its fields and gets the platform's added, never less", () => {
  const rows = [
    row(undefined, "Editor", ART, ["seo", "note"], ["title"]),
    row("acme", "Editor", ART, ["other"], []),
    row("globex", "Editor", ART, ["seo", "note"], ["title", "extra"]), // holds everything the platform's does
    row("hooli", "Editor", ART, [], ["seo"]), // locks what the platform hides: not the same, so hidden is added
  ];
  const p = plan(rows, KEYS);
  assert.deepEqual(p.create, []);
  assert.equal(p.held, 1, "globex's holds it already");
  const by = Object.fromEntries(p.update.map((u) => [u.tenantKey, u]));
  assert.deepEqual(sorted(Object.keys(by)), ["acme", "hooli"]);
  assert.deepEqual([sorted(by.acme.hidden), sorted(by.acme.readonly)], [["note", "other", "seo"], ["title"]], "its own `other` stays");
  assert.deepEqual([sorted(by.hooli.hidden), sorted(by.hooli.readonly)], [["note", "seo"], ["seo", "title"]], "its own lock stays, the hiding is added");
  assert.equal(by.acme.documentId, rows[1].documentId);
  assert.equal(p.remove.length, 1);
});

test("two platform rows for one role and content type hold together; one that holds nothing is not copied, and goes", () => {
  const rows = [row("", "Editor", ART, ["seo"], []), row(undefined, "Editor", ART, ["note"], ["title"]), row(undefined, "Viewer", ART, [], [])];
  const p = plan(rows, ["acme"]);
  assert.deepEqual(p.create.map((c) => [c.role, sorted(c.hidden), c.readonly]), [["Editor", ["note", "seo"], ["title"]]]);
  assert.equal(p.empty, 1);
  assert.equal(p.remove.length, 3);
});

test("handing over to some workspaces keeps the platform's rows, which still hold the rest", () => {
  const rows = [row(undefined, "Editor", ART, ["seo"], [])];
  const some = plan(rows, KEYS, { to: ["acme"] });
  assert.deepEqual(some.create.map((c) => c.tenantKey), ["acme"]);
  assert.deepEqual(some.remove, []);
  assert.ok(some.notes.some((m) => m.includes("globex") && m.includes("hooli")));
  assert.deepEqual(plan(rows, KEYS, { to: KEYS }).remove.length, 1);
  // kept on purpose
  const kept = plan(rows, KEYS, { keepPlatform: true });
  assert.equal(kept.create.length, 3);
  assert.deepEqual(kept.remove, []);
});

test("a workspace that is not there is refused, and so is a table with no workspaces to give to", () => {
  assert.throws(() => plan([], KEYS, { to: ["umbrella"] }), /not a workspace: umbrella/);
  assert.throws(() => plan([], []), /no workspaces/);
});

test("rows that name a workspace that is not registered are left and said so", () => {
  const rows = [row("umbrella", "Editor", ART, ["seo"], []), row(undefined, "Editor", ART, ["note"], [])];
  const p = plan(rows, ["acme"]);
  assert.equal(p.orphans, 1);
  assert.equal(p.remove.length, 1);
  assert.ok(p.notes.some((m) => m.includes("umbrella")));
});

test("what is made is not made again: once the plan is carried out, planning finds nothing to do", () => {
  let rows = [row(undefined, "Editor", ART, ["seo"], ["title"]), row("acme", "Editor", ART, [], ["x"]), row(undefined, "Author", "api::page.page", ["a"], [])];
  const first = plan(rows, KEYS);
  assert.ok(first.create.length + first.update.length > 0);
  const kept = new Set(first.remove.map((r) => r.documentId));
  rows = rows.filter((r) => !kept.has(r.documentId));
  for (const u of first.update) Object.assign(rows.find((r) => r.documentId === u.documentId), { hidden: u.hidden, readonly: u.readonly });
  for (const c of first.create) rows.push(row(c.tenantKey, c.role, c.contentType, c.hidden, c.readonly));
  const again = plan(rows, KEYS);
  assert.deepEqual([again.create.length, again.update.length, again.remove.length, again.platform], [0, 0, 0, 0]);
  // and what held every workspace still holds each: its own rows carry the fields
  for (const k of KEYS) {
    const mine = rows.filter((r) => r.tenantKey === k && r.role === "Editor" && r.contentType === ART);
    assert.ok(mine.some((r) => r.hidden.includes("seo")), `${k} hides seo`);
    assert.ok(mine.some((r) => r.readonly.includes("title")), `${k} locks title`);
  }
});

// ---- the tool, against stand-ins

/** A stand-in for the engine that keeps the rows: Strapi's content-manager, or webx-control's records. It holds a tenants table too
 * (opts.tenants, by default the three of KEYS), which says how many it holds as opts.total unless that is given to differ. */
async function stand(kind, rows, opts = {}) {
  const calls = [];
  let next = 1000;
  const tenants = opts.tenants ?? tenantsOf(KEYS);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const reply = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      const json = body ? JSON.parse(body) : null;
      calls.push([req.method, url.pathname, json]);
      const strapi = kind === "strapi";
      // the public list: the active workspaces and no more than 200 of them, as Strapi's answers it (webx-control's registry is the same list)
      if (url.pathname === "/api/tenants/keys") return reply(200, { data: tenants.filter((t) => t.active !== false).slice(0, 200).map(({ key }) => ({ key })) });
      if (strapi && url.pathname === "/admin/login") return reply(json.password === "right" ? 200 : 400, { data: { token: "jwt" } });
      if (req.headers.authorization !== (strapi ? "Bearer jwt" : "Bearer service")) return reply(401, {});
      const base = strapi ? `/content-manager/collection-types/${"api::field-policy.field-policy"}` : "/internal/records/field-policy";
      const tenantBase = strapi ? "/content-manager/collection-types/api::tenant.tenant" : "/internal/records/tenant";
      const paged = (list, total) => {
        const size = Number(url.searchParams.get("pageSize")), page = Number(url.searchParams.get("page"));
        const cap = strapi ? Math.min(size, 100) : Math.min(size, 500); // the engine's page is no longer than this
        const part = list.slice((page - 1) * cap, page * cap);
        const count = Math.ceil(list.length / cap);
        return reply(200, strapi ? { results: part, pagination: { page, pageSize: cap, pageCount: count, total } } : { data: part, meta: { pagination: { page, pageSize: cap, pageCount: count, total } } });
      };
      if (req.method === "GET" && url.pathname === tenantBase) return paged(tenants, opts.total ?? tenants.length);
      if (!url.pathname.startsWith(base)) return reply(404, {});
      const id = decodeURIComponent(url.pathname.slice(base.length + 1));
      if (req.method === "GET") return paged(rows, rows.length);
      if (req.method === "POST") {
        if (opts.refuse?.(json)) return reply(500, { error: "no" });
        // opts.dropKey: an engine that keeps the row without the workspace it names (one that does not store a policy's workspace)
        const { tenantKey, ...kept } = json;
        rows.push({ id: ++next, documentId: `n${next}`, ...(opts.dropKey ? kept : json) });
        return reply(200, { data: rows.at(-1) });
      }
      const at = rows.findIndex((r) => r.documentId === id);
      if (at < 0) return reply(404, {});
      if (req.method === "PUT") { Object.assign(rows[at], json); return reply(200, { data: rows[at] }); }
      if (req.method === "DELETE") { if (opts.noDelete) return reply(500, {}); rows.splice(at, 1); return reply(200, { data: null }); }
      return reply(405, {});
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, rows, close: () => new Promise((ok) => server.close(ok)) };
}

/** Run the tool with what it says captured. */
async function tool(argv, env) {
  const said = [], was = [console.log, console.error];
  console.log = (...a) => said.push(a.join(" "));
  console.error = (...a) => said.push("ERR " + a.join(" "));
  try { return { code: await run(argv, env), said }; } catch (e) { said.push("ERR " + (e?.message ?? "")); return { code: e?.exit ?? 1, said }; } finally { [console.log, console.error] = was; }
}
const strapiEnv = (s, over = {}) => ({ STRAPI_URL: s.url, STRAPI_ADMIN_EMAIL: "root@example.org", STRAPI_ADMIN_PASSWORD: "right", ...over });
const controlEnv = (s, over = {}) => ({ WEBX_CONTROL_URL: s.url, WEBX_CONTROL_SERVICE_TOKEN: "service", WEBX_CONTROL_HOLDS: "field-policy,tenant", ...over });
const table = (rows) => rows.map((r) => `${r.tenantKey || "-"}|${r.role}|${r.contentType}|${[...(r.hidden || [])].sort()}|${[...(r.readonly || [])].sort()}`).sort();

function old() {
  return [row(undefined, "Editor", ART, ["seo"], ["title"]), row("", "Author", ART, [], ["slug"]), row("acme", "Editor", ART, ["note"], [])];
}

for (const kind of ["strapi", "control"]) {
  const env = kind === "strapi" ? strapiEnv : controlEnv;
  test(`${kind}: without --apply it shows what it would do and writes nothing`, async () => {
    const s = await stand(kind, old());
    try {
      const before = table(s.rows);
      const r = await tool([], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.deepEqual(table(s.rows), before);
      assert.deepEqual(s.calls.filter(([m, p]) => m !== "GET" && !p.endsWith("/admin/login")), [], "no write was made");
      assert.ok(r.said.some((l) => l.includes("nothing written")), r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("acme: 1 to make, 1 to add fields to")), r.said.join("\n"));
    } finally { await s.close(); }
  });

  test(`${kind}: with --apply each workspace holds what held it, and the platform's rows are gone`, async () => {
    const s = await stand(kind, old());
    try {
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.deepEqual(table(s.rows), [
        "acme|Author|api::article.article||slug",
        "acme|Editor|api::article.article|note,seo|title",
        "globex|Author|api::article.article||slug",
        "globex|Editor|api::article.article|seo|title",
        "hooli|Author|api::article.article||slug",
        "hooli|Editor|api::article.article|seo|title",
      ]);
      // a second run has nothing to do
      const again = await tool(["--apply"], env(s));
      assert.equal(again.code, 0);
      assert.equal(table(s.rows).length, 6);
      assert.ok(again.said.some((l) => l.includes("0 made, 0 changed, 0 taken away")), again.said.join("\n"));
    } finally { await s.close(); }
  });

  test(`${kind}: a copy that could not be made leaves the platform's rows where they are, and says so`, async () => {
    const s = await stand(kind, old(), { refuse: (j) => j.tenantKey === "hooli" });
    try {
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 1);
      assert.ok(r.said.some((l) => l.startsWith("ERR") && l.includes("hooli")), r.said.join("\n"));
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 2, "both platform rows are still there");
      assert.equal(s.rows.filter((x) => x.tenantKey === "globex").length, 2, "what could be made was");
    } finally { await s.close(); }
  });

  test(`${kind}: --to hands over to some workspaces and keeps the platform's rows`, async () => {
    const s = await stand(kind, old());
    try {
      const r = await tool(["--apply", "--to", "globex"], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 2);
      assert.equal(s.rows.filter((x) => x.tenantKey === "globex").length, 2);
      assert.equal(s.rows.filter((x) => x.tenantKey === "hooli").length, 0);
    } finally { await s.close(); }
  });

  test(`${kind}: more rows than a page are all read`, async () => {
    const many = Array.from({ length: 650 }, (_, i) => row(undefined, "Editor", `api::t${i}.t${i}`, ["a"], []));
    const s = await stand(kind, many);
    try {
      const r = await tool(["--apply", "--to", "acme"], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.equal(s.rows.filter((x) => x.tenantKey === "acme").length, 650);
    } finally { await s.close(); }
  });

  test(`${kind}: a workspace that is not active is handed its copy too, and the tool names it`, async () => {
    // the public list leaves it out, but its people are held by its policies all the same
    const s = await stand(kind, old(), { tenants: tenantsOf([...KEYS, "umbrella"], ["umbrella"]) });
    try {
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.equal(s.rows.filter((x) => x.tenantKey === "umbrella").length, 2, "umbrella holds its own copies");
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 0, "and only then are the platform's rows gone");
      assert.ok(r.said.some((l) => l.includes("umbrella (inactive)")), r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("workspaces, from") && l.includes("acme, globex, hooli, umbrella (inactive)")), r.said.join("\n"));
    } finally { await s.close(); }
  });

  test(`${kind}: more workspaces than the 200 of the public list are all read, and each is handed its copy`, async () => {
    const keys = Array.from({ length: 250 }, (_, i) => `w${String(i).padStart(3, "0")}`);
    const s = await stand(kind, [row(undefined, "Editor", ART, ["seo"], [])], { tenants: tenantsOf(keys) });
    try {
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 0, r.said.join("\n"));
      assert.equal(s.rows.filter((x) => x.tenantKey).length, 250);
      assert.ok(s.rows.some((x) => x.tenantKey === "w249"), "the last, past the 200th");
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 0);
    } finally { await s.close(); }
  });

  test(`${kind}: an engine that keeps a new row without its workspace stops the run, takes that row away again, and no platform row goes`, async () => {
    const s = await stand(kind, old(), { dropKey: true });
    try {
      const before = table(s.rows);
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 1, r.said.join("\n"));
      assert.ok(r.said.some((l) => l.startsWith("ERR") && l.includes("making Editor on api::article.article for globex") && l.includes("kept the row without its workspace") && l.includes("it was taken away again")), r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("no platform row was taken away")), r.said.join("\n"));
      assert.deepEqual(table(s.rows), before, "the table is as it was: the platform's rows, and the one row made is gone");
      assert.equal(s.calls.filter(([m, p]) => m === "POST" && !p.endsWith("/admin/login")).length, 1, "nothing more was made once the first was kept without its key");
      assert.equal(s.calls.filter(([m]) => m === "PUT").length, 0, "and nothing was changed");
    } finally { await s.close(); }
  });

  test(`${kind}: when that row cannot be taken away again, the run says which it is`, async () => {
    const s = await stand(kind, old(), { dropKey: true, noDelete: true });
    try {
      const r = await tool(["--apply"], env(s));
      assert.equal(r.code, 1, r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("taking it away failed") && /documentId n\d+/.test(l)), r.said.join("\n"));
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 3, "the two platform rows and the one made without its key");
    } finally { await s.close(); }
  });

  test(`${kind}: a count that differs from the table's leaves the platform's rows, and nothing is written`, async () => {
    const s = await stand(kind, old(), { total: 4 }); // the table says it holds four, and three were read
    try {
      for (const argv of [[], ["--apply"]]) {
        const r = await tool(argv, env(s));
        assert.equal(r.code, 1, r.said.join("\n"));
        assert.ok(r.said.some((l) => l.startsWith("ERR") && l.includes("holds 4 workspace(s) and 3 key(s)")), r.said.join("\n"));
        assert.ok(r.said.some((l) => l.includes("--keep-platform")), "it says what to do");
      }
      assert.deepEqual(s.calls.filter(([m, p]) => m !== "GET" && !p.endsWith("/admin/login")), [], "nothing was written");
      // the copies can be made all the same, with the platform's rows left; so can some workspaces' alone
      const kept = await tool(["--apply", "--keep-platform"], env(s));
      assert.equal(kept.code, 0, kept.said.join("\n"));
      assert.equal(s.rows.filter((x) => !x.tenantKey).length, 2, "the platform's rows are where they were");
      assert.equal(s.rows.filter((x) => x.tenantKey === "hooli").length, 2);
      const some = await tool(["--apply", "--to", "globex"], env(s));
      assert.equal(some.code, 0, some.said.join("\n"));
    } finally { await s.close(); }
  });
}

test("control: the tenants table is Strapi's while webx-control does not hold it, and it is read from there when Strapi can be signed in to", async () => {
  const c = await stand("control", old());
  const s = await stand("strapi", [], { tenants: tenantsOf([...KEYS, "umbrella"], ["umbrella"]) });
  try {
    const env = controlEnv(c, { WEBX_CONTROL_HOLDS: "field-policy", STRAPI_URL: s.url, STRAPI_ADMIN_EMAIL: "root@example.org", STRAPI_ADMIN_PASSWORD: "right" });
    const r = await tool(["--apply"], env);
    assert.equal(r.code, 0, r.said.join("\n"));
    assert.ok(r.said.some((l) => l.includes("from Strapi's tenants table (4 of 4)")), r.said.join("\n"));
    assert.equal(c.rows.filter((x) => x.tenantKey === "umbrella").length, 2, "the inactive workspace is handed its copy in webx-control's rows");
    assert.equal(c.rows.filter((x) => !x.tenantKey).length, 0);
    assert.deepEqual(s.calls.filter(([m, p]) => m !== "GET" && !p.endsWith("/admin/login")), [], "Strapi was only read");
  } finally { await c.close(); await s.close(); }
});

test("control: with no way to read the tenants table, only its registry's list is known, and the platform's rows stay unless --keep-platform says so", async () => {
  // the registry is the public list: the active workspaces
  const c = await stand("control", old(), { tenants: tenantsOf([...KEYS, "umbrella"], ["umbrella"]) });
  try {
    const env = controlEnv(c, { WEBX_CONTROL_HOLDS: "field-policy" });
    for (const argv of [[], ["--apply"]]) {
      const r = await tool(argv, env);
      assert.equal(r.code, 1, r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("webx-control's registry gives no count")), r.said.join("\n"));
      assert.ok(r.said.some((l) => l.includes("STRAPI_URL") && l.includes("WEBX_CONTROL_HOLDS")), "it says how to read the table");
    }
    assert.deepEqual(c.calls.filter(([m]) => m !== "GET"), [], "nothing was written");
    const kept = await tool(["--apply", "--keep-platform"], env);
    assert.equal(kept.code, 0, kept.said.join("\n"));
    assert.equal(c.rows.filter((x) => !x.tenantKey).length, 2, "the platform's rows still hold every workspace, umbrella's people too");
    assert.equal(c.rows.filter((x) => x.tenantKey === "umbrella").length, 0, "the registry did not list it, so it was not handed a copy");
  } finally { await c.close(); }
});

test("a wrong sign-in or a missing setting stops it before anything is written", async () => {
  const s = await stand("strapi", old());
  try {
    const r = await tool(["--apply"], strapiEnv(s, { STRAPI_ADMIN_PASSWORD: "wrong" }));
    assert.equal(r.code, 1);
    assert.equal(s.rows.length, 3);
    assert.equal((await tool([], { STRAPI_URL: s.url })).code, 2, "no sign-in given");
    assert.equal((await tool(["--apply", "--bogus"], strapiEnv(s))).code, 2, "an argument it does not know");
  } finally { await s.close(); }
});

test("where the policies are kept is what WEBX_CONTROL_HOLDS says, unless --holder says otherwise", () => {
  assert.equal(parseArgs([], {}).holder, "strapi");
  assert.equal(parseArgs([], { WEBX_CONTROL_HOLDS: "menu-item, field-policy" }).holder, "control");
  assert.equal(parseArgs([], { WEBX_CONTROL_HOLDS: "menu-item" }).holder, "strapi");
  assert.equal(parseArgs(["--holder", "strapi"], { WEBX_CONTROL_HOLDS: "field-policy" }).holder, "strapi");
  assert.deepEqual(parseArgs(["--to", "acme, globex", "--keep-platform", "--apply"], {}), { apply: true, to: ["acme", "globex"], keepPlatform: true, holder: "strapi" });
});
