// What a list query to the Rust engine may name (lib/cms/rust.ts). The field, the operator, the sort and the status come from the request
// (lib/cms/route-helpers.ts parseQuery takes ?filter= as JSON) and are put into the query string as they come, so they are checked first,
// as the Strapi adapter's are (buildQuery in strapi.ts): a sort of "title&status=draft" would add a parameter of its own. Nothing of it
// would get anyone past a workspace check, because the engine scopes every call to its token's workspace.
//
// Checked here: what the engine's list route takes (read from its source where this checkout has it), that what Studio can ask and the
// engine answers goes out in the one form written out below (the parameters in a fixed order, the values percent-encoded), and that
// anything else is a 400 before the engine is asked anything, not even for its type list. Every name is made up; odd characters are
// written as escapes.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRustAdapter } from "../lib/cms/rust";
import { CmsError, type EntryQuery } from "../lib/cms/types";

const show = (v: unknown): string => { try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } };

const ENGINE = "http://engine.test";
const UID = "api::faq.faq";

let calls: { method: string; url: string }[] = [];
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ method: String(init?.method ?? "GET"), url });
    const body = url.endsWith("/write/_types")
      ? { data: [{ uid: UID, name: "faq", api: "faq", pluralName: "faqs", attributes: [], localized: true }] }
      : { data: [], meta: { pagination: { total: 0, pageCount: 1 } } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

const list = (query?: EntryQuery) => createRustAdapter({ baseUrl: ENGINE, token: () => "tok" }).entries.list(UID, query);
/** The address a list query went to, after the call for the engine's type list. */
async function addressOf(query?: EntryQuery): Promise<string> {
  calls = [];
  await list(query);
  assert.equal(calls.length, 2, "the type list, then the list");
  assert.equal(calls[0].url, ENGINE + "/write/_types");
  return calls[1].url.slice((ENGINE + "/write/faqs").length);
}
const refused = (e: any) => e instanceof CmsError && e.status === 400;

/** The query string a good query comes to: page, pageSize, sort, status, _q (trimmed), locale, access, then the filters in the order given,
 * with the values percent-encoded (the workspace's own filter is left out). */
function before(q?: EntryQuery): string {
  if (!q) return "";
  const parts: string[] = [];
  if (q.page != null) parts.push("page=" + q.page);
  if (q.pageSize != null) parts.push("pageSize=" + q.pageSize);
  if (q.sort) parts.push("sort=" + q.sort);
  if (q.status) parts.push("status=" + q.status);
  if (q.q && q.q.trim()) parts.push("_q=" + encodeURIComponent(q.q.trim()));
  if (q.locale) parts.push("locale=" + encodeURIComponent(q.locale));
  if (q.access) parts.push("access=1");
  for (const f of (q.filter || []).filter((f) => f.field !== "tenant" && !f.field.startsWith("tenant."))) {
    const p = f.field.split(".").map((seg) => "[" + seg + "]").join("");
    parts.push("filters" + p + "[$" + f.op + "]=" + encodeURIComponent(String(f.value)));
  }
  return parts.length ? "?" + parts.join("&") : "";
}

/** Queries Studio really makes, and the ones the content screens could: each must come to the query string `before` writes out. */
const GOOD: [string, EntryQuery | undefined][] = [
  ["no query", undefined],
  ["an empty one", {}],
  ["the list screen's", { page: 2, pageSize: 50, sort: "updatedAt:DESC", status: "published", q: " hello world ", locale: "en", filter: [{ field: "title", op: "contains", value: "a b&c" }] }],
  ["a relation's field", { filter: [{ field: "author.name", op: "eq", value: "Ann" }, { field: "a.b.c.d", op: "ne", value: 1 }] }],
  ["the workspace's own filter, which the engine's token makes unnecessary", { filter: [{ field: "tenant.key", op: "eq", value: "acme" }, { field: "tenant", op: "eq", value: "acme" }, { field: "state", op: "ne", value: "done" }] }],
  ["a sort in each form Studio uses", { sort: "order:asc" }],
  ["more than one sort", { sort: "order:asc,createdAt:DESC,title" }],
  ["a sort with no direction", { sort: "title" }],
  ["a sort in lower case", { sort: "updatedAt:desc" }],
  ["a field with a digit and an underscore", { filter: [{ field: "line_2", op: "eq", value: "x" }, { field: "documentId", op: "eq", value: "k3s9a8b7c6d5e4f3g2h1i0j9" }] }],
  ["each status the engine knows", { status: "draft" }],
  ["a status the engine makes of an edited page", { status: "modified" as any }],
  ["the empty status and the empty sort", { status: "", sort: "" }],
  ["a page and a page size of nothing and of the most", { page: 0, pageSize: 100_000 }],
  ["a value with every awkward character", { filter: [{ field: "title", op: "eq", value: "x]&filters[tenant][key][$eq]=other" }], q: "a&b=c#d" }],
  ["a locale is escaped", { locale: "th&status=draft" }],
  ["a screen that asks which of the entries the person may change", { access: true, sort: "updatedAt:DESC", filter: [{ field: "key", op: "eq", value: "x" }] }],
  ["and one that does not", { access: false }],
  ["a value that is not text", { filter: [{ field: "n", op: "eq", value: 3 }, { field: "flag", op: "eq", value: true }, { field: "gone", op: "eq", value: null }] }],
];

describe("a good list query goes out in the one form written out above", () => {
  for (const [label, query] of GOOD) {
    it(label, async () => {
      assert.equal(await addressOf(query), before(query));
    });
  }
  it("and the list screen's own comes to the address written out in full", async () => {
    assert.equal(await addressOf(GOOD[2][1]),
      "?page=2&pageSize=50&sort=updatedAt:DESC&status=published&_q=hello%20world&locale=en&filters[title][$contains]=a%20b%26c");
  });
  it("each of the three operators the engine answers", async () => {
    for (const op of ["eq", "ne", "contains"] as const) {
      assert.equal(await addressOf({ filter: [{ field: "title", op, value: "x" }] }), `?filters[title][$${op}]=x`);
    }
  });
});

describe("anything else a query names is a 400, and the engine is asked nothing", () => {
  const BAD: [string, unknown][] = [
    // the sort
    ["a sort that adds a parameter", { sort: "title&status=draft" }],
    ["a sort that adds a filter", { sort: "title&filters[tenant][key][$eq]=initech" }],
    ["a sort that adds a page", { sort: "title&pageSize=100000" }],
    ["a sort with a dot (the engine refuses a sort on a relation)", { sort: "author.name:asc" }],
    ["a sort with a direction that is none", { sort: "title:sideways" }],
    ["a sort with a space", { sort: "title :asc" }],
    ["a sort with an escape", { sort: "title%26x" }],
    ["a sort with an empty part", { sort: "title,,order" }],
    ["a sort with a trailing comma", { sort: "title," }],
    ["a sort of six fields", { sort: "a,b,c,d,e,f" }],
    ["a sort field of 65 characters", { sort: "a".repeat(65) }],
    ["a sort that is not text", { sort: 7 }],
    ["a sort that is a list", { sort: ["title"] }],
    ["a sort with a new line", { sort: "title\n&x=y" }],
    // the field of a filter
    ["a field that closes the filter and opens another", { filter: [{ field: "key][$eq]=initech&filters[x", op: "eq", value: "y" }] }],
    ["a field that is an operator group", { filter: [{ field: "$or", op: "eq", value: "y" }] }],
    ["a field with a dollar sign", { filter: [{ field: "a$b", op: "eq", value: "y" }] }],
    ["a field with a space", { filter: [{ field: "a b", op: "eq", value: "y" }] }],
    ["a field with a hyphen", { filter: [{ field: "a-b", op: "eq", value: "y" }] }],
    ["a field with brackets", { filter: [{ field: "a[b]", op: "eq", value: "y" }] }],
    ["a field with an ampersand", { filter: [{ field: "a&b", op: "eq", value: "y" }] }],
    ["a field with an equals sign", { filter: [{ field: "a=b", op: "eq", value: "y" }] }],
    ["a field with an escape", { filter: [{ field: "a%5Bb", op: "eq", value: "y" }] }],
    ["a field with a new line", { filter: [{ field: "a\nb", op: "eq", value: "y" }] }],
    ["a field of nothing", { filter: [{ field: "", op: "eq", value: "y" }] }],
    ["a field that starts with a dot", { filter: [{ field: ".a", op: "eq", value: "y" }] }],
    ["a field that ends with a dot", { filter: [{ field: "a.", op: "eq", value: "y" }] }],
    ["a field with two dots in a row", { filter: [{ field: "a..b", op: "eq", value: "y" }] }],
    ["a field of five parts", { filter: [{ field: "a.b.c.d.e", op: "eq", value: "y" }] }],
    ["a field part of 65 characters", { filter: [{ field: "a".repeat(65), op: "eq", value: "y" }] }],
    ["a field that is a number", { filter: [{ field: 7, op: "eq", value: "y" }] }],
    ["a field that is missing", { filter: [{ op: "eq", value: "y" }] }],
    ["a filter that is nothing", { filter: [null] }],
    ["a filter that is text", { filter: ["title"] }],
    // the field of a filter on the workspace, which is left out of the address once it is good, and refused before that when it is not
    ["a field that starts like the workspace's and adds a filter", { filter: [{ field: "tenant.key][$eq]=x&filters[y", op: "eq", value: "z" }] }],
    ["a field that starts like the workspace's and has an operator group", { filter: [{ field: "tenant.$or", op: "eq", value: "z" }] }],
    // the operator
    ["an operator that adds a filter", { filter: [{ field: "name", op: "eq]=x&filters[key][$eq]=initech&filters[x][$eq", value: "y" }] }],
    ["an operator the engine refuses (gte)", { filter: [{ field: "at", op: "gte", value: "2026-12-01T00:00:00.000Z" }] }],
    ["an operator the engine refuses (lte)", { filter: [{ field: "at", op: "lte", value: "2026-12-01T00:00:00.000Z" }] }],
    ["an operator the engine has but Studio has no word for (startsWith)", { filter: [{ field: "title", op: "startsWith", value: "x" }] }],
    ["an operator the engine has but Studio has no word for (null)", { filter: [{ field: "title", op: "null", value: "true" }] }],
    ["an operator with its dollar sign", { filter: [{ field: "title", op: "$eq", value: "x" }] }],
    ["an operator in capitals", { filter: [{ field: "title", op: "EQ", value: "x" }] }],
    ["an operator that is missing", { filter: [{ field: "title", value: "x" }] }],
    ["an operator that is a list", { filter: [{ field: "title", op: ["eq"], value: "x" }] }],
    // the status, the page and the page size
    ["a status that adds a parameter", { status: "published&filters[tenant][key][$eq]=initech" }],
    ["a status that is none", { status: "all" }],
    ["a status in capitals", { status: "Published" }],
    ["a status no row of the engine has", { status: "archived" }],
    ["a status that is not text", { status: 5 }],
    ["a page that adds a parameter", { page: "1&x=y" }],
    ["a page of NaN, which a request's own text becomes", { page: NaN }],
    ["a page that is less than nothing", { page: -1 }],
    ["a page that is a fraction", { page: 1.5 }],
    ["a page past the limit", { page: 100_001 }],
    ["a page size that adds a parameter", { pageSize: "50&sort=title" }],
    ["a page size of infinity", { pageSize: Infinity }],
    ["a page size that is a list", { pageSize: [5] }],
    // one bad name among good ones
    ["a bad filter after good ones", { sort: "title:asc", filter: [{ field: "title", op: "eq", value: "x" }, { field: "a b", op: "eq", value: "y" }] }],
    ["a bad filter on the workspace's own field, after a good one", { filter: [{ field: "tenant.key", op: "eq", value: "acme" }, { field: "tenant.key]", op: "eq", value: "acme" }] }],
  ];

  for (const [label, query] of BAD) {
    it(label, async () => {
      await assert.rejects(list(query as EntryQuery), refused, show(query));
      assert.deepEqual(calls, [], "the engine was asked something");
    });
  }
});

describe("which of the listed entries the engine says the person may not change or delete", () => {
  /** The engine answers the list with two entries and `meta` besides its pagination. */
  const answering = (meta: Record<string, unknown>) => {
    globalThis.fetch = (async (input: any) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = url.endsWith("/write/_types")
        ? { data: [{ uid: UID, name: "faq", api: "faq", pluralName: "faqs", attributes: [], localized: true }] }
        : { data: [{ documentId: "a1" }, { documentId: "b2" }], meta: { pagination: { total: 2, pageCount: 1 }, ...meta } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  };

  it("is passed on to a screen that asked", async () => {
    answering({ cannot: { update: ["a1"], delete: [] } });
    const listed = await list({ access: true });
    assert.deepEqual(listed.cannot, { update: ["a1"], delete: [] });
    assert.deepEqual(listed.data, [{ documentId: "a1" }, { documentId: "b2" }]);
  });

  it("is not, to one that did not ask", async () => {
    answering({ cannot: { update: ["a1"], delete: ["a1"] } });
    assert.ok(!("cannot" in (await list({}))));
  });

  it("is no answer unless it is two lists of ids, and none at all from an engine that gives none", async () => {
    const odd: unknown[] = [null, "a1", ["a1"], { update: ["a1"] }, { delete: [] }, { update: "a1", delete: [] }, { update: [1], delete: [] }, { update: ["a1"], delete: [null] }];
    for (const cannot of odd) {
      answering({ cannot });
      assert.ok(!("cannot" in (await list({ access: true }))), show(cannot));
    }
    answering({});
    assert.ok(!("cannot" in (await list({ access: true }))));
  });
});

describe("what the engine's list route takes, read from its source where this checkout has it", () => {
  // an export that carries Studio alone has no rust-engine folder
  const src = (file: string) => path.join(__dirname, "..", "..", "rust-engine", "src", file);
  const have = fs.existsSync(src("query.rs")) && fs.existsSync(src("write.rs"));
  const skip = have ? false : "no rust-engine folder in this checkout";
  const read = (file: string) => fs.readFileSync(src(file), "utf8");

  it("answers each operator this adapter lets through", { skip }, () => {
    for (const op of ["eq", "ne", "contains"]) assert.match(read("query.rs"), new RegExp(`"\\$${op}" => Op::`), `the engine has no $${op}`);
  });

  it("refuses a sort on a relation, which is why the adapter takes a sort field with no dot", { skip }, () => {
    assert.match(read("query.rs"), /if field\.contains\('\.'\) \{ return Err\(format!\("unsupported sort on relation/);
  });

  it("names a row draft, published or modified, which is what a status may be", { skip }, () => {
    const write = read("write.rs");
    for (const status of ["draft", "published", "modified"]) assert.match(write, new RegExp(`=> "${status}",`), `the engine has no status ${status}`);
  });

  it("keeps access=1 out of the filters it reads off the query, and answers it on a list with what its check refuses", { skip }, () => {
    const main = read("main.rs");
    assert.match(main, /let rest_query = [^\n]*"locale=", "access="\]/, "the list's own parameters");
    assert.match(main, /q\.get\("access"\) == Some\(&"1"\)/);
    assert.match(main, /if let Some\(cannot\) = cannot_of\(&ids, \|m, id\| police\(/);
    assert.match(main, /out\["meta"\]\["cannot"\] = cannot;/);
  });
});
