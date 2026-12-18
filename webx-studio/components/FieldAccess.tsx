"use client";
import { useEffect, useState, useCallback } from "react";
import Icon from "./Icon";
import { useLang } from "./LangProvider";
import { useTenant } from "./TenantProvider";
import { cms, CmsError } from "@/lib/cms";

type Role = { id: number; name: string };
type CType = { uid: string; label: string };
const FP_UID = "api::field-policy.field-policy";
const SYS = new Set(["id", "documentId", "createdAt", "updatedAt", "publishedAt", "locale", "status", "createdBy", "updatedBy", "localizations"]);
const HIDE = new Set(["api::field-policy.field-policy", "api::audit-log.audit-log", "api::page-version.page-version", "api::ab-event.ab-event", "api::review.review", "api::release.release", "api::tenant.tenant", "api::block-type.block-type"]);

export default function FieldAccess() {
  const { t } = useLang();
  const { currentKey } = useTenant();
  const [roles, setRoles] = useState<Role[]>([]);
  const [types, setTypes] = useState<CType[]>([]);
  const [role, setRole] = useState("");
  const [ctype, setCtype] = useState("");
  const [fields, setFields] = useState<string[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [readonly, setReadonly] = useState<Set<string>>(new Set());
  const [policyId, setPolicyId] = useState<string | null>(null);
  // what the platform holds every workspace to for this role and type (rows that name no workspace): shown locked, changed by an operator only
  const [platform, setPlatform] = useState<{ hidden: Set<string>; readonly: Set<string> }>({ hidden: new Set(), readonly: new Set() });
  const [msg, setMsg] = useState<{ t: string; ok: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  // Whether this person may change the workspace's policies, asked of the server: the answer the Users and Roles screens go by (an
  // administrator by the one definition, or webx-control's own word), which is the check a save makes. Kept with the workspace it was
  // asked for. When it cannot be had, Save is offered as before and the server decides at the click.
  const [access, setAccess] = useState<{ tenant: string; may: boolean; why?: "sign-in" } | null>(null);

  useEffect(() => {
    cms.auth.listRoles().then((list) => setRoles(list.map((r) => ({ id: r.id, name: r.name })))).catch(() => {});
    cms.schema.listContentTypes().then((list) => {
      const filtered = list.filter((d) => !HIDE.has(d.uid));
      setTypes(filtered.map((d) => ({ uid: d.uid, label: d.name || d.uid.replace(/^api::/, "").replace(/\..*$/, "") })));
    }).catch(() => {});
  }, []);

  const loadFor = useCallback(async (rl: string, ct: string) => {
    if (!rl || !ct) { setFields([]); return; }
    setLoading(true); setMsg(null); setHidden(new Set()); setReadonly(new Set()); setPolicyId(null); setPlatform({ hidden: new Set(), readonly: new Set() });
    try {
      const { data: sample } = await cms.entries.list<any>(ct, { pageSize: 1 });
      const e = sample[0];
      const fs = e ? Object.keys(e).filter((k) => !SYS.has(k) && (typeof e[k] === "string" || typeof e[k] === "number" || typeof e[k] === "boolean" || e[k] == null)).slice(0, 40) : [];
      setFields(fs);
      // a workspace reads its own row and the platform's; an operator reads every workspace's, of which the one on screen is the one to change
      const { data: policies } = await cms.entries.list<any>(FP_UID, { pageSize: 100, filter: [{ field: "role", op: "eq", value: rl }, { field: "contentType", op: "eq", value: ct }] });
      const p = policies.find((x) => (x.tenantKey || "") === currentKey);
      if (p) { setPolicyId(p.documentId ?? p.id); setHidden(new Set(Array.isArray(p.hidden) ? p.hidden : [])); setReadonly(new Set(Array.isArray(p.readonly) ? p.readonly : [])); }
      if (currentKey) {
        const wide = policies.filter((x) => !x.tenantKey);
        setPlatform({
          hidden: new Set(wide.flatMap((x) => (Array.isArray(x.hidden) ? x.hidden : []))),
          readonly: new Set(wide.flatMap((x) => (Array.isArray(x.readonly) ? x.readonly : []))),
        });
      }
    } catch {} finally { setLoading(false); }
  }, [currentKey]);
  useEffect(() => { loadFor(role, ctype); }, [role, ctype, loadFor]);

  useEffect(() => {
    let current = true; // only the workspace still on screen is gone by
    if (!currentKey) return; // an operator with no workspace on screen: no one to ask for, and an operator may
    const answer = (may: boolean, why?: "sign-in") => { if (current) setAccess({ tenant: currentKey, may, why }); };
    fetch("/api/cms/auth/access?tenant=" + encodeURIComponent(currentKey))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => answer(j && typeof j.people === "boolean" ? j.people : true, j && j.why === "sign-in" ? "sign-in" : undefined))
      .catch(() => answer(true));
    return () => { current = false; };
  }, [currentKey]);
  const here = access && access.tenant === currentKey ? access : null;
  const mayChange = here ? here.may : true;

  function toggle(set: Set<string>, setter: (s: Set<string>) => void, f: string) { const n = new Set(set); if (n.has(f)) n.delete(f); else n.add(f); setter(n); }

  async function save() {
    if (!role || !ctype) return;
    // the workspace on screen: a member's own is stamped by the server whatever is sent; an operator's says which workspace's row this is
    const body: any = { role, contentType: ctype, hidden: [...hidden], readonly: [...readonly], ...(currentKey ? { tenantKey: currentKey } : {}) };
    try {
      if (policyId) await cms.entries.update(FP_UID, policyId, body);
      else { const e: any = await cms.entries.create(FP_UID, body); if (e?.documentId) setPolicyId(e.documentId); }
      setMsg({ t: t("fp.saved"), ok: true });
    } catch (e) {
      // an Author reads the policies and changes none: the server says no (403), which is not a backend that cannot be reached
      setMsg({ t: e instanceof CmsError ? (e.status === 403 ? t("fp.noadmin") : "Save failed (HTTP " + e.status + ")") : "Cannot reach the backend.", ok: false });
    }
  }

  return (
    <>
      <div className="vh"><div><h1>{t("nav.field-access")}</h1><p>{t("fp.sub")}</p></div></div>
      <div className="panel" style={{ padding: 16 }}>
        <div className="fp-pick">
          <label className="vb-fld" style={{ flex: 1 }}><span>{t("fp.role")}</span>
            <select className="vb-sel" style={{ width: "100%" }} value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="">{t("fp.pickrole")}</option>
              {roles.map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}
            </select></label>
          <label className="vb-fld" style={{ flex: 1 }}><span>{t("fp.ctype")}</span>
            <select className="vb-sel" style={{ width: "100%" }} value={ctype} onChange={(e) => setCtype(e.target.value)}>
              <option value="">{t("fp.picktype")}</option>
              {types.map((c) => <option key={c.uid} value={c.uid}>{c.label}</option>)}
            </select></label>
        </div>
        {role && ctype && (
          <>
            {loading && <div className="muted" style={{ padding: 12 }}>…</div>}
            {!loading && fields.length === 0 && <div className="muted" style={{ padding: 12 }}>{t("fp.nofields")}</div>}
            {!loading && fields.length > 0 && (
              <table className="tbl fp-tbl">
                <thead><tr><th>{t("fp.field")}</th><th style={{ width: 90, textAlign: "center" }}>{t("fp.hidden")}</th><th style={{ width: 90, textAlign: "center" }}>{t("fp.readonly")}</th></tr></thead>
                <tbody>
                  {fields.map((f) => {
                    const lockedHidden = platform.hidden.has(f), lockedReadonly = platform.readonly.has(f);
                    return (
                      <tr key={f}>
                        <td className="mono">{f}{(lockedHidden || lockedReadonly) && <span className="muted" title={t("fp.platform")}> <Icon name="lock" /></span>}</td>
                        <td style={{ textAlign: "center" }}><input type="checkbox" checked={hidden.has(f) || lockedHidden} onChange={() => toggle(hidden, setHidden, f)} disabled={lockedHidden || !mayChange} /></td>
                        <td style={{ textAlign: "center" }}><input type="checkbox" checked={readonly.has(f) || lockedReadonly} onChange={() => toggle(readonly, setReadonly, f)} disabled={hidden.has(f) || lockedHidden || lockedReadonly || !mayChange} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {(platform.hidden.size > 0 || platform.readonly.size > 0) && <div className="muted" style={{ marginTop: 10 }}><Icon name="lock" /> {t("fp.platform")}</div>}
            {/* a person who may not change the policies reads them and is not offered Save: a line says why */}
            {!mayChange && <div className="notice" data-testid="fp-admin-only" style={{ marginTop: 10 }}><Icon name="shield" /> {t(here?.why === "sign-in" ? "fp.signInControl" : "fp.noadmin")}</div>}
            <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 14 }}>
              {mayChange && <button className="btn btn--p" onClick={save}>{t("fp.save")}</button>}
              {msg && <span className={"toast-in " + (msg.ok ? "ok" : "bad")}>{msg.t}</span>}
            </div>
          </>
        )}
      </div>
      <div className="notice"><Icon name="shield" /> {t("fp.note")}</div>
    </>
  );
}
