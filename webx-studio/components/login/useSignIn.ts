"use client";
// What the sign-in page does, apart from how it looks: the state, the calls and what they answer. Studio's own page
// (components/Login.tsx) draws it, and another page can draw the same sign-in another way.
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { sameSitePath } from "@/lib/safePath";
import { ENGINES, OWN_ERRORS, SSO_ERRORS, type EngineId } from "./messages";

export function useSignIn() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const ssoTenant = searchParams.get("tenant") || "";
  const nextParam = searchParams.get("next") || "";
  // a sign-in through webx-control waiting for the person's code (app/api/auth/sso/callback): the code step straight away
  const controlMfa = searchParams.get("mfa") === "control";
  const [orgOn, setOrgOn] = useState(false);
  const [orgKey, setOrgKey] = useState(ssoTenant);
  const [engine, setEngine] = useState<EngineId>("strapi");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  // What `err` says, as a name a page in another language can translate: a key of SSO_ERRORS or of OWN_ERRORS. Empty when the
  // words came from the server, which are shown as they are.
  const [errKey, setErrKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [mfaStep, setMfaStep] = useState(controlMfa);
  const [mfaCode, setMfaCode] = useState("");
  const [ssoAvailable, setSsoAvailable] = useState(false);
  const [passwordOff, setPasswordOff] = useState(false);
  // the browser is on its way to the organisation's sign-in
  const [leaving, setLeaving] = useState(false);
  const cfg = ENGINES.find((e) => e.id === engine)!;

  const fail = (text: string, key = "") => { setErr(text); setErrKey(key); };

  useEffect(() => {
    const errParam = searchParams.get("error");
    if (errParam) {
      const known = Object.prototype.hasOwnProperty.call(SSO_ERRORS, errParam);
      fail(known ? SSO_ERRORS[errParam] : errParam, known ? errParam : "");
    }
  }, [searchParams]);

  // coming back (the browser's Back button can restore this page as it was) is not still on the way out
  useEffect(() => {
    const back = (e: PageTransitionEvent) => { if (e.persisted) setLeaving(false); };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);

  // whether this Studio offers signing in with an organisation's account through webx-control (WEBX_CONTROL_IDENTITY)
  useEffect(() => {
    fetch("/api/auth/sso/status").then((r) => (r.ok ? r.json() : null)).then((j) => setOrgOn(Boolean(j?.organisation))).catch(() => setOrgOn(false));
  }, []);
  function orgSignIn(e: { preventDefault(): void }) {
    e.preventDefault();
    const key = orgKey.trim().toLowerCase();
    if (!key) { fail(OWN_ERRORS.need_workspace, "need_workspace"); return; }
    setLeaving(true);
    window.location.assign("/api/auth/sso/login?tenant=" + encodeURIComponent(key) + (nextParam ? "&next=" + encodeURIComponent(nextParam) : ""));
  }

  useEffect(() => {
    if (!ssoTenant) { setSsoAvailable(false); setPasswordOff(false); return; }
    fetch("/api/auth/sso/status?tenant=" + encodeURIComponent(ssoTenant))
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { setSsoAvailable(Boolean(j?.enabled)); setPasswordOff(Boolean(j?.enabled && j?.passwordOff)); })
      .catch(() => { setSsoAvailable(false); setPasswordOff(false); });
  }, [ssoTenant]);

  const ssoLoginHref = "/api/auth/sso/login?tenant=" + encodeURIComponent(ssoTenant) + (nextParam ? "&next=" + encodeURIComponent(nextParam) : "");

  function pickEngine(id: EngineId) {
    setEngine(id);
    fail("");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); fail("");
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, engine }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.mfaRequired) { setMfaStep(true); setBusy(false); return; }
      if (r.ok) { router.replace("/dashboard"); router.refresh(); }
      else if (j.reason === "sso_required") { fail(SSO_ERRORS.sso_required, "sso_required"); setBusy(false); }
      else { fail(j.error || OWN_ERRORS.sign_in_failed, j.error ? "" : "sign_in_failed"); setBusy(false); }
    } catch { fail(OWN_ERRORS.unreachable, "unreachable"); setBusy(false); }
  }

  async function submitMfa(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); fail("");
    try {
      const r = await fetch("/api/auth/mfa/verify-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: mfaCode }),
      });
      if (r.ok) { router.replace(controlMfa ? (sameSitePath(nextParam, window.location.origin) ?? "/dashboard") : "/dashboard"); router.refresh(); }
      else {
        const j = await r.json().catch(() => ({}));
        // the workspace began to require single sign-on while the code was being asked for: back to the start, with the reason
        if (j.reason === "sso_required") { fail(SSO_ERRORS.sso_required, "sso_required"); setBusy(false); setMfaStep(false); return; }
        fail(j.error || OWN_ERRORS.verify_failed, j.error ? "" : "verify_failed"); setBusy(false);
        // the sign-in it was for is over (expired, or refused when decided again): start again
        if (controlMfa && r.status === 401 && j.reason) { setMfaStep(false); }
      }
    } catch { fail(OWN_ERRORS.unreachable, "unreachable"); setBusy(false); }
  }

  /** Leaves the code step for the start of the sign-in. */
  function backToStart() {
    setMfaStep(false); setMfaCode(""); fail("");
  }

  return {
    ssoTenant, orgOn, orgKey, setOrgKey, engine, pickEngine, cfg, email, setEmail, password, setPassword,
    err, errKey, busy, mfaStep, mfaCode, setMfaCode, ssoAvailable, passwordOff, ssoLoginHref, leaving, setLeaving,
    orgSignIn, submit, submitMfa, backToStart,
  };
}
