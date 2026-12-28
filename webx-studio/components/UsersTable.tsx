"use client";
import { useEffect, useRef, useState } from "react";
import Icon from "./Icon";
import { useLang } from "./LangProvider";
import { useTenant } from "./TenantProvider";
import { cms, CmsError, type AdminUser } from "@/lib/cms";
import { offerOf } from "@/lib/cms/signOnRules";

const lbl: any = { display: "block", fontSize: 12, color: "var(--muted)", margin: "10px 0 4px" };

type ManageableTenant = { key: string; name?: string; engine: "strapi" | "wordpress" };

export default function UsersTable() {
  const { t } = useLang();
  const { currentKey, onRust } = useTenant();
  const [manageable, setManageable] = useState<ManageableTenant[]>([]);
  const [pageTenant, setPageTenant] = useState(currentKey);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [confirmId, setConfirmId] = useState<any>(null);
  const [removingId, setRemovingId] = useState<any>(null);
  // C4 step 7: where webx-control keeps the workspace's people, each row shows their role there and an administrator changes it here
  const [customRoles, setCustomRoles] = useState<{ roleKey: string; name: string }[]>([]);
  const [roleBusy, setRoleBusy] = useState<string | null>(null);
  // webx-control's base roles this Studio gives (viewer only where Strapi checks the acting token, C4 step 8)
  const [baseRoles, setBaseRoles] = useState<string[]>(["admin", "editor", "author"]);
  const viaControl = users.some((u) => u.controlRole !== undefined);
  // Whether this person may add and remove people in the workspace picked: the server answers with the checks adding and removing make
  // themselves, and a button that would only answer 403 is not offered. The answer is kept with the workspace it was asked for, so a
  // workspace picked after it never goes by it (not known yet: the buttons are drawn and cannot be pressed). `why` is "sign-in" when
  // the only thing missing is the way the person signed in, where webx-control keeps the people
  const [access, setAccess] = useState<{ tenant: string; people: boolean; why?: string } | null>(null);
  const here = access && access.tenant === pageTenant ? access : null;
  const offer = offerOf(here ? here.people : null);

  // Keeps this page following the sidebar switcher by default, without
  // fighting a manual pick from the local workspace picker below (that one
  // reaches workspaces — WordPress-hosted ones — the sidebar switcher
  // deliberately never offers, since it doubles as the global content
  // engine selector and a WordPress tenant would break Content/Builder
  // pages there; Users & Roles has no such restriction).
  useEffect(() => { setPageTenant(currentKey); }, [currentKey]);

  useEffect(() => {
    fetch("/api/cms/tenants").then((r) => (r.ok ? r.json() : [])).then(setManageable).catch(() => {});
  }, []);

  // Only the latest load may set the list: an answer for the workspace picked before (slower, e.g. the first call to a
  // route the dev server still compiles) arriving after the one picked now would show that workspace's people under this
  // one's name, and Remove acts on the workspace picked now
  const loadSeq = useRef(0);
  async function load() {
    if (!pageTenant) return;
    const seq = ++loadSeq.current;
    setLoading(true); setErr(""); setConfirmId(null);
    try {
      const list = await cms.auth.listUsers(pageTenant);
      if (seq === loadSeq.current) setUsers(list);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      if (e instanceof CmsError && e.status === 403) setErr(t("c.noPerm"));
      else if (e instanceof CmsError) setErr("Could not load users (HTTP " + e.status + ").");
      else setErr("Cannot reach the backend.");
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }

  useEffect(() => {
    let current = true; // the workspace's roles, likewise only while it is still the one picked
    load();
    if (pageTenant) {
      // when this cannot be asked the buttons are offered: the server decides on every click
      const answer = (people: boolean, why?: string) => { if (current) setAccess({ tenant: pageTenant, people, why }); };
      fetch("/api/cms/auth/access?tenant=" + encodeURIComponent(pageTenant))
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => answer(j && typeof j.people === "boolean" ? j.people : true, j && j.why === "sign-in" ? "sign-in" : undefined))
        .catch(() => answer(true));
      fetch("/api/cms/roles?tenant=" + encodeURIComponent(pageTenant)).then((r) => (r.ok ? r.json() : [])).then((list) => { if (current) setCustomRoles(Array.isArray(list) ? list : []); }).catch(() => {});
      cms.auth.listRoles(pageTenant).then((rs) => {
        const ids = rs.map((r) => String(r.id)).filter((id) => ["admin", "editor", "author", "viewer"].includes(id));
        if (current && ids.length) setBaseRoles(ids);
      }).catch(() => {});
    }
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageTenant]);

  async function changeRole(u: AdminUser, value: string) {
    const custom = value.startsWith("custom:") ? value.slice("custom:".length) : null;
    setRoleBusy(u.email); setErr("");
    try {
      await cms.auth.setRole(pageTenant, u.email, { role: custom ? "editor" : value, customRole: custom });
      await load();
    } catch (e) {
      setErr(e instanceof CmsError ? (e.message && !/^HTTP/.test(e.message) ? e.message : t("u.roleFail") + " (HTTP " + e.status + ")") : t("u.roleFail"));
    } finally { setRoleBusy(null); }
  }

  async function removeUser(u: AdminUser) {
    if (confirmId !== u.id) { setConfirmId(u.id); return; }
    setRemovingId(u.id); setConfirmId(null);
    try {
      await cms.auth.remove(pageTenant, { id: u.id, email: u.email });
      await load();
    } catch (e) {
      setErr(e instanceof CmsError ? (e.message && !/^HTTP|failed$/.test(e.message) ? e.message : t("u.removeFail") + " (HTTP " + e.status + ")") : t("u.removeFail"));
    } finally { setRemovingId(null); }
  }

  return (
    <>
      <div className="vh">
        <div><h1>{t("nav.users")}</h1><p>{t(onRust ? "u.subRust" : "u.sub")}</p></div>
        {offer.shown && (
          <button data-testid="add-user-btn" className="btn btn--p" onClick={() => setShowAdd(true)} disabled={!pageTenant || !offer.usable}><Icon name="plus" /> {t("u.add")}</button>
        )}
      </div>

      {!offer.shown && <div className="notice" data-testid="users-admin-only" style={{ marginBottom: 16 }}><Icon name="shield" /> {t(here && here.why === "sign-in" ? "u.signInControl" : "u.adminOnly")}</div>}

      {manageable.length > 1 && (
        <div className="panel" style={{ marginBottom: 16, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
            <span className="muted">{t("u.workspace")}</span>
            <select data-testid="users-workspace-picker" className="vb-sel" value={pageTenant} onChange={(e) => setPageTenant(e.target.value)}>
              {manageable.map((m) => (
                <option key={m.key} value={m.key}>{m.name || m.key}{m.engine === "wordpress" ? " (WordPress)" : ""}</option>
              ))}
            </select>
          </label>
          <span className="muted" style={{ fontSize: 12 }}>{t("u.workspaceHint")}</span>
        </div>
      )}

      {err && <div className="panel"><span className="badge b-warn"><span className="dot" />!</span><span className="muted" style={{ marginLeft: 10 }}>{err}</span></div>}

      {!err && (
        <div className="panel" style={{ padding: "8px 0", minHeight: 200 }}>
          {loading && <div className="muted" style={{ padding: 20 }}>{t("u.loading")}</div>}
          {!loading && (
            <table className="tbl">
              <thead><tr><th>{t("u.colUser")}</th><th>{t("u.colRole")}</th><th>{t("u.colStatus")}</th><th><span className="sr-only">{t("u.colActions")}</span></th></tr></thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} data-testid="user-row" data-email={u.email}>
                    <td>
                      <b>{[u.firstname, u.lastname].filter(Boolean).join(" ") || "—"}</b>
                      <div className="muted mono" style={{ fontSize: 11, marginTop: 3 }}>{u.email}</div>
                    </td>
                    <td>{viaControl ? (
                      <select data-testid="user-role" className="vb-sel" aria-label={t("u.roleOf").replace("{name}", [u.firstname, u.lastname].filter(Boolean).join(" ") || u.email)} disabled={roleBusy === u.email || !offer.usable}
                        value={u.customRole ? "custom:" + u.customRole : u.controlRole || ""} onChange={(e) => changeRole(u, e.target.value)}>
                        {baseRoles.map((r) => <option key={r} value={r}>{t("u.role." + r)}</option>)}
                        {u.controlRole && !baseRoles.includes(u.controlRole) && !u.customRole && <option value={u.controlRole} disabled>{u.controlRole}</option>}
                        {customRoles.length > 0 && (
                          <optgroup label={t("nav.roles")}>
                            {customRoles.map((r) => <option key={r.roleKey} value={"custom:" + r.roleKey}>{r.name}</option>)}
                          </optgroup>
                        )}
                      </select>
                    ) : (u.roles ?? []).map((r) => <span key={r} className="badge b-acc" style={{ marginRight: 6 }}>{r}</span>)}</td>
                    <td>{u.isActive
                      ? <span className="badge b-ok"><span className="dot" />{t("u.active")}</span>
                      : <span className="badge b-mut"><span className="dot" />{t("u.inactive")}</span>}</td>
                    <td style={{ textAlign: "right" }}>
                      {offer.shown && (
                        <button
                          data-testid="remove-user-btn"
                          className={"btn " + (confirmId === u.id ? "btn--p" : "btn--g")}
                          style={{ padding: "4px 10px", fontSize: 12 }}
                          disabled={removingId === u.id || !offer.usable}
                          onClick={() => removeUser(u)}
                        >
                          <Icon name="trash" /> {confirmId === u.id ? t("u.removeConfirm") : t("u.remove")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="notice"><Icon name="shield" /> {t(viaControl ? "u.noteControl" : "u.note")}</div>

      {showAdd && pageTenant && <AddUserModal tenantKey={pageTenant} onClose={() => setShowAdd(false)} onCreated={load} />}
    </>
  );
}

function AddUserModal({ tenantKey, onClose, onCreated }: { tenantKey: string; onClose: () => void; onCreated: () => void }) {
  const { t } = useLang();
  const [roles, setRoles] = useState<{ id: any; name: string }[]>([]);
  const [customRoles, setCustomRoles] = useState<{ roleKey: string; name: string }[]>([]);
  const [firstname, setFirstname] = useState("");
  const [lastname, setLastname] = useState("");
  const [email, setEmail] = useState("");
  const [roleId, setRoleId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [result, setResult] = useState<{ user: AdminUser; tempPassword: string | null } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    cms.auth.listRoles(tenantKey).then(setRoles).catch(() => {});
    fetch("/api/cms/roles?tenant=" + encodeURIComponent(tenantKey)).then((r) => (r.ok ? r.json() : [])).then((list) => setCustomRoles(Array.isArray(list) ? list : [])).catch(() => {});
  }, [tenantKey]);

  async function submit() {
    if (!firstname.trim() || !email.trim() || !roleId) { setErr(t("u.needFields")); return; }
    setBusy(true); setErr("");
    try {
      const r = await cms.auth.create(tenantKey, { firstname: firstname.trim(), lastname: lastname.trim(), email: email.trim(), roleId });
      setResult(r);
    } catch (e) {
      if (e instanceof CmsError) setErr(e.message && !/^HTTP|failed$/.test(e.message) ? e.message : t("u.createFail") + " (HTTP " + e.status + ")");
      else setErr("Cannot reach the backend.");
    } finally { setBusy(false); }
  }

  function copyPassword() {
    if (!result?.tempPassword) return;
    navigator.clipboard?.writeText(result.tempPassword).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  }

  function finish() {
    onCreated();
    onClose();
  }

  return (
    <div className="scrim" style={{ zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center" }} onClick={result ? undefined : onClose}>
      <div className="panel" style={{ maxWidth: 440, width: "92%" }} onClick={(e) => e.stopPropagation()}>
        {!result && (
          <>
            <h3 style={{ marginTop: 0 }}><Icon name="plus" /> {t("u.addTitle")}</h3>
            <p className="muted" style={{ marginTop: 0 }}>{t("u.addSub")}</p>
            {err && <div className="badge b-warn" style={{ display: "inline-flex", marginBottom: 8 }}><span className="dot" />{err}</div>}

            <label style={lbl}>{t("u.firstname")}</label>
            <input data-testid="new-user-firstname" className="rv-assignee" style={{ width: "100%" }} value={firstname} onChange={(e) => setFirstname(e.target.value)} autoFocus />

            <label style={lbl}>{t("u.lastname")}</label>
            <input data-testid="new-user-lastname" className="rv-assignee" style={{ width: "100%" }} value={lastname} onChange={(e) => setLastname(e.target.value)} />

            <label style={lbl}>{t("u.email")}</label>
            <input data-testid="new-user-email" className="rv-assignee" style={{ width: "100%" }} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@org.go.th" />

            <label style={lbl}>{t("u.role")}</label>
            <select data-testid="new-user-role" className="vb-sel" style={{ width: "100%" }} value={roleId} onChange={(e) => setRoleId(e.target.value)}>
              <option value="">{t("u.pickrole")}</option>
              <optgroup label={t("u.role")}>
                {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </optgroup>
              {customRoles.length > 0 && (
                <optgroup label={t("nav.roles")}>
                  {customRoles.map((r) => <option key={r.roleKey} value={"custom:" + r.roleKey}>{r.name}</option>)}
                </optgroup>
              )}
            </select>

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
              <button className="btn btn--g" onClick={onClose} disabled={busy}>{t("e.cancel")}</button>
              <button data-testid="create-user-submit" className="btn btn--p" onClick={submit} disabled={busy}>{busy ? t("u.creatingUser") : t("u.createBtn")}</button>
            </div>
          </>
        )}

        {result && (
          <>
            <h3 style={{ marginTop: 0 }}><Icon name="lock" /> {t("u.tempTitle")}</h3>
            <p className="muted" style={{ marginTop: 0 }} data-testid={result.tempPassword ? undefined : "no-temp-password"}>{t(result.tempPassword ? "u.tempSub" : "u.noPassword")}</p>
            {result.tempPassword && <div className="mono" style={{
              display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10,
              background: "var(--panel-2, rgba(255,255,255,0.06))", border: "1px solid var(--line, rgba(255,255,255,0.12))",
              borderRadius: 8, padding: "10px 12px", fontSize: 15, margin: "12px 0",
            }}>
              <span data-testid="temp-password">{result.tempPassword}</span>
              <button className="btn btn--g" style={{ padding: "4px 10px" }} onClick={copyPassword}>
                <Icon name={copied ? "check" : "copy"} /> {copied ? t("u.copied") : t("u.copy")}
              </button>
            </div>}
            <div className="badge b-warn" style={{ display: "inline-flex", marginBottom: 16 }}>
              <span className="dot" />{result.user.email}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button data-testid="temp-password-done" className="btn btn--p" onClick={finish}>{t("u.done")}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
