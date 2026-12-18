"use client";
// Workspace-admin-only: require every admin in this workspace to turn on
// two-factor authentication. Off by default (see governance.ts's own
// saveMfaRequirement/mfaEnforcementStatus) — this only ever has something to show
// for a workspace administrator (the one definition adding a person asks:
// docs/administrators.md), the very check the save call enforces server-side.
// Studio's own card (MfaRequirement.tsx) draws it, and another screen can draw the same setting another way.
import { useEffect, useState } from "react";
import { useLang } from "../LangProvider";

export type RequirementSettings = { mfaRequired: boolean; mfaRequiredAt: string | null; graceDays: number; isAdmin: boolean; ssoEnabled: boolean };

/** What each failure says when the server gave no words of its own. A screen that speaks another language chooses its own words by the code. */
export const REQUIREMENT_FAULTS = {
  save: "Save failed",
  backend: "Cannot reach the backend.",
} as const;
export type RequirementFault = keyof typeof REQUIREMENT_FAULTS;

export function useMfaRequirement() {
  const { t, lang } = useLang();
  const [s, setS] = useState<RequirementSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // set only when `err` is one of REQUIREMENT_FAULTS' own sentences rather than the server's
  const [fault, setFault] = useState<RequirementFault | "">("");

  useEffect(() => {
    fetch("/api/cms/security").then((r) => (r.ok ? r.json() : null)).then(setS).catch(() => setS(null));
  }, []);

  async function toggle() {
    if (!s) return;
    const next = !s.mfaRequired;
    setBusy(true); setErr(""); setFault("");
    try {
      const r = await fetch("/api/cms/security", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mfaRequired: next }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(j.error || REQUIREMENT_FAULTS.save); setFault(j.error ? "" : "save"); setBusy(false); return; }
      setS((cur) => (cur ? { ...cur, mfaRequired: next, mfaRequiredAt: next ? (cur.mfaRequiredAt || new Date().toISOString()) : cur.mfaRequiredAt } : cur));
    } catch { setErr(REQUIREMENT_FAULTS.backend); setFault("backend"); }
    setBusy(false);
  }

  const deadline = s?.mfaRequiredAt
    ? new Date(Date.parse(s.mfaRequiredAt) + s.graceDays * 86_400_000).toLocaleDateString(lang === "th" ? "th-TH" : "en-GB", { dateStyle: "medium" })
    : "";

  return { t, lang, s, busy, err, fault, toggle, deadline };
}
