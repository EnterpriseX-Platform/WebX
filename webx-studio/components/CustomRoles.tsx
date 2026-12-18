"use client";
import { Fragment, useEffect, useState, useCallback } from "react";
import Icon from "./Icon";
import { useLang } from "./LangProvider";
import { useTenant } from "./TenantProvider";
import { cms } from "@/lib/cms";
import { offerOf } from "@/lib/cms/signOnRules";
import type { AgentLevel } from "@/lib/agent/types";

type CType = { uid: string; label: string };
type Perm = { view?: boolean; create?: boolean; update?: boolean; delete?: boolean; publish?: boolean; embedCode?: boolean; hidden?: string[]; readonly?: string[] };
type Role = { roleKey: string; name: string; permissions: Record<string, Perm> };
// The reserved "__agent" key inside a role's own permissions object
// (governance.ts's resolveAgentPolicy reads it — see that file's own
// comment on why "__agent" can never collide with a real content-type uid,
// which is always "api::x.x" or "wp:x"). A role can only ever NARROW the
// workspace's own default level (clampAgentLevel — most-restrictive-wins),
// never widen it — the empty-string "inherit" option below is what leaves
// a role at the workspace default with no override at all.
const AGENT_LEVELS: AgentLevel[] = ["off", "read", "suggest", "draft", "draft_submit"];
const AGENT_LEVEL_KEY: Record<AgentLevel, string> = {
  off: "ag.levelOff", read: "ag.levelRead", suggest: "ag.levelSuggest", draft: "ag.levelDraft", draft_submit: "ag.levelDraft_submit",
};

const SYS = new Set(["id", "documentId", "createdAt", "updatedAt", "publishedAt", "locale", "status", "createdBy", "updatedBy", "localizations"]);
const ACTIONS: { key: keyof Perm; label: string }[] = [
  { key: "view", label: "View" }, { key: "create", label: "Create" }, { key: "update", label: "Update" },
  { key: "delete", label: "Delete" }, { key: "publish", label: "Publish" },
];
// The content types whose page-builder blocks can include a Custom Code
// block (raw HTML/CSS/JS) — governance.ts's create/update only enforces
// embedCode for these uids (see PAGE_LIKE_UIDS there), so the checkbox is
// only shown here. wp:page is a WordPress-backed page.
const PAGE_LIKE = new Set(["api::page.page", "api::landing.landing", "wp:page"]);

