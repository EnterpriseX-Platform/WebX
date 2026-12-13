// Runs the conformance suite against a live WordPress through the real
// wordpressAdapter. Skipped unless CONFORMANCE_WP_URL is set, so `npm test`
// stays offline. Needs WordPress with WebX's mu-plugins (wordpress/), the
// wtenant terms of two tenants, an editor of each with an application
// password, and the Strapi that WordPress asks which tenant an editor belongs
// to (STRAPI_INTERNAL_URL and WEBX_INTERNAL_SECRET on the WordPress side;
// Strapi's seed lists hooli-editor@hooli.local and
// umbrella-editor@umbrella.local as those tenants' admins):
//
//   CONFORMANCE_WP_URL=http://localhost:8081/wp-json
//   CONFORMANCE_WP_MAIN_USER=hooli-editor           CONFORMANCE_WP_MAIN_APP_PASSWORD=...
//   CONFORMANCE_WP_OTHER_USER=umbrella-editor  CONFORMANCE_WP_OTHER_APP_PASSWORD=...
//   CONFORMANCE_WP_MAIN_TENANT=hooli  CONFORMANCE_WP_OTHER_TENANT=umbrella   (the defaults)
//
// CI runs it in the conformance-wordpress job. It writes timeline events and
// an image prefixed "conf<time>" and removes them afterwards.
//
// WordPress has no tenant of its own: governance.ts stamps one on every write
// and filters every list by it (WP_SCOPED), and passes the tenant key to the
// media calls. Each side below does the same, so the suite sees the adapter as
// Studio uses it; what WordPress itself does not enforce shows up as a gap.
import "./wordpress-env";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { conformanceSuite, PNG_1X1 } from "./suite";
import type { Side } from "./suite";
import type { CmsAdapter } from "../../lib/cms/types";
import { CmsError } from "../../lib/cms/types";
import { wordpressAdapter, wordpressFieldNames } from "../../lib/cms/wordpress";
import { wordpressLogin } from "../../lib/wordpress";
import { withServiceToken } from "../../lib/strapi";

const url = (process.env.CONFORMANCE_WP_URL || "").replace(/\/$/, "");
const env = (k: string) => process.env[k] || "";
const MAIN = env("CONFORMANCE_WP_MAIN_TENANT") || "hooli";
const OTHER = env("CONFORMANCE_WP_OTHER_TENANT") || "umbrella";
const configured = Boolean(url && env("CONFORMANCE_WP_MAIN_USER") && env("CONFORMANCE_WP_MAIN_APP_PASSWORD"));
const UID = "wp:timeline";
const REST_BASE = "timeline-event";

const tokens: { main?: string; other?: string } = {};
async function login(user: string, appPassword: string): Promise<string> {
  const r = await wordpressLogin(user, appPassword);
  if (!r.ok) throw new Error(`conformance login failed for ${user}: ${"status" in r ? r.status : "WordPress unreachable"}`);
  return r.token;
}

/** The adapter as governance.ts drives it for one tenant's editor. */
function scoped(tenant: string): CmsAdapter {
  const a = wordpressAdapter;
  return {
    ...a,
    entries: {
      ...a.entries,
      create: (uid, data, opts) => a.entries.create(uid, { tenant, ...data }, opts),
      list: (uid, q) => a.entries.list(uid, { ...q, filter: [...(q?.filter ?? []), { field: "tenant.key", op: "eq", value: tenant }] }),
    },
    media: {
      ...a.media,
      upload: (file) => a.media.upload(file, tenant),
      list: (q) => a.media.list({ ...q, tenantKey: tenant }),
    },
  };
}

const side = (which: "main" | "other", tenant: string): Side => ({
  adapter: scoped(tenant),
  as: (fn) => {
    const token = tokens[which];
    if (!token) throw new Error(`no ${which} session: setup did not log in`);
    return withServiceToken(token, fn);
  },
});

let mainTerm: number | undefined;
/** A tenant key's wtenant term id, as the public site looks it up; null when WordPress has no such term. */
async function termId(tenant: string): Promise<number | null> {
  const r = await fetch(`${url}/wp/v2/wtenant?slug=${encodeURIComponent(tenant)}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`wtenant lookup for ${tenant} returned ${r.status}`);
  const [t] = await r.json();
  return t?.id ?? null;
}
async function termOf(tenant: string): Promise<number> {
  const id = await termId(tenant);
  if (id == null) throw new Error(`no wtenant term for ${tenant}`);
  return id;
}

/** What a visitor's request gets for a tenant key: published posts only, no credential. */
async function readAs(term: number, prefix: string) {
  const q = `wtenant=${term}&per_page=100` + (prefix ? `&search=${encodeURIComponent(prefix)}` : "");
  const r = await fetch(`${url}/wp/v2/${REST_BASE}?${q}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`read API returned ${r.status}`);
  return ((await r.json()) as any[]).map((p) => ({ ...p, title: p.title?.rendered ?? "" }));
}

