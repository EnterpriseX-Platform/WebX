"use client";
// What the account's security screen does, apart from how it looks: it reads whether a second factor is on, sets one up (a secret to
// enter in an authenticator app, a code that proves it works, and the recovery codes shown once) and turns it off again. Studio's own
// screen (Security.tsx) draws it, and another screen can draw the same account another way.
import { useEffect, useState } from "react";
import { useLang } from "../LangProvider";

export type SecurityStep = "loading" | "off" | "enrolling" | "recovery" | "on";

/** What each failure says when the server gave no words of its own. A screen that speaks another language chooses its own words by the code. */
export const SECURITY_FAULTS = {
  unreadable: "Cannot read your second factor's state just now.",
  start: "Could not start enrollment",
  code: "Incorrect code",
  unreachable: "Cannot reach the server",
  disable: "Could not disable",
} as const;
export type SecurityFault = keyof typeof SECURITY_FAULTS;

export function useSecurity(onEnabled?: () => void) {
  const { t, lang } = useLang();
  const [step, setStep] = useState<SecurityStep>("loading");
  const [err, setErr] = useState("");
  // set only when `err` is one of SECURITY_FAULTS' own sentences rather than the server's
  const [fault, setFault] = useState<SecurityFault | "">("");
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState("");
  const [otpauth, setOtpauth] = useState("");
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [disablePassword, setDisablePassword] = useState("");
  // C4 step 7: a person signed in through webx-control keeps their second factor there, and switches it off with a code, never a password
  const [viaControl, setViaControl] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  // Reminder when this workspace requires MFA and the caller hasn't enabled
  // it yet — same governance.ts call the app layout uses to decide whether
  // to block. Only fetched when relevant: an already-on account skips it
  // entirely (see the effect below).
  const [required, setRequired] = useState<{ deadline: string | null; overdue: boolean } | null>(null);

  /** The server's own words if it gave some, otherwise the fault's. */
  function fail(code: SecurityFault, said?: string) {
    setErr(said || SECURITY_FAULTS[code]);
    setFault(said ? "" : code);
  }
  function clearError() {
    setErr("");
    setFault("");
  }

  async function loadStatus() {
    try {
      const r = await fetch("/api/cms/mfa/status");
      const j = await r.json().catch(() => ({}));
      // an answer that is not one (signed out, the sign-in service down) is not "off" (C4 step 7 review)
      if (!r.ok) { fail("unreadable", j.error); return; }
      setStep(j.enabled ? "on" : "off");
      setViaControl(j.via === "control");
      if (!j.enabled) {
        const rr = await fetch("/api/cms/security/status").then((res) => (res.ok ? res.json() : null)).catch(() => null);
        if (rr?.required) setRequired({ deadline: rr.deadline, overdue: rr.overdue });
      }
    } catch { setStep("off"); }
  }
  useEffect(() => { loadStatus(); }, []);

  async function startEnroll() {
    setBusy(true); clearError();
    try {
      const r = await fetch("/api/cms/mfa/start", { method: "POST" });
      const j = await r.json();
      if (!r.ok) { fail("start", j.error); setBusy(false); return; }
      setSecret(j.secret); setOtpauth(j.otpauthUri); setStep("enrolling");
    } catch { fail("unreachable"); }
    setBusy(false);
  }

  async function confirmEnroll(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); clearError();
    try {
      const r = await fetch("/api/cms/mfa/confirm", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
      });
      const j = await r.json();
      if (!r.ok) { fail("code", j.error); setBusy(false); return; }
      setRecoveryCodes(j.recoveryCodes); setStep("recovery"); setCode(""); setRequired(null);
      // MFA is already active server-side at this point (confirmMfaEnrollment
      // already ran) — but onEnabled fires only once the user acknowledges
      // the recovery codes (the "Done" button, `finish` below), not here: a blocking
      // caller (Shell.tsx) unmounts this component the instant it fires, which
      // would yank the once-only recovery-codes screen away before it's seen.
    } catch { fail("unreachable"); }
    setBusy(false);
  }

  async function disable(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); clearError();
    try {
      const r = await fetch("/api/cms/mfa/disable", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(viaControl ? { code: disablePassword } : { password: disablePassword }),
      });
      const j = await r.json();
      if (!r.ok) { fail("disable", j.error); setBusy(false); return; }
      setDisablePassword(""); setStep("off");
      // webx-control ended the person's other sessions and, where the workspace requires a factor, may have ended this one too
      if (viaControl) window.location.reload();
    } catch { fail("unreachable"); }
    setBusy(false);
  }

  function copySecret() {
    navigator.clipboard?.writeText(secret).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  }

  function copyCodes() {
    navigator.clipboard?.writeText(recoveryCodes.join("\n")).then(() => { setCopiedCodes(true); setTimeout(() => setCopiedCodes(false), 1500); }).catch(() => {});
  }

  /** The recovery codes have been seen: the second factor is on, and whoever asked to be told is told now. */
  function finish() {
    setStep("on");
    onEnabled?.();
    if (viaControl) window.location.reload();
  }

  return {
    t, lang, step, err, fault, busy, secret, otpauth, code, setCode, recoveryCodes, disablePassword, setDisablePassword,
    viaControl, copied, copiedCodes, required, startEnroll, confirmEnroll, disable, copySecret, copyCodes, cancelEnroll: () => setStep("off"), finish,
  };
}
