// RAG search: embed query → top-k from the pluggable vector store → grounded,
// cited answer. Backend (in-app cosine vs pgvector) is config-driven.
//
// Tenant scoping: the tenant is derived from the caller's own session
// (resolveMyTenant()) the same way every governed.* call does, never taken
// from a client-supplied `tenant` body field and handed straight to
// vectorQuery() — api::doc-embedding.doc-embedding isn't in Strapi's SCOPED
// set, so a tenant named in the body would let any authenticated editor of
// ANY tenant read another tenant's indexed content.
import { NextRequest, NextResponse } from "next/server";
import { engineAuth } from "@/lib/engineAuth";
import { embed, generate, llmConfigured } from "@/lib/llm";
import { vectorQuery, vectorBackend } from "@/lib/vectorstore";
import { requireUser, resolveMyTenant } from "@/lib/cms/governance";
import { CmsError } from "@/lib/cms/types";

export async function POST(req: NextRequest) {
  const auth = await engineAuth();
  if (!auth) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  if (!llmConfigured()) return NextResponse.json({ error: "LLM not configured" }, { status: 503 });
  const { query, tenant: requestedTenant } = await req.json().catch(() => ({} as any));
  if (!query || typeof query !== "string") return NextResponse.json({ error: "query required" }, { status: 400 });
  let tenant: string;
  try {
    const user = await requireUser();
    const eff = await resolveMyTenant();
    // A scoped caller can only ever search their own tenant — the request
    // body's tenant, if any, is ignored rather than trusted. Only the
    // engine's own super admin has no home tenant, and must name one
    // explicitly. Anyone else whom no roster places is refused by
    // requireUser() above, and by the line below as well, so that this
    // route does not read "no workspace" as "any workspace" if that rule
    // moves.
    if (eff) tenant = eff.key;
    else if (!user.isSuperAdmin) throw new CmsError("This account belongs to no workspace.", 403);
    else if (typeof requestedTenant === "string" && requestedTenant) tenant = requestedTenant;
    else return NextResponse.json({ error: "tenant required" }, { status: 400 });
  } catch (e: any) {
    if (e instanceof CmsError) return NextResponse.json({ error: e.message }, { status: e.status || 401 });
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }
  try {
    const [qv] = await embed([query]);
    const top = await vectorQuery(qv, { auth, tenant, k: 5 });
    if (!top.length) return NextResponse.json({ ok: true, answer: "", citations: [], backend: vectorBackend() });
    const ctx = top.map((s, i) => "[" + (i + 1) + "] " + s.title + "\n" + s.text).join("\n\n");
    const answer = await generate({
      system: "Answer using ONLY the numbered sources. Cite inline as [1], [2]. If the answer isn't in the sources, say you don't have that information. Reply in the user's language.",
      prompt: "Sources:\n" + ctx + "\n\nQuestion: " + query, maxTokens: 600, cache: true,
    });
    return NextResponse.json({ ok: true, answer, citations: top.map((s) => ({ title: s.title, url: s.url || "", contentType: s.contentType, score: s.score })), backend: vectorBackend() });
  } catch (e: any) {
    return NextResponse.json({ error: "AI error: " + (e?.message || "?") }, { status: 502 });
  }
}
