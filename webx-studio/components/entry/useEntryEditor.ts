"use client";
// The entry editor's behaviour, apart from how it is drawn: loading an entry, what has changed, saving, publishing, the review and
// release it belongs to, translating, deleting, the agent's changes to a field, the AI menu, media. The drawer
// (components/EntryEditor.tsx) draws it; another edition can draw the same behaviour another way, as a page for instance, by using
// this hook, so a fix made here is made for every way of drawing it.
import { useCallback, useEffect, useRef, useState } from "react";
import { useLang } from "../LangProvider";
import { cms, CmsError } from "@/lib/cms";
import type { MediaAsset } from "@/lib/cms";
import type { DsField, DsRow } from "../DatasetTable";
import { useAgentContext } from "../agent/useAgentContext";
import type { AgentProposal } from "@/lib/agent/types";
import { editorFields, SYS, type EditorField, type FieldAttribute } from "@/lib/editorFields";

// `agentPrev` is set the moment the WebX Agent patches this field (either
// directly via write_draft_fields at "draft"+ level, or by the user hitting
// Apply on a "fields" proposal card at "suggest" level) and holds whatever
// the field's own `value` was at that instant — Undo restores it, Accept
// just clears the marker (the new value already counts as a normal unsaved
// edit via value!==initial, same as any manual typing, so Save picks it up
// unchanged either way).
export type Field = EditorField & { agentPrev?: string };

export function labelize(k: string) {
  return k.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^\w/, (c) => c.toUpperCase());
}
export const isImageFile = (mime?: string, url?: string) => (mime ? mime.startsWith("image/") : /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(url || ""));
export const mediaSrc = (url: string) => (url.startsWith("http") ? url : "/api/strapi" + url);

// Per-field schema-aware AI actions (run through the LLM-agnostic /api/ai layer)
export const AI_ACTIONS: { id: string; instr: string }[] = [
  { id: "improve", instr: "Improve the clarity and flow of this text, keeping its meaning and language." },
  { id: "expand", instr: "Expand this into a fuller, more detailed version, same language and tone." },
  { id: "shorten", instr: "Make this more concise while keeping the key points, same language." },
  { id: "formal", instr: "Rewrite this in a formal, official tone suitable for a government website, same language." },
  { id: "fix", instr: "Fix grammar, spelling and punctuation. Return the corrected text only, same language." },
  { id: "th", instr: "Translate this into Thai (ภาษาไทย). Return only the translation." },
  { id: "en", instr: "Translate this into English. Return only the translation." },
];

export type EntryEditorProps = {
  uid: string; docId: string; locale?: string; typeName: string; mediaKeys?: string[];
  /** Whether the content type has a `tenantKey` attribute of its own (see lib/editorFields.ts); it is not offered otherwise. */
  declaresTenantKey?: boolean;
  /** The content type's attributes as the engine lists them: the form offers every field they declare, empty ones too. */
  attributes?: Record<string, FieldAttribute>;
  /** The content type is translated (ContentTypeInfo.localized): the editor offers its languages, and onLocale opens the same
   *  entry in another one (a language it does not have yet opens empty, and saving creates it). */
  localized?: boolean; onLocale?: (locale: string) => void;
  onClose: () => void; onSaved: () => void;
};

/** What the engine says about the entry itself, for a screen that shows it. */
export type EntryMeta = { updatedAt?: string; locales: string[]; missing?: boolean };

/**
 * `closeAfterSave`: the drawer closes itself a moment after a save or a publish (the default); a page stays where it is and the
 * person goes back when they choose.
 */
