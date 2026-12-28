"use client";
import { useEffect, useState, useCallback } from "react";
import Icon from "./Icon";
import ExportCsv from "@edition/ExportCsv";
import { useLang } from "./LangProvider";
import { cms, CmsError } from "@/lib/cms";
import { AUDIT_LOG_UID } from "./export/source";

type Log = { id: number; action?: string; contentType?: string; entryId?: string; adminEmail?: string; tenantKey?: string; at?: string; actor?: string; targetRef?: string; createdAt?: string };
const AL_UID = AUDIT_LOG_UID;
const shortType = (c?: string) => (c || "").replace(/^(api|webx)::/, "").replace(/\.[^.]+$/, "");
// webx-control's own rows (C4: sign-in, sessions, people, second factors): what ends or refuses access is a warning, a sign-in
// or a second factor turned on is good, an account made or linked is new
const CONTROL_WARN = new Set(["sign_in_refused", "refresh_reuse", "revoke", "engine_token_refused", "user_removed", "workspace_removed", "mfa_disabled", "mfa_reset", "mfa_failed", "mfa_locked", "workspace_identity_removed"]);
const CONTROL_OK = new Set(["sign_in", "mfa_enabled"]);
const CONTROL_NEW = new Set(["user_provisioned", "identity_linked", "user_created"]);
const CONTROL_ACTIONS = [
  "sign_in", "sign_in_refused", "sign_in_mfa_pending", "identity_linked", "user_provisioned", "refresh_reuse", "logout", "revoke", "session_switch",
  "engine_token_job", "engine_token_refused", "user_created", "user_saved", "user_removed", "identities_saved", "workspace_identity_saved",
  "workspace_identity_removed", "workspace_removed", "mfa_enabled", "mfa_disabled", "mfa_enrolment_started", "mfa_imported", "mfa_reset",
  "mfa_failed", "mfa_locked", "mfa_recovery_used",
];
const badgeOf = (a?: string) =>
  a && CONTROL_WARN.has(a) ? "b-warn" : a && CONTROL_OK.has(a) ? "b-ok" : a && CONTROL_NEW.has(a) ? "b-acc" :
  a === "delete" || a === "remove_user" || a === "mfa_disable" || a === "security_mfa_require_disable" || a === "delete_api_token" || a === "custom_role_delete" || a === "custom_role_unassign" || a === "sso_deprovisioned" || a === "sso_require_disable" || a === "sso_autocreate_disable" ? "b-warn"
  : a === "publish" || a === "mfa_enable" || a === "security_mfa_require_enable" || a === "sso_reprovisioned" || a === "sso_require_enable" || a === "sso_autocreate_enable" ? "b-ok"
  : a === "create" || a === "create_user" || a === "signup" || a === "create_api_token" || a === "sso_jit_provision" || a === "custom_role_create" || a === "custom_role_assign" ? "b-acc"
  : "b-mut";

export default function AuditLog() {
  const { t, lang } = useLang();
  const [logs, setLogs] = useState<Log[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try {
      const { data } = await cms.entries.list<Log>(AL_UID, { sort: "createdAt:DESC", pageSize: 100 });
      setLogs(data);
    } catch (e) {
      if (e instanceof CmsError && e.status === 403) setErr(t("c.noPerm"));
      else if (e instanceof CmsError) setErr("Could not load logs (HTTP " + e.status + ").");
      else setErr("Cannot reach the backend.");
    }
    finally { setLoading(false); }
  }, [t]);
  useEffect(() => { load(); }, [load]);

  const fmt = (iso?: string) => { if (!iso) return ""; try { return new Date(iso).toLocaleString(lang === "th" ? "th-TH" : "en-GB", { dateStyle: "medium", timeStyle: "short" }); } catch { return iso; } };
  const actions = ["create", "update", "publish", "unpublish", "delete", "create_user", "remove_user", "rebuild_public_site", "signup", "mfa_enable", "mfa_disable", "security_mfa_require_enable", "security_mfa_require_disable", "create_api_token", "delete_api_token", "sso_config_update", "sso_jit_provision", "sso_deprovisioned", "sso_reprovisioned", "sso_require_enable", "sso_require_disable", "sso_autocreate_enable", "sso_autocreate_disable", "custom_role_create", "custom_role_update", "custom_role_delete", "custom_role_assign", "custom_role_unassign", ...CONTROL_ACTIONS];
  const shown = filter ? logs.filter((l) => l.action === filter) : logs;

  return (
    <>
      <div className="vh">
        <div><h1>{t("nav.audit")}</h1><p>{t("al.sub")}</p></div>
        <div className="vh-act">
          <select className="vb-sel" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={t("al.action")}>
            <option value="">{t("al.all")}</option>
            {actions.map((a) => <option key={a} value={a}>{t("al.a_" + a)}</option>)}
          </select>
          <button className="btn btn--g" onClick={load}><Icon name="undo" />{t("al.refresh")}</button>
          <ExportCsv
            disabled={loading || !!err || shown.length === 0}
            source={{ kind: "audit", uid: AL_UID, label: "", query: { sort: "createdAt:DESC", filter: filter ? [{ field: "action", op: "eq", value: filter }] : undefined } }}
          />
        </div>
      </div>

      {err && <div className="panel"><span className="badge b-warn"><span className="dot" />!</span><span className="muted" style={{ marginLeft: 10 }}>{err}</span></div>}

      {!err && (
        <div className="panel" style={{ padding: "8px 0", minHeight: 200 }} tabIndex={0} role="region" aria-label={t("nav.audit")}>
          {loading && <div className="muted" style={{ padding: 20 }}>{t("al.loading")}</div>}
          {!loading && shown.length === 0 && <div className="muted" style={{ padding: 20 }}>{t("al.empty")}</div>}
          {!loading && shown.length > 0 && (
            <table className="tbl">
              <thead><tr><th>{t("al.time")}</th><th>{t("al.actor")}</th><th>{t("al.action")}</th><th>{t("al.target")}</th></tr></thead>
              <tbody>
                {shown.map((l) => {
                  const tgt = l.entryId || l.targetRef || "";
                  return (
                    <tr key={l.id}>
                      <td className="muted mono" style={{ fontSize: 12, whiteSpace: "nowrap" }}>{fmt(l.at || l.createdAt)}</td>
                      <td><b>{l.adminEmail || l.actor || "—"}</b></td>
                      <td><span className={"badge " + badgeOf(l.action)}><span className="dot" />{t("al.a_" + l.action)}</span></td>
                      <td className="nowrap"><span className="mono" style={{ fontSize: 12 }} title={tgt ? String(tgt) : undefined}>{shortType(l.contentType)}{tgt ? <span className="muted"> {"·"} {String(tgt).length > 16 ? String(tgt).slice(0, 14) + "…" : String(tgt)}</span> : null}</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="notice"><Icon name="shield" /> {t("al.note")}</div>
    </>
  );
}
