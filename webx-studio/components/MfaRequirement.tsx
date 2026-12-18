"use client";
// Workspace-admin-only: require every admin in this workspace to turn on
// two-factor authentication. Off by default (see governance.ts's own
// saveMfaRequirement/mfaEnforcementStatus) — this component only ever shows
// up for a workspace administrator (the one definition adding a person asks:
// docs/administrators.md), the very check the save call enforces server-side.
// What it does is in security/useMfaRequirement.ts; this file draws it.
import Icon from "./Icon";
import { useMfaRequirement } from "./security/useMfaRequirement";

export default function MfaRequirement() {
  const { t, s, busy, err, toggle, deadline } = useMfaRequirement();

  if (!s || !s.isAdmin) return null;

  return (
    <div className="panel" style={{ marginBottom: 16 }} data-testid="mfa-requirement">
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
        <Icon name="shield" />
        <h3 style={{ margin: 0 }}>{t("sec.req.title")}</h3>
      </div>
      <p className="muted" style={{ marginTop: 0 }}>{t("sec.req.desc")}</p>

      {s.ssoEnabled ? (
        <div className="badge b-mut" style={{ display: "inline-flex" }}><span className="dot" />{t("sec.req.sso")}</div>
      ) : (
        <>
          <div className="badge" style={{ display: "inline-flex" }} data-testid="mfa-requirement-status">
            <span className="dot" />
            {s.mfaRequired ? t("sec.req.on").replace("{date}", deadline) : t("sec.req.off")}
          </div>
          {err && <p className="badge b-warn" style={{ marginTop: 10 }}><span className="dot" />{err}</p>}
          <div style={{ marginTop: 14 }}>
            <button className={"btn " + (s.mfaRequired ? "btn--g" : "btn--p")} onClick={toggle} disabled={busy} data-testid="mfa-requirement-toggle">
              {busy ? t("sec.req.saving") : t(s.mfaRequired ? "sec.req.disable" : "sec.req.enable")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