export function useEntryEditor(
  { uid, docId, locale, typeName, mediaKeys, declaresTenantKey, attributes, onClose, onSaved }: EntryEditorProps,
  opts: { closeAfterSave?: boolean } = {},
) {
  const closeAfterSave = opts.closeAfterSave !== false;
  const { t } = useLang();
  const [fields, setFields] = useState<Field[]>([]);
  const [aiMenu, setAiMenu] = useState("");
  const [aiBusyKey, setAiBusyKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"" | "save" | "publish">("");
  const [msg, setMsg] = useState<{ t: string; ok: boolean } | null>(null);
  const [assisting, setAssisting] = useState(false);
  const [media, setMedia] = useState<{ key: string; url: string; mime?: string; name?: string; newId?: number }[]>([]);
  const [rels, setRels] = useState<{ key: string; items: string[] }[]>([]);
  const [uploadingKey, setUploadingKey] = useState("");
  const [pickerKey, setPickerKey] = useState("");
  const [review, setReview] = useState<any>(null);
  const [revBusy, setRevBusy] = useState(false);
  const [trBusy, setTrBusy] = useState(false);
  const [delBusy, setDelBusy] = useState<"" | "unpub" | "del">("");
  const [confirmDel, setConfirmDel] = useState(false);
  const [delAck, setDelAck] = useState(false);
  const [releases, setReleases] = useState<any[]>([]);
  const [fp, setFp] = useState<{ hidden: Set<string>; readonly: Set<string> }>({ hidden: new Set(), readonly: new Set() });
  // Dataset entries: fields/rows/verified edited as a table (DatasetTable), not as JSON.
  const isDataset = uid === "api::dataset.dataset";
  const [ds, setDs] = useState<{ fields: DsField[]; rows: DsRow[]; verified: boolean } | null>(null);
  const [dsInitial, setDsInitial] = useState("");
  const dsChanged = !!ds && JSON.stringify(ds) !== dsInitial;
  const [meta, setMeta] = useState<EntryMeta>({ locales: [] });
  const typer = useRef<ReturnType<typeof setInterval> | null>(null);
  const locOpt = locale ? { locale } : undefined;

  // Extracted from the mount effect below so the agent's own refresh handler
  // (registered via useAgentContext) can reload the same way after a real
  // write lands — see the "done.applied" handling in AgentProvider.
  //
  // Only the latest load sets anything: React's StrictMode (next dev) runs
  // the mount effect twice, and the earlier load's fields show first, so an
  // edit typed then would be silently put back by the later load ("No changes
  // to save"). The same holds for a refresh started while another load is
  // still on its way.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
      const seq = ++loadSeq.current;
      const stale = () => seq !== loadSeq.current;
      setLoading(true);
      try {
        // a language the entry is not in yet comes back as null: an empty form, which saving creates in that language
        const e: any = (await cms.entries.get(uid, docId, locOpt)) ?? (locale ? {} : null);
        if (stale()) return;
        const fs: Field[] = editorFields(e, { declaresTenantKey, attributes });
        setFields(fs);
        setMeta({
          updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : undefined,
          // asked for a language the entry is not in yet: the engine answers with no record
          missing: !!locale && !e?.documentId && !e?.id,
          locales: [e.locale, ...(Array.isArray(e.localizations) ? e.localizations.map((l: any) => l?.locale) : [])].filter((l): l is string => typeof l === "string" && l !== ""),
        });
        // media + relations (arrays of records). Every schema-declared media
        // key gets its own uploader — even when empty (new entries) — not
        // just the first one found (see the plan's Part 2 step 1), so no media
        // field is hidden behind another, e.g. video.subtitles behind
        // video.thumbnail.
        const m: { key: string; url: string; mime?: string; name?: string }[] = [];
        const mk = mediaKeys || [];
        for (const k of mk) {
          const v = e[k];
          m.push((v && typeof v === "object" && typeof v.url === "string") ? { key: k, url: v.url, mime: v.mime, name: v.name } : { key: k, url: "" });
        }
        const rs: { key: string; items: string[] }[] = [];
        for (const k of Object.keys(e)) {
          if (SYS.has(k) || k === "localizations" || mk.includes(k)) continue;
          const v = e[k];
          if (v && typeof v === "object" && !Array.isArray(v) && typeof v.url === "string") { m.push({ key: k, url: v.url, mime: v.mime, name: v.name }); }
          // Only arrays of real records are relations. A JSON field holding an
          // array of objects (e.g. a dataset's rows) is not, and its items'
          // label may be an object ({th,en}) that React can't render as text.
          else if (Array.isArray(v) && v.length && v[0] && typeof v[0] === "object" && (v[0].documentId != null || v[0].id != null)) {
            const str = (x: any) => (typeof x === "string" || typeof x === "number" ? String(x) : x && typeof x === "object" ? (x.th || x.en || "") : "");
            rs.push({ key: k, items: v.slice(0, 12).map((o: any) => str(o.title) || str(o.name) || str(o.label) || ("#" + (o.documentId ?? o.id))) });
          }
        }
        setMedia(m); setRels(rs);
        if (isDataset) {
          const d = { fields: Array.isArray(e.fields) ? e.fields : [], rows: Array.isArray(e.rows) ? e.rows : [], verified: e.verified !== false };
          setDs(d); setDsInitial(JSON.stringify(d));
        }
        try {
          const { data } = await cms.entries.list<any>("api::review.review", { pageSize: 1, sort: "updatedAt:DESC", filter: [{ field: "documentRef", op: "eq", value: docId }] });
          if (!stale()) setReview(data[0] || null);
        } catch {}
        try {
          const { data } = await cms.entries.list<any>("api::release.release", { pageSize: 50, sort: "updatedAt:DESC", filter: [{ field: "state", op: "ne", value: "done" }] });
          if (!stale()) setReleases(data);
        } catch {}
        try {
          const meU = await cms.auth.me();
          const myRoles = meU?.roles || [];
          if (myRoles.length) {
            const { data } = await cms.entries.list<any>("api::field-policy.field-policy", { pageSize: 100, filter: [{ field: "contentType", op: "eq", value: uid }] });
            const hid = new Set<string>(), ro = new Set<string>();
            data.forEach((p) => { if (myRoles.includes(p.role)) { (Array.isArray(p.hidden) ? p.hidden : []).forEach((f: string) => hid.add(f)); (Array.isArray(p.readonly) ? p.readonly : []).forEach((f: string) => ro.add(f)); } });
            if (!stale()) setFp({ hidden: hid, readonly: ro });
          }
        } catch {}
      } catch (err) {
        if (stale()) return;
        if (err instanceof CmsError) setMsg({ t: "Could not load entry (HTTP " + err.status + ")", ok: false });
        else setMsg({ t: "Cannot reach the backend.", ok: false });
      }
      finally { if (!stale()) setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, docId, locale, declaresTenantKey, attributes]);

  useEffect(() => {
    load();
    return () => { if (typer.current) clearInterval(typer.current); };
  }, [load]);

  // Field-level Accept/Undo for changes the WebX Agent made — either a
  // direct write_draft_fields call at "draft"+ level, or the user hitting
  // Apply on a "fields" proposal at "suggest" level (see applyAgentProposal
  // below, registered as this editor's applyProposal handler).
  function applyFieldPatch(key: string, value: any) {
    if (fp.hidden.has(key) || fp.readonly.has(key)) return; // second guard — the agent's own tools already exclude these
    const v = typeof value === "string" ? value : value == null ? "" : String(value);
    setFields((fs) => fs.map((f) => (f.key === key ? { ...f, agentPrev: f.agentPrev ?? f.value, value: v } : f)));
  }
  function acceptField(key: string) {
    setFields((fs) => fs.map((f) => (f.key === key ? { ...f, agentPrev: undefined } : f)));
  }
  function undoField(key: string) {
    setFields((fs) => fs.map((f) => (f.key === key && f.agentPrev !== undefined ? { ...f, value: f.agentPrev, agentPrev: undefined } : f)));
  }
  /** The docked panel's ProposalCard calls this (via AgentProvider.applyProposal,
   * which only forwards when this exact entry is the one open) for a
   * "fields"-kind proposal. Snapshots every touched field's pre-patch value
   * so a single Undo click on the proposal card reverts the whole batch. */
  function applyAgentProposal(p: AgentProposal): { undo: () => void } | void {
    if (p.kind !== "fields" || !p.fields) return;
    const snapshot: Record<string, string> = {};
    setFields((fs) => fs.map((f) => {
      if (!(f.key in p.fields!) || fp.hidden.has(f.key) || fp.readonly.has(f.key)) return f;
      snapshot[f.key] = f.agentPrev ?? f.value;
      const raw = p.fields![f.key];
      const v = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
      return { ...f, agentPrev: f.agentPrev ?? f.value, value: v };
    }));
    return {
      undo: () => setFields((fs) => fs.map((f) => (f.key in snapshot ? { ...f, value: snapshot[f.key], agentPrev: undefined } : f))),
    };
  }

  useAgentContext(
    { kind: "entry", uid, docId, locale, applyLocally: true },
    { applyFieldPatch, applyProposal: applyAgentProposal, refresh: load },
    // fp (field-policy hidden/readonly sets) loads asynchronously AFTER the
    // first render, inside load() — it must be a dep too, or the registered
    // closures above would keep checking against the always-empty initial
    // fp forever instead of picking up the real policy once it arrives.
    [uid, docId, locale, fp]
  );

  function setVal(key: string, value: string) {
    setFields((f) => f.map((x) => (x.key === key ? { ...x, value } : x)));
  }

  // schema-aware AI action on a single field, via the LLM-agnostic /api/ai layer
  async function aiAction(f: Field, instr: string) {
    setAiMenu(""); setAiBusyKey(f.key); setMsg(null);
    const isRich = f.kind === "rich";
    try {
      const r = await fetch("/api/ai/generate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system: "You are an expert bilingual (Thai/English) editor for Thai government web content. Output ONLY the resulting text — no preamble, no quotes, no explanation." + (isRich ? " Preserve simple HTML tags (<p>, <strong>, <ul>, <li>, <h2>, <h3>)." : ""),
          prompt: instr + "\n\n----\n" + (f.value || ""),
          cache: true,
        }),
      });
      if (r.ok) { const txt = (await r.json()).text; if (typeof txt === "string" && txt.trim()) { setVal(f.key, txt.trim()); setMsg({ t: t("ai.done"), ok: true }); } }
      else if (r.status === 503) setMsg({ t: t("ai.off"), ok: false });
      else setMsg({ t: t("ai.err"), ok: false });
    } catch { setMsg({ t: t("ai.err"), ok: false }); }
    finally { setAiBusyKey(""); }
  }

  function aiAssist() {
    const target = fields.find((f) => f.kind === "rich") ?? fields.find((f) => f.kind === "textarea") ?? fields[0];
    if (!target) return;
    const title = fields.find((f) => f.key === "title")?.value || typeName;
    const draft =
      title + " — เดินหน้ายกระดับบริการสู่ดิจิทัล " +
      "โดยมุ่งเน้นความสะดวก ปลอดภัย และเข้าถึงได้สำหรับประชาชนทุกคน พร้อมวางมาตรฐานข้อมูลเปิด " +
      "และการเชื่อมโยงบริการระหว่างหน่วยงานอย่างไร้รอยต่อ เพื่อสร้างประสบการณ์ดิจิทัลที่ดีขึ้นอย่างต่อเนื่อง";
    if (target.kind === "rich") {
      setVal(target.key, (target.value || "") + "<p>" + draft + "</p>");
      setMsg({ t: t("e.savedDraft"), ok: true }); setTimeout(() => setMsg(null), 1500);
      return;
    }
    setAssisting(true);
    let i = 0;
    if (typer.current) clearInterval(typer.current);
    typer.current = setInterval(() => {
      i += 2;
      setVal(target.key, draft.slice(0, i));
      if (i >= draft.length) { if (typer.current) clearInterval(typer.current); setAssisting(false); }
    }, 14);
  }

  async function upload(key: string, file: File) {
    setUploadingKey(key); setMsg(null);
    try {
      const asset = await cms.media.upload(file);
      setMedia((arr) => arr.map((m) => (m.key === key ? { ...m, url: asset.url, mime: asset.mime, name: asset.name, newId: asset.id } : m)));
    } catch (err) {
      if (err instanceof CmsError) setMsg({ t: "Upload failed (HTTP " + err.status + ")", ok: false });
      else setMsg({ t: "Upload failed", ok: false });
    }
    finally { setUploadingKey(""); }
  }

  // Media library (search/tag/reuse/crop/caption) — "reuse" half:
  // pick a previously-uploaded asset instead of uploading a fresh
  // file. Same field-state update as upload() above, just from an asset
  // that already exists rather than a freshly-uploaded one.
  function pick(key: string, asset: MediaAsset) {
    setMedia((arr) => arr.map((m) => (m.key === key ? { ...m, url: asset.url, mime: asset.mime, name: asset.name, newId: asset.id } : m)));
    setPickerKey("");
  }

  async function save() {
    const changed = fields.filter((f) => f.value !== f.initial);
    const mediaChanged = media.filter((m) => m.newId);
    if (changed.length === 0 && mediaChanged.length === 0 && !dsChanged) { setMsg({ t: t("e.nochange"), ok: false }); return; }
    setBusy("save"); setMsg(null);
    const payload: Record<string, any> = {};
    changed.forEach((f) => (payload[f.key] = f.value));
    mediaChanged.forEach((m) => (payload[m.key] = m.newId));
    if (dsChanged && ds) Object.assign(payload, ds);
    try {
      await cms.entries.update(uid, docId, payload, locOpt);
      setFields((f) => f.map((x) => ({ ...x, initial: x.value })));
      setMedia((arr) => arr.map((m) => ({ ...m, newId: undefined })));
      if (ds) setDsInitial(JSON.stringify(ds));
      setMeta((m) => ({ ...m, updatedAt: new Date().toISOString() }));
      setMeta((m) => (m.missing ? { ...m, missing: false } : m)); // the language exists now
      setMsg({ t: t("e.savedDraft"), ok: true }); onSaved(); if (closeAfterSave) setTimeout(onClose, 700);
    } catch (err) {
      if (err instanceof CmsError) setMsg({ t: "Save failed (HTTP " + err.status + ")", ok: false });
      else setMsg({ t: "Cannot reach the backend.", ok: false });
    }
    finally { setBusy(""); }
  }

  async function publish() {
    setBusy("publish"); setMsg(null);
    try {
      // Publish must reflect what's on screen, not just what was last
      // saved — without this, editing fields and hitting Publish straight
      // away would silently discard the edits and publish the entry's old
      // saved state.
      const changed = fields.filter((f) => f.value !== f.initial);
      const mediaChanged = media.filter((m) => m.newId);
      if (changed.length > 0 || mediaChanged.length > 0 || dsChanged) {
        const payload: Record<string, any> = {};
        changed.forEach((f) => (payload[f.key] = f.value));
        mediaChanged.forEach((m) => (payload[m.key] = m.newId));
        if (dsChanged && ds) Object.assign(payload, ds);
        await cms.entries.update(uid, docId, payload, locOpt);
        setFields((f) => f.map((x) => ({ ...x, initial: x.value })));
        setMedia((arr) => arr.map((m) => ({ ...m, newId: undefined })));
        if (ds) setDsInitial(JSON.stringify(ds));
      }
      await cms.publish.publish(uid, docId, locOpt);
      setMeta((m) => ({ ...m, updatedAt: new Date().toISOString() }));
      setMsg({ t: t("e.publishedOk"), ok: true }); onSaved(); if (closeAfterSave) setTimeout(onClose, 800);
    } catch (err) {
      if (err instanceof CmsError) setMsg({ t: "Publish failed (HTTP " + err.status + ")", ok: false });
      else setMsg({ t: "Cannot reach the backend.", ok: false });
    }
    finally { setBusy(""); }
  }

  async function submitReview() {
    setRevBusy(true);
    let actor = "admin";
    try { const u = await cms.auth.me(); if (u?.email) actor = u.email; } catch {}
    const title = fields.find((f) => f.key === "title")?.value || (typeName + " " + docId.slice(0, 6));
    const hist = Array.isArray(review?.history) ? review.history : [];
    const entry = { from: review?.stage || "draft", to: "in_review", by: actor, at: new Date().toISOString() };
    try {
      if (review) {
        await cms.entries.update("api::review.review", String(review.documentId ?? review.id), { stage: "in_review", title, history: [...hist, entry] });
      } else {
        await cms.entries.create("api::review.review", { documentRef: docId, contentType: uid, title, stage: "in_review", requestedBy: actor, history: [entry] });
      }
      setReview({ ...(review || {}), stage: "in_review", title });
      setMsg({ t: t("rv.submitted"), ok: true });
    } catch { setMsg({ t: "Cannot reach the backend.", ok: false }); }
    finally { setRevBusy(false); }
  }

  const trTarget = (locale || "th").toLowerCase().startsWith("en") ? "th" : "en";
  async function translate() {
    setTrBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/ai/translate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid, docId, locale: locale || "", targetLocale: trTarget }) });
      if (r.status === 503) setMsg({ t: t("ai.off"), ok: false });
      else if (r.ok) setMsg({ t: t("tr.queued"), ok: true });
      else { const j = await r.json().catch(() => ({} as any)); setMsg({ t: j.error || ("Translate failed (HTTP " + r.status + ")"), ok: false }); }
    } catch { setMsg({ t: "Cannot reach the backend.", ok: false }); }
    finally { setTrBusy(false); }
  }

  async function unpublishEntry() {
    setDelBusy("unpub"); setMsg(null);
    try {
      await cms.publish.unpublish(uid, docId, locOpt);
      setMsg({ t: t("e.unpublished"), ok: true }); onSaved();
    } catch (err) {
      if (err instanceof CmsError) setMsg({ t: t("e.unpubFail") + " (HTTP " + err.status + ")", ok: false });
      else setMsg({ t: "Cannot reach the backend.", ok: false });
    }
    finally { setDelBusy(""); }
  }
  async function deleteEntry() {
    setDelBusy("del"); setMsg(null);
    try {
      await cms.entries.remove(uid, docId, locOpt);
      setConfirmDel(false); onSaved(); onClose();
    } catch (err) {
      if (err instanceof CmsError) setMsg({ t: t("e.delFail") + " (HTTP " + err.status + ")", ok: false });
      else setMsg({ t: "Cannot reach the backend.", ok: false });
    }
    finally { setDelBusy(""); }
  }

  async function addToRelease(relId: string) {
    const rel = releases.find((r) => String(r.documentId ?? r.id) === String(relId));
    if (!rel) return;
    const items = Array.isArray(rel.items) ? rel.items : [];
    if (items.some((it: any) => it.documentRef === docId)) { setMsg({ t: t("rl.added"), ok: true }); return; }
    const title = fields.find((f) => f.key === "title")?.value || (typeName + " " + docId.slice(0, 6));
    try {
      await cms.entries.update("api::release.release", String(rel.documentId ?? rel.id), { items: [...items, { contentType: uid, documentRef: docId, title }] });
      setMsg({ t: t("rl.added"), ok: true });
    } catch (e) {
      // on a Rust workspace a scheduled release publishes as the person who last changed it: someone who may not publish is told so
      setMsg({ t: e instanceof CmsError && e.status !== 502 ? e.message : "Cannot reach the backend.", ok: false });
    }
  }

  const mainAssistKey = (fields.find((f) => f.kind === "rich") ?? fields.find((f) => f.kind === "textarea") ?? fields[0])?.key;

  // anything typed, a file uploaded or a table changed that has not been saved
  const dirty = fields.some((f) => f.value !== f.initial) || media.some((m) => m.newId) || dsChanged;

  return {
    fields, loading, busy, msg, setMsg, meta, dirty,
    media, rels, uploadingKey, pickerKey, setPickerKey, upload, pick,
    review, revBusy, submitReview, releases, addToRelease, trBusy, trTarget, translate,
    delBusy, confirmDel, setConfirmDel, delAck, setDelAck, unpublishEntry, deleteEntry,
    fp, isDataset, ds, setDs,
    aiMenu, setAiMenu, aiBusyKey, aiAction, acceptField, undoField, setVal,
    save, publish,
  };
}
