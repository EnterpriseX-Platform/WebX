// The text fields the WordPress adapter gives an entry (lib/cms/wordpress.ts, POST_TYPES): the ones WordPress keeps for the
// entry's type, an excerpt where the type has one and a body where it has an editor, and no others. The entry editor offers every
// text field an entry has, so a field WordPress has no place for lost what an editor typed there on save: WordPress takes it in a
// write and keeps nothing (the conformance suite's WordPress run shows that against WordPress itself). The stub below answers as
// WordPress does, with no `excerpt` for a type without one and no `content` for a type without an editor.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { CmsError } from "../lib/cms/types";
import { digestContentType, wordpressAttributes } from "../lib/agent/schemaDigest";

const WORDPRESS = "http://wp.test/wp-json";
let writes: { method: string; url: string; body: any }[] = [];
const realFetch = globalThis.fetch;
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });

/** The text fields WordPress has for each REST base used below. */
const HAS: Record<string, { excerpt: boolean; content: boolean }> = {
  posts: { excerpt: true, content: true },
  "mission-item": { excerpt: false, content: true },
  complaint: { excerpt: false, content: false },
};
/** A post as WordPress answers for its type. */
function post(restBase: string) {
  const has = HAS[restBase];
  return {
    id: 5, status: "publish", date: "2026-12-01T10:00:00", modified: "2026-12-01T10:00:00", slug: "p",
    title: { rendered: "T", raw: "T" },
    ...(has.excerpt ? { excerpt: { rendered: "<p>E</p>", raw: "E" } } : {}),
    ...(has.content ? { content: { rendered: "<p>C</p>", raw: "C" } } : {}),
    wtenant: [6], acf: {},
  };
}
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname.endsWith("/wp/v2/wtenant")) return json([{ id: 6, slug: "hooli" }]);
  const restBase = url.pathname.split("/wp/v2/")[1].split("/")[0];
  const isList = url.pathname.endsWith("/wp/v2/" + restBase);
  if (init?.method === "POST") {
    writes.push({ method: "POST", url: url.pathname, body: JSON.parse(String(init.body)) });
    return json(post(restBase));
  }
  return isList ? json([post(restBase)], { "X-WP-Total": "1", "X-WP-TotalPages": "1" }) : json(post(restBase));
}

let wp: typeof import("../lib/cms/wordpress");
let strapi: typeof import("../lib/strapi");
before(async () => {
  process.env.WORDPRESS_URL = WORDPRESS;
  globalThis.fetch = fakeFetch as typeof fetch;
  wp = await import("../lib/cms/wordpress");
  strapi = await import("../lib/strapi");
});
after(() => { globalThis.fetch = realFetch; });
beforeEach(() => { writes = []; });
const as = <T>(fn: () => Promise<T>) => strapi.withServiceToken("dXNlcjphcHA=", fn);
const adapter = () => wp.wordpressAdapter.entries;

/** What the call rejects with; fails if it resolves. */
async function refusal(p: Promise<unknown>): Promise<CmsError> {
  try { await p; } catch (e) { assert.ok(e instanceof CmsError, `a CmsError, got ${String(e)}`); return e; }
  assert.fail("expected the call to be refused");
}

describe("the text fields an entry has", () => {
  const TYPES: [string, boolean, boolean][] = [
    ["wp:post", true, true],
    ["wp:mission", false, true],
    ["wp:complaint", false, false],
  ];

  it("are the ones WordPress keeps for its type: an excerpt where the type has one, a body where it has an editor", async () => {
    for (const [uid, excerpt, content] of TYPES) {
      const got: any = await as(() => adapter().get(uid, "5"));
      assert.equal(got.title, "T", uid);
      assert.deepEqual([uid, "excerpt" in got], [uid, excerpt], `${uid}: an excerpt`);
      assert.deepEqual([uid, "content" in got], [uid, content], `${uid}: a body`);
      if (excerpt) assert.equal(got.excerpt, "E");
      if (content) assert.equal(got.content, "C");
      const [listed] = (await as(() => adapter().list<any>(uid))).data;
      assert.deepEqual([uid, "excerpt" in listed, "content" in listed], [uid, excerpt, content], `${uid}: in a list too`);
    }
  });

  it("are the ones the agent's schema describes for the type", () => {
    assert.deepEqual(wp.wordpressFieldNames("wp:post"), { acf: [], json: [], excerpt: true, content: true });
    assert.deepEqual(wp.wordpressFieldNames("wp:mission"), { acf: ["icon", "order"], json: [], excerpt: false, content: true });
    assert.equal(wp.wordpressFieldNames("wp:nothing"), null);
    const described = (uid: string) => {
      const names = wp.wordpressFieldNames(uid)!;
      return digestContentType({ uid, name: uid, attributes: wordpressAttributes(names.acf, names.json, names) }).fields.map((f) => f.name);
    };
    assert.deepEqual(described("wp:post"), ["title", "excerpt", "content"]);
    assert.deepEqual(described("wp:mission"), ["title", "content", "icon", "order"], "no excerpt: the agent would write one and WordPress would drop it");
    const complaint = described("wp:complaint");
    assert.ok(!complaint.includes("excerpt") && !complaint.includes("content"), `a complaint has a title and its own fields only, got ${complaint}`);
  });
});

describe("text for a field the type has none of", () => {
  it("is refused with a 400 that names it, and nothing is sent to WordPress to be dropped", async () => {
    const update = await refusal(as(() => adapter().update("wp:mission", "5", { excerpt: "an excerpt" })));
    assert.equal(update.status, 400);
    assert.match(update.message, / failed: .*"excerpt".*Mission Item/, "in the shape the agent's schema hint is added to");
    const create = await refusal(as(() => adapter().create("wp:complaint", { title: "t", content: "<p>a body</p>" })));
    assert.equal(create.status, 400);
    assert.match(create.message, / failed: .*"content".*Complaint/);
    assert.deepEqual(writes, [], "no request was made");
  });

  it("is no matter when there is no text in it, and the fields the type has are written as before", async () => {
    await as(() => adapter().update("wp:mission", "5", { title: "t2", content: "<p>the body</p>", excerpt: "" }));
    await as(() => adapter().update("wp:post", "5", { excerpt: "an excerpt" }));
    await as(() => adapter().create("wp:complaint", { title: "t", content: null }));
    assert.deepEqual(writes.map((w) => [w.url, w.body]), [
      ["/wp-json/wp/v2/mission-item/5", { title: "t2", content: "<p>the body</p>", excerpt: "" }],
      ["/wp-json/wp/v2/posts/5", { excerpt: "an excerpt" }],
      ["/wp-json/wp/v2/complaint", { status: "draft", title: "t", content: null }],
    ]);
  });
});
