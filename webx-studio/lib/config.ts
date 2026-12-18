// Central config — all values come from env so WebX Studio is backend-agnostic.
export const STRAPI_URL = process.env.STRAPI_URL || "http://localhost:1337";
export const WORDPRESS_URL = process.env.WORDPRESS_URL || "http://localhost:8081/wp-json";
export const SESSION_COOKIE = process.env.WEBX_SESSION_COOKIE || "webx_session";
export const SESSION_TTL = Number(process.env.WEBX_SESSION_TTL || 1800); // seconds
// Phase 6 — which engine THIS session's token authenticates against. Was a
// single global CMS_ENGINE env var (one engine for the whole deployment);
// engine is now a per-tenant field (strapi-cms's Tenant.engine), resolved at
// login time and carried in this cookie for the life of the session — see
// lib/strapi.ts's sessionEngine() and app/api/auth/login/route.ts.
export const ENGINE_COOKIE = process.env.WEBX_ENGINE_COOKIE || "webx_session_engine";
// refresh token (Strapi 5 rotating, single-use) — used to mint fresh access tokens
export const REFRESH_COOKIE = process.env.WEBX_REFRESH_COOKIE || "webx_refresh";
export const REFRESH_TTL = Number(process.env.WEBX_REFRESH_TTL || 60 * 60 * 24); // 24h
// Real per-user MFA (see lib/totp.ts + governance.ts's MFA functions) —
// after password verification succeeds for an MFA-enrolled account, the
// real Strapi token is kept here (short-lived, distinct cookie) instead
// of going straight into SESSION_COOKIE, until a correct code lands at
// /api/auth/mfa/verify-login and promotes it. The value is sealed
// (lib/mfaPending.ts, AES-256-GCM under STRAPI_INTERNAL_SECRET): the
// browser holds it and can't read, use or change it, whoever typed the
// password. Same httpOnly model as the real session cookie besides.
export const MFA_PENDING_COOKIE = process.env.WEBX_MFA_PENDING_COOKIE || "webx_mfa_pending";
export const MFA_PENDING_TTL = Number(process.env.WEBX_MFA_PENDING_TTL || 300); // 5 minutes
// SSO (Keycloak/OIDC) login-in-progress — the PKCE code_verifier + OAuth
// state get stashed here (short-lived, distinct cookie, httpOnly) between
// /api/auth/sso/login's redirect to the IdP and /api/auth/sso/callback's
// return leg. Same shape as MFA_PENDING_COOKIE above; longer TTL since the
// user authenticates at an external IdP (possibly with its own MFA) in
// between, not just types a 6-digit code.
// `__Host-` in production (C4 step 6 review): it holds a sign-in's PKCE verifier, state and nonce, and without the prefix another
// site of the same parent domain could set it (Domain=parent) and finish its own sign-in in someone else's browser.
export const SSO_PENDING_COOKIE = process.env.WEBX_SSO_PENDING_COOKIE || (process.env.NODE_ENV === "production" ? "__Host-webx_sso_pending" : "webx_sso_pending");
export const SSO_PENDING_TTL = Number(process.env.WEBX_SSO_PENDING_TTL || 600); // 10 minutes
// AES-256-GCM key (32 raw bytes, base64-encoded) for lib/crypto.ts —
// encrypts per-tenant Keycloak client secrets and JIT-provisioned shadow
// Strapi passwords at rest (see lib/cms/governance.ts's ssoLogin).
// Generate with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
export const WEBX_ENCRYPTION_KEY = process.env.WEBX_ENCRYPTION_KEY || "";
// AES-256-GCM key for wordpress/mu-plugins/pii-crypto.php's PII-at-rest
// encryption (complaint/application name/email/phone on WordPress-engine
// tenants, Phase 7) — read here only to DECRYPT on the way out to
// webx-studio's own UI (FormsInbox, etc); the WordPress side does its own
// encrypting on write. Deliberately a separate key from WEBX_ENCRYPTION_KEY
// above and from Strapi's own PII_ENCRYPTION_KEY (different security
// domain each) — must match the WordPress container's own WEBX_WP_PII_KEY
// exactly, or decryption fails with a bad-auth-tag error, not silent
// garbage.
export const WEBX_WP_PII_KEY = process.env.WEBX_WP_PII_KEY || "";
// Shared secret for governance.ts's internal cross-tenant ownership lookup
// (strapi-cms/src/api/internal) — must match Strapi's WEBX_INTERNAL_SECRET.
export const STRAPI_INTERNAL_SECRET = process.env.STRAPI_INTERNAL_SECRET || "";

