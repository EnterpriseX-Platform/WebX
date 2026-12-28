"use client";
import Icon from "./Icon";
import RichText from "./RichText";
import { useLang } from "./LangProvider";
import MediaLibrary from "./MediaLibrary";
import DatasetTable from "./DatasetTable";
import { AI_ACTIONS, isImageFile, labelize, mediaSrc, useEntryEditor, type EntryEditorProps } from "./entry/useEntryEditor";

// The drawer: Studio's own entry editor. What it does (loading, saving, publishing, review, release, translate, delete,
// the agent's changes, AI, media) is in entry/useEntryEditor.ts, which any other way of drawing an entry shares; this file is how
// the drawer draws it.
export default function EntryEditor(props: EntryEditorProps) {
  const { docId, locale, typeName, onClose } = props;
  const { t } = useLang();
  const {
    fields, loading, busy, msg, setMsg, meta, dirty, media, rels, uploadingKey, pickerKey, setPickerKey, upload, pick,
    review, revBusy, submitReview, releases, addToRelease, trBusy, trTarget, translate,
    delBusy, confirmDel, setConfirmDel, delAck, setDelAck, unpublishEntry, deleteEntry,
    fp, isDataset, ds, setDs, aiMenu, setAiMenu, aiBusyKey, aiAction, acceptField, undoField, setVal, save, publish,
  } = useEntryEditor(props);

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="drawer">
        <div className="ovhead">
          <div style={{ flex: 1 }}>
            <h2>{t("e.edit")} {typeName}</h2>
            <div className="meta">{docId}{locale ? " · " + locale : ""}</div>
            {props.localized && props.onLocale && (
              <div className="seg" role="group" aria-label={t("e.lang")} style={{ marginTop: 6, display: "inline-flex" }}>
                {["th", "en"].map((l) => (
                  <button type="button" key={l} className={(locale || "th") === l ? "on" : ""} aria-pressed={(locale || "th") === l}
                    onClick={() => { if (l === (locale || "th")) return; if (dirty) setMsg({ t: t("e.langdirty"), ok: false }); else props.onLocale?.(l); }}>{l.toUpperCase()}</button>
                ))}
              </div>
            )}
            {!loading && meta.missing && <div className="meta">{t("e.langmissing")}</div>}
          </div>
          <button className="ic-btn" onClick={onClose} aria-label={t("a11y.close")}><Icon name="close" /></button>
        </div>

        <div className="ovbody">
          {!loading && (
            <div className="ed-review">
              <Icon name="check" />
              {review ? <span>{t("rv.inwf")} <b>{t("rv.s_" + review.stage)}</b></span> : <span className="muted">{t("rv.sub")}</span>}
              {releases.length > 0 && (
                <select className="vb-sel" style={{ marginLeft: "auto", minWidth: 150 }} value="" aria-label={t("rl.addto")} onChange={(e) => { if (e.target.value) addToRelease(e.target.value); e.currentTarget.selectedIndex = 0; }}>
                  <option value="">{t("rl.addto")}</option>
                  {releases.map((r) => <option key={r.id} value={r.documentId ?? r.id}>{r.name}</option>)}
                </select>
              )}
              <button className="btn btn--g" style={releases.length > 0 ? {} : { marginLeft: "auto" }} onClick={translate} disabled={trBusy} title={t("tr.hint")}>
                <Icon name="spark" />{trBusy ? t("tr.translating") : t("tr.to") + " " + (trTarget === "th" ? "ไทย" : "EN")}
              </button>
              <button className="btn btn--g" onClick={submitReview} disabled={revBusy || review?.stage === "in_review"}>
                <Icon name="check" />{revBusy ? t("rv.submitting") : t("rv.submit")}
              </button>
            </div>
          )}
          {loading && <div className="muted">{t("e.loading")}</div>}
          {!loading && fields.length === 0 && <div className="muted">{t("e.noFields")}</div>}
          {fields.filter((f) => !fp.hidden.has(f.key)).map((f) => {
            const ro = fp.readonly.has(f.key);
            const lock = ro ? <span className="muted" style={{ fontWeight: 500 }}> · {t("e.locked")}</span> : null;
            const busy = aiBusyKey === f.key;
            const agentChanged = f.agentPrev !== undefined;
            return (
              <div className={"fld" + (ro ? " fld--ro" : "") + (agentChanged ? " fld--live" : "")} key={f.key} data-testid={"fld-" + f.key}>
                <div className="ai-row">
                  <label htmlFor={"fld-in-" + f.key} style={{ margin: 0, flex: 1 }}>{labelize(f.key)}{f.required ? <span aria-hidden="true"> *</span> : null}{lock}</label>
                  {!ro && (
                    <div className="ai-menu-wrap">
                      <button className="ai-chip" onClick={() => setAiMenu((m) => (m === f.key ? "" : f.key))} disabled={busy}>
                        <Icon name="spark" />{busy ? t("ai.working") : t("ai.btn")}
                      </button>
                      {aiMenu === f.key && (
                        <div className="ai-menu" onMouseLeave={() => setAiMenu("")}>
                          {AI_ACTIONS.map((a) => (
                            <button key={a.id} onClick={() => aiAction(f, a.instr)}>{t("ai." + a.id)}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                {f.options
                  ? (
                    <select id={"fld-in-" + f.key} data-testid={"field-" + f.key} value={f.value} onChange={(e) => setVal(f.key, e.target.value)} disabled={ro || busy} required={f.required} aria-label={labelize(f.key)}>
                      <option value="">{t("e.choose")}</option>
                      {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  )
                  : f.kind === "input"
                  ? <input id={"fld-in-" + f.key} data-testid={"field-" + f.key} value={f.value} onChange={(e) => setVal(f.key, e.target.value)} disabled={ro || busy} />
                  : f.kind === "rich"
                    ? <RichText value={f.value} onChange={(html) => setVal(f.key, html)} placeholder={labelize(f.key)} />
                    : <textarea id={"fld-in-" + f.key} data-testid={"field-" + f.key} value={f.value} onChange={(e) => setVal(f.key, e.target.value)} disabled={ro || busy} />}
                {agentChanged && (
                  <div className="fld-chg">
                    <b><Icon name="spark" />{t("ag.changedBy")}</b>
                    <button className="fld-chg-ok" onClick={() => acceptField(f.key)} data-testid={"agent-accept-" + f.key}>{t("ag.accept")}</button>
                    <button onClick={() => undoField(f.key)} data-testid={"agent-undo-" + f.key}>{t("ag.undo")}</button>
                  </div>
                )}
              </div>
            );
          })}

          {isDataset && ds && (
            <DatasetTable fields={ds.fields} rows={ds.rows} verified={ds.verified} onChange={setDs}
              readOnly={fp.readonly.has("rows")} />
          )}

          {media.map((m) => (
            <div className="fld" key={m.key}>
              <label>{labelize(m.key)}</label>
              <div className="ed-media">
                {m.url
                  ? (isImageFile(m.mime, m.url)
                    ? <img className="ed-img" src={mediaSrc(m.url)} alt="" />
                    : <a className="ed-img ed-file" href={mediaSrc(m.url)} target="_blank" rel="noreferrer"><Icon name="doc" /><span>{m.name || m.url.split("/").pop()}</span></a>)
                  : <div className="ed-img ed-img--none">{t("m.none")}</div>}
                <label className="btn btn--g" style={{ cursor: "pointer" }}>
                  <Icon name="img" />{uploadingKey === m.key ? t("m.uploading") : t("m.change")}
                  <input type="file" hidden disabled={uploadingKey !== ""}
                    onChange={(ev) => ev.target.files?.[0] && upload(m.key, ev.target.files[0])} />
                </label>
                <button type="button" className="btn btn--g" onClick={() => setPickerKey(m.key)}>
                  <Icon name="doc" />{t("m.browse")}
                </button>
              </div>
            </div>
          ))}

          {pickerKey && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 200 }}
              onClick={() => setPickerKey("")}>
              <div style={{ width: 720, maxWidth: "92vw", maxHeight: "80vh", overflow: "auto" }} onClick={(e) => e.stopPropagation()}>
                <MediaLibrary onPick={(asset) => pick(pickerKey, asset)} />
              </div>
            </div>
          )}

          {rels.map((r) => (
            <div className="fld" key={r.key}>
              <label>{labelize(r.key)}{/relat/i.test(r.key) ? "" : " · " + t("m.related")}</label>
              <div className="relchips">{r.items.map((it, i) => <span key={i} className="relchip">{it}</span>)}</div>
            </div>
          ))}
          {rels.length > 0 && <div className="muted" style={{ fontSize: 11 }}>{t("m.relnote")}</div>}

          <div className="fld" style={{ borderTop: "1px solid var(--line)", marginTop: 10, paddingTop: 12 }}>
            <label style={{ color: "var(--bad)" }}>{t("e.danger")}</label>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button className="btn btn--g" onClick={unpublishEntry} disabled={delBusy !== ""}><Icon name="eye" />{delBusy === "unpub" ? "…" : t("e.unpublish")}</button>
              <button className="btn btn--g" style={{ color: "var(--bad)", borderColor: "var(--bad)" }} onClick={() => { setDelAck(false); setConfirmDel(true); }} disabled={delBusy !== ""}><Icon name="trash" />{t("e.delete")}</button>
            </div>
            <div className="muted" style={{ fontSize: 11 }}>{t("e.dangerNote")}</div>
          </div>
        </div>

        <div className="ovfoot">
          <span className="sp">
            {msg ? <span className={"toast-in " + (msg.ok ? "ok" : "bad")}>{msg.t}</span> : t("e.draftNote")}
          </span>
          <button className="btn btn--g" onClick={onClose}>{t("e.cancel")}</button>
          <button className="btn btn--g" onClick={publish} disabled={busy !== ""}>
            <Icon name="spark" />{busy === "publish" ? t("e.publishing") : t("e.publish")}
          </button>
          <button className="btn btn--p" onClick={save} disabled={busy !== "" || loading}>
            {busy === "save" ? t("e.saving") : t("e.save")}
          </button>
        </div>
      </div>

      {confirmDel && (
        <div className="scrim" style={{ zIndex: 80, display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setConfirmDel(false)}>
          <div className="panel" style={{ maxWidth: 440, width: "90%" }} onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0, color: "var(--bad)" }}><Icon name="trash" /> {t("e.delTitle")}</h3>
            <p className="muted" style={{ marginTop: 0 }}>{t("e.delWarn")} <b style={{ color: "var(--ink, inherit)" }}>{fields.find((f) => f.key === "title")?.value || typeName + " " + docId.slice(0, 8)}</b></p>
            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "12px 0" }}>
              <input type="checkbox" checked={delAck} onChange={(e) => setDelAck(e.target.checked)} />
              {t("e.delAck")}
            </label>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button className="btn btn--g" onClick={() => setConfirmDel(false)} disabled={delBusy === "del"}>{t("e.cancel")}</button>
              <button className="btn btn--p" style={{ background: "var(--bad)", borderColor: "var(--bad)" }} disabled={!delAck || delBusy === "del"} onClick={deleteEntry}>
                <Icon name="trash" />{delBusy === "del" ? t("e.deleting") : t("e.delConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
