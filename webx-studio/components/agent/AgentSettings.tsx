"use client";
// The workspace's own settings for the WebX Agent (its autonomy default,
// background jobs, schedules, the model) — GET/PUT /api/agent/policy?tenant=
// (governance.ts's getAgentPolicy/saveAgentPolicy; distinct from
// /api/agent/status, which resolves what the CURRENT caller can do — see
// AgentProvider's own comment on that split). Any member may read them; only
// the workspace's administrators may change them, and the read says which
// this person is (`mayChange`: the very checks a save makes). For everyone
// else the form shows what is set and can be neither pressed nor saved: the
// Save button is left out (not `hidden`: .btn's display would override it),
// and a line says why. The server decides again at every save.
import { useEffect, useState, useCallback } from "react";
import Icon from "../Icon";
import { useLang } from "../LangProvider";
import { useTenant } from "../TenantProvider";
import { offerOf } from "@/lib/cms/signOnRules";
import type { AgentLevel } from "@/lib/agent/types";

const LEVELS: AgentLevel[] = ["off", "read", "suggest", "draft", "draft_submit"];
const LEVEL_KEY: Record<AgentLevel, string> = {
  off: "ag.levelOff", read: "ag.levelRead", suggest: "ag.levelSuggest", draft: "ag.levelDraft", draft_submit: "ag.levelDraft_submit",
};
const LEVEL_DESC_KEY: Record<AgentLevel, string> = {
  off: "as.descOff", read: "as.descRead", suggest: "as.descSuggest", draft: "as.descDraft", draft_submit: "as.descDraftSubmit",
};

type Settings = {
  level: AgentLevel; tools?: string[]; contentTypes?: string[]; model?: string; local?: boolean;
  background?: boolean; schedules?: boolean;
  /** whether this person may change them, and (when not) whether it is the way they signed in that stands in the way */
  mayChange?: boolean; why?: "sign-in";
};

export default function AgentSettings() {
  const { t } = useLang();
  const { currentKey } = useTenant();
  const tenant = currentKey && currentKey !== "workspace" ? currentKey : "";

  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [level, setLevel] = useState<AgentLevel>("off");
  const [local, setLocal] = useState(false);
  const [model, setModel] = useState("");
  const [background, setBackground] = useState(false);
  const [schedules, setSchedules] = useState(false);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ t: string; ok: boolean } | null>(null);
  // whether this person may save (null: not known yet): the server says, with the checks a save makes itself; the form is editable for
  // those it lets through and shows what is set, as it is, to nobody else
  const [mayChange, setMayChange] = useState<boolean | null>(null);
  const [why, setWhy] = useState<"sign-in" | undefined>(undefined);
  const offer = offerOf(mayChange);

  const load = useCallback(async () => {
    if (!tenant) { setLoading(false); return; }
    setLoading(true); setErr(""); setMayChange(null);
    try {
      const r = await fetch("/api/agent/policy?tenant=" + encodeURIComponent(tenant));
      const j = await r.json().catch(() => null);
      if (!r.ok) { setErr(j?.error || ("HTTP " + r.status)); return; }
      const s = j as Settings;
      setLevel(LEVELS.includes(s.level) ? s.level : "off");
      setLocal(Boolean(s.local));
      setModel(s.model || "");
      setBackground(Boolean(s.background));
      setSchedules(Boolean(s.schedules));
      // when the answer is missing Save is offered, as before: the server decides at the click
      setMayChange(s.mayChange !== false); setWhy(s.why);
    } catch { setErr("Cannot reach the backend."); }
    finally { setLoading(false); }
  }, [tenant]);
  useEffect(() => { load(); }, [load]);

  async function save() {
    setSaving(true); setMsg(null);
    try {
      const r = await fetch("/api/agent/policy?tenant=" + encodeURIComponent(tenant), {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ level, local, model: model.trim() || undefined, background, schedules: background && schedules }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg({ t: j.error || "Save failed", ok: false }); return; }
      setMsg({ t: t("as.saved"), ok: true });
    } catch { setMsg({ t: "Cannot reach the backend.", ok: false }); }
    finally { setSaving(false); }
  }

  if (!tenant) return <div className="panel"><span className="muted">{t("as.noTenant")}</span></div>;
  if (loading) return <div className="panel"><span className="muted">{t("ag.loading")}</span></div>;
  if (err) return <div className="panel"><span className="badge b-warn"><span className="dot" />!</span><span style={{ marginLeft: 10 }}>{err}</span></div>;

  return (
    <div className="panel" style={{ maxWidth: 640 }}>
      <h3 style={{ marginTop: 0 }}>{t("as.title")}</h3>
      <p className="muted" style={{ marginTop: -6 }}>{t("as.sub")}</p>
      {!offer.shown && <div className="notice" data-testid="agent-settings-admin-only" style={{ marginBottom: 14 }}><Icon name="shield" /> {t(why === "sign-in" ? "as.signInControl" : "as.adminOnly")}</div>}

      {msg && <div className={"toast-in " + (msg.ok ? "ok" : "bad")} style={{ marginBottom: 12 }}>{msg.t}</div>}

      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 18 }}>
        {LEVELS.map((lv) => (
          <label key={lv} className={"as-level" + (level === lv ? " on" : "")} data-testid={"as-level-" + lv}>
            <input type="radio" name="agentLevel" checked={level === lv} disabled={!offer.usable} onChange={() => setLevel(lv)} />
            <span>
              <b>{t(LEVEL_KEY[lv])}</b>
              <small>{t(LEVEL_DESC_KEY[lv])}</small>
            </span>
          </label>
        ))}
        <label className="as-level as-level--off" aria-disabled="true">
          <input type="radio" disabled />
          <span><b style={{ textDecoration: "line-through" }}>{t("as.publish")}</b><small>{t("as.publishNote")}</small></span>
        </label>
      </div>

      <label className="vb-fld" style={{ marginBottom: 14 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="checkbox" checked={background} disabled={!offer.usable} onChange={(e) => setBackground(e.target.checked)} data-testid="as-background" />
          {t("as.background")}
        </span>
        <small className="muted">{t("as.backgroundHint")}</small>
      </label>

      <label className="vb-fld" style={{ marginBottom: 14, opacity: background ? 1 : 0.55 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="checkbox" checked={background && schedules} disabled={!background || !offer.usable} onChange={(e) => setSchedules(e.target.checked)} data-testid="as-schedules" />
          {t("as.schedules")}
        </span>
        <small className="muted">{t("as.schedulesHint")}</small>
      </label>

      <label className="vb-fld" style={{ marginBottom: 14 }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input type="checkbox" checked={local} disabled={!offer.usable} onChange={(e) => setLocal(e.target.checked)} />
          {t("as.local")}
        </span>
        <small className="muted">{t("as.localHint")}</small>
      </label>

      <label className="vb-fld" style={{ marginBottom: 18 }}>
        <span>{t("as.model")}</span>
        <input className="rv-assignee" style={{ width: "100%" }} value={model} onChange={(e) => setModel(e.target.value)} placeholder={t("as.modelPh")} disabled={local || !offer.usable} />
        <small className="muted">{t("as.modelHint")}</small>
      </label>

      {offer.shown && (
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button className="btn btn--p" onClick={save} disabled={saving || !offer.usable} data-testid="agent-settings-save">
            <Icon name="save" />{saving ? t("as.saving") : t("as.save")}
          </button>
        </div>
      )}
    </div>
  );
}