// Phase 5 — release scheduler. Since /api/internal/releases/process-due is
// triggered by an external scheduler with no admin session, it logs in as
// a dedicated service account (see strapi-cms/src/seed/seed.ts's
// seedScheduler) rather than reading a session cookie.
export const STRAPI_SCHEDULER_EMAIL = process.env.STRAPI_SCHEDULER_EMAIL || "";
export const STRAPI_SCHEDULER_PASSWORD = process.env.STRAPI_SCHEDULER_PASSWORD || "";
export const WORDPRESS_SCHEDULER_USERNAME = process.env.WORDPRESS_SCHEDULER_USERNAME || "";
export const WORDPRESS_SCHEDULER_APP_PASSWORD = process.env.WORDPRESS_SCHEDULER_APP_PASSWORD || "";
// Shared secret the process-due route itself checks (X-Internal-Secret
// header) — the reverse direction of STRAPI_INTERNAL_SECRET above: something
// external calling INTO webx-studio, not webx-studio calling into Strapi.
export const WEBX_SCHEDULER_SECRET = process.env.WEBX_SCHEDULER_SECRET || "";

// SSO deprovisioning sync (lib/keycloakAdmin.ts, governance.ts's
// reconcileSsoDeprovisioning) — a Keycloak MASTER-REALM admin credential
// (the same one used to set up realms/clients by hand), not a per-tenant
// OIDC client secret, which grants no admin-API access. Global/broad by
// design for v1 — see the plan's own tradeoff note against a per-tenant
// scoped service account.
export const KEYCLOAK_URL = process.env.KEYCLOAK_URL || "";
export const KEYCLOAK_ADMIN = process.env.KEYCLOAK_ADMIN || "";
export const KEYCLOAK_ADMIN_PASSWORD = process.env.KEYCLOAK_ADMIN_PASSWORD || "";

// Stripe (Pro plan billing). STRIPE_SECRET_KEY was already referenced
// directly via process.env in app/api/billing/checkout/route.ts's own
// "is billing configured" check — centralized here, same as every other
// secret in this file. STRIPE_WEBHOOK_SECRET verifies
// app/api/webhooks/stripe/route.ts's inbound signature (Stripe's own
// per-endpoint signing secret, unrelated to any secret above). Enterprise
// is sales-assisted only — no Price ID for it, ever.
export const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
export const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || "";
export const STRIPE_PRICE_ID_PRO = process.env.STRIPE_PRICE_ID_PRO || "";
// NEXT_PUBLIC_* reaches the browser bundle (Stripe.js/Elements needs a
// publishable key client-side to tokenize card details — never the secret
// key above, which stays server-only).
export const STRIPE_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || "";

// C4 step 6 (docs/c4-identity-plan.md): signing in through webx-control, beside the engines' own sign-in. Off unless
// WEBX_CONTROL_IDENTITY is "both" (both ways in, for a workspace whose own mode in webx-control says so) or "control" (also
// refuses the old password sign-in to members of a workspace whose mode is "control"); needs WEBX_CONTROL_URL and
// WEBX_CONTROL_AUTH_TOKEN, the broker credential that only Studio holds (lib/startupChecks.ts refuses to start without them).
// The cookies: the access token (15 minutes, kept until the session's own end so an expired one leads to a refresh rather
// than to the sign-in page), the refresh token (only ever sent to /api/auth, never from another site), and the opaque id of a
// sign-in waiting for its second factor. `__Host-` and `__Secure-` in production, which also makes them HTTPS-only.
const PRODUCTION_COOKIES = process.env.NODE_ENV === "production";
export const CONTROL_ACCESS_COOKIE = PRODUCTION_COOKIES ? "__Host-webx_cs" : "webx_cs";
export const CONTROL_REFRESH_COOKIE = PRODUCTION_COOKIES ? "__Secure-webx_cr" : "webx_cr";
export const CONTROL_PENDING_COOKIE = PRODUCTION_COOKIES ? "__Host-webx_cp" : "webx_cp";
/** Where the refresh cookie is sent: the sign-in routes only. */
export const CONTROL_AUTH_PATH = "/api/auth";
