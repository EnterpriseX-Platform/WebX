"use client";
// Custom icon uploads, listed and saved the way BlockTypeEditor.tsx does it: through Studio's governed route, which keeps them to the
// session's workspace on either engine (that file's listTypes says why it is not a raw read of Strapi's admin API), and published
// straight after a save that the engine kept as a draft (lib/cms/live-on-save.ts). Deliberately simpler than BlockTypeEditor: one
// upload field, no fieldsSchema/template builder.
import { useEffect, useState, type CSSProperties } from "react";
import Icon from "./Icon";
import { useLang } from "./LangProvider";
import { cms, CmsError } from "@/lib/cms";
import { publishIfKeptAsDraft } from "@/lib/cms/live-on-save";

export type CustomIcon = { docId: string; key: string; name: string; imageUrl?: string; tenantKey?: string };

const ICON_UID = "api::icon.icon";
const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const mediaSrc = (url: string) => (url.startsWith("http") ? url : "/api/strapi" + url);

export default function IconManager({ tenantKey, onClose, onSaved }: { tenantKey?: string; onClose: () => void; onSaved: () => void }) {
  const { t } = useLang();
  const [list, setList] = useState<CustomIcon[]>([]);
  const [cur, setCur] = useState<{ docId?: string; key: string; name: string; imageUrl?: string; newId?: number } | null>(null);
  const [tenantDoc, setTenantDoc] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState<{ t: string; ok: boolean } | null>(null);
  // the listed icons this person may not change, and those they may not delete (EntryList.cannot): an Author's view of the icons
  // someone else made, shown as they are, to use and not to change
  const [cannot, setCannot] = useState<{ update: string[]; delete: string[] }>({ update: [], delete: [] });

  const mapIcon = (e: any): CustomIcon => ({ docId: String(e.documentId ?? e.id), key: e.key, name: e.name, imageUrl: e.image?.url, tenantKey: e.tenant?.key });

  // the image comes filled in: Strapi's list fills a media field in at one level, and the Rust engine holds the whole file in it. An
  // Author reads every icon of the workspace, as the other roles do, and changes only those they made (strapi-cms
  // src/utils/acting-rules.ts, READ_WHOLE_WORKSPACE); the list also says which of them this person may not change or delete (`access`)
  const load = async () => {
    try {
      const listed = await cms.entries.list<any>(ICON_UID, { pageSize: 100, sort: "updatedAt:DESC", access: true });
      setList(listed.data.map(mapIcon));
      setCannot(listed.cannot ?? { update: [], delete: [] });
    } catch {}
  };
  useEffect(() => { load(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantKey]);
  useEffect(() => {
    if (!tenantKey) return;
    cms.entries.list("api::tenant.tenant", { pageSize: 1, filter: [{ field: "key", op: "eq", value: tenantKey }] })
      .then(({ data }) => { const tn = data[0]; if (tn) setTenantDoc(String((tn as any).documentId ?? (tn as any).id)); }).catch(() => {});
  }, [tenantKey]);

  async function uploadImage(file: File) {
    setUploading(true); setMsg(null);
    try {
      const asset = await cms.media.upload(file);
      setCur((c) => ({ ...(c as any), imageUrl: asset.url, newId: asset.id }));
    } catch { setMsg({ t: "Upload failed", ok: false }); }
    finally { setUploading(false); }
  }

  async function save() {
    if (!cur) return;
    const key = cur.key || slug(cur.name) || "icon-" + Math.random().toString(36).slice(2, 8);
    const body: any = { name: cur.name || key, key };
    if (cur.newId) body.image = cur.newId;
    if (tenantDoc && !cur.docId) body.tenant = tenantDoc;
    setSaving(true); setMsg(null);
    try {
      let saved: any;
      if (cur.docId) saved = await cms.entries.update(ICON_UID, cur.docId, body);
      else {
        if (!cur.newId) { setMsg({ t: "Upload an image first", ok: false }); setSaving(false); return; }
        saved = await cms.entries.create(ICON_UID, body);
      }
      const live = await publishIfKeptAsDraft(ICON_UID, saved);
      setMsg({ t: live ? t("bt.saved") : t("bt.saveddraft"), ok: true }); await load(); onSaved(); setCur(null);
    } catch (e) {
      // a 403: the engine keeps this icon from this person, as an Author's change of an icon someone else made
      if (e instanceof CmsError) setMsg({ t: e.status === 403 ? t("ic.notyours") : "Save failed (HTTP " + e.status + ")", ok: false });
      else setMsg({ t: "Cannot reach the backend.", ok: false });
    }
    finally { setSaving(false); }
  }

  async function remove(ic: CustomIcon) {
    setMsg(null);
    try { await cms.entries.remove(ICON_UID, ic.docId); await load(); onSaved(); if (cur?.docId === ic.docId) setCur(null); }
    catch (e) { setMsg({ t: e instanceof CmsError && e.status === 403 ? t("ic.notyours") : "Could not delete this icon.", ok: false }); }
  }

  // an icon this person may not change is shown as it is: its name takes no input and looks it (a disabled fieldset, dimmed, with no
  // frame of its own), no other picture is offered, and no Save
  const readOnly = Boolean(cur?.docId && cannot.update.includes(cur.docId));
  const lockStyle: CSSProperties = { border: 0, padding: 0, margin: 0, minWidth: 0, ...(readOnly ? { opacity: 0.72 } : {}) };

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className="bt-modal" role="dialog" aria-modal="true" aria-label={t("ic.manage")}>
        <div className="ovhead"><h3 style={{ flex: 1 }}>{t("ic.manage")}</h3><button className="ic-btn" onClick={onClose} aria-label={t("a11y.close")}><Icon name="close" /></button></div>
        <div className="bt-body">
          <aside className="bt-list">
            <button className="vb-add-btn" style={{ width: "100%", justifyContent: "center", marginBottom: 8 }} onClick={() => setCur({ key: "", name: "" })}><Icon name="plus" />{t("ic.new")}</button>
            {list.length === 0 && <div className="muted" style={{ fontSize: 11.5, padding: 8 }}>{t("ic.empty")}</div>}
            {list.map((ic) => (
              <button key={ic.docId} className={"ctype" + (cur?.docId === ic.docId ? " on" : "")} onClick={() => setCur({ docId: ic.docId, key: ic.key, name: ic.name, imageUrl: ic.imageUrl })}>
                {ic.imageUrl ? <img src={mediaSrc(ic.imageUrl)} alt="" style={{ width: 16, height: 16, objectFit: "contain" }} /> : <Icon name="img" />}
                <span>{ic.name}</span>
                {cannot.update.includes(ic.docId) && <span role="img" aria-label={t("ic.readonly")} title={t("ic.readonly")} style={{ marginLeft: "auto", display: "inline-flex", opacity: 0.55 }}><Icon name="lock" /></span>}
              </button>
            ))}
          </aside>

          <div className="bt-form">
            {!cur ? <div className="muted" style={{ padding: 30, textAlign: "center" }}>{t("ic.empty")}</div> : (
              <>
                {readOnly && <div className="muted" role="note" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 10 }}><Icon name="lock" />{t("ic.readonly")}</div>}
                <fieldset disabled={readOnly} style={lockStyle}>
                <div className="fld"><label>{t("bt.name")}</label><input value={cur.name} onChange={(e) => setCur((c) => ({ ...(c as any), name: e.target.value }))} placeholder="Handshake, Ambulance…" /></div>
                <div className="fld">
                  <label>{t("ic.image")}</label>
                  <div className="ed-media">
                    {cur.imageUrl ? <img className="ed-img" src={mediaSrc(cur.imageUrl)} alt="" /> : <div className="ed-img ed-img--none">{t("m.none")}</div>}
                    {!readOnly && (
                      <label className="btn btn--g" style={{ cursor: "pointer" }}>
                        <Icon name="img" />{uploading ? t("m.uploading") : t("m.change")}
                        <input type="file" accept="image/*" hidden disabled={uploading} onChange={(ev) => ev.target.files?.[0] && uploadImage(ev.target.files[0])} />
                      </label>
                    )}
                  </div>
                </div>
                </fieldset>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6, flexWrap: "wrap" }}>
                  {!readOnly && <button className="btn btn--p" onClick={save} disabled={saving || !cur.name.trim()}>{saving ? t("bt.saving") : t("bt.save")}</button>}
                  {cur.docId && !cannot.delete.includes(cur.docId) && <button className="btn btn--g" style={{ color: "var(--bad)", borderColor: "var(--bad)" }} onClick={() => remove(list.find((x) => x.docId === cur.docId)!)}><Icon name="trash" />{t("e.delete")}</button>}
                  {msg && <span className={"toast-in " + (msg.ok ? "ok" : "bad")}>{msg.t}</span>}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
