// AI Translate -> Review: translate an entry's localized text fields with the
// provider-agnostic LLM, then file the result as a *translation review* on the
// Reviews board. It never writes the entry directly — a human approves and
// Applies it (safe agentic write-op, human-in-the-loop).
import { NextRequest, NextResponse } from "next/server";
import { engineAuth } from "@/lib/engineAuth";
import { structured, llmConfigured } from "@/lib/llm";
import { governed, isWorkspaceContentType } from "@/lib/cms/governance";
import { CmsError } from "@/lib/cms/types";

// localized text fields we attempt to translate, in display order
const CAND = ["title", "name", "subject", "question", "categoryLabel", "excerpt", "summary", "description", "answer", "body", "content"];
const langName = (c: string) => (c.toLowerCase().startsWith("en") ? "English" : "Thai");

export async function POST(req: NextRequest) {
  const auth = await engineAuth();
  if (!auth) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  const { uid, docId, locale, targetLocale } = await req.json().catch(() => ({} as any));
  if (!uid || !docId || !targetLocale) return NextResponse.json({ error: "uid, docId, targetLocale required" }, { status: 400 });
  // both go into the engine's URL: a content type's uid and an entry's id, and nothing that could change the request
  if (typeof uid !== "string" || !/^api::[a-z0-9-]+\.[a-z0-9-]+$/.test(uid) || typeof docId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(docId)) {
    return NextResponse.json({ error: "uid or docId is not valid" }, { status: 400 });
  }
  if (locale != null && typeof locale !== "string") return NextResponse.json({ error: "locale is not valid" }, { status: 400 });
  // Only workspace content (governance.ts, isWorkspaceContentType). This route used to read any content type by the id it was sent, on
  // the caller's own engine credential, and the engine keeps only workspace content to the caller's workspace: the registry, search
  // embeddings, page templates, the agent's threads and custom roles of every other workspace came back whole, and went to the provider.
  if (!isWorkspaceContentType(uid)) return NextResponse.json({ error: "This content type cannot be translated here" }, { status: 403 });
  if (!llmConfigured()) return NextResponse.json({ error: "AI not configured" }, { status: 503 });

  // 1. load the source entry, through governance like every other read of an entry: the caller's own workspace and role (custom roles
  // included), what a sign-in through webx-control may reach, and the plain-id checks the engine's address relies on. Before anything
  // goes to the provider: a refused read has sent it nothing.
  let e: any;
  try {
    e = await governed.get<any>(uid, docId, locale ? { locale } : undefined);
  } catch (err: any) {
    if (err instanceof CmsError && err.status && err.status < 500) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load source entry" + (err instanceof CmsError && err.status ? " (HTTP " + err.status + ")" : "") }, { status: 502 });
  }
  if (!e || typeof e !== "object") return NextResponse.json({ error: "Could not load source entry" }, { status: 404 });

  const source: Record<string, string> = {};
  for (const k of CAND) { const v = e[k]; if (typeof v === "string" && v.trim()) source[k] = v; }
  if (!Object.keys(source).length) return NextResponse.json({ error: "No translatable text fields on this entry" }, { status: 422 });

  // 2. translate (structured: same keys, translated values; HTML preserved)
  let translated: Record<string, string> = {};
  try {
    const out = await structured<{ fields: Record<string, string> }>({
      system: "You are a professional translator of an organisation's official web content. Translate each field value into " + langName(targetLocale) + ", preserving meaning, a formal public-sector tone, and any HTML tags exactly. Do NOT translate proper nouns or acronyms (the organisation's name, PDPA, ThaID). Return the same JSON keys with translated values only.",
      prompt: "Translate these fields to " + langName(targetLocale) + ":\n" + JSON.stringify(source),
      schema: { type: "object", additionalProperties: false, required: ["fields"], properties: { fields: { type: "object", additionalProperties: { type: "string" } } } },
      cache: true,
    });
    translated = out?.fields || {};
  } catch {
    return NextResponse.json({ error: "Translation failed" }, { status: 502 });
  }
  const fields: Record<string, string> = {};
  for (const k of Object.keys(source)) if (typeof translated[k] === "string" && translated[k].trim()) fields[k] = translated[k];
  if (!Object.keys(fields).length) return NextResponse.json({ error: "Translator returned nothing usable" }, { status: 502 });

  // 3. file a translation review (human approves + applies)
  const title = "[" + String(targetLocale).toUpperCase() + "] " + (source.title || source.name || docId.slice(0, 8));
  const body = {
    documentRef: docId, contentType: uid, title, stage: "in_review", kind: "translation",
    requestedBy: "AI translate", note: "AI draft translation -> " + targetLocale + ". Review, then Apply to write the " + targetLocale + " locale.",
    payload: { targetLocale, sourceLocale: locale || "", fields },
    history: [{ to: "in_review", by: "AI translate", at: new Date().toISOString() }],
  };
  // Through governance like every other write of a review: it files the row in whichever store holds reviews (Strapi, or the
  // control plane once it has them), stamped with the caller's workspace, and writes the audit row.
  let rv: any;
  try {
    rv = await governed.create<any>("api::review.review", body);
  } catch (e: any) {
    if (e instanceof CmsError && e.status && e.status < 500) return NextResponse.json({ error: e.message }, { status: e.status });
    return NextResponse.json({ error: "Could not create review" + (e instanceof CmsError && e.status ? " (HTTP " + e.status + ")" : "") }, { status: 502 });
  }
  return NextResponse.json({ ok: true, targetLocale, fields, reviewId: rv?.documentId ?? rv?.id });
}