export default function CustomRoles() {
  const { t } = useLang();
  const { currentKey } = useTenant();
  const tenant = currentKey && currentKey !== "workspace" ? currentKey : "";

  const [roles, setRoles] = useState<Role[]>([]);
  const [types, setTypes] = useState<CType[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ t: string; ok: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  const [editingKey, setEditingKey] = useState<string | null>(null); // null while list-only; "" while creating new
  const [name, setName] = useState("");
  const [perms, setPerms] = useState<Record<string, Perm>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [fieldsByType, setFieldsByType] = useState<Record<string, string[]>>({});
  // "" = inherit the workspace default (no __agent key at all in the saved
  // permissions object) — kept separate from `perms` (a real content-type
  // uid never starts with "__") so the table above never has to special-case it.
  const [agentLevel, setAgentLevel] = useState<"" | AgentLevel>("");
  // Whether this person may change roles in the workspace picked: the server answers with the checks saving and deleting a role make
  // themselves, and a button that would only answer 403 is not offered (a role can still be opened to read). The answer is kept with
  // the workspace it was asked for, so a workspace picked after it never goes by it (not known yet: the buttons are drawn and cannot
  // be pressed). `why` is "sign-in" when only the way the person signed in is missing, where webx-control keeps the people
  const [access, setAccess] = useState<{ tenant: string; roles: boolean; why?: string } | null>(null);
  const here = access && access.tenant === tenant ? access : null;
  const offer = offerOf(here ? here.roles : null);
  const ro = !offer.usable; // the form is only for reading: nothing in it can be changed, and there is nothing to save

  const load = useCallback(async () => {
    if (!tenant) { setLoading(false); return; }
    setLoading(true);
    try {
      const [rolesRes, typesRes] = await Promise.all([
        fetch("/api/cms/roles?tenant=" + encodeURIComponent(tenant)).then((r) => (r.ok ? r.json() : [])),
        fetch("/api/cms/roles/content-types?tenant=" + encodeURIComponent(tenant)).then((r) => (r.ok ? r.json() : [])),
      ]);
      setRoles(Array.isArray(rolesRes) ? rolesRes : []);
      setTypes(Array.isArray(typesRes) ? typesRes : []);
    } catch {} finally { setLoading(false); }
  }, [tenant]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!tenant) return;
    let current = true;
    const answer = (roles: boolean, why?: string) => { if (current) setAccess({ tenant, roles, why }); };
    // when this cannot be asked the buttons are offered, as before: the server decides on every click
    fetch("/api/cms/auth/access?tenant=" + encodeURIComponent(tenant))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => answer(j && typeof j.roles === "boolean" ? j.roles : true, j && j.why === "sign-in" ? "sign-in" : undefined))
      .catch(() => answer(true));
    return () => { current = false; };
  }, [tenant]);

  function startCreate() { setEditingKey(""); setName(""); setPerms({}); setExpanded(null); setMsg(null); setAgentLevel(""); }
  function startEdit(r: Role) {
    setEditingKey(r.roleKey); setName(r.name);
    const { __agent, ...rest } = (r.permissions || {}) as any;
    setPerms(rest); setExpanded(null); setMsg(null);
    setAgentLevel(__agent && AGENT_LEVELS.includes(__agent.level) ? __agent.level : "");
  }
  function cancel() { setEditingKey(null); }

  function setAction(uid: string, key: keyof Perm, val: boolean) {
    setPerms((p) => ({ ...p, [uid]: { ...p[uid], [key]: val } }));
  }
  function toggleField(uid: string, list: "hidden" | "readonly", field: string) {
    setPerms((p) => {
      const cur = new Set(p[uid]?.[list] || []);
      if (cur.has(field)) cur.delete(field); else cur.add(field);
      return { ...p, [uid]: { ...p[uid], [list]: [...cur] } };
    });
  }

  async function expandRow(uid: string) {
    setExpanded(expanded === uid ? null : uid);
    if (fieldsByType[uid]) return;
    try {
      const { data } = await cms.entries.list<any>(uid, { pageSize: 1 });
      const e = data[0];
      const fs = e ? Object.keys(e).filter((k) => !SYS.has(k) && (typeof e[k] === "string" || typeof e[k] === "number" || typeof e[k] === "boolean" || e[k] == null)).slice(0, 40) : [];
      setFieldsByType((prev) => ({ ...prev, [uid]: fs }));
    } catch { setFieldsByType((prev) => ({ ...prev, [uid]: [] })); }
  }

  async function save() {
    if (!name.trim()) return;
    setSaving(true); setMsg(null);
    try {
      const url = editingKey ? `/api/cms/roles/${encodeURIComponent(editingKey)}?tenant=${encodeURIComponent(tenant)}` : `/api/cms/roles?tenant=${encodeURIComponent(tenant)}`;
      const permissions: Record<string, any> = { ...perms };
      if (agentLevel) permissions.__agent = { level: agentLevel };
      const r = await fetch(url, {
        method: editingKey ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, permissions }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg({ t: j.error || "Save failed", ok: false }); return; }
      setMsg({ t: t("cr.saved"), ok: true });
      setEditingKey(null);
      await load();
    } catch { setMsg({ t: "Cannot reach the backend.", ok: false }); }
    finally { setSaving(false); }
  }

  async function remove(roleKey: string) {
    setMsg(null);
    try {
      const r = await fetch(`/api/cms/roles/${encodeURIComponent(roleKey)}?tenant=${encodeURIComponent(tenant)}`, { method: "DELETE" });
      if (!r.ok) { const j = await r.json().catch(() => ({})); setMsg({ t: j.error || "Delete failed", ok: false }); return; }
      await load();
    } catch { setMsg({ t: "Cannot reach the backend.", ok: false }); }
  }

  return (
    <>
      <div className="vh">
        <div><h1>{t("nav.roles")}</h1><p>{t("cr.sub")}</p></div>
        {editingKey === null && offer.shown && (
          <div className="vh-act"><button className="btn btn--p" onClick={startCreate} disabled={!tenant || !offer.usable}><Icon name="lock" />{t("cr.new")}</button></div>
        )}
      </div>

      {!offer.shown && <div className="notice" data-testid="roles-admin-only" style={{ marginBottom: 16 }}><Icon name="shield" /> {t(here && here.why === "sign-in" ? "cr.signInControl" : "cr.adminOnly")}</div>}

      {msg && <div className="panel" style={{ marginBottom: 14 }}><span className={"badge " + (msg.ok ? "b-ok" : "b-warn")}><span className="dot" />{msg.ok ? "OK" : "!"}</span><span style={{ marginLeft: 10, color: msg.ok ? "var(--ok)" : "var(--bad)", fontWeight: 600 }}>{msg.t}</span></div>}

      {editingKey === null ? (
        loading ? (
          <div className="panel"><span className="muted">{t("cr.loading")}</span></div>
        ) : roles.length === 0 ? (
          <div className="panel"><span className="muted">{t("cr.none")}</span></div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {roles.map((r) => (
              <div key={r.roleKey} className="panel" style={{ display: "flex", alignItems: "center", gap: 14 }}>
                <div style={{ flex: 1 }}>
                  <b>{r.name}</b>
                  <div className="muted mono" style={{ fontSize: 12 }}>{r.roleKey} · {Object.keys(r.permissions || {}).length} {t("cr.typesConfigured")}</div>
                </div>
                {offer.shown ? (
                  <>
                    <button className="btn btn--g" onClick={() => startEdit(r)} disabled={!offer.usable}>{t("cr.edit")}</button>
                    <button className="btn btn--g" onClick={() => remove(r.roleKey)} disabled={!offer.usable}><Icon name="trash" />{t("cr.delete")}</button>
                  </>
                ) : (
                  <button className="btn btn--g" onClick={() => startEdit(r)}>{t("cr.view")}</button>
                )}
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="panel" style={{ padding: 16 }}>
          <label className="vb-fld" style={{ marginBottom: 14 }}>
            <span>{t("cr.name")}</span>
            <input className="rv-assignee" style={{ width: "100%" }} type="text" value={name} readOnly={ro} onChange={(e) => setName(e.target.value)} placeholder={t("cr.namePh")} />
          </label>

          <label className="vb-fld" style={{ marginBottom: 14, maxWidth: 320 }}>
            <span>{t("cr.agentLevel")}</span>
            <select className="vb-sel" style={{ width: "100%" }} value={agentLevel} disabled={ro} onChange={(e) => setAgentLevel(e.target.value as "" | AgentLevel)}>
              <option value="">{t("ag.levelInherit")}</option>
              {AGENT_LEVELS.map((lv) => <option key={lv} value={lv}>{t(AGENT_LEVEL_KEY[lv])}</option>)}
            </select>
            <small className="muted">{t("cr.agentLevelHint")}</small>
          </label>

          <table className="tbl">
            <thead>
              <tr>
                <th>{t("cr.contentType")}</th>
                {ACTIONS.map((a) => <th key={a.key} style={{ width: 70, textAlign: "center" }}>{a.label}</th>)}
                <th style={{ width: 90, textAlign: "center" }}>{t("cr.embedcode")}</th>
                <th style={{ width: 90 }} />
              </tr>
            </thead>
            <tbody>
              {types.map((ct) => {
                const p = perms[ct.uid] || {};
                const fields = fieldsByType[ct.uid] || [];
                return (
                  <Fragment key={ct.uid}>
                    <tr>
                      <td className="mono">{ct.label}</td>
                      {ACTIONS.map((a) => (
                        <td key={a.key} style={{ textAlign: "center" }}>
                          <input type="checkbox" checked={Boolean(p[a.key])} disabled={ro} onChange={(e) => setAction(ct.uid, a.key, e.target.checked)} />
                        </td>
                      ))}
                      <td style={{ textAlign: "center" }}>
                        {PAGE_LIKE.has(ct.uid) && (
                          <input type="checkbox" checked={Boolean(p.embedCode)} disabled={ro} onChange={(e) => setAction(ct.uid, "embedCode", e.target.checked)} title={t("cr.embedcodehint")} />
                        )}
                      </td>
                      <td>
                        <button type="button" className="btn btn--g" style={{ padding: "2px 8px", fontSize: 12 }} onClick={() => expandRow(ct.uid)}>
                          {expanded === ct.uid ? t("cr.hideFields") : t("cr.fields")}
                        </button>
                      </td>
                    </tr>
                    {expanded === ct.uid && (
                      <tr>
                        <td colSpan={ACTIONS.length + 3} style={{ background: "var(--panel-2, rgba(255,255,255,0.04))" }}>
                          {fields.length === 0 ? (
                            <div className="muted" style={{ padding: 8 }}>{t("fp.nofields")}</div>
                          ) : (
                            <table className="tbl" style={{ margin: "6px 0" }}>
                              <thead><tr><th>{t("fp.field")}</th><th style={{ width: 90, textAlign: "center" }}>{t("fp.hidden")}</th><th style={{ width: 90, textAlign: "center" }}>{t("fp.readonly")}</th></tr></thead>
                              <tbody>
                                {fields.map((f) => (
                                  <tr key={f}>
                                    <td className="mono">{f}</td>
                                    <td style={{ textAlign: "center" }}><input type="checkbox" checked={(p.hidden || []).includes(f)} disabled={ro} onChange={() => toggleField(ct.uid, "hidden", f)} /></td>
                                    <td style={{ textAlign: "center" }}><input type="checkbox" checked={(p.readonly || []).includes(f)} onChange={() => toggleField(ct.uid, "readonly", f)} disabled={ro || (p.hidden || []).includes(f)} /></td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>

          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
            <button type="button" className="btn btn--g" onClick={cancel} disabled={saving}>{t(ro ? "cr.back" : "e.cancel")}</button>
            {!ro && (
              <button type="button" className="btn btn--p" onClick={save} disabled={saving || !name.trim()}>{saving ? t("cr.saving") : t("cr.save")}</button>
            )}
          </div>
        </div>
      )}

      <div className="notice"><Icon name="shield" /> {t("cr.note")}</div>
    </>
  );
}
