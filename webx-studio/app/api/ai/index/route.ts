// RAG indexer: chunk published tenant content → embed (LLM-agnostic) → store
// vectors via the pluggable vector store (in-app cosine or pgvector).
//
// Tenant scoping: see app/api/ai/search/route.ts's header comment. This
// route WRITES, so the tenant is derived from the caller's own session and
// never trusted from the body: a client-supplied `tenant` would let any
// authenticated editor of ANY tenant tag their own content as another
// tenant's, poisoning that tenant's search results.
import { NextRequest, NextResponse } from "next/server";
import { engineAuth, engineAuthHeaders } from "@/lib/engineAuth";
import { embed, llmConfigured } from "@/lib/llm";
import { STRAPI_URL } from "@/lib/config";
import { vectorUpsert, vectorBackend, type VecUpsert } from "@/lib/vectorstore";
import { assertControlContentWrite, requireUser, resolveMyTenant } from "@/lib/cms/governance";
import { CmsError } from "@/lib/cms/types";

const INDEXABLE = ["api::article.article", "api::service.service", "api::faq.faq", "api::landing.landing", "api::blog.blog"];
const stripHtml = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

export async function POST(req: NextRequest) {
  const auth = await engineAuth();
  if (!auth) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  const { tenant: requestedTenant, contentType } = await req.json().catch(() => ({} as any));
  // a content type from the body only from the list: it goes into the engine's URL, where anything else could change the query
  // (a "#" there would drop the workspace filter that follows it)
  if (contentType != null && !INDEXABLE.includes(contentType)) return NextResponse.json({ error: "Unknown content type" }, { status: 400 });
  if (!llmConfigured()) return NextResponse.json({ error: "LLM not configured" }, { status: 503 });
  // it writes the search index into Strapi: with a session made by webx-control, only someone who may write content (C4 step 6)
  try { await assertControlContentWrite(null, "rebuild the search index"); }
  catch (e) { if (e instanceof CmsError) return NextResponse.json({ error: e.message }, { status: e.status }); throw e; }
  let tenant: string;
  try {
    const user = await requireUser();
    const eff = await resolveMyTenant();
    // Same rule as ai/search: a scoped caller can only ever index their own
    // tenant's content — the body's tenant is ignored, not trusted. Only the
    // engine's own super admin names one explicitly. Anyone else whom no
    // roster places is refused by requireUser() above, and by the line
    // below as well, so that this route does not read "no workspace" as
    // "any workspace" if that rule moves.
    if (eff) tenant = eff.key;
    else if (!user.isSuperAdmin) throw new CmsError("This account belongs to no workspace.", 403);
    else if (typeof requestedTenant === "string" && requestedTenant) tenant = requestedTenant;
    else return NextResponse.json({ error: "tenant required" }, { status: 400 });
  } catch (e: any) {
    if (e instanceof CmsError) return NextResponse.json({ error: e.message }, { status: e.status || 401 });
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }
  const types: string[] = contentType ? [contentType] : INDEXABLE;
  const tf = tenant ? "&filters[tenant][key][$eq]=" + encodeURIComponent(tenant) : "";
  const headers = engineAuthHeaders("strapi", auth);

  const docs: { documentRef: string; contentType: string; title: string; text: string }[] = [];
  for (const uid of types) {
    try {
      const r = await fetch(STRAPI_URL + "/content-manager/collection-types/" + uid + "?page=1&pageSize=100&status=published" + tf, { headers, cache: "no-store" });
      if (!r.ok) continue;
      const j = await r.json();
      for (const e of (j.results ?? j.data ?? [])) {
        const title = e.title || e.name || e.subject || e.question || "";
        const body = [e.excerpt, e.body, e.content, e.answer, e.description, e.summary].filter((x: any) => typeof x === "string").join("\n");
        const text = (title + "\n" + stripHtml(body)).slice(0, 1500);
        if (text.trim()) docs.push({ documentRef: String(e.documentId ?? e.id), contentType: uid, title, text });
      }
    } catch {}
  }
  if (!docs.length) return NextResponse.json({ ok: true, indexed: 0, backend: vectorBackend() });

  // embed in batches, then hand the whole set to the store (one pgvector tx)
  const toUpsert: VecUpsert[] = [];
  for (let i = 0; i < docs.length; i += 32) {
    const batch = docs.slice(i, i + 32);
    let vectors: number[][] = [];
    try { vectors = await embed(batch.map((d) => d.text)); } catch { break; }
    for (let k = 0; k < batch.length; k++) { const v = vectors[k]; if (v) toUpsert.push({ ...batch[k], vector: v }); }
  }
  const indexed = await vectorUpsert(toUpsert, { auth, tenant });
  return NextResponse.json({ ok: true, indexed, backend: vectorBackend() });
}