conformanceSuite(
  {
    name: `WordPress at ${url || "(not configured)"}`,
    uid: UID,
    textField: "title",
    numberField: "order",
    // no locales: WordPress keeps English in sibling fields, not per-locale rows (contract section 3)
    main: side("main", MAIN),
    other: env("CONFORMANCE_WP_OTHER_USER") ? side("other", OTHER) : undefined,
    async setup() {
      tokens.main = await login(env("CONFORMANCE_WP_MAIN_USER"), env("CONFORMANCE_WP_MAIN_APP_PASSWORD"));
      if (env("CONFORMANCE_WP_OTHER_USER")) tokens.other = await login(env("CONFORMANCE_WP_OTHER_USER"), env("CONFORMANCE_WP_OTHER_APP_PASSWORD"));
      mainTerm = await termOf(MAIN);
    },
    readPublished: (_uid, _locale, prefix) => readAs(mainTerm!, prefix),
    // WordPress has no tenant lookup of its own: public-site turns a key into a wtenant term and reads nothing when there is
    // none (public-site/lib/cms.ts, getWpEntries), so a key WordPress has no term for reads nothing here too
    async readPublishedAs(key, _uid, _locale, prefix) {
      const term = await termId(key);
      return term == null ? [] : readAs(term, prefix);
    },
    mainKey: MAIN,
    media: {
      tenantKey: MAIN,
      otherTenantKey: OTHER,
      fetchFile: (u) => fetch(u.startsWith("http") ? u : url.replace(/\/wp-json$/, "") + u, { cache: "no-store" }),
    },
    // What WordPress does not do yet, as its first run in CI showed (2026-11-27). Each still runs, as a TODO.
    gaps: {
      "update-draft": "WordPress keeps one copy of a post: an edit through the REST API changes a published post at once, where the contract keeps the edit as a draft until the next publish (section 8)",
      // closed on 2026-11-27, the day they were found: media-isolation (custom-role-enforcement.php scopes media writes by
      // tenant), list (webx-list-filters.php applies field filters and sorts) and validation (webx-content-rules.php refuses
      // to publish a post with no title)
    },
  },
  { skip: configured ? undefined : "set CONFORMANCE_WP_URL, CONFORMANCE_WP_MAIN_USER and CONFORMANCE_WP_MAIN_APP_PASSWORD to run against a live WordPress" },
);

// WordPress only (the shared suite has no way to ask): an image's tenant is its uploader's. WordPress stamps it as the
// upload is made, and refuses a tag naming another tenant, so an editor cannot put an image into someone else's library.
describe("WordPress media: an image stays in its uploader's tenant", {
  skip: configured && env("CONFORMANCE_WP_OTHER_USER") ? undefined : "needs a live WordPress and both editors",
}, () => {
  before(async () => {
    tokens.main ??= await login(env("CONFORMANCE_WP_MAIN_USER"), env("CONFORMANCE_WP_MAIN_APP_PASSWORD"));
    tokens.other ??= await login(env("CONFORMANCE_WP_OTHER_USER"), env("CONFORMANCE_WP_OTHER_APP_PASSWORD"));
  });

  it("an upload asked to be tagged for another tenant still belongs to the uploader's", async () => {
    const run = `confwp${Date.now().toString(36)}`;
    const as = <T>(who: "main" | "other", fn: () => Promise<T>) => withServiceToken(tokens[who]!, fn);
    // the adapter uploads, then tags the image with the tenant it is given: here the other one
    const a = await as("main", () => wordpressAdapter.media.upload(new File([PNG_1X1], `${run}.png`, { type: "image/png" }), OTHER));
    try {
      const mine = await as("main", () => wordpressAdapter.media.list({ search: run, tenantKey: MAIN }));
      const theirs = await as("other", () => wordpressAdapter.media.list({ search: run, tenantKey: OTHER }));
      assert.equal(mine.total, 1, "the image is in the uploader's library");
      assert.equal(theirs.total, 0, "and not in the tenant the request named");
    } finally {
      await as("main", () => wordpressAdapter.media.remove(String(a.id))).catch(() => {});
    }
  });
});

