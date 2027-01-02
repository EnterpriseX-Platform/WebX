"use client";
import { useEffect, useState, useCallback } from "react";
import Icon from "./Icon";
import { useLang } from "./LangProvider";
import { cms, CmsError } from "@/lib/cms";
import { useAgentContext } from "./agent/useAgentContext";
import { OWN_APPROVAL_MESSAGE } from "@/lib/reviewRules";
import { dataUpdateLines, dataUpdateLocales, dataUpdateStale, dataUpdateWrite } from "@/lib/dataUpdate";

type Review = { id: number; documentId?: string; documentRef: string; contentType?: string; title?: string; stage: string; kind?: string; payload?: any; assignee?: string; requestedBy?: string; note?: string; history?: any[]; updatedAt?: string };
const RV_UID = "api::review.review";
const STAGES = ["in_review", "changes", "approved", "published"];
const shortType = (c?: string) => (c || "").replace(/^api::/, "").replace(/\.[^.]+$/, "");

export default function ReviewBoard() {
  const { t } = useLang();
  const [reviews, setReviews] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [me, setMe] = useState("admin");
  const [busy, setBusy] = useState<number | null>(null);
  const [flash, setFlash] = useState("");
  const [moveErr, setMoveErr] = useState("");

  // Read-only context — lets the panel show "Reviews board" as a context
  // chip while this page is open. No write handlers: submit_for_review
  // (lib/agent/tools.ts) already works regardless of which page is open,
  // and the agent has no tool that lists reviews.
  useAgentContext({ kind: "board" }, {}, []);

  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try {
      const { data } = await cms.entries.list<Review>(RV_UID, { sort: "updatedAt:DESC", pageSize: 200 });
      setReviews(data);
    } catch (e) {
      if (e instanceof CmsError && e.status === 403) setErr(t("c.noPerm"));
      else if (e instanceof CmsError) setErr("Could not load reviews (HTTP " + e.status + ").");
      else setErr("Cannot reach the backend.");
    }
    finally { setLoading(false); }
  }, [t]);
  useEffect(() => {
    load();
    cms.auth.me().then((u) => { if (u?.email) setMe(u.email); }).catch(() => {});
  }, [load]);

  async function move(rv: Review, to: string) {
    setBusy(rv.id); setMoveErr("");
    const hist = Array.isArray(rv.history) ? rv.history : [];
    const entry = { from: rv.stage, to, by: me, at: new Date().toISOString() };
    const id = String(rv.documentId ?? rv.id);
    try {
      // the card moves to Published only once the entry is: a refused publish (a required field left empty) leaves it where it is, and says why
      if (to === "published" && rv.contentType && rv.documentRef) {
        // a data update wrote every language of the dataset, so every language is published
        try { for (const loc of rv.kind === "data-update" ? dataUpdateLocales(rv.payload) : [undefined]) await cms.publish.publish(rv.contentType, rv.documentRef, loc ? { locale: loc } : undefined); }
        catch (e) {
          const why = e instanceof Error ? e.message.replace(/^.*\bfailed: /, "") : "";
          setMoveErr(t("rv.pubFailed").replace("{title}", String(rv.title || rv.documentRef)) + (why ? " (" + why + ")" : ""));
          return;
        }
      }
      await cms.entries.update(RV_UID, id, { stage: to, history: [...hist, entry] });
      await load();
    } catch (e) {
      // a review is approved by someone other than the person who filed it: the server refuses, and the board says so
      if (e instanceof CmsError && e.status === 403) setMoveErr(e.message === OWN_APPROVAL_MESSAGE ? t("rv.ownApproval") : t("rv.moveRefused").replace("{why}", e.message));
    } finally { setBusy(null); }
  }
  // Translation reviews: write the proposed fields into the target-locale entry
  // (creates/updates that locale's draft). Stays unpublished — a human publishes.
  async function applyTranslation(rv: Review) {
    const f = rv.payload?.fields, loc = rv.payload?.targetLocale;
    if (!f || !loc || !rv.contentType || !rv.documentRef) return;
    setBusy(rv.id); setFlash("");
    try {
      await cms.entries.update(rv.contentType, rv.documentRef, f, { locale: loc });
      const hist = Array.isArray(rv.history) ? rv.history : [];
      const id = String(rv.documentId ?? rv.id);
      await cms.entries.update(RV_UID, id, { stage: "approved", history: [...hist, { from: rv.stage, to: "applied:" + loc, by: me, at: new Date().toISOString() }] }).catch(() => {});
      setFlash(t("tr.applied").replace("{loc}", loc.toUpperCase()));
      await load();
    } catch (e) {
      if (e instanceof CmsError) setFlash("Apply failed (HTTP " + e.status + ").");
      else setFlash("Cannot reach the backend.");
    }
    finally { setBusy(null); }
  }

  // Data updates (lib/dataUpdate.ts): write the proposed rows into the dataset's draft in each language, as the person signed in.
  // The figures go in as not yet checked; the person compares them with the source and publishes.
  async function applyDataUpdate(rv: Review) {
    const write = dataUpdateWrite(rv.payload), locales = dataUpdateLocales(rv.payload);
    if (!write || !rv.contentType || !rv.documentRef) return;
    setBusy(rv.id); setFlash(""); setMoveErr("");
    try {
      // every language is checked before the first write, so an edit made in any of them since the importer compared is not overwritten
      for (const loc of locales) {
        const current = await cms.entries.get<any>(rv.contentType, rv.documentRef, { locale: loc }).catch(() => null);
        if (dataUpdateStale(rv.payload, current)) { setMoveErr(t("du.stale").replace("{title}", String(rv.title || rv.documentRef))); return; }
      }
      for (const loc of locales) await cms.entries.update(rv.contentType, rv.documentRef, write, { locale: loc });
      const hist = Array.isArray(rv.history) ? rv.history : [];
      const id = String(rv.documentId ?? rv.id);
      await cms.entries.update(RV_UID, id, { stage: "approved", history: [...hist, { from: rv.stage, to: "applied:" + locales.join(","), by: me, at: new Date().toISOString() }] }).catch(() => {});
      setFlash(t("du.applied").replace("{loc}", locales.map((l) => l.toUpperCase()).join(", ")));
      await load();
    } catch (e) {
      if (e instanceof CmsError) setMoveErr(t("du.failed").replace("{status}", String(e.status)));
      else setMoveErr("Cannot reach the backend.");
    }
    finally { setBusy(null); }
  }

  async function setAssignee(rv: Review, val: string) {
    if (val === (rv.assignee || "")) return;
    const id = String(rv.documentId ?? rv.id);
    try { await cms.entries.update(RV_UID, id, { assignee: val }); } catch {}
  }

  const actionsFor = (stage: string): { to: string; label: string; cls: string }[] => {
    switch (stage) {
      case "in_review": return [{ to: "approved", label: t("rv.approve"), cls: "ok" }, { to: "changes", label: t("rv.reqchanges"), cls: "warn" }];
      case "changes": return [{ to: "in_review", label: t("rv.resubmit"), cls: "acc" }];
      case "approved": return [{ to: "published", label: t("rv.publish"), cls: "ok" }, { to: "changes", label: t("rv.reqchanges"), cls: "warn" }];
      case "published": return [{ to: "in_review", label: t("rv.reopen"), cls: "mut" }];
      default: return [];
    }
  };

  return (
    <>
      <div className="vh">
        <div><h1>{t("nav.reviews")}</h1><p>{t("rv.sub")}</p></div>
        <div className="vh-act"><button className="btn btn--g" onClick={load}><Icon name="undo" />{t("al.refresh")}</button></div>
      </div>

      {err && <div className="panel"><span className="badge b-warn"><span className="dot" />!</span><span className="muted" style={{ marginLeft: 10 }}>{err}</span></div>}
      {moveErr && <div className="panel" role="alert"><span className="badge b-warn"><span className="dot" />!</span><span style={{ marginLeft: 10 }}>{moveErr}</span></div>}
      {flash && <div className="panel"><span className="badge b-ok"><Icon name="check" /></span><span style={{ marginLeft: 10 }}>{flash}</span></div>}

      {!err && (
        <div className="rv-board">
          {STAGES.map((st) => {
            const items = reviews.filter((r) => r.stage === st);
            return (
              <div className="rv-col" key={st}>
                <div className="rv-colh"><span className={"rv-dot s-" + st} />{t("rv.s_" + st)}<span className="rv-count">{items.length}</span></div>
                <div className="rv-cards">
                  {!loading && items.length === 0 && <div className="rv-empty">{t("rv.empty")}</div>}
                  {items.map((rv) => (
                    <div className="rv-card" key={rv.id}>
                      <b>{rv.title || rv.documentRef}</b>
                      <div className="rv-cmeta"><span className="mono">{shortType(rv.contentType)}</span>{rv.kind === "translation" ? <span className="badge b-acc" style={{ marginLeft: 6 }}><Icon name="spark" />{t("tr.badge").replace("{loc}", String(rv.payload?.targetLocale || "").toUpperCase())}</span> : null}{rv.kind === "data-update" ? <span className="badge b-acc" style={{ marginLeft: 6 }}>{t("du.badge")}</span> : null}{rv.requestedBy ? <span className="muted"> · {rv.requestedBy}</span> : null}</div>
                      {rv.note ? <div className="rv-note">{rv.note}</div> : null}
                      {rv.kind === "data-update" ? <DataUpdateDetail rv={rv} /> : null}
                      <input className="rv-assignee" placeholder={t("rv.assignee")} defaultValue={rv.assignee || ""} onBlur={(e) => setAssignee(rv, e.target.value)} />
                      <div className="rv-actions">
                        {rv.kind === "translation" && rv.payload?.fields ? (
                          <button className="rv-btn ok" disabled={busy === rv.id} onClick={() => applyTranslation(rv)}>{t("tr.apply").replace("{loc}", String(rv.payload?.targetLocale || "").toUpperCase())}</button>
                        ) : null}
                        {/* a data update is approved by applying it: approving it alone would publish the dataset as it was */}
                        {rv.kind === "data-update" && rv.stage === "in_review" && dataUpdateWrite(rv.payload) ? (
                          <button className="rv-btn ok" disabled={busy === rv.id} onClick={() => applyDataUpdate(rv)}>{t("du.apply")}</button>
                        ) : null}
                        {actionsFor(rv.stage).filter((a) => !(rv.kind === "data-update" && rv.stage === "in_review" && a.to === "approved")).map((a) => (
                          <button key={a.to} className={"rv-btn " + a.cls} disabled={busy === rv.id} onClick={() => move(rv, a.to)}>{a.label}</button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="notice"><Icon name="shield" /> {t("rv.note")}</div>
    </>
  );
}

// What a data update would change and where the figures come from, on its card (the rules: lib/dataUpdate.ts).
function DataUpdateDetail({ rv }: { rv: Review }) {
  const { t } = useLang();
  const { lines, more } = dataUpdateLines(rv.payload);
  const src = rv.payload?.source || {};
  const notes: string[] = Array.isArray(rv.payload?.notes) ? rv.payload.notes : [];
  return (
    <div className="rv-note">
      {lines.length ? <ul style={{ margin: "4px 0", paddingLeft: 18 }}>{lines.map((l, i) => <li key={i} className="mono" style={{ fontSize: 12 }}>{l}</li>)}</ul> : null}
      {more ? <div className="muted">{t("du.more").replace("{n}", String(more))}</div> : null}
      {src.name || src.file ? (
        <div className="muted" style={{ marginTop: 4 }}>
          {t("du.source")}: {src.url ? <a href={String(src.url)} target="_blank" rel="noreferrer noopener">{String(src.name || src.url)}</a> : String(src.name || "")}
          {src.file ? <> · <span className="mono">{String(src.file)}</span></> : null}
          {src.sha256 ? <> · <span className="mono" title={String(src.sha256)}>SHA-256 {String(src.sha256).slice(0, 12)}…</span></> : null}
          {src.fetchedAt ? <> · {String(src.fetchedAt).slice(0, 10)}</> : null}
        </div>
      ) : null}
      {notes.length ? <ul style={{ margin: "4px 0", paddingLeft: 18 }}>{notes.slice(0, 6).map((n, i) => <li key={i}>{n}</li>)}</ul> : null}
    </div>
  );
}
