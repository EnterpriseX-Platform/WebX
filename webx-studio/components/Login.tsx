"use client";
// Studio's sign-in page. What it does (the state, the calls, the messages) is in login/useSignIn.ts; this file draws it.
import { Suspense } from "react";
import Icon from "@/components/Icon";
import { ENGINES } from "@/components/login/messages";
import { useSignIn } from "@/components/login/useSignIn";

function Login() {
  const {
    orgOn, orgKey, setOrgKey, engine, pickEngine, cfg, email, setEmail, password, setPassword, err, busy,
    mfaStep, mfaCode, setMfaCode, ssoAvailable, ssoLoginHref, orgSignIn, submit, submitMfa,
  } = useSignIn();

  if (mfaStep) {
    return (
      <div className="auth">
        <form className="auth-card" onSubmit={submitMfa}>
          <div className="auth-logo">
            <div className="brand-mark">W</div>
            <div><h1>WebX <span className="gw">Studio</span></h1></div>
          </div>
          <p className="sub">Enter the 6-digit code from your authenticator app, or a recovery code.</p>
          <p className="auth-err">{err}</p>
          <div className="fld ic">
            <label htmlFor="mfaCode">Code</label>
            <Icon name="hash" />
            <input id="mfaCode" type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required
              value={mfaCode} onChange={(e) => setMfaCode(e.target.value)} placeholder="000000" />
          </div>
          <button className="btn btn--p" type="submit" disabled={busy}>
            {busy ? "Verifying…" : <>Verify <Icon name="arrow" className="ic-arrow" /></>}
          </button>
          <div className="auth-foot">
            <Icon name="shield" /> Two-factor authentication
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-logo">
          <div className="brand-mark">W</div>
          <div><h1>WebX <span className="gw">Studio</span></h1></div>
        </div>
        {orgOn && !ssoAvailable && (
          <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
            <div className="fld ic">
              <label htmlFor="orgKey">Workspace</label>
              <Icon name="lock" />
              <input id="orgKey" type="text" autoComplete="organization" value={orgKey}
                onChange={(e) => setOrgKey(e.target.value)} placeholder="acme" />
            </div>
            <button type="button" className="btn btn--p" onClick={orgSignIn} style={{ display: "flex", justifyContent: "center" }}>
              <Icon name="lock" /> Sign in with your organisation
            </button>
            <div className="sub" style={{ textAlign: "center" }}>or sign in with a password</div>
          </div>
        )}
        {ssoAvailable && (
          <>
            <a href={ssoLoginHref} className="btn btn--p" style={{ display: "flex", justifyContent: "center", marginBottom: 14 }}>
              <Icon name="lock" /> Continue with SSO
            </a>
            <div className="sub" style={{ textAlign: "center", marginBottom: 14 }}>or sign in with a password</div>
          </>
        )}
        <div className="auth-seg" role="tablist" aria-label="Backend">
          {ENGINES.map((e) => (
            <button key={e.id} type="button" role="tab" aria-selected={engine === e.id}
              onClick={() => pickEngine(e.id)}>
              {e.label}
            </button>
          ))}
        </div>
        <p className="sub">{cfg.sub}</p>
        <p className="auth-err">{err}</p>
        <div className="fld ic">
          <label htmlFor="email">{cfg.idLabel}</label>
          <Icon name={engine === "wordpress" ? "user" : "mail"} />
          <input id="email" type={cfg.idType} autoComplete="username" required value={email}
            onChange={(e) => setEmail(e.target.value)} placeholder={cfg.idPlaceholder} />
        </div>
        <div className="fld ic">
          <label htmlFor="password">{cfg.pwLabel}</label>
          <Icon name="lock" />
          <input id="password" type="password" autoComplete="current-password" required value={password}
            onChange={(e) => setPassword(e.target.value)} placeholder={cfg.pwPlaceholder} />
        </div>
        <button className="btn btn--p" type="submit" disabled={busy}>
          {busy ? "Signing in…" : <>Sign in <Icon name="arrow" className="ic-arrow" /></>}
        </button>
        <div className="auth-foot">
          <Icon name="shield" /> Secured with httpOnly session · token never touches the browser
        </div>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <Login />
    </Suspense>
  );
}