// WordPress only (the shared suite has no way to ask): WordPress keeps an excerpt only for a post type that has one, and a body
// only for one with an editor. A timeline event has a title and a body, and an excerpt sent with one is taken, answered with 201,
// and not kept: text an editor typed into an Excerpt field for it was lost on save, with nothing to say so. Studio therefore
// gives an entry only the text fields its type has, and refuses text for the others (lib/cms/wordpress.ts, POST_TYPES).
describe("WordPress: the text fields a type has", {
  skip: configured ? undefined : "needs a live WordPress",
}, () => {
  const auth = () => "Basic " + Buffer.from(`${env("CONFORMANCE_WP_MAIN_USER")}:${env("CONFORMANCE_WP_MAIN_APP_PASSWORD")}`).toString("base64");
  before(async () => {
    tokens.main ??= await login(env("CONFORMANCE_WP_MAIN_USER"), env("CONFORMANCE_WP_MAIN_APP_PASSWORD"));
  });

  it("an excerpt for a type with none is taken with the rest of the request and not kept", async () => {
    const headers = { Authorization: auth(), "Content-Type": "application/json" };
    const run = `confwp${Date.now().toString(36)}`;
    const made = await fetch(`${url}/wp/v2/timeline-event`, {
      method: "POST", headers,
      body: JSON.stringify({ title: `${run}-excerpt`, content: "<p>the body</p>", excerpt: "an excerpt", wtenant: [await termOf(MAIN)] }),
    });
    assert.equal(made.status, 201, "WordPress takes the request, excerpt and all");
    const post = await made.json();
    try {
      assert.equal("excerpt" in post, false, "its answer has no excerpt");
      const again = await (await fetch(`${url}/wp/v2/timeline-event/${post.id}?context=edit`, { headers: { Authorization: auth() } })).json();
      assert.equal("excerpt" in again, false, "and it is not there when the post is read back");
      assert.equal(again.content?.raw, "<p>the body</p>", "the body, which the type does have, was kept");
    } finally {
      await fetch(`${url}/wp/v2/timeline-event/${post.id}?force=true`, { method: "DELETE", headers: { Authorization: auth() } }).catch(() => {});
    }
  });

  it("Studio's table of which types have an excerpt and a body is WordPress's own", async () => {
    // WordPress describes its REST API on OPTIONS: the schema has an `excerpt` property only for a type that supports excerpts and
    // a `content` one only for a type with an editor, which is also what decides whether a write of either is kept
    const types = await wordpressAdapter.schema.listContentTypes();
    assert.ok(types.length > 0, "the adapter lists its types");
    const studio: Record<string, { excerpt: boolean; content: boolean }> = {};
    const wordpress: typeof studio = {};
    for (const t of types) {
      const names = wordpressFieldNames(t.uid)!;
      studio[t.uid] = { excerpt: names.excerpt, content: names.content };
      const r = await fetch(`${url}/wp/v2/${t.api}`, { method: "OPTIONS", headers: { Authorization: auth() } });
      assert.equal(r.status, 200, `${t.uid}: WordPress describes /wp/v2/${t.api}`);
      const properties = ((await r.json()) as any).schema?.properties ?? {};
      wordpress[t.uid] = { excerpt: "excerpt" in properties, content: "content" in properties };
    }
    assert.deepEqual(studio, wordpress);
  });

  it("an entry offers the text WordPress keeps for its type, and a write of the rest is refused", async () => {
    const run = `confwp${Date.now().toString(36)}`;
    const as = <T>(fn: () => Promise<T>) => withServiceToken(tokens.main!, fn);
    const adapter = scoped(MAIN);
    const made: any = await as(() => adapter.entries.create("wp:timeline", { title: `${run}-text`, content: "<p>the body</p>" }));
    try {
      const got: any = await as(() => adapter.entries.get("wp:timeline", made.documentId));
      assert.equal("excerpt" in got, false, "a timeline event has no excerpt, so the editor is not offered one");
      assert.equal(got.content, "<p>the body</p>", "its body is kept, and offered");
      const refused: any = await as(() => adapter.entries.update("wp:timeline", made.documentId, { excerpt: "an excerpt" })).then(() => null, (e) => e);
      assert.ok(refused instanceof CmsError && refused.status === 400, `an excerpt for it is refused, got ${String(refused)}`);
      assert.equal((await as(() => adapter.entries.get<any>("wp:timeline", made.documentId))).content, "<p>the body</p>", "and what was there is untouched");
    } finally {
      await as(() => adapter.entries.remove("wp:timeline", made.documentId)).catch(() => {});
    }
  });
});
