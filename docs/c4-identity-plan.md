# C4 identity: plan (reviewed 2026-11-30)

Status: written 2026-11-25. Step 0 (fixes that change who can sign in nowhere) was built on 2026-11-25, and steps 1 and 2 (token v2, keys,
credentials, sessions, in `webx-control` only, switched off, nothing calling them) on 2026-11-26, then steps 3 to 5 (workspace sign-in settings
with `mode`, the role catalogue and the copy from Strapi; MFA in webx-control; Studio's engine calls behind one module), none of which changes who
can sign in: every workspace is `legacy`. Step 6 (sign-in through webx-control beside the old session) was built on 2026-11-30, switched off and with every workspace `legacy`,
and reviewed on 2026-12-01; step 7 (a switched workspace's people, roles, SSO and MFA requirement kept in webx-control) was built on 2026-12-01 on
the user's go-ahead, still switched off, and reviewed the same day; step 8 (Strapi believes who is acting only from webx-control's signed
token) was built on 2026-12-01 on the user's go-ahead, off until Strapi has the engine credential; steps 9 and up are not started. A Studio session switch is security-critical
(`docs/target-architecture.md`, Risks), so no step that changes who can sign in to Studio started before this plan was reviewed. The user
answered the review on 2026-11-30: D16 to D23 (section 6) each take their recommendation, which is what steps 1 to 5 already follow, and the
14 rules added while building those steps are confirmed (end of section 6). The user gave the go-ahead for step 6 the same day. D10 (users, roles and OIDC
sign-in in webx-control, no passwords) and D11 (a short-lived signed token that Studio and every engine verify with a public key) are taken
as given.

**In short.** Today a person's identity is whatever the content engine says: Studio keeps Strapi's admin token (or a
WordPress application password) in a cookie and asks the engine who it is on every call. C4 replaces that, workspace by
workspace and behind switches, with OIDC sign-in, a session and signed tokens from webx-control, MFA kept there, and engine
calls made with a per-workspace service credential plus a short-lived signed "acting editor" token that the engine verifies.
Steps 1 to 5 change nothing for anyone, steps 6 and 7 add a second way in beside the old one, and step 11 removes it.

**How to read the references.** Every `file:line` was read for this plan, at commit `a5d7fc5` (`git show a5d7fc5:<path>`
reproduces it; the move of reviews and releases to the control plane, commit `196fc3c`, shifts `governance.ts` after line 183,
`webx-control/README.md` and `ci.yml`, and rewrites `app/api/ai/translate/route.ts:58`). What I could not check is marked
**unverified**; nothing was run. The session that integrated this plan re-read 20 of its references against `a5d7fc5` and all
matched: `ctl:854-862`, `gov:1268-1281`, `gov:940-981` (and that no guard stands between the Keycloak list and the deactivation
loop, although the comment in `lib/keycloakAdmin.ts:40` says the caller treats an empty set as "could not determine"),
`sidx:168-178`, `sidx:293-297`, `lib/keycloakAdmin.ts:29-41`, `lib/oidc.ts:132-143`, `sso/callback/route.ts:18-32`,
`gov:868-896`, `lib/totp.ts:54-62, 80-84`, `seed.ts:918-922`, `console.ts:179-195`, `policies/admin-only.ts:8-24`, `idn:196-216`,
`crp:306-314`, `ai/audit/route.ts:29-42`, `dc:223-226, 444-446`. Paths starting `app/`, `lib/`, `components/`, `tests/` or `middleware.ts` are in
`webx-studio/`; `tools/` is `webx-control/tools/`. Short names: `gov` = `webx-studio/lib/cms/governance.ts`,
`cfg` = `lib/config.ts`, `sess` = `lib/strapi.ts` (session helpers), `idn` = `webx-control/src/identity.rs`,
`ctl` = `webx-control/src/main.rs`, `sidx` = `strapi-cms/src/index.ts`,
`crp` = `wordpress/mu-plugins/custom-role-enforcement.php`, `dc` = `docker-compose.yml`.

## 1. Where we are

### 1.1 Sign-in and session in Studio today

- The login form chooses the engine (`app/login/page.tsx:6-9`); SSO is offered only when the URL names a workspace,
  `/login?tenant=<key>` (`:21, :38-46`).
- Strapi password sign-in: `POST /api/auth/login` calls Strapi `/admin/login` (`app/api/auth/login/route.ts:35`,
  `sess:66-82`) and keeps Strapi's own admin token as the session cookie (`login/route.ts:69-72`).
- WordPress sign-in: username plus Application Password, checked against `/wp/v2/users/me` (`login/route.ts:21-33`,
  `lib/wordpress.ts:9-24`). The cookie holds `base64(user:appPassword)` itself (`lib/wordpress.ts:5-6`); it never expires or
  rotates (`app/api/auth/refresh/route.ts:11-17`).
- MFA, Strapi accounts only: with a TOTP row, the real Strapi token and refresh token wait in a sealed cookie (AES-256-GCM under a
  key from `STRAPI_INTERNAL_SECRET`, `lib/mfaPending.ts` and `lib/sealedCookie.ts`: the browser can neither use nor change it, it
  expires on the server's clock and is used once; `webx_mfa_pending`, 5 min) until `/api/auth/mfa/verify-login` accepts a code
  (`login/route.ts:51-67`, `app/api/auth/mfa/verify-login/route.ts:15-42`). The key is only as strong as that secret, which has to
  be long and random (compose and `.env.example` make one); with none set, each Studio process makes up a key of its own and a
  restart ends a sign-in that waits. "Used once" is kept in the memory of the process that sees it spent, as the wrong-code
  counter is (`verifyLoginMfaCode`, 8 in 10 minutes, counted when a code arrives, before the engine is asked): a restart, or a second
  copy of Studio, starts both empty. WordPress returns before the MFA check
  (`login/route.ts:21-33`) and the app layout skips the enforcement lookup for it (`app/(app)/layout.tsx:52`).
- SSO: `sso/login` parks the PKCE verifier, state and `next` in an unsigned JSON cookie (10 min,
  `app/api/auth/sso/login/route.ts:25`). `sso/callback` exchanges the code with `openid-client` (`lib/oidc.ts:132-143`: no
  `nonce`; `email_verified` is returned but ignored, `:141-142`, `sso/callback/route.ts:21-30`), then `ssoLogin()` turns the
  e-mail into a real Strapi session through a shadow account (`gov:850-920`).
- Sign-up is public: it creates a workspace and its first Strapi admin (Editor role) and signs in (`gov:582-634`,
  `app/api/auth/signup/route.ts:12-26`).
- Refresh: `SessionKeeper` posts `/api/auth/refresh` on load, every 10 min and on tab focus
  (`components/SessionKeeper.tsx:9-13`), rotating Strapi's single-use refresh token (`refresh/route.ts:19-26`,
  `sess:95-110`). Logout deletes three cookies and revokes nothing at the engine (`app/api/auth/logout/route.ts:5-11`).
- Per request: `middleware.ts:88` only checks that the cookie exists (a redirect for people, `:42-43`). Validity is checked
  when governed code asks the engine "who am I", one engine call each time (`gov:1724-1734` -> `lib/cms/strapi.ts:248-258`,
  `lib/cms/wordpress.ts:495-502`), and in the app layout (`layout.tsx:11-15`).
- Limits: 10 POSTs per 10 minutes by default (`WEBX_AUTH_RATE_MAX`) per forwarded address for everything under `/api/auth/`,
  refresh included, in memory (`middleware.ts:40-66`). At `a5d7fc5` that address was the **first** `X-Forwarded-For` entry, which
  the caller writes, so anyone could pick a fresh address per attempt and never reach the limit (Strapi's own login limiter, keyed
  on Studio's address and the e-mail, was then the only brake on guessing a password). Fixed after this plan was read, outside
  C4: the key is the entry the outermost of `WEBX_TRUSTED_PROXIES` proxies added (`lib/clientAddress.ts`; the same in webx-control's
  visitors' routes). No CSRF token or Origin check exists (`git grep` over
  `middleware.ts`, `app/`, `lib/` finds none); the cookies are `SameSite=Lax`.

| Cookie | Holds | Lifetime | Set at |
|---|---|---|---|
| `webx_session` (`cfg:4-5`) | Strapi admin token, or the WordPress Basic string | 1800 s | `login/route.ts:30,69`, `mfa/verify-login/route.ts:37`, `refresh/route.ts:24`, `sso/callback/route.ts:37`, `signup/route.ts:18` |
| `webx_session_engine` (`cfg:11`) | `strapi` or `wordpress` | 1800 s | the same, except `refresh` |
| `webx_refresh` (`cfg:13-14`) | Strapi's rotating refresh token | 86400 s | the same, except the WordPress branch of `login` |
| `webx_mfa_pending` (`cfg:21-22`) | `{token, refresh, email}`, sealed (AES-256-GCM, `lib/mfaPending.ts`) | 300 s | `login/route.ts:63` |
| `webx_sso_pending` (`cfg:29-30`) | `{tenantKey, codeVerifier, state, next}` as JSON | 600 s | `sso/login/route.ts:25` |

All are httpOnly, `SameSite=Lax`, `Path=/`, and `Secure` only when `NODE_ENV=production` (`login/route.ts:14`); none has a
`__Host-` prefix. For comparison, Strapi's own session limits are 8 h idle and 24 h absolute (`strapi-cms/config/admin.ts:10-11`).

### 1.2 Authorization in Studio today

- Who the caller is: `currentUser()` is the acting job's user, else the engine's `auth.me()` (`gov:1724-1728`). Roles are
  the engine's role names; super admin is Strapi's role or WordPress `administrator` (`lib/cms/strapi.ts:254-257`,
  `lib/cms/wordpress.ts:501`).
- Which workspace: the tenant whose `adminEmails` lists the e-mail, cached 30 s (`gov:404-436`). One e-mail gives one
  workspace: a second listing overwrites the first (`gov:418`, admitted at `gov:2941-2942`). `null` means unscoped, and an
  unscoped caller may name any `?tenant=` (`gov:3506-3508`). The switcher lives only in the browser
  (`components/TenantProvider.tsx:12-23`). Membership writes go to the same `adminEmails` (`gov:2908-2915, 2932-2936`), and
  seats are counted from it (`gov:2881-2885`).
- Roles in force: Strapi's own roles still gate content inside Strapi (`strapi-cms/src/seed/seed.ts:714-717`); custom roles
  are a WebX overlay, `tenant.customRoleAssignments` plus `custom-role` rows (`gov:1223-1248`, mirrored in
  `strapi-cms/src/utils/custom-role.ts:34-53`); field policies match Strapi role names (`gov:1124, 1513`).
- "Workspace admin" is not a role. A member with no custom role counts as admin for the MFA requirement and the agent policy
  (`gov:805, 818, 1870`). Creating or removing users, creating, deleting and assigning custom roles, and the SSO settings
  check only that the workspace is the caller's (`gov:729-735, 1137-1213, 2870-2958`; routes under `app/api/cms/{auth/users,roles,sso}`).
  By reading: a member with a restrictive custom role can delete that role or reassign themselves. Not run.
  (As it stood when this was written. Since 15 Dec 2026 adding and removing people, the provider, a custom role, the plan, the
  agent's settings, the second-factor requirement and other people's jobs are a workspace administrator's, by one rule: see
  `administrators.md`.)
- MFA: TOTP rows in Strapi (`api::mfa-enrollment`), secret stored as given (`gov:1276, 1367-1368`), recovery codes as
  unsalted SHA-256 (`lib/totp.ts:81-83`), a code accepted at +-1 step with no replay record (`:56-62`), attempts counted per
  process (`gov:1331-1357`). `startMfaEnrollment` overwrites an enabled row with `enabled: false` on a session alone
  (`gov:1268-1281`, route `app/api/cms/mfa/start/route.ts`). "Require MFA" (14-day grace, `gov:794-846`) is enforced only
  by a UI overlay (`components/Shell.tsx:37`), is ignored for SSO workspaces (`gov:841`) and does not exist for WordPress.
- SSO: issuer and client in the tenant row, secret AES-GCM under `WEBX_ENCRYPTION_KEY` (`gov:373, 729-772`,
  `lib/crypto.ts`). First SSO login creates a Strapi admin (Editor) with a machine password kept encrypted in
  `sso-credential`, and **adds the e-mail to the workspace roster by itself** (`gov:871-895`); later logins decrypt it and
  call `/admin/login` (`gov:897-916`). Deprovisioning is a timer (900 s default, `dc:225`) using a Keycloak master-realm
  credential (`cfg:63-71`); an empty or failed Keycloak answer deactivates every SSO admin of the workspace, and only the
  first 1000 users are read (`gov:963-981`, `lib/keycloakAdmin.ts:29-41`).
- Background jobs act as their owner with the scheduler credential plus an `ActingSession` (`sess:40-52`,
  `gov:2404-2440`); the owner is re-checked per slice from the engine (`gov:2419-2432`, `lib/agent/jobs/owner.ts:36-40`),
  and `ownerUserId` is the engine's user id (`gov:2268, 2523`).

Where an engine token is used, and where a service credential:

| The signed-in user's own engine token (`sessionToken()`, `sess:33-38`) | A service credential |
|---|---|
| every governed content call, `activeAdapter()` (`gov:100-102, 2836`); media (`gov:2966-2988`); `auth.me`; `listRoles()` without a workspace (`gov:2842, 2851`) | bookkeeping, `strapiBookkeeping()` (`gov:398-402`): tenant registry, field policies, custom roles, releases, reviews, MFA and SSO rows, signup, API tokens, Stripe |
| app layout: `strapiMe`/`wordpressMe`, `/api/console/context` (`layout.tsx:11-22`) | user management and role lists per workspace, `withEngineAdapter` (`gov:3493-3502`) |
| pass-through `/api/strapi/*`, allowlist `app/api/strapi/[...path]/route.ts:31-45`, token `:52` | release scheduler (`gov:3528-3573`), plan-limit counts (`gov:2744-2784`), WordPress tenant term (`gov:3474-3480`) |
| AI routes calling Strapi's content-manager directly: `app/api/ai/audit/route.ts:31-42`, `translate/route.ts:15-25,58`, `index/route.ts:22-47` (`generate`, `search` check the cookie) | background jobs: scheduler credential plus acting identity (`gov:2435-2440`; headers `lib/cms/strapi.ts:26-27`) |
| `disableMfa` re-proves with the Strapi password (`gov:1313`) | SSO shadow-account login and re-mint (`gov:859-916`), deprovisioning (`gov:943-997`) |

`ai/audit` takes `tenant` from the request body (`audit/route.ts:33-35`) and relies on Strapi scoping by the caller's own
token; under a service credential it would become a cross-tenant read. The scheduler is a Strapi Super Admin whose password
is in Studio's environment (`cfg:54-55`, `strapi-cms/src/seed/seed.ts:918-936`, public fallback password `:920`), token
cached 25 min (`gov:3413-3445`); the WordPress one is an application password cached forever (`gov:3446-3463`). One shared
`WEBX_INTERNAL_SECRET` is at once the Strapi MFA-gate bypass (`strapi-cms/src/middlewares/admin-mfa.ts:27-28`), the
rate-limit bypass (`rate-limit.ts:46-48`) and the key to `/api/internal/*`
(`strapi-cms/src/api/internal/controllers/internal.ts:40-97`).

### 1.3 The engines today

- Strapi's tenant hook (`sidx:214-308`) scopes reads, stamps creates and refuses cross-tenant writes by the session's
  tenant (`sidx:143-150`; roster lookup `strapi-cms/src/utils/custom-role.ts:9-18`), applies custom roles and field
  policies (`sidx:228-286`), and writes a backstop audit row unless the request says `X-WebX-Governed: 1` (`sidx:295-296`).
  Any authenticated caller can send that header (reading, not tested). On `/api/*` the tenant comes first from `?tenant=`,
  `X-Tenant` or the host, falling back to the default workspace (`strapi-cms/src/middlewares/tenant.ts:34-47`, preferred at `sidx:146`).
- Acting: Studio already sends `X-WebX-Acting-Email` and `-Tenant` with the scheduler token (`lib/cms/strapi.ts:26-27`).
  Strapi honours them only from the scheduler account, and checks the acting user is on the roster and an active admin
  account (`sidx:168-178`). The headers are unsigned, and the scheduler is itself a Super Admin, so a holder of its
  password simply does not send them.
- Strapi's own admin surface: MFA gate with one shared demo secret by default (`strapi-cms/src/utils/mfa.ts:4-6`), bypassed
  by `X-Internal-Secret` (`admin-mfa.ts:27-28`); `/api/console/*` is open to any active admin
  (`strapi-cms/src/policies/admin-only.ts:10-24`), including `PUT /api/console/users`, which rewrites the caller's own
  workspace's `adminEmails` (`strapi-cms/src/api/console/controllers/console.ts:179-195`). Studio never calls it
  (`git grep`). Strapi's port is bound to loopback by default (`dc:99-110`). `/api/internal/tenant-of` and
  `custom-role-permissions` (roster lookup by the e-mail the caller supplies) rest on the shared secret alone
  (`strapi-cms/src/api/internal/controllers/internal.ts:48-97`).
- WordPress: `crp` identifies the caller by the WordPress user's e-mail and asks **Strapi** for the tenant and custom-role
  permissions (`crp:183-211`, cached 15 s), enforces writes (REST `:290-381`, `map_meta_cap` `:404-432`, `save_post` revert
  `:463-519`) and scopes wp-admin lists (`:535-570`). It fails open when the lookup fails or the user is on no roster
  (`:310-313`) and never enforces reads (`:293-297`). So WordPress enforcement needs a running Strapi even in a
  WordPress-only deployment. Auth is Basic with application passwords (`wordpress/mu-plugins/auth-header-fix.php:6-18`);
  a WordPress account has no deactivated state (`lib/cms/wordpress.ts:521`).
- Rust engine: one random bearer token per tenant, only its SHA-256 stored, tenant taken from the token
  (`rust-engine/src/main.rs:199-206, 292-302`, `rust-engine/src/store.rs:28, 212-227`). No expiry, no revoke command found,
  no acting editor. `lib/cms/rust.ts` exists but governance knows two engines only (`gov:100-102`).

### 1.4 What webx-control has, and what it lacks

| Built and tested on the real binary | Missing for C4 |
|---|---|
| users, memberships, `super_admin` (`idn:15-30`); roles are free text (`idn:53-55`) | stable user id in the token, `custom_role` on memberships, a role catalogue |
| Ed25519 token: `iss sub name tenants[{key,role}] superAdmin iat exp` (`idn:177-192`), JWKS (`idn:81-83`), `/api/auth/me` (`ctl:130-140`) | `aud jti sid tid amr/mfa nbf`; a super admin's token for one workspace names none (`idn:182-185`); `verify` ignores `kid` (`idn:196-216`); one key, seed unencrypted in the database (`idn:31, 59-73`); no rotation |
| `POST /internal/token` mints a token for any known enabled user for any holder of the service token (`ctl:854-862`) | the OIDC step (Studio does it, `ctl:854`), per-workspace OIDC settings, an (issuer, subject) link, sign-in audit rows |
| disabling a user cuts a live token off at `/api/auth/me` (`idn:212-215`, `tools/identity-test.mjs:88-90`) | sessions, refresh, logout, revocation; engines do not call `/me` |
| admin API replaces a user and all memberships at once (`idn:132-146`, `ctl:730-742`) | per-membership routes so a workspace admin can act without the operator token |
| `tools/migrate-users.mjs`: name, active flag, rosters, role slug (`tools/users-map.mjs:7-25`) | custom-role assignments, Strapi `blocked`, MFA rows, tenant `sso` settings |
| nothing | MFA, per-tenant engine credentials, engine verification, acting-editor propagation |

## 2. Target flow

1. **Sign-in.** `/login` asks for the workspace (or an e-mail that maps to one). Studio redirects to that workspace's IdP
   with PKCE as `lib/oidc.ts:111-126` does now, plus a `nonce`. The provider settings come from control, not Strapi's tenant
   row. Studio exchanges the code (D17) and presents `{issuer, sub, email, email_verified, amr, ip, ua, workspace}` to
   control with a broker credential that only Studio holds.
2. **Control decides.** The issuer must be that workspace's configured IdP; the e-mail must be verified (default); the user
   is found by (issuer, sub), or linked by e-mail on first login if they hold a membership (or JIT is on for the
   workspace); disabled users are refused. MFA policy is applied (item 9 below). Success and refusal are written to control's own
   audit table. Control creates a session row and returns an access token and a refresh token.
3. **Token.** Access token: EdDSA JWT, 15 min, claims `iss aud=webx-studio sub uid sid tid role crole sa mfa amr iat nbf exp jti`
   next to today's `tenants` and `superAdmin` (kept so nothing built so far breaks). One workspace is active per token
   (`tid`); a super admin's token names the workspace they act in.
4. **Studio session.** Cookie `webx_cs` holds the access token; `webx_cr` holds an opaque refresh token with `Path=/api/auth`,
   `SameSite=Strict`. Both httpOnly, `__Host-` prefixed in production. No engine token reaches the browser, and
   `webx_session_engine` goes away (the engine comes from the registry).
5. **Per request.** Studio verifies locally with the cached JWKS (`kid`, `iss`, `aud`, `exp`, 30 s leeway), then checks the
   session is not revoked through a 30 s cache of `GET /internal/sessions/<sid>`. `currentUser()` returns
   `{id: uid, email, roles: [role, crole], isSuperAdmin: sa}` and the workspace is `tid`, replacing the e-mail lookup at
   `gov:424-436`. Every `?tenant=` or body tenant is compared with `tid`.
6. **Refresh.** Within 2 min of expiry, or after a 401, Studio posts the refresh token to control, which rotates it. A used
   refresh token is accepted once more for 20 s (parallel tabs or replicas) and gets an access token only; later reuse
   revokes the session. `SessionKeeper` stays; the refresh route leaves the login rate-limit bucket (`middleware.ts:53-55`).
7. **Switching workspace.** `POST /api/auth/switch {tenantKey}`; control checks membership and returns a token with that `tid`.
8. **Logout and revocation.** Logout revokes `sid` in control and clears the cookies. Control revokes all of a user's
   sessions when the user is disabled or deleted, a membership or role changes, or IdP back-channel logout arrives, each with an audit row.
9. **MFA.** Control holds TOTP secrets (encrypted) and the workspace policy. If the policy asks for a second factor and the
   IdP's `amr` does not show one (when the workspace trusts the IdP), control answers `mfa_required` with an opaque pending
   id (a server-side row; no engine token in a cookie), Studio asks for the code, and the session is created only when it
   verifies. After the grace period an unenrolled user's session has scope `enroll`: Studio and engines refuse everything
   else. That is real server-side enforcement, and it covers SSO and WordPress (today: a UI overlay, `components/Shell.tsx:37`).
10. **Engine calls.** Studio holds no user engine token. Each call carries (a) the workspace's service credential (Strapi: a
    service account; WordPress: a service user's application password; Rust: the tenant bearer) and (b) an acting token:
    60 s, `aud=engine`, minted by control for (session, workspace), cached about 45 s. The engine verifies it with the JWKS,
    takes tenant, role and custom role from it, refuses a credential with no valid acting token, and refuses a token whose
    `tid` differs from the credential's workspace. Custom roles are read from control with a read-only engine credential.
11. **Background jobs.** Before each slice, Studio or the worker asks control for an acting token for the job's owner;
    control refuses if the owner is disabled or no longer a member, and the job id goes in the audit row. This replaces the
    engine lookup at `gov:2419-2432`. Existing jobs carry engine user ids as `ownerUserId`; the migration maps them to
    control ids, or the first slice after the switch fails with `owner_revoked` (`lib/agent/jobs/owner.ts:40`).

## 3. The change set

Each step ships alone. With its switch off nothing changes for an existing deployment, and the first hub stays a valid
setup of the target. Sizes are my rough estimates in working days, not measured.

| # | Step | Where | Switch | Days |
|---|---|---|---|---|
| 0 | Fix what is wrong today, independent of C4 | Studio, Strapi | none (bug fixes) | 2 |
| 1 | Token v2, key rotation, credential split | webx-control | unset variables = today | 1.5 |
| 2 | Sessions, identities, revocation, audit | webx-control | no caller yet | 2.5 |
| 3 | Workspace identity settings, role catalogue, migration | webx-control, tools | per-workspace `mode`, default `legacy` | 2.5 |
| 4 | MFA | webx-control, tools | needs a workspace past `legacy` | 3 |
| 5 | Engine calls stop using the user's own engine token (refactor) | Studio | none; behaviour identical | 3 |
| 6 | Sign in through webx-control next to the old session | Studio | `WEBX_CONTROL_IDENTITY=off\|both\|control`, plus `mode` | 4 |
| 7 | Users, roles, SSO, sign-up, jobs read and write webx-control | Studio | same | 4 |
| 8 | Strapi verifies acting tokens, reads roles from control | strapi-cms | `WEBX_CONTROL_URL` + engine token | 2.5 |
| 9 | WordPress verifies acting tokens | mu-plugins | same | 3 |
| 10 | Per-tenant service credentials, retire the shared super admin | all | per workspace | 2.5 |
| 11 | Retire the legacy path, review, CI | all | explicit operator command | 3 |

About 33 working days, against the 10 to 15 the C4 row of `docs/target-architecture.md` gave before this plan; that row was revised to
this after the review (2026-11-30). Steps 6 to 11 are about 19 of them.

**Step 0 - fix what is wrong today** (separate small pull requests, each with a unit test; rollback is a revert).
- CSRF: refuse non-GET `/api/*` requests that are not same-origin (`Origin`, `Sec-Fetch-Site`) in `middleware.ts`, except the
  Stripe webhook and the secret-protected `/api/internal/*`.
- `startMfaEnrollment` refuses when MFA is already enabled unless a current code is supplied (`gov:1268-1281`); deprovisioning
  never acts on an empty or failed Keycloak list and pages past 1000 (`gov:963-981`, `lib/keycloakAdmin.ts:29-41`).
- Strapi skips its audit row for `X-WebX-Governed` only when the request also carries the internal secret (`sidx:295-296`).
- Constant-time compare for `WEBX_SCHEDULER_SECRET` (`app/api/internal/{releases/process-due,sso/reconcile,agent/tick,rebuild}`,
  lines 10 to 16; `lib/agent/toolGateway.ts:91-96` already does it); Studio refuses to start in production with the public
  default scheduler password (`strapi-cms/src/seed/seed.ts:920`).
- Proof: `npm test` in `webx-studio` plus the cross-tenant spec in CI (`.github/workflows/ci.yml:123-195`).

**Step 0 status, 2026-11-25: built and unit-tested; none of it changes who can sign in.** What was built, and where it differs from the list:
- CSRF: `lib/csrf.ts`, called first in `middleware.ts` (before the rate limiter, so another site cannot use up a visitor's sign-in
  attempts). The rules are Go's `CrossOriginProtection`: GET, HEAD and OPTIONS pass; `Sec-Fetch-Site` `same-origin` or `none` passes,
  `same-site` (a sibling subdomain) and `cross-site` are refused; without that header the `Origin` must be this host (`Host`, or
  `X-Forwarded-Host`) or listed in the new `WEBX_TRUSTED_ORIGINS`; with neither header the request is not a browser page and passes.
  Exempt: `/api/internal/` and `/api/webhooks/`. `tests/csrf.test.ts` posts to every file under `app/api` from another site, so a route
  added later is covered. **Not done:** the refresh cookie `Strict` on `Path=/api/auth` from the threat table below. A path
  restriction would hide the cookie from page requests that refresh in the layout, so it goes with the session work (step 6).
- MFA: `lib/cms/mfaEnrollment.ts`. A current authenticator code or an unused recovery code is required to start an enrollment while
  MFA is on, and counts against the same per-account attempt limit as signing in. **Left for step 4:** the old factor stops counting
  between start and confirm (a pending-secret field would fix that), and a code just used to sign in still works for 30 seconds.
- Keycloak: `listEnabledKeycloakEmails` reads every page (offset until an empty page, so a server that serves fewer than asked is not
  taken for done) and throws on a failed request, an answer that is not a list, paging that does not advance, or no enabled user
  with an e-mail. The reconcile loop skips that workspace with an error on its report. A realm that really has no enabled users now
  leaves its SSO admins as they are, with the error, instead of deactivating all of them.
- Strapi: `src/utils/governed-audit.ts`. With no `WEBX_INTERNAL_SECRET` configured the header is never believed, so a deployment that
  never set the secret gets an extra audit row for each Studio write rather than a missing one (compose requires the secret).
- Secrets: `lib/secretCompare.ts` (SHA-256 of both sides, then `timingSafeEqual`, so the length does not leak either; `gatewayAuthorized`
  uses it as well), `lib/internalAuth.ts` for the four scheduler routes, and a test that every route under `app/api/internal` is behind
  one of the two approved checks before it awaits anything. `lib/startupChecks.ts` runs from `instrumentation.ts`: Studio refuses to start in
  production with the public scheduler password, which means it prints why and exits with status 1. (The first version only threw from
  `register()`; a production build run with `next start` showed that on Next 15.5 this leaves the process up, listening and answering 500 to
  everything, so it looked started and was only unhealthy.) Strapi's seed no longer creates the scheduler account with it in production, and
  logs an error at every boot while an existing account still accepts it (`src/utils/scheduler-credentials.ts`).
  **Upgrade note:** a production Studio with `STRAPI_SCHEDULER_PASSWORD=WebxSched@2569` will not start until the password is changed on both sides.

**Step 1 - token v2 and credentials** (`idn`, `ctl`).
- Add claims `aud uid sid tid role crole sa mfa amr nbf jti`; keep `tenants`, `superAdmin`. `verify` checks `alg`, `kid`,
  `aud`, `nbf` strictly. JWKS lists the current and the previous key (`WEBX_CONTROL_SIGNING_KEY`,
  `WEBX_CONTROL_SIGNING_KEY_PREVIOUS`; the database key stays the fallback) with `Cache-Control: max-age=300`.
  `/api/auth/me` also returns `superAdmin`, `tid`, `sid`.
- New `WEBX_CONTROL_AUTH_TOKEN` (the broker credential, held by Studio only) is required by `/internal/token` and the session
  routes once set; unset, `/internal/token` takes the service token as today. New `WEBX_CONTROL_ENGINE_TOKEN`: read-only.
- Proof: unit tests in `identity.rs` for `alg: none`, wrong `kid`, wrong `aud`, expired, `nbf` in the future, tampered claims,
  a rotated key still verifying, a retired key refused. Extend `tools/identity-test.mjs` (engine-style verify by `kid` with two
  keys, broker credential required). Rollback: previous binary; tokens last 15 min.

**Step 1 status, 2026-11-26: built and tested on the real binary; nothing calls it, and no existing route changes unless a new variable is set.**
What was built (`webx-control/src/identity.rs`, `main.rs`), and where it differs from the list:
- Claims: `aud uid sid tid role crole sa mfa amr nbf jti` next to `tenants` and `superAdmin`, every one always present (null when it has no
  value). `uid` is the user's id as a string; a user deleted and made again has another one, so `verify` finds the user by `uid` and
  compares the e-mail, and a new user of the same address inherits no token. `mfa` is a boolean that means "control considers this session
  multi-factor" (always false until step 4); `amr` is what the sign-in used as the provider said, informational. `crole` is null until step 3.
  A token made by `/internal/token` has `sid` null. **Checks:** only `EdDSA`; `kid` must name a key in the set (a missing or unknown `kid` is
  refused, other keys are not tried); signatures are checked with `verify_strict` (no malleable encodings); `iss`, `aud` (one string, exact),
  `nbf` and `exp` are required and checked, and so is every claim above that a verifier relies on; a token over 32 KiB is refused before it is decoded.
  The checks live in one function without database access (`verify_token`, with a `leeway` for verifiers that allow clock difference; control's own
  `/api/auth/me` allows none) that Studio's step-6 client can be tested against.
- Keys: `WEBX_CONTROL_SIGNING_KEY` signs; `WEBX_CONTROL_SIGNING_KEY_PREVIOUS` is the seed of the key being retired (only its public half is kept, it
  never signs) **or the word `database`**, for a deployment that never set a key and so rotates off the one control made and stored. The key set
  lists the current key first, then the previous one, with `Cache-Control: max-age=300`. `webx-control keygen` prints a seed. The rotation and the
  emergency procedure (drop the old key, nobody is signed out because refresh tokens are not signed) are in `webx-control/README.md`.
- Credentials: `WEBX_CONTROL_AUTH_TOKEN` (broker) is required by `/internal/token` as soon as it is set, and then the service token is refused there
  (and the broker credential reads nothing else of `/internal`); `WEBX_CONTROL_ENGINE_TOKEN` opens `/engine/*`, reads only (a write is a 405
  whatever it carries). The first thing it opens is `GET /engine/users/<email>`, the roster lookup Strapi's `tenant-of` does today, because a read-only
  credential with nothing to read would be configuration for nothing; custom roles come with step 3. The service refuses to start if either new
  credential has the value of another (an existing admin token equal to the service token is left alone, so an upgrade does not stop a deployment).
- `/api/auth/me` also returns `uid superAdmin tid sid role crole mfa amr`.
- **Not done:** Studio's key-set client (cache five minutes, refetch on an unknown `kid` at most once a minute, a stale key set for up to 24 hours;
  step 6); keeping the signing key anywhere but the environment or the database file; the second-level checks the threat table lists for engines.

**Step 2 - sessions** (`webx-control`).
- Tables `sessions` (id, user, active workspace, absolute and idle expiry, refresh hash, previous hash and its grace end,
  `mfa_at`, `amr`, ip, ua, `revoked_at`), `identities` (issuer, subject, user), `auth_pending`.
- Broker routes: `POST /internal/sessions`, `/internal/sessions/refresh`, `/internal/sessions/<id>/switch`,
  `DELETE` and `GET /internal/sessions/<id>`, `POST /internal/users/<email>/revoke`, `POST /internal/engine-token` (60 s,
  `aud=engine`, needs a live session or a job purpose). `PUT`/`DELETE /admin/users/*` revoke sessions. Control writes
  `sign_in`, `sign_in_refused`, `refresh_reuse`, `logout`, `revoke` to its own audit table (`webx-control/src/audit.rs`).
- Proof: new `tools/sessions-test.mjs` on the real binary: rotation, grace reuse, theft revokes, disable revokes and stops
  engine tokens, restart persistence, wrong issuer refused, unverified e-mail refused, unknown user refused with JIT off,
  a second subject for the same e-mail refused. Rollback: tables stay unused; previous binary.

**Step 2 status, 2026-11-26: built and tested on the real binary (`webx-control/src/sessions.rs`, `tools/sessions-test.mjs`); nothing calls it.**
The session routes are off (503) until `WEBX_CONTROL_AUTH_TOKEN` is set. Lifetimes are the D16 recommendation, as flags: 15 minutes, 8 hours idle,
24 hours absolute, a 20-second grace, 60-second engine tokens. Where it differs from the list:
- **`workspace_identity` starts here, in a small form** (provider, `allow_jit`, `jit_role`, `require_verified_email`; admin routes
  `GET|PUT|DELETE /admin/tenants/<key>/identity`), because the step's own proof ("wrong issuer refused", "unknown user refused with JIT off")
  needs a provider to be wrong against. Step 3 adds `mode`, the client, its encrypted secret and the MFA policy to the same table. **`auth_pending`
  moves to step 4**, where MFA first uses it. A table nothing writes is not worth reviewing.
- **Two rules the plan does not state, found while writing the decision, both tested.** (1) *A workspace's provider is believed only about its own
  workspace.* A person who belongs to workspaces A and B has one user row; if a session made with A's provider could switch to B, whoever
  administers A's provider could assert that person's e-mail and walk into B. So a session moves only to a workspace whose provider is the one it was
  made with (a shared provider, such as one Keycloak realm for several workspaces, switches freely; otherwise the person signs in again there).
  (2) *No workspace's provider can vouch for a super admin*, whose user row is tied to none: e-mail linking and "made on the spot" never apply to one,
  and a super admin signs in only through an identity an operator linked (`PUT /admin/users/<email>/identities`, the only way to get one). Without it,
  the administrator of any customer's provider could take over a platform operator who is also on that customer's roster. Making a user a super admin
  (or not) ends their sessions, so a session got by e-mail link cannot become a super admin's by a promotion.
- Ending sessions goes beyond the list: also when a workspace's provider changes or its settings are removed (the sessions made with the old
  provider), when a workspace is deleted, and when an operator changes a user's identities. Adding a workspace or changing a name ends nothing.
  `refresh` also looks again at the user, so a user who lost the workspace some way that did not go through the admin API is signed out at the next refresh.
- A wrong refresh secret is a plain 401 and ends nothing: the session id is in every access token, so ending a session on a wrong guess would let anyone
  who had seen a token sign its owner out. Only the token that was just replaced, shown again after the grace, ends it. Only one earlier token is
  remembered: one from two refreshes ago is refused without ending the session.
- Audit: one row per `sign_in`, `sign_in_refused` (the reason, and the address), `identity_linked`, `user_provisioned`, `refresh_reuse`, `logout`,
  `revoke`, `session_switch`, each carrying the session id, and each written in the same transaction as the change it records (no row, no session). A
  session's engine tokens are not audited (one per user every 45 seconds or so); a job's are, with the job id, and so are refusals.
- `PUT /admin/users/*` and `DELETE /admin/users/*` go through the session code (`replace_user`, `remove_user`); `GET /admin/users/<email>/identities` and
  `PUT` are new.
- **Not done:** a list of a user's sessions for a "your sessions" screen; IdP back-channel logout; the per-IP limit on sign-in attempts stays in Studio's
  middleware (control sees only the broker); the `enroll` scope and the MFA branch of the decision (step 4); the 30-second revocation cache and its
  fail-closed rule are Studio's, in step 6. **For step 6:** Studio's Audit Log screen (`components/AuditLog.tsx`) has no label or filter entry for the new
  event names (`al.a_sign_in`, `al.a_refresh_reuse`, ... are not in its translations) and would show the content type `webx::session`; add them when the rows
  can first exist. Rows from sign-ins carry the person's address (`ip=` in the detail); say so in the privacy notice for staff before a workspace switches.

**Step 3 - workspace identity settings, roles, migration** (`webx-control`, `tools/`).
- Table `workspace_identity` (workspace, `mode` `legacy|both|control`, issuer, client id, client secret encrypted under a new
  `WEBX_CONTROL_SECRET_KEY`, `allow_jit`, `jit_role`, `require_verified_email`, `mfa_required`, `mfa_required_at`,
  `accept_idp_mfa`); `memberships.custom_role`; base roles `admin`, `editor`, `author`, `viewer` as a fixed matrix in
  `webx-control/src/roles.rs`, validated on write (replacing free text, `idn:53-55`).
- Read routes for custom roles for engines (the `custom-role` records already exist, `webx-control/README.md:281-286`).
- `tools/migrate-users.mjs` and `users-map.mjs` gain custom-role assignments, `blocked`, the tenant `sso` settings
  (decrypt with `WEBX_ENCRYPTION_KEY`, re-encrypt), a dry-run list of who keeps or loses today's de-facto admin powers
  (D22), and a refusal to leave a workspace with no admin.
- Proof: unit tests for the matrix and validation; `tools/users-map.test.mjs` extended; the migration against a fake Strapi
  (pattern: `tools/migrate-forms-test.mjs`). Rollback: delete the rows; Strapi stays the source.

**Step 3 status, 2026-11-26: built and tested on the real binary (`webx-control/src/roles.rs`, `secrets.rs`, `sessions.rs`, `tools/migrate-users.mjs`);
nothing calls it, and every workspace is `legacy`.** Where it differs from the list, or goes beyond it:
- **`mode` is enforced by control, not only read by Studio.** A workspace with no settings or with `legacy` has no sessions at all: sign-in and
  switching into it are refused (`workspace_legacy`) for everyone, **a super admin included** (in step 2 a super admin could sign in to a workspace
  with no settings), every session already in it is ended when it goes back to `legacy` (the rollback of D23), and a session left behind by a change
  made some other way is not good either and ends when next used. This is what keeps, for example, a WordPress workspace off control sessions until
  step 9: its `mode` stays `legacy`. A step-2 table is rebuilt on start (its `issuer` was required; now `legacy` settings may have none) and its rows
  come out `legacy`.
- `WEBX_CONTROL_SECRET_KEY` (`secrets.rs`): two keys derived from it with HMAC-SHA-256, one for AES-256-GCM sealing and one for recognising
  (recovery codes, step 4). A sealed value is bound to what it belongs to (`client-secret:<workspace>` as associated data), so one copied into
  another row does not open. It must differ from the signing key. **Not done:** re-sealing under a new key (a rotation tool).
- **The client secret is read back by the broker only**, at a new route `GET /internal/tenants/<key>/identity`, and only once the workspace is past
  `legacy` (a `legacy` workspace shows only its mode). Pulled forward from step 6 because the migration's proof needs the secret read back through the
  real binary; Studio does not call it yet. The operator's view shows `hasClientSecret` only, and no audit row carries the value.
- Roles: the four base roles and a table of eleven actions (`read`, `create`, `update_own`, `update_any`, `delete_own`, `delete_any`, `publish`,
  `upload_media`, and the three management ones) in `roles.rs`; `role` must be one of them on every write (a free-text row from before stays readable
  and may do nothing). `jitRole` cannot be one that manages people. Any change of a membership's role **or custom role** ends the user's sessions,
  as the token names both. Custom-role keys follow Studio's slugs (Thai letters included).
- Engine reads: `GET /engine/roles` (the table) and `GET /engine/tenants/<key>/custom-roles`; `GET /engine/users/<email>` now shows `customRole`.
- An operator's changes are audited in the same transaction: `user_created`, `user_saved`, `user_removed`, `workspace_identity_saved`,
  `workspace_identity_removed` (the threat table's "membership, role ... SSO changes").
- Migration (`tools/migrate-users.mjs`, `users-map.mjs`): base roles from Strapi's (Super Admin `admin`, Editor `editor`, Author `author`, anything
  else `viewer`, reported), custom roles from `customRoleAssignments`, inactive or blocked is disabled, SSO provider and client with the secret
  decrypted with Studio's `WEBX_ENCRYPTION_KEY` and sealed by control, the MFA requirement with its start date, and control's custom roles made the
  same as Strapi's (created, updated, removed). The report lists per workspace who keeps and who loses managing it; it writes nothing and stops when a
  workspace would have no admin (`--promote tenant:email` names one), when a secret cannot be carried, or when any workspace is already past `legacy`
  (control is then the source for its people). **A provider that is not https (for example `http://keycloak:8080` inside compose) is not copied**,
  as control would refuse it; the rest of that workspace is. `allowJit` is copied as off: today's SSO adds anyone the provider vouches for as Editor,
  control does not until a workspace says so; the report says this for each SSO workspace.
- **Not done:** the Users screen writing control (step 7); per-membership admin routes for a workspace admin; the D22 change itself is only reported:
  nobody loses anything until a workspace switches.

**Step 4 - MFA in webx-control.**
- Table `mfa`; with a user token: `POST /api/auth/mfa/start|confirm|disable`, `GET /api/auth/mfa/status`; broker route
  `POST /internal/auth/mfa/verify`. Secrets encrypted; recovery codes HMAC under `WEBX_CONTROL_SECRET_KEY`; the used time
  step recorded (no replay); attempts counted in the database per user (not per process, `gov:1331-1357`); disable and
  re-enrol need a current code or recovery code, not a password (`gov:1310-1322`); `enroll` scope after the grace period
  (`MFA_GRACE_DAYS` = 14, `gov:794`). `tools/migrate-mfa.mjs` copies Strapi's `mfa-enrollment` rows (copy, not move); legacy
  SHA-256 recovery hashes (`lib/totp.ts:81-83`) are accepted once, then re-hashed.
- Proof: RFC 6238 vectors, replay refused, lockout after 8 failures (`gov:1344`), `enroll` scope cannot mint engine tokens,
  a migrated user passes with the old authenticator; `tools/mfa-test.mjs`. Rollback: unused until a workspace leaves
  `legacy`; Strapi's rows are untouched.

**Step 4 status, 2026-11-26: built and tested on the real binary (`webx-control/src/mfa.rs`, `sessions.rs`, `tools/migrate-mfa.mjs`,
`tools/mfa-test.mjs`); nothing calls it, and no workspace is past `legacy`.** As listed, and where it differs or goes further:
- **Signing in with a second factor** is two broker calls: `POST /internal/sessions` answers 202 `{pendingId}` instead of a session, and
  `POST /internal/sessions/mfa {pendingId, code}` makes it (the plan's `/internal/auth/mfa/verify`, named after the session it completes).
  `auth_pending` (moved here from step 2) keeps only the SHA-256 of the opaque id and what the provider said, for 5 minutes; the sign-in is
  **decided again** when the code comes, so a person disabled or removed in those minutes is refused with the right code.
- Who is asked: everyone who has a second factor, at every sign-in, whatever the workspace requires (what Studio's password sign-in does
  today), unless the workspace sets `acceptIdpMfa` and **its own** provider puts `mfa` in `amr` (a super admin's platform provider is not
  believed about a workspace; only `mfa` counts, other `amr` values are informational). **Unverified:** whether Keycloak 26 sends `amr` at all.
- The **`enroll` scope** is a session state (`sessions.scope`) and a token claim (`scope`): such a session gets no engine token and may only
  use `/api/auth/mfa/*`; confirming a new authenticator makes the same session multi-factor and full (it has just seen the factor). Beyond
  the list: a session opened inside the grace period **ends when the deadline passes** (`mfa_required`, so the person signs in again and lands
  in `enroll`), so does a session made without the factor of a person who has one, and **moving a session takes on the requirement of the
  workspace it moves to** (it can neither leave its `enroll` scope behind nor carry it where it is not needed). A background job of an
  overdue owner gets no engine token.
- Lockout: failures are counted per person in the `mfa` table across sign-in, replacing and switching off; 8 within 10 minutes lock the codes
  (a right one too) until the 10 minutes are over. Each failure, lock and used recovery code is an audit row.
- Replacing an authenticator keeps the old one working until the new one is confirmed (pending secret), which is the step-0 gap left for here;
  a code used once is never accepted again (the last step is kept), which is the other. Recovery codes are HMAC tags bound to their user.
  Strapi's SHA-256 recovery hashes are **accepted once each** (as any recovery code) and dropped when a new set is made: "re-hashed" in the list
  cannot apply to a code that is used up by being accepted.
- Beyond the list: an operator can see and **take away** a person's factor (`GET|DELETE /admin/users/<email>/mfa`; a lost phone, no code left),
  which ends their sessions; `PUT` is the copy's import. The copy (`tools/migrate-mfa.mjs`) takes finished enrolments only, leaves a factor already
  in control alone (`--replace` overwrites), and reports people control does not have yet.
- **Not done:** Studio's screens calling these (steps 6 and 7); WebAuthn or any factor but TOTP; asking for the factor again before sensitive
  changes (the threat table's `auth_time` for user, role, SSO and MFA changes); re-sealing under a new `WEBX_CONTROL_SECRET_KEY`.

**Step 5 - engine calls stop using the user's engine token** (pure refactor in Studio).
- New `lib/engineAuth.ts` returns `{credential, acting?}`; the legacy implementation is today's cookie token. The adapters
  (`lib/cms/strapi.ts:17-35`, `lib/cms/wordpress.ts:203-207`, `lib/cms/rust.ts`) use it. Convert every direct caller:
  `app/api/ai/{audit,translate,index,search,generate}`, the proxy's allowlist entries (`api/console/context`,
  `console/branding`, `analytics/*`, `upload`, `search`, `ai/answer`), and `layout.tsx`; `ai/audit` takes its workspace from the session.
- `actingSession()` means "background job" in `gov:425, 1545, 1725, 1738-1749` and about 22 `assertNotActing` calls; reusing
  it for people would switch those job-only limits on for them. Interactive calls get their own store.
- Switch: none. Proof: `npm test`; the CI cross-tenant spec unchanged; a test that fails if `sessionToken(` appears outside
  `lib/strapi.ts` and `lib/engineAuth.ts`. Rollback: revert.

**Step 5 status, 2026-11-26: built; `npm test` 358 of 358 (340 before) and the type check pass.** `webx-studio/lib/engineAuth.ts` returns
`{credential, acting?}` (null without a credential) and `engineAuthHeaders(engine, auth)` the headers a call carries (Strapi: Bearer plus the
acting headers; WordPress: Basic). The only implementation is the legacy one: the `withServiceToken` credential first, else the session cookie;
`acting` only inside a background job, from `actingSession()`, which is not set or reused for people. Converted: both adapters, the layout,
`app/api/ai/{audit,translate,index,search,generate}`, the `/api/strapi` proxy, and `lib/vectorstore.ts` (a hidden caller: `ai/index` and
`ai/search` handed it the session token). `lib/cms/rust.ts` reads no session token. `tests/engine-auth.test.ts`: a scan of every `.ts`/`.tsx`
file for `sessionToken(` outside the two files; the legacy implementation's credential and acting identity; the adapters' headers byte for byte as
before. **`ai/audit` now takes its workspace from the session** (`resolveRequestTenantKey` in governance, the `assertCanActOnTenant` rule): a
caller with a workspace audits that one and naming another is a 403; an unscoped super admin names any. Its test runs the route in a request scope
made from Next's own request store (`next/dist/server/app-render/work-*-async-storage.external`), which a Next upgrade could break, loudly.
Behaviour that changed, in `ai/audit` only: a caller with a workspace who names none is now filtered to it (Strapi scoped those reads by the
caller's token already) and gets the brand-colour check; a session the engine rejects is a 401 where it was a 200 that scanned nothing; a person
on two rosters audits only the one governance maps them to (as `/api/cms/compliance` already does). **Left for step 6** (found here):
`layout.tsx` and `/api/console/context` identify the person by the engine credential, which under a service credential would be the service
account; `resolveEffectiveTenant` treats a caller as unscoped when the workspace list cannot be read, which a service credential would turn into
a cross-workspace read; Strapi's `/api/console/*` takes the caller from the token and ignores acting headers.

**Code review of steps 1 to 5, 2026-11-26.** Three reviewers who had not written the code read it apart from each other (tokens, keys and
credentials; sessions and MFA; the copy tools and Studio's change), each finding checked against the code and most proven with a test or a
request against the binary. Nothing critical or high was found; 6 medium and 11 low, all fixed the same day except the last one below, each fix with
a test and a deliberate breakage of it that the tests catch:
- *Medium.* A workspace's provider could adopt an existing person who was not one of its members by making them "on the spot" (`allowJit`): their
  account got the membership and the identity link, and with `acceptIdpMfa` their own second factor was skipped (and their codes could be locked
  from there). **Now a provider makes only new people on the spot; an account that exists needs a membership first** (`not_a_member`).
- *Medium.* `migrate-users.mjs` checked only Strapi's workspaces before refusing, and could strip memberships and custom roles of a workspace only
  control knows. **It now refuses while any workspace control has settings for is past `legacy` (new `GET /admin/identities`), keeps memberships and
  custom roles of workspaces Strapi does not know, and removes stale custom roles only at the very end.**
- *Medium.* Copying Studio's MFA again brought back a factor an operator had taken away (a lost phone) or the person had switched off. **A removed
  factor now leaves a record (`removed_at`), and a copy never writes over anything control already knows about a person's factor** (`--replace` does,
  and then ends their sessions).
- *Medium.* The content audit's new workspace rule could be bypassed through `contentType` (put into the engine's URL unencoded; a `#` dropped the
  workspace filter), harmless with the person's own token, a cross-workspace read under step 6's service credential; `ai/index` and `ai/translate`
  had the same pattern. **Content types now come only from each route's list; `ai/translate` takes only a content type's uid and an entry's id.**
- *Medium.* The D22 report missed people: today every member may manage people, custom roles and SSO, custom role or not (only security and the
  agent's policy need none). **The report now counts every active member as managing today.**
- *Medium.* A token without a session (`/internal/token`) kept a removed role or super-admin flag until it expired. **Control's check now compares a
  token's workspace, role, custom role, super-admin flag and listed memberships with the account as it is now.**
- *Low, all fixed:* a session's token from before a move, a change of scope or of the second factor kept passing (**a session's token must now match
  its workspace, scope and second factor**); switching the factor off or replacing it ended no other session and left the session counted as
  multi-factor (**both now end the person's other sessions; switching off unmarks the current one, which ends it where a factor is required**); linking
  a sign-in identity (a super admin's included) and deleting a workspace left no audit row, and the delete was two transactions (**rows added, one
  transaction**); the copy's dry run accepted workspace keys, addresses and provider URLs control refuses (**it checks what control checks, names
  cut to control's 200 bytes**); `author` read every entry while Strapi's Author reads its own (**`read_own` for `author`; part of D22**); the layout
  read the engine token outside `lib/engineAuth.ts` and the guard test could not see it (**passed in; the test also refuses session-cookie reads
  outside the sign-in routes**); an engine outage looked like "signed out" (**502 now, from both adapters' user lookup**); credentials differing only
  by spaces at their ends counted as different (**trimmed**) and were compared with `==` (**constant time**); `"disabled": "true"` (text) left a
  user enabled (**refused**).
- *Low, fixed on 2026-11-27 (first deferred to step 7):* a job's engine token was not tied to a stored job and its owner. **It is now made out to the
  stored job's owner and workspace (a request may only repeat them), and only while a worker is running the job (`running`, lease not run out)**:
  whoever can write a job row or a request can no longer choose whose authority a job runs with. Nothing called it yet.

**Step 6 - sign in through webx-control, next to the old session** (Studio).
- New `lib/identity.ts` (control client, JWKS cache, verify, revocation cache, one in-flight refresh per session) and config
  (cookie names, `WEBX_CONTROL_IDENTITY`, `WEBX_CONTROL_AUTH_TOKEN`). Control branches in
  `app/api/auth/{sso/login,sso/callback,refresh,logout,mfa/verify-login}`, new `app/api/auth/switch`; `middleware.ts:88`
  accepts either cookie and gains the Origin check; `layout.tsx` (workspaces from memberships, MFA state from claims);
  `app/login/page.tsx` adds "Sign in with your organisation"; `currentUser()` and `resolveEffectiveTenant()`
  (`gov:424-436, 1724-1728`) read the control session first, then the legacy one.
- Engine calls for a control session use the acting pattern as background jobs do today. For Strapi that still needs a
  Strapi admin account for the acting user (`sidx:175-176`) until step 8: create it with the existing JIT code, flagged as
  removed in step 11. For WordPress it means Studio-only enforcement until step 9 (`gov:1550-1559`), which is weaker than
  today's interactive sessions, so no WordPress workspace is switched before step 9.
- Switch: `WEBX_CONTROL_IDENTITY=off` (default) | `both` | `control`, and per workspace `mode`. `both` shows both ways in;
  `control` makes Studio refuse legacy password sign-in for that workspace's members.
- Proof: a mock OIDC provider `e2e/support/mock-oidc.mjs` (discovery, authorize with `login_hint`, token, JWKS; test only);
  Studio unit tests against a fake control (pattern `tests/audit-store.test.ts`) for bad signature, wrong `aud`, expired,
  revoked `sid`, replayed refresh; Playwright for sign-in, workspace switch, logout killing the session at once, two tabs
  refreshing together. Rollback: set the variable to `off`; control sessions are simply no longer read.

**Step 6 status, 2026-11-30: built and tested; switched off (`WEBX_CONTROL_IDENTITY` is `off` unless set), and no workspace signs in
this way: every workspace is `legacy` until an operator sets its mode, which the cutover gates below hold back until step 7 (Strapi) or
step 9 (WordPress) and a review of this step.** What was built (`webx-studio`), and where it differs from the list:
- `lib/identity-core.ts` (no request scope, so tests load it) and `lib/identity.ts`: the access token checked as control checks it (EdDSA,
  the key named by `kid` from the published key set, `iss`, `aud` webx-studio, `nbf` and `exp` with 30 s leeway, every session claim;
  a token without a session, a job's or an engine's token refused); the key set kept 5 minutes, fetched again for an unknown `kid` at most
  once a minute, kept a day while control cannot be reached; the session asked about at most every 30 s (D16), refused when control cannot
  be asked and the last answer is older (fail closed) or when the token no longer says what the session is: another workspace (moved in
  another tab), scope or second factor (R12); one refresh at a time per refresh token in a process. The caches are one per process, not
  per module: Next bundles route handlers and pages apart, and a logout has to be seen by the pages at once.
- Cookies: `webx_cs` (access token, every page, `Lax`), `webx_cr` (refresh token, `Path=/api/auth`, `Strict`: the step-0 item left for
  here), `webx_cp` (only the opaque id of a sign-in waiting for its code, `Strict`; `Path=/` since the review below, so it can be
  `__Host-`); httpOnly, `__Host-`/`__Secure-` in production. They last until the session's own end, so a page whose access token has run out goes through `/auth/resume`, which
  refreshes from a page of Studio's own (a `Strict` cookie is not sent on a navigation another site started) and comes back; three tries
  in a minute go to the sign-in page. No engine token reaches the browser, and the engine comes from the registry, not a cookie.
- Routes: `sso/login` and `sso/callback` take a workspace whose mode is `both` or `control` to its provider as control keeps it (PKCE and
  now a nonce; `email_verified` must be a real `true`); control decides and its reason comes back to the sign-in page; settings that
  cannot be read stop the sign-in instead of falling back to the old SSO, and the old SSO's callback refuses a workspace in `both` or
  `control` mode whatever the browser's own unsigned note of the sign-in says. `mfa/verify-login` sends the code with the pending id; `refresh`
  rotates; `switch` is new; `logout` ends the session the access cookie's signature proves, expired or not. With
  `WEBX_CONTROL_IDENTITY=control` the password sign-in is refused to a member of a workspace in `control` mode (decided before the password
  is tried; refused when control cannot be asked). Signing in one way clears the other's cookies, so one session is in force. The sign-in
  page offers "Sign in with your organisation" when the switch is on. A WordPress workspace is refused at sign-in and at a switch (step 9).
- Who: `currentUser()` and `resolveEffectiveTenant()` read the control session first. **Differs:** the person's id and roles in Studio are
  the engine's account of the same e-mail, as a background job's owner's are, so what they own (threads, jobs) and role-name matching
  (field policies) do not change with the way they signed in while a workspace is on `both`; control's roles take over in step 7. The
  workspace is the session's and never unscoped, a super admin's included (they move the session to act elsewhere); naming another is a
  403. A session in `enroll` scope has no roles and no engine credential.
- Engine calls: `engineAuth()` gives a control session the scheduler's Strapi credential plus who is acting, the background jobs' pattern;
  Strapi believes it only from the scheduler account and only for a person on the workspace's roster with an active account
  (`actingIdentity`), which the browser spec checks by moving the session to a workspace whose roster does not list the person. A
  `withServiceToken` credential still wins. **Found while building, beyond the list:** on the scheduler's credential Strapi's own rules for
  the person's role no longer apply (an Author edits only their own entries and does not publish; the call is the scheduler's), only the
  workspace, field policies and custom roles. So until Strapi checks who is acting itself (step 8), a write to engine content from such a
  session is allowed only to an admin or editor in control (or a super admin) whose Strapi account is an Editor or Super Admin; everyone
  else reads (`assertControlContentWrite`: create, change, delete, publish, unpublish, media, the search index). Bookkeeping and the rows
  control holds never depended on Strapi's roles and are not affected. The `/api/strapi` proxy pins `?tenant=` to the session's workspace on the routes that take it,
  cuts `console/context` down to that workspace and the person, and refuses the upload plugin (outside Strapi's document service) and a
  viewer's or author's branding change, until Strapi checks who is acting itself (step 8).
- The layout takes the person and the workspaces from the session; control's session status now lists the workspaces a session may move
  to (memberships; for a super admin every workspace that signs in through control). The switcher moves the session and reloads; an
  `enroll` session gets the MFA overlay. SessionKeeper refreshes two minutes before expiry; refresh, switch and logout no longer count
  against the 10 sign-ins per 10 minutes (D16). The Audit Log screen names control's events (`sign_in`, `refresh_reuse`, ...), as step 2
  asked. Studio refuses to start with `WEBX_CONTROL_IDENTITY` neither off, both nor control, or on without `WEBX_CONTROL_URL` and
  `WEBX_CONTROL_AUTH_TOKEN`, or with the broker credential equal to the service token.
- Proof: `tests/identity.test.ts` (51: each token check, the key set, the 30-second check failing closed, the broker calls, a request with
  such a session: scope, roles, engine credential, the write rule, the proxy's rules), `tests/identity-middleware.test.ts` (6) and `tests/identity-flow.test.ts`
  (11, on the real binary with `e2e/support/mock-oidc.mjs`: sign-in, the cookies and where they are sent, refresh, two tabs at once, a stale
  tab inside and after the grace (theft ends the session), moving, a WordPress workspace refused, refusals, a wrong state, a hand-written note of an old-SSO sign-in,
  logout ending the session in control, a second factor at sign-in); 24 deliberate breakages of these rules were each caught (two more, in the check of
  where a sign-in returns to, are covered twice over). In CI, a browser test does it against
  Strapi too: the acting backstop, two tabs, an expired token refreshed on the way, a copied cookie refused after logout.
- **Not done:** the Users, SSO and Security screens and MFA enrolment on control (step 7; until then an `enroll` session sees the overlay and
  nothing else works); engines checking acting tokens (steps 8, 9); per-workspace credentials (10). **Differs from the list:** no Strapi
  account is made for a person control made on the spot (the list's JIT item): Strapi's backstop refuses such a person's calls until step 7
  writes people to both places, and making people on the spot is off after the copy (R6). After a 401 an API call is not retried with a
  refresh: a page load refreshes (the middleware), and SessionKeeper refreshes before expiry. The `__Host-` access cookie needs
  production on HTTPS, as the other cookies' `Secure` already did. A provider on a private address is refused in production, as for the old
  SSO; an operator's allowlist for an on-premises provider is a follow-up.

**Code review of step 6, 2026-12-01.** Three reviewers who had not written the code read it apart from each other (tokens, the session
check and cookies; the sign-in routes; what Studio lets such a session do), and proved most findings with tests on the real binary or a
faked Strapi. They found one critical and four high, five medium and several low. Two were live before step 6 and are fixed for everyone;
the rest needed a workspace in `both` or `control`, which none was. All are fixed, each with a test, and the reviewers' own proofs now fail:
- *Critical.* Through the generic content routes such a session reached every Strapi type on the scheduler's credential, and Strapi narrows
  only its workspace-scoped types: every workspace's MFA enrolments (TOTP secrets) and SSO credentials were readable and writable. **Such a
  session now reaches only the scoped types and the bookkeeping Studio scopes itself** (`assertControlReachable`); anything else is a 403
  before Strapi is asked.
- *High, an OIDC mix-up.* With one callback address for every workspace and both ways in, a workspace whose (old) SSO an attacker set up
  (sign-up is public) to a provider document claiming another workspace's provider could have a member's code exchanged at the attacker's
  token endpoint and then finish that member's sign-in in the attacker's browser. **Each workspace signing in through control now has its own
  callback address, `/api/auth/sso/callback/<key>`, registered at its provider, and an answer is taken only there, for a sign-in started
  for that workspace; the shared address refuses control sign-ins; an issuer containing `/.well-known/` is refused by Studio, the old SSO's
  settings and control** (that is what let the document claim another provider: openid-client fetches such a URL as given and does not
  compare the issuer it declares). The old SSO keeps its shared address, where a provider that sends `iss` (RFC 9207; Keycloak does)
  stops the same attack.
- *High.* A second look at the session in the middle of a request that came back empty fell back to the old rules: the proxy forwarded the
  scheduler's credential without the session's limits (another workspace's branding, unnarrowed `console/context`), and governance treated a
  person on no Strapi roster as unscoped. **A request with a control cookie whose session is not good is now a 401 everywhere**
  (`controlSessionOrRefuse`, `engineAuth`), and the proxy looks at the session once.
- *High.* The proxy's `uploads/*` rule let `uploads/..%2Fapi%2Fconsole%2Fexport` through, which fetch resolved to any Strapi path (with the
  scheduler's credential, every workspace's form export). **Each segment is now letters, digits and a few marks, never `.` or `..`, and the
  URL asked for must be the path given.**
- *High, live before step 6.* A list filter's field and operator, and `sort` and `status`, were pasted into Strapi's query string, so an
  operator such as `eq]=x&filters[tenant][key][$eq]=other...` added a second workspace condition, the duplicate-filter shape that returned two
  workspaces' rows, on bookkeeping reads that run on the scheduler's credential. **They are now checked against fixed shapes (400 otherwise)
  and encoded** (`lib/cms/strapi.ts` buildQuery).
- *Medium, live before step 6.* The check of where a sign-in returns to tested the text before the URL parser resolved it:
  `/.//evil.example` became `//evil.example`, another host, after an old SSO sign-in or on `/auth/resume`. **One check
  (`lib/safePath.ts`), on the path as resolved, now serves the routes and both pages.**
- *Medium.* `__Secure-` cookies can be set from a sibling subdomain (with `Domain=parent`): a planted refresh cookie put someone else's session
  into the browser, and a planted pending sign-in finished someone else's sign-in there. **A refresh is now taken only for the session the
  access cookie (host-only, `__Host-`) names, and the pending sign-in and pending-code cookies are `__Host-` (`Path=/`) in production.**
- *Medium.* Releases and menu items (what the public site shows) and background jobs that write skipped the write rule, and anyone could
  change the workspace's settings, field policies and custom roles. **Releases and menu items now need the write rule, so do jobs at the
  draft levels, and the workspace's settings, field policies, custom roles, people, SSO, its MFA requirement and the assistant's policy
  need an admin without a custom role (D22, for these sessions now; engine sessions keep today's rule until step 7).**
- *Medium.* Logout said "signed out" while the session lived on when the access cookie could not be checked (a rotated key), and kept the
  cookies with the switch off; signing in again cleared the old session's cookies without ending it. **The refresh token now proves the
  session when the access cookie cannot, logout answers 502 when a session may still be alive, the cookies go whatever the switch says, and
  every sign-in ends the session the browser had.**
- *Low:* a status check on its way when a session was forgotten put the old answer back for 30 s (now a generation per session, the time
  taken when asked, a clock that only goes forward); two seconds after a refresh the old refresh token got the new one (now shared only while
  on its way); a token was not compared with the session's person, role, custom role and super-admin flag (control's status now says them,
  and Studio compares, as control's own check does); a signature written with other unused bits passed (now refused, as control does); the
  password refusal let everyone in when the workspace list could not be read and skipped WordPress accounts (now a 503, and checked by the
  account's e-mail); `listRoles` for a named workspace had no check (now the caller's own); the resume page and refresh signed people out
  when control was briefly down (now retried, and the cookies kept on any 5xx).
- Proof, beyond the counts above: `tests/identity.test.ts` now 63, `tests/identity-flow.test.ts` 15 (an answer on the wrong workspace's
  address, a planted refresh token, logout proved by the refresh token, signing in again); `npm test` 461. Of 24 deliberate breakages of
  the fixes, 22 fail a test directly; the other two are second layers that each stop the same thing alone. The browser spec now waits for a
  real expiry (CI's webx-control has `--token-ttl 60`). **Not changed:** Strapi itself does not refuse acting calls on types outside its
  scoped set (background jobs make such calls for bookkeeping); Studio's allowlist is the guard until Strapi checks who is acting (step 8).

**Step 7 - users, roles, SSO, sign-up, jobs on webx-control** (Studio).
- `governed.auth.*` (`gov:2839-2959`), `assignCustomRole`, `listManageableTenants`, seat counts, `selfServeSignup`,
  `ssoLogin`, `components/SsoSettings.tsx`, `components/Security.tsx`, the MFA requirement, `checkOwner`/`runAsJobOwner`
  (`gov:2419-2440`) read and write control for workspaces in `both` or `control`: no shadow password is created for them any
  more. For `both` the Users screen also writes `adminEmails` and `customRoleAssignments` into Strapi so Strapi's backstop
  and rollback stay current. Role checks: only `admin` manages users, roles, SSO, security and agent policy (D22). Existing
  jobs and schedules get their `ownerUserId` mapped.
- Proof: e2e `user-management` and `mfa-enforcement` in control mode (create, list, remove, seat limit, a non-admin refused,
  an overdue user refused at the API); unit tests for the role matrix. Rollback: `mode=legacy`.

**Step 7 status, 2026-12-01: built and tested; still switched off (`WEBX_CONTROL_IDENTITY` is `off` unless set), and every workspace
is `legacy` until an operator switches one.** What was built, and where it differs from the list:
- webx-control, `src/members.rs`, under `/internal/tenants/<key>/`: `GET settings` (how the workspace signs in, without the secret, in
  any mode: Studio reads the mode there), `PUT settings`, `GET members`, `GET|PUT|DELETE members/<email>`. Reads take the broker
  credential; a change also needs the access token of the person making it (`X-WebX-Access-Token`), and webx-control decides for itself
  (D22): a good session of full scope in that workspace, of an admin there without a custom role, or of a super admin. Each change is an
  audit row under that person's address, with their session (`member_added`, `member_changed`, `member_removed`,
  `workspace_identity_saved`). A workspace still on `legacy` is refused (409): its engine keeps its people. **Beyond the list:** the
  last administrator stays (`last_admin`); a change of someone's role or custom role ends their sessions in that workspace only (the
  token names both), and taking them out does the same, leaving their account and their other workspaces; a name is set only for a
  person made there. An administrator may require a second factor; the provider (issuer, client, secret), whether its own second
  factor counts, making people on the spot, the mode, whether unverified e-mails count, disabling or deleting a person, super admins
  and identities are the operator's (the provider was an administrator's until the review below).
- Studio, for a workspace in `both` or `control` (asked of webx-control each time, never cached; with the switch off every workspace
  is legacy, as before): the Users screen lists webx-control's members with their roles there, adds people, changes a role (new: a
  role picker on each row) and removes people, through webx-control. The roles offered are webx-control's `admin`, `editor` and
  `author` (a custom role sits on `editor`), **not `viewer`**, which Strapi has no role for until step 8. The seat limit counts
  webx-control's members. Strapi is kept in step: its roster, its custom-role assignments and, for someone new to Strapi, an engine
  account with the role's equivalent (Editor, or Author), whose password is shown once in `both` (where the password sign-in stays)
  and to nobody in `control`. An account that exists keeps its engine role, which is the person's in every workspace (the step-6 write
  rule then gives the lower of the two). Removing someone takes them off the roster and the assignments, and their engine account
  goes once no workspace lists them.
- Custom roles: in such a workspace only its manager, signed in through webx-control, changes them; webx-control keeps a copy in its
  `custom-role` records under the same document id (what the engines read from step 8); deleting one takes it from the people who had
  it, in webx-control first.
- SSO: the screen shows webx-control's provider and the workspace's own callback address to register (`/api/auth/sso/callback/<key>`),
  never the secret; an operator changes the provider (since the review below). Strapi's old SSO settings stay as they were, for a
  rollback, and the old SSO (`ssoLogin`) refuses such a workspace as well: no shadow account or stored password is made for it.
- Security: the MFA requirement is webx-control's, written to Strapi too from the same moment (so the password sign-in of `both` asks
  for the same); it is not hidden for an SSO workspace (webx-control enforces it whatever the provider). A person signed in through
  webx-control sets up, replaces and switches off their own second factor in webx-control from the Security screen (step 4's routes,
  with their own token); confirming puts the session's new token in the cookie (whole and multi-factor); switching off takes a code,
  never a password.
- Who: for a session made by webx-control the custom role and whether the person manages the workspace are webx-control's
  (`CurrentUser.customRole` and `manages`): the custom role's permissions, the agent policy's per-role override and who sees every job
  and schedule follow them. **Differs:** the person's id and engine roles stay the engine account's, as in step 6, so field policies
  keep matching Strapi's role names and jobs keep their owner ids. In `both` the same person signs in both ways, and what they own must
  not change with the way in; the mapping to webx-control's ids belongs with step 8 (Strapi takes roles from webx-control) and step 11
  (engine accounts retired). So existing jobs and schedules need no mapping here.
- Background jobs: in such a workspace the owner must still be a member in webx-control (or a super admin), enabled, and for a job
  that writes, an admin or editor there. When webx-control cannot be asked the slice stops (it is tried again); it never runs on the
  engine's word alone.
- A session from the engines' own sign-in may read such a workspace's screens and change nothing on them ("sign in with your
  organisation's account"): webx-control records who made each change and checks them itself, and could not tell. So D22 applies to
  every change in such a workspace, whichever way the person signed in. A legacy workspace keeps today's rule.
- Sign-up is unchanged: it makes a `legacy` workspace.
- With the switch on, a workspace's mode is asked of webx-control each time it matters, and when it cannot be asked the answer is a
  503, never "legacy" (which would send a switched workspace's change to Strapi): the people, SSO and Security screens, a background
  job's slice and the old SSO then wait for webx-control, a legacy workspace's included. With the switch off nothing asks it.

Found while building, all fixed with a test:
- *High, live before step 7, for everyone:* through the generic content route any member, a custom role's holder too, could rewrite
  their own workspace's roster, custom-role assignments, SSO settings and the assistant's policy (`features.agent`,
  `features.security`), on the scheduler's credential, past every check of those screens (the SSO issuer checks included). The route now
  refuses changing them (403); a form saved back with them unchanged passes, and a `features` that leaves them out keeps them.
- *High, live before step 7:* removing a person deleted the engine account whose id the browser sent once the given e-mail was on no
  roster, so a workspace administrator could delete any account, a Super Admin's included. Only someone on the roster is removed now,
  their account is found by their e-mail, and one with the engine's Super Admin role (or WordPress's administrator) is never deleted.
- *Medium, live before step 7:* a workspace's own administrator could give the engine's Super Admin role (or WordPress's administrator)
  to someone they added: an account that manages the engine itself, its API tokens included, outside every workspace. Refused, and not
  offered, to a caller with a workspace.
- *Medium, from step 6:* a session that may only set up a second factor (`enroll`) was stopped only by having no engine credential, and
  what webx-control holds (form submissions, the audit log, now the members) does not go through the engine. Studio now refuses such a
  session everything but the second-factor screens.
- *Low:* a wrong code was passed on from webx-control as a 401, which a screen may take for "signed out"; it is a 400.

Proof: webx-control `members.rs` (9 unit tests: adding, changing and removing; D22, and a session of another workspace; an `enroll`
session; the last administrator; sessions ended there and nowhere else; what is checked; a legacy workspace; one person; the settings an
administrator may and may not change), `tools/sessions-test.mjs` on the real binary (the credentials: without the person's token, with an
editor's, with the service credential; adding, changing, the last administrator, removing, the audit rows, the settings and the mode),
`cargo test` 236. Studio `tests/identity-people.test.ts` (14, on the real binary through Studio's route handlers, with a Strapi that
remembers what was written: the list and roles; adding, with the Strapi account and roster; role and custom-role changes; D22 for an
editor, an admin with a custom role and a password session; the seat limit; the last administrator; removing, with the account; the
deletion by an id the browser sent; the generic route's governed fields; the SSO screen read and saved; the MFA requirement both ways; an
`enroll` session refused, then enrolled, then switched off with a code; a job owner checked in webx-control; a new provider ending the
administrator's own session), `npm test` 476. In CI, a browser test against Strapi: the Users screen;
someone added who then signs in with Strapi's own password sign-in on a workspace's roster; a role changed; someone who is not an administrator
refused at the API; a removal that stops their password sign-in; a person past the grace period refused at the API until they set up a
second factor on the Security screen.

**Not done:** viewers from Studio (step 8); the engine role of an account that exists does not follow a role change (it is the person's in
every workspace); making people on the spot is not offered on Studio's SSO screen (such a person would get no Strapi account and could do
nothing until step 8), so it stays an operator's setting; WordPress workspaces (step 9); per-workspace credentials (step 10); asking for
the second factor again before a sensitive change (`auth_time`). **Before a Strapi workspace goes to `both`** (the gate below): copy its
people and factors (`tools/migrate-users.mjs`, `tools/migrate-mfa.mjs`), register its own callback address at its provider, add the
privacy notice's line (R11), and tell its administrators that people, roles, SSO and the MFA requirement are then managed by signing in
with the organisation's account.

**Code review of step 7, 2026-12-01.** Three reviewers who had not written the code read it apart from each other (webx-control's side;
Studio's people and roles; the second factor, SSO and the session) and proved most findings with tests on the real binary through Studio's
own route handlers. Two of them found the same high one on their own. All are fixed, each with a test, and the reviewers' proofs now fail:
- *Critical, live before step 7, for everyone:* a member could delete their own workspace's row through the generic content route; on no
  roster afterwards, Studio took them for an operator (any workspace's people and roles, the engine's Super Admin role, API tokens).
  **A workspace is created and removed by an operator now, and only the engine's own super admin acts with no workspace: anyone else on
  no roster is refused (403)**, which also closes it for someone taken off a roster while their session lived.
- *High, live before step 7:* a session the engine turned down read on as "nobody" through the generic routes, which for the bookkeeping
  types meant every workspace's rows (rosters, SSO settings, the audit log) on the scheduler's credential. **Reading needs someone.**
- *High, found by two reviewers:* an administrator who could both add an existing account and pick the workspace's provider could have
  that provider vouch for another workspace's person and act as them (set up their second factor, lock their codes, enter on the
  provider's word for a second factor); a provider saved wrong locked every administrator out. **The provider, its client and secret,
  whether its second factor counts and making people on the spot are the operator's again; an administrator adds only someone new, or
  someone whose account is the workspace's alone (no other membership, no sign-in identity at another provider, not a super admin), and
  in Strapi no account that is not already on the workspace's roster (a Super Admin, the scheduler, another workspace's member: Strapi
  gives an e-mail one workspace, so it would have moved them here); a link made while someone was a member no longer brings them back on
  the spot (R6); a super admin's memberships are the operator's and do not count as the workspace's administrators.**
- *High:* in a workspace on `both`, a second factor set up or replaced through webx-control did not protect the password way in, which
  checks only Strapi's, and the workspace's requirement held there only as the overlay. **In such a workspace the password sign-in now
  refuses whoever's second factor webx-control keeps, and whoever is past the deadline without one: they sign in with the organisation's
  account.**
- *Medium:* a provider's word on the second factor, believed where a session was made, moved with the session into a workspace that does
  not believe it (R8). **A session records how its second factor was given; the provider's word moves only where the target believes the
  same provider's.**
- *Medium:* a password session in a switched workspace kept the old rule for the assistant's policy, the global field policies, the tenant
  row and who sees every job: **it manages nothing there now (D22).** A removal whose Strapi half failed could not be finished: **trying
  again finishes it.** A role change on someone who was not a member added them, past the seat limit: **404.** An owner past the
  workspace's second-factor deadline still ran background jobs: **R7 in Studio too.**
- *Low:* the cookie with the new token after a second factor outlived the session (**the session's end**); for 30 seconds after a token's
  end Studio still took the session while webx-control refused the same token (**webx-control takes a person's token from Studio within
  the same 30 seconds while the session is good**); the Security screen took an error for "off"; another Studio process's 30-second cache
  refused a token just made elsewhere (**asked once more before refusing**); `domains` and `active` join the tenant fields only an
  operator changes; custom-role keys no longer take unassigned Thai code points; e-mails in the routes are trimmed; names are counted in
  bytes, as the operator's route counts them; the settings' audit row names the session; the copy of custom roles says when it cannot be
  kept.
- **Not changed:** field policies are global (an administrator's change applies to every workspace), as before step 7; the old SSO's
  Keycloak reconciliation still runs for a switched workspace's Strapi accounts; a password session made before someone set up a second
  factor in webx-control lasts until it ends; the tenant list is read 500 rows at a time; webx-control accepts an operator's issuer on a
  private address (Studio refuses one in production).
- Proof, beyond the counts above: `cargo test` 242 (`members.rs` 12, three new in `sessions.rs`), `tools/sessions-test.mjs` 123 checks,
  `tests/identity-people.test.ts` 20.

**Step 8 - Strapi verifies the acting token** (`strapi-cms/src/`).
- New `utils/webx-token.ts` (Node crypto Ed25519 verify with a JWKS cache, the same call `tools/identity-test.mjs:53` uses).
  `sidx:168-178` takes tenant, role and custom role from a verified `X-WebX-Acting` token; the old headers work only while
  `WEBX_LEGACY_ACTING=1`. A list of service accounts replaces `SCHEDULER_EMAIL` (`sidx:152`, `middlewares/rate-limit.ts:37`); a
  service account with no valid token is refused in the document hook. `utils/custom-role.ts:9-53` and
  `api/internal/controllers/internal.ts:81-97` read custom roles and membership from control. The bypass at
  `middlewares/admin-mfa.ts:27-28` is keyed to service accounts, not to the shared secret.
- Switch: `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` on Strapi; unset = today.
- Proof: extend the C1 conformance suite (`tests/conformance/suite.ts` lists auth as a TODO) with acting cases: forged,
  expired, other-workspace and other-engine tokens refused; `viewer` cannot write; custom role honoured; a credential alone
  refused; run against Strapi. Rollback: unset.

**Step 8 status, 2026-12-01: built and tested; off unless Strapi has `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN`, and every
workspace is still `legacy`.** What was built, and where it differs from the list:
- `strapi-cms/src/utils/webx-token.ts`: webx-control's acting token checked as webx-control checks its own (EdDSA only, the key its
  `kid` names in webx-control's published key set, the signature in its one canonical spelling, `iss`, `aud` "engine", the times with
  30 seconds of leeway, and every claim a verifier relies on: the person, the workspace, the role and custom role, the super-admin flag,
  and a session or a job). The key set is kept five minutes, fetched again for a key id it has not seen at most once a minute, and kept
  a day while webx-control cannot be reached, as Studio keeps it.
- The document hook (`src/index.ts`, `actingIdentity`): a call from a service account carrying `X-WebX-Acting` acts for the person the
  token names, in its workspace (the tenant is found by the token's key), with their base role and custom role from the token: their
  workspace's people are webx-control's then, not the Strapi roster's, so a person webx-control made (a viewer with no Strapi account)
  can work. The old headers sent beside it must say the same. **The old unsigned headers are believed only for a workspace that does
  not sign in through webx-control** (new engine route `GET /engine/tenants/<key>/sign-in`, kept 30 seconds; when webx-control cannot be
  asked they are refused), and checked against the roster as before; `WEBX_LEGACY_ACTING=1` believes them everywhere (a rollback).
  **Differs:** the list said they stop altogether; per workspace keeps the job runner and every workspace still on `legacy` working.
- The base role's content actions (`src/utils/acting-rules.ts`, webx-control's catalogue): admin and editor everything; author reads,
  changes and deletes only what they made (Strapi's Author: the entry's `createdBy`) and does not publish; viewer reads only; a super
  admin acting in a workspace everything there; a role the catalogue does not know nothing. An entry made for someone is recorded as
  theirs (`createdBy`, `updatedBy`) where they have a Strapi account. Field policies match the Strapi role the base role stands for
  (admin and editor: Editor; author: Author; viewer: Viewer): the mapping section 5 left for here.
- Service accounts (`src/utils/service-accounts.ts`): the scheduler's account and any in `WEBX_SERVICE_ACCOUNTS` (for step 10's
  per-workspace credentials), in the document hook and the sign-in rate limit.
- Studio: each engine call for a person signed in through webx-control, or for a background job, carries webx-control's token
  (`POST /internal/engine-token`, kept until 15 seconds before it ends) in `X-WebX-Acting`, beside the old headers (for a Strapi from
  before step 8). A job gets one only where webx-control holds it (its queue) and the workspace signs in through webx-control; elsewhere
  the old headers serve, as Strapi then wants. With `WEBX_ENGINE_CHECKS_ACTING=1` (the operator saying Strapi checks tokens) Studio's
  own step-6 write rule leaves the role to Strapi: an author writes (their own), the Strapi account's role no longer matters, and the
  Users screen offers `viewer`.
- **Not done, and why:** a service account's credential alone is still unscoped (the release publisher and Studio's bookkeeping
  call Strapi that way): refusing it needs per-workspace credentials (step 10, "a credential alone refused" moves there). Strapi does
  not refuse acting calls on types outside its scoped set: Studio's allowlist stays the guard (`assertControlReachable`), as do the
  `/api/strapi` proxy's rules (the upload plugin and the console routes are outside the document service). The MFA gate's bypass for
  Studio's own calls stays keyed to the internal secret until step 11: password sessions still call Strapi with a person's own token
  through Studio. Custom-role definitions are read from Strapi's own records (Studio keeps webx-control's copy in step); the WordPress
  plugin's `/api/internal/custom-role-permissions` keeps reading the roster until step 9.
- Proof: `strapi-cms/tests/webx-token.test.ts` (the token checks one by one, the key set's caching, the mode lookup, the role table,
  the action mapping, field-policy names, service accounts); webx-control's `tools/sessions-test.mjs` (the new engine route);
  `tests/identity.test.ts` in Studio (the token on a person's engine calls, cached; the eased write rule); and in CI against a real
  Strapi, `tests/conformance/strapi-acting.conformance.test.ts` with a stand-in webx-control and its own key: an editor's writes are
  their workspace's; forged, expired, Studio-audience, session-less and malformed tokens refused; headers that disagree with the token
  refused; a viewer reads and does not write; an author changes only their own and does not publish; a custom role narrows; the old
  headers refused in a switched workspace and believed in a legacy one; another account's acting headers ignored. The browser spec now
  sees acme's editor, a viewer of globex in webx-control, read globex's rows there and write nothing.
- **Cutover:** with this step a Strapi workspace may go to `control` (the gate), with `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN`
  on Strapi and `WEBX_ENGINE_CHECKS_ACTING=1` on Studio.

**Step 9 - WordPress verifies the acting token** (`wordpress/mu-plugins`).
- New `webx-identity.php`: Ed25519 verify with libsodium (**unverified** that it is enabled in the image
  `wordpress:7.1-php8.3-apache`, `wordpress/Dockerfile:26`; check with `function_exists('sodium_crypto_sign_verify_detached')`),
  map the token to tenant, role, custom role. `crp:183-211` reads control instead of Strapi; the plugin stops failing open
  for the service user and enforces the base-role matrix itself, as the service user is a broad WordPress account; reads untouched.
- Switch: `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` in the container; unset = today.
- Proof: the same conformance cases against WordPress, and a browser test of wp-admin. Rollback: unset.

**Step 9 status, 2026-12-01: built and tested; off unless WordPress has `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` and Studio
`WEBX_WORDPRESS_CHECKS_ACTING=1`, and every workspace is still `legacy`.** What was built, and where it differs from the list:
- `wordpress/mu-plugins/webx-identity.php`: webx-control's acting token checked as webx-control checks its own (EdDSA with libsodium,
  the key its `kid` names in the published key set, the signature in its one canonical spelling, `iss`, `aud` "engine", the times with
  30 seconds of leeway, every claim a verifier relies on; the key set kept five minutes, read again for a key id it has not seen at most
  once a minute, kept a day while webx-control cannot be reached), believed only from a service account: the scheduler's login
  (`WORDPRESS_SCHEDULER_USERNAME`) and any login in `WEBX_SERVICE_ACCOUNTS` (logins, not e-mails: a person can change their own
  e-mail in WordPress). Another account's token is ignored, as Strapi ignores it.
- What the call may do is the token's person's, enforced by the plugin itself because the service account is an administrator:
  their workspace (the `wtenant` term of the token's key) for reads, writes, uploads and the tag a write sets; their base role from
  the catalogue (admin and editor everything; author creates, changes and deletes only their own, publishes nothing; viewer reads
  only; a super admin everything in that workspace; an unknown role nothing); their custom role, read from webx-control's copy
  (`GET /engine/tenants/<key>/custom-roles`, kept 15 seconds), with the same fail-closed rule as Strapi's for a role that no longer
  exists. "Own" is `_webx_owner` (the person's webx-control id, stamped on what is made for them) or the author where they have a
  WordPress account of the same e-mail; a post made for such a person is written by that account. Nothing fails open: a token that
  cannot be checked, a workspace WordPress does not have, or a custom role webx-control cannot be asked about is refused.
- **Differs:** reads are narrowed too, for acting calls only (the public site's unauthenticated reads are untouched): a list is the
  workspace's, an author's list their own, and an entry or image of another workspace is refused by id. An acting call reaches the
  governed post types' collection and item routes and the media routes, and beside them only the reads Studio needs (the `wtenant`
  terms, the type and taxonomy lists); everything else, the user list and an entry's revisions included, is refused.
  `custom-role-enforcement.php` stands aside for an acting call (the plugin has held it already) and is unchanged for everyone else.
- Studio: `lib/controlEngines.ts` says which engines can act for a person signed in through webx-control. A WordPress workspace can be
  signed in to and moved to that way only with `WEBX_WORDPRESS_CHECKS_ACTING=1`; its calls then carry the WordPress service account's
  application password and the token in `X-WebX-Acting`, and none at all without a token (WordPress could not tell who is acting, and
  the call would be the scheduler's). The workspace's own types (`WP_SCOPED`) are what such a session reaches, its role is
  WordPress's to apply (an author writes, a viewer is offered), the person's engine account is looked up in WordPress, and step 7's
  mirror makes no Strapi account for a WordPress workspace's people (an application password of their own, for "both", is an
  operator's to make: WordPress makes those itself).
- Proof: in CI against a real WordPress, `tests/conformance/wordpress-acting.conformance.test.ts` with a stand-in webx-control and its
  own key: an editor's writes are their workspace's and another workspace neither lists, reads, changes, deletes nor moves them;
  forged, expired, not-yet-valid, Studio-audience, other-issuer, session-less, workspace-less and malformed tokens refused, and a
  workspace WordPress does not have; a viewer reads and changes nothing and uploads nothing; an author changes only their own, reads
  only their own drafts and publishes nothing; a custom role narrows and an unknown one allows nothing; an image uploaded for someone
  is stamped with their workspace and nobody else's changes it; the user list, settings, a new workspace term and revisions refused;
  another account's token ignored. Studio: `tests/identity.test.ts` (the credential and token for a WordPress workspace, no credential
  without a token, the role left to WordPress) and `tests/identity-flow.test.ts` on the real webx-control (a WordPress workspace signed
  in to and moved to once the switch is on, refused before). The browser test of wp-admin is unchanged: it drives wp-admin, which
  acting calls do not use.
- **Not done, and why:** a service account's credential without a token is still the scheduler's own, unscoped (step 10). A service
  account's call outside REST (wp-admin, XML-RPC, which `hardening.php` turns off) is not an acting call.
- **Cutover:** with this step a WordPress workspace may go to `both` and then `control` (the gates below), with the two variables in
  the WordPress container and `WEBX_WORDPRESS_CHECKS_ACTING=1` on Studio.

**Step 10 - per-tenant service credentials.**
- Control table `engine_credentials` (workspace, kind, secret encrypted, rotated) with `GET /internal/engines/<key>/credential`
  (audited, rate-limited) and a rotation tool. Strapi: one service admin per workspace in that workspace's roster. WordPress:
  one service user per workspace with its own application password. Rust: the existing per-tenant token plus a revoke
  command. Studio asks for the credential per call instead of `STRAPI_SCHEDULER_*` and `WORDPRESS_SCHEDULER_*`
  (`cfg:54-57`); the shared super admin is kept for operators, then removed.
- Proof: leak test: workspace A's credential with workspace B's acting token gets 403 from every engine; rotation with no
  downtime. Rollback: unset = shared credential.

**Step 10 status, 2026-12-01: built and tested; off until an operator gives a workspace its own credential, and every workspace is
still `legacy`.** What was built, and where it differs from the list:
- webx-control (`src/credentials.rs`): table `engine_credentials` (workspace, engine, the account's name, the secret sealed under
  `engine-credential:<key>:<kind>` with control's own key, made and rotated times). `GET|PUT /admin/engines/<key>/credential` and
  `DELETE .../credential/<kind>` for the operator (a list never carries a secret); `GET /internal/engines/<key>/credential/<kind>` for
  Studio with the broker credential only, every read a row in the audit table (as every set, rotation and removal, never with the
  secret), at most 60 a minute per workspace and engine. A credential names the workspace's own service account, or it is refused.
- The service accounts are the workspace's by name, which the engines read the workspace from: Strapi's admin `svc-<key>@<domain>`
  (an Editor; `WEBX_SERVICE_ACCOUNT_DOMAIN`, `svc.webx.internal` unless set), WordPress's user `svc-<key>` (an editor, with an
  application password of its own), the Rust engine's per-tenant write token (its label is the name). **Differs:** the list put the
  service admin in the workspace's roster; the name does it instead, so nothing an administrator changes in a roster moves it.
- The engines believe such an account for its own workspace only, and **refuse it without a token** ("a credential alone refused"):
  Strapi's document hook (and the old unsigned headers are not for it, and nothing outside the workspace-scoped types:
  the workspaces' records, field policies, custom roles and the rest stay the shared account's bookkeeping), and
  `webx-identity.php` in WordPress (every REST call). So a workspace's credential that leaks gives nothing on its own, and never
  another workspace, whatever token comes with it. Studio refuses to make people whose names start with `svc-`.
- Studio (`lib/workspaceCredentials.ts`): a person's calls, and a job webx-control holds, in a workspace that has its own credential
  go on that account with the token; one that cannot be had or is turned down refuses the call rather than falling back to the shared
  account. A workspace with none keeps the shared account (**rollback: take the credential away**). A Strapi session is kept 20
  minutes, a WordPress application password and "none" 2. Bookkeeping, the release publisher and the operators keep the shared
  accounts: **differs**, those are removed later (with step 11), since Studio's bookkeeping reaches every workspace.
- `webx-control/tools/engine-credentials.mjs`: `provision` makes (or takes up) the workspace's account and keeps its secret in
  webx-control; `rotate` gives it a new one with no downtime (Strapi: the sessions Studio holds keep working until they end;
  WordPress: the new application password goes to webx-control first and the old one is withdrawn after `--grace` seconds, 300 unless
  set); `remove` is the rollback; `rust` keeps a token `webx-read-engine token` made, and the Rust engine gained
  `webx-read-engine revoke --tenant <key> [--label <l>]`. Each has `--dry-run`.
- Proof: webx-control's unit tests (sealing per workspace and engine, the names, audit rows without the secret) and
  `tools/sessions-test.mjs` on the real binary (the routes, the credentials that may read, 404 for none, rotation, audit, the limit,
  removal); Studio's `tests/identity.test.ts` (the workspace's account with the token, none without a token, refused when it cannot be
  had, the shared account for a workspace with none); in CI against a real Strapi and a real WordPress, the leak test: the tool
  provisions the workspace's account through a stand-in webx-control, which then writes for the person its own workspace's token
  names, is refused with another workspace's token and on its own (and, in Strapi, with the old headers and on the workspaces'
  records), and is rotated with the session already held still working and the old secret refused; the Rust engine's unit test for
  `revoke`.

**Step 11 - retire the legacy path** (only after every workspace has been on `control` for the agreed soak, D23).
- Shadow Strapi accounts set inactive and the `sso-credential` rows deleted; `WEBX_ENCRYPTION_KEY` rotated; Strapi's
  `mfa-enrollment` rows kept read-only 30 days, then deleted; legacy login routes answer 410; `docs/engine-contract.md`
  (auth, lines 17-19 and 217-220) and the C4 row of `docs/target-architecture.md` updated; security review signed off.
- Done means: `user-management`, `mfa-enforcement` and `cross-tenant-isolation` pass for a Strapi and a WordPress workspace.
  The login helper (`e2e/tests/_helpers.ts:62-71`) goes through the mock IdP; `mfa-enforcement` backdates the grace period
  through control, not Strapi's tenant row. A CI job `e2e-identity` copies `e2e-audit-control-plane` (`ci.yml:199-293`).
  WordPress runs in CI since C1 (2026-11-27): the `conformance-wordpress` job builds the image on a runner (ACF download included), installs
  it with `wordpress/bootstrap.sh` and makes editors with application passwords with wp-cli, so `e2e-identity` can start it the same way.
- Irreversible parts run behind an explicit operator command with a dry run. Rollback after this step is a restore from backup.

**Step 11 status, 2026-12-01: built and tested, not run.** It may only run after every workspace has been on `control` for the
agreed soak (D23), and none has switched yet. What was built:
- `webx-control/tools/retire-legacy.mjs`: a dry run unless `--apply`. It refuses to apply while any workspace is not on `control` or
  has not been on it for `--soak-days` (30), and without `--keep <the emergency Strapi super admin>` (D21). Applied, it sets every
  person's Strapi account inactive (never a service account, `svc-<key>@<domain>` included, or the kept one) and deletes the old SSO's
  shadow passwords (`sso-credential`), so nothing is left under `WEBX_ENCRYPTION_KEY`, which the operator then rotates. In WordPress it
  revokes every person's application passwords and makes them subscribers (D19), never a service user or `--keep-wp`. It writes
  `legacy_retired` in webx-control's audit log. `purge-mfa` deletes Strapi's old second-factor enrolments only 30 days after that row.
- `WEBX_LEGACY_SIGN_IN=off`, set by the operator after the tool has run:
  - Studio's password sign-in, its second step, the old SSO's start and callback and an engine session's refresh answer 410
    (`lib/legacySignIn.ts`), and a leftover engine session cookie reaches no engine;
  - Strapi believes the old unsigned acting headers nowhere (`WEBX_LEGACY_ACTING` no longer brings them back).
  - Strapi's MFA gate now compares the internal secret in constant time.
- **Differs:** the 30 days of read-only `mfa-enrollment` rows are kept by nothing writing them once the old sign-in is off, rather
  than by a lock on the type. The security review's sign-off is the operator's, before `--apply`.
- Proof:
  - `tools/retire-legacy-test.mjs` on the real binary with a fake Strapi and WordPress (13 checks: dry run, the soak, the kept
    accounts, what is set inactive, revoked and deleted, the audit row, the 30 days);
  - Studio's `tests/legacy-retired.test.ts`;
  - the CI job `e2e-identity`, which runs a browser test with every workspace on `control`, the old sign-in
    retired, and Strapi and WordPress checking the token: the password sign-in answers 410; isolation for two Strapi and two
    WordPress workspaces; an administrator adds, changes and takes out a person through webx-control; and past a grace period
    backdated in webx-control a person without a factor gets a session that may only set one up. The login helper goes through the
    mock provider.
  - The plan's three older specs (`user-management`, `mfa-enforcement`, `cross-tenant-isolation`) still drive the old sign-in, which
    they test until the retirement. That spec covers what they cover, through webx-control.

**Cutover gates.** A Strapi workspace may go to `both` after step 7 and to `control` after step 8; a WordPress workspace
after step 9. First a test workspace on `both` with the mock IdP and a real Keycloak (manual), then the first production workspace on `both`, then
`control`. No workspace switches before the review of this plan and of steps 1, 2 and 6 has happened (the plan's review was answered on
2026-11-30, steps 1 and 2 were reviewed with 3 to 5 on 2026-11-26, step 6 on 2026-12-01). Step 7, which is what a workspace on `both` runs
on, is best reviewed the same way before the first switch. Before a workspace switches, the privacy notice for its staff says that sign-in
rows in the audit log record the address a person signs in from (rule R11, section 6), and the list at the end of step 7's status is done.

## 4. Threat model and checklist for the security review

| Threat | Risk in this codebase | Control to build, and the test |
|---|---|---|
| Session fixation, login CSRF | No pre-login session id exists, so classic fixation is absent. The SSO state is an unsigned JSON cookie without `__Host-` (`sso/login/route.ts:25`), so a sibling subdomain can plant it; the MFA pending cookie carries the real engine token (`login/route.ts:63`), sealed so that the browser cannot use it (`lib/mfaPending.ts`); no `nonce` (`lib/oidc.ts:118-124`) | `__Host-` cookies in production; pending state in control with only an opaque id in the cookie; `state` + `nonce` + PKCE. Test: replay a callback with another browser's state; set the cookie from a fake sibling origin |
| CSRF | No token, no Origin check (`git grep`); `Lax` still sends cookies from same-site sibling origins such as another subdomain | Step 0 Origin/`Sec-Fetch-Site` check on every non-GET `/api/*`; refresh cookie `Strict` on `Path=/api/auth`. Test: a route-table test over `app/api/**/route.ts` posting cross-origin with the cookie, expecting 403 |
| Token theft, replay | The cookie is the engine's own token: a stolen WordPress cookie is a never-expiring credential (`lib/wordpress.ts:5-6`); logout revokes nothing (`logout/route.ts:5-11`) | 15 min access token; refresh rotation with reuse detection; logout revokes `sid`; sessions list and "sign out everywhere"; `auth_time` or `mfa` required for user, role, SSO and MFA changes; redact `Authorization` and `X-WebX-Acting` in logs. Test: reuse an old refresh token; `/api/cms/auth/me` is 401 right after logout |
| Signing key, rotation | One key, seed unencrypted in SQLite unless set from the environment (`idn:31, 59-73`); `kid` ignored (`idn:196-216`); no rotation procedure in `DEPLOY.md` (grep finds none) | Two-key JWKS, `kid`-strict verify, key from the environment in production, documented rotation (overlap at least 15 min; emergency: drop the old key, refresh tokens survive); callers refetch on an unknown `kid` at most once a minute, cache 5 min, accept a stale JWKS up to 24 h. Test: rotate under load |
| Revocation latency | Studio asks the engine who the caller is on every call (`gov:1724-1728`) and caches the roster 30 s (`gov:408`), so removal bites within about 30 s (reading, not measured); `webx-control/README.md:310-311` says an engine checking only the signature honours a token until it expires | Studio at most 30 s (sid cache), engine tokens 60 s, back-channel logout optional. Test: disable a user, measure the bound. Proposed bound: about 90 s worst case |
| MFA bypass | UI-only enforcement (`Shell.tsx:37`); downgrade by re-enrolment (`gov:1268-1281`); `disableMfa` needs a password SSO users do not know (`gov:1310-1314`); no MFA for WordPress (`login/route.ts:21-33`) or SSO (`gov:702, 841`); TOTP replay (`lib/totp.ts:56-62`); per-process counter (`gov:1331-1343`); unsalted recovery hashes (`lib/totp.ts:81-83`) | Enforce at session creation with `enroll` scope; disable and re-enrol need a current code; replay record; database counters; HMAC recovery codes; `mfa` claim. Test: each one as a negative case, and `mfa-enforcement` calls the API of an overdue user directly, not only the overlay |
| Tenant confusion | E-mail-to-workspace map overwrite (`gov:418`); browser-only switcher; unscoped callers accept any `?tenant=` (`gov:3506-3508`); WordPress `administrator` counts as super admin (`lib/cms/wordpress.ts:501`); `ai/audit` trusts a body tenant (`audit/route.ts:33-35`) | `tid` is the only workspace; `assertCanActOnTenant` compares to it; super admin only by an explicit control flag; engines take the tenant from the token and credential and ignore `?tenant=` and `X-Tenant` on acting calls. Test: extend `cross-tenant-isolation` with another workspace's key in query, body, header and `documentId`, for Strapi and WordPress, and a user in two workspaces |
| Privilege escalation through the acting-editor header | Unsigned headers honoured from a Super Admin account that does not need them (`sidx:168-178`); no acting concept in WordPress; any member can manage roles and users (`gov:1137-1213`) | Engines honour only a signed `aud=engine` token with matching `tid`; a credential without it is powerless; role changes need `admin`. Test: forged header with the real credential, A's token with B's credential, `viewer` write, replay after 60 s: all refused |
| Service credential leakage | One service token, held by Studio, Strapi, `webx-agent` and the tools (`webx-control/README.md:55`, `strapi-cms/src/utils/control-plane.ts:11-15`, `webx-agent/src/control.rs:20`), can mint any user's token (`ctl:854-862`); scheduler Super Admin password in Studio's environment with a public default (`cfg:54-55`, `strapi-cms/src/seed/seed.ts:920`); `WEBX_INTERNAL_SECRET` is MFA bypass, rate-limit bypass and internal API at once; `WEBX_SCHEDULER_SECRET` compared with `!==`; the e2e suite logs in as the scheduler (`e2e/tests/_helpers.ts:27-29`); Studio talks to control over plain HTTP on the compose network (`dc:460`) | Split by purpose (broker, data, engine read); per-tenant engine credentials encrypted in control; rotation tool; audit every credential read; constant-time compares; refuse default secrets in production; TLS or a private network documented. Test: the step 10 leak test; a grep for the default strings |
| Shadow-password removal | `sso-credential` holds a decryptable password for a real Strapi admin per SSO user (`gov:874-880, 897-899`): Studio compromise, or the key plus a database read, gives direct Strapi sign-in | Stop creating (step 7), deactivate and delete (step 11), rotate `WEBX_ENCRYPTION_KEY`. Test: after step 11, `/admin/login` with a shadow e-mail fails and the table is empty |
| SSO deprovisioning, JIT | See 1.2: 15 min timer, master-realm credential, mass deactivation on an empty list, 1000-user cap, automatic roster entry with the Editor role | Membership and sessions revoked at once in control; IdP removal found by back-channel logout and a per-workspace read-only client, never acting on an empty or failed list; JIT only when the workspace opts in, low default role. Test: a fake Keycloak returning `[]`, 500 and 1500 users |
| IdP trust, account takeover | `email_verified` ignored (`lib/oidc.ts:142`); binding by e-mail only | Issuer must equal the workspace's; verified e-mail by default; bind (issuer, sub) after first login and flag a new subject for a known e-mail. Test: unverified e-mail refused; same e-mail, new subject refused |
| Control plane down or slow | Many checks fail open today (`gov:1056-1063`, `layout.tsx:52`, `crp:310-313`); control serialises SQLite behind one mutex (`ctl:57`), so callers must cache revocation checks | Sign-in and refresh fail closed; issued tokens keep verifying from the cached JWKS; a stale revocation verdict is honoured 5 min, then writes are refused; engine backstops fail closed for service credentials. Test: stop control mid-session |
| Audit gaps | No sign-in or sign-out events; MFA and SSO events are audited by Studio and swallowed on failure (`gov:1712-1721`) | Control writes sign-in, refusal, refresh reuse, logout, revoke, membership, role, MFA and SSO changes to its own append-only table. Test: each event leaves a row carrying `sid` |

What the reviewer can run in about half a day:
- Read `idn` (issue, verify) and the new session code; feed it the token vectors from the step 1 tests.
- `git grep -n "sessionToken("`, `"actingSession()"`, `"adminEmails"`, `"X-WebX-"` and check each remaining hit is expected;
  the route-table test: every file under `app/api/**` is behind the session check, secret-protected, or on an explicit public list.
- Look at the cookies in a browser (names, flags, `Max-Age`, `Path`); stop control, rotate the key and disable a user, each
  mid-session; then the three e2e specs, and one manual run against Keycloak 26 (`dc:445`) with back-channel logout.

## 5. Not in C4

- The rest of the tenant record (plan, features, branding) stays in Strapi until the registry moves (C2, C3); only
  membership, roles, OIDC settings and the MFA policy move here. Field policies still match role names (mapping: step 7).
- Switching off the engines' own users, `/admin` login, `/api/console/users` and `export`, the unused SSO bridge
  (`strapi-cms/src/api/console/controllers/console.ts:24-45`) and the shared-secret routes: C6.
- A local-password option for customers without an IdP, SAML, SCIM: later (D10). Postgres for control: D3 (sessions add
  write load to one SQLite file).
- External integrators' Strapi API tokens (`cli-webx/webx.mjs:12`, `mcp-webx/server.mjs:16`, Studio's API tokens page,
  `gov:1403-1486`): outside WebX governance, documented as such. Visitors' routes (C5); the Stripe webhook's own check.
- The Rust engine verifying acting tokens: after R3 is wired into governance (not yet, `gov:100-102`).

## 6. Decisions D16 to D23, taken 2026-11-30

The user answered these on 2026-11-30, from the questions of the review page: every decision takes its recommendation, so steps 1 to 5
stand as built and steps 6 to 11 follow the recommendations below. Each paragraph keeps the alternatives that were weighed.

**D16 - Token and session lifetimes.** *Decided 2026-11-30: the recommendation.* How long does a person stay signed in, and what keeps them signed in?
Recommendation: 15 min access token (already `--token-ttl 900`), opaque rotating refresh token in control with 8 h idle and
24 h absolute (what Strapi allows today, `strapi-cms/config/admin.ts:10-11`), 20 s reuse grace, 60 s engine tokens, 30 s
revocation cache in Studio. Alternatives: (a) one long token, no refresh: simplest, but revocation takes as long as the token
lives; (b) an opaque session id checked on every request: instant revocation, but Studio stops when control does and the
single SQLite mutex (`ctl:57`) becomes the bottleneck. Consequence: about 90 s between disabling a user and their last
accepted engine call; refresh must leave the 10-per-10-minutes login bucket.

**D17 - Who completes the OIDC exchange.** *Decided 2026-11-30: the recommendation.* Recommendation: Studio, as built (`lib/oidc.ts`, `ctl:854`), with control
validating what Studio asserts (the workspace's issuer, verified e-mail, the (issuer, sub) link) and a separate broker
credential. Alternative: control does the exchange, so a compromised Studio cannot mint a session for an identity the IdP
did not vouch for and the client secret never leaves control; that needs RSA and ECDSA ID-token verification and an OIDC
client in Rust (`webx-control/Cargo.toml` declares Ed25519, SHA-2 and AES-GCM, no RSA or ECDSA). Consequence: with Studio
exchanging, the broker credential is a "mint anyone" key to rotate and keep off the network; the session API is the same
either way, so this can be swapped later.

**D18 - What proves the acting editor to an engine.** *Decided 2026-11-30: the recommendation.* Recommendation: a signed 60 s `aud=engine` token from control,
verified by every engine (as D11 says), plus a per-tenant service credential that is powerless without it. Alternatives:
(a) plain `X-WebX-Acting-*` headers (today's Strapi mechanism): no new engine code, but anyone holding the credential can
claim anyone; (b) a gateway in front of the engines that holds the credentials: nothing to verify in WordPress or Rust, but
engines can no longer back-stop (`docs/target-architecture.md:64` wants that kept) and it is one more service to secure.
Consequence: verification code in Strapi (Node), WordPress (PHP) and later Rust; engines need the JWKS and a sane clock.

**D19 - WordPress application passwords.** *Decided 2026-11-30: the recommendation.* Recommendation: editors have none. Each workspace gets one WordPress service
user (Editor, tied to the `wtenant` term) whose application password control stores encrypted and hands to Studio per call;
the acting token names the person; the mu-plugin applies base and custom role from the claims. Alternatives: (a) keep
per-editor application passwords as the input to control: a never-expiring credential stays in the browser cookie, today's
weakness; (b) an OIDC plugin for wp-admin: out of scope for a headless engine. Consequence: WordPress's logs show the service
user, so control's audit is the audit of record; `WP_ALLOW_HTTP_APP_PASSWORDS` must stay unset in production
(`wordpress/mu-plugins/auth-header-fix.php:16-18`).

**D20 - MFA: who enrols, what is trusted.** *Decided 2026-11-30: the recommendation.* Recommendation: control owns TOTP enrolment (screens stay in Studio,
`components/Security.tsx`); a workspace may also trust the IdP's `amr` (off by default; **unverified** whether the Keycloak 26.0
in `dc:445` emits it); "require MFA" is enforced at session creation. Alternatives: (a) leave it all to the IdP: no secrets
in WebX, but nothing to enforce against an IdP without MFA and `mfa-enforcement` has nothing to drive; (b) TOTP in WebX only,
ignoring IdP MFA: simplest, double prompts for IdP users. Consequence: control stores TOTP secrets, so they join the security
review; WordPress workspaces get MFA for the first time.

**D21 - Existing Strapi admins, shadow accounts, WordPress users.** *Decided 2026-11-30: the recommendation.* Recommendation: migrate with `migrate-users.mjs`; after
cutover set shadow accounts and migrated editors inactive (not deleted), keep one documented break-glass Strapi super admin per
deployment, delete `sso-credential` rows and rotate the key in step 11. Alternatives: (a) leave Strapi accounts active:
editors can still sign in to `/admin` with passwords, outside WebX governance; (b) delete them: irreversible, and authorship
references are lost. Consequence: every member must be able to sign in through OIDC first, so a workspace with no IdP cannot
be switched (D10); the checklist per workspace: IdP configured, all members matched by e-mail, at least one admin.

**D22 - Roles and who may manage people.** *Decided 2026-11-30: the recommendation.* Recommendation: four fixed base roles `admin`, `editor`, `author`, `viewer` in
control; custom roles stay an overlay that can only restrict (`gov:1223-1248`), stored as `memberships.custom_role`; only an
`admin` without a custom role manages users, roles, SSO, security and agent policy. Migration maps Strapi Editor to
`editor`, Author to `author`, a Super Admin listed on a workspace to `admin` (`tools/users-map.mjs:19`), and lists everyone who
loses today's de-facto admin powers (`gov:805, 818, 1870`) for the operator to promote. Alternatives: (a) keep today's rule
(every member without a custom role is an admin): no surprise, but a restricted member can still remove their own role;
(b) free-text roles as now (`idn:53-55`): flexible, cannot be reviewed. Consequence: a visible change for the demo pack's first editor account,
which the e2e specs treat as admin, so the seeds change.

**D23 - Cutover granularity and the rollback window.** *Decided 2026-11-30: the recommendation.* Recommendation: per-workspace `mode` plus the global
`WEBX_CONTROL_IDENTITY` kill switch; a test workspace, then the first production workspace on `both` for two weeks, then `control`; step 11 only after
all workspaces have been on `control` for 30 days. Alternatives: (a) one global switch: simpler, but one bad IdP setting locks
everyone out; (b) never remove the legacy path: keeps the shadow-password and engine-login surface D10 set out to drop.
Consequence: `both` keeps two membership sources in step through dual writes for the whole window, one more moving part and
the reason rollback stays cheap until step 11.

**Rules added while building steps 2 to 5, confirmed 2026-11-30.** These go beyond the plan above; they were found while building or in the
code review, each has a test, and the user confirmed all fourteen. Steps 6 to 11 keep them.
- R1. A workspace's provider is believed only about its own workspace: a session moves only to a workspace with the same provider; otherwise
  the person signs in there (`sessions.rs` `decide`, `switch`).
- R2. No workspace's provider can vouch for a super admin: a super admin signs in only through an identity an operator linked, never by e-mail
  or on the spot (`decide`).
- R3. A wrong refresh secret ends nothing, so whoever saw a session id cannot sign its owner out; only a replaced token shown after the grace
  ends the session (`refresh`).
- R4. webx-control enforces each workspace's `mode`: a `legacy` workspace has no sessions and no job tokens, a super admin's included, and
  setting `legacy` again ends them (`open_for_sessions`).
- R5. The broker may read a workspace's client secret, and only once the workspace is past `legacy` (`GET /internal/tenants/<key>/identity`).
- R6. A workspace's provider makes only new people on the spot and never adopts an account that exists (a membership comes first); the copy
  from Strapi turns making people on the spot off, although today's SSO adds anyone the provider vouches for as Editor; an on-the-spot role
  can never manage people (`decide`, `tools/migrate-users.mjs`).
- R7. A session opened inside the MFA grace period ends when the deadline passes; a session moved to another workspace takes on that
  workspace's requirement; an overdue owner's background jobs wait (`scope_for`, `check_live`).
- R8. A provider's own MFA counts only for its own workspace, and only when it says `mfa` in `amr` (`idp_checked_mfa`).
- R9. An operator can take a person's second factor away (a lost phone, no recovery code left); their sessions end
  (`DELETE /admin/users/<email>/mfa`).
- R10. The content audit takes its workspace from the session; naming another is a 403 (an unscoped super admin may name any)
  (`app/api/ai/audit`).
- R11. Sign-in rows in the audit table carry the person's address (`ip=`), so the privacy notice for staff needs a line before a workspace
  switches (section 3, cutover gates).
- R12. A token is good only while what it says is true: control refuses one whose workspace, role, custom role, super-admin flag or
  memberships changed, and a session's token from before a move or a change of its scope or second factor; the next refresh gives the right
  one (`identity.rs` `verify`, `sessions.rs` `verify_access`).
- R13. Switching the second factor off, or replacing it, ends the person's other sessions; a factor taken away or switched off stays so, and
  copying Studio's MFA again never brings it back (`sessions.rs`, `mfa.rs`).
- R14. The copy from Strapi speaks for Strapi's workspaces only: memberships and custom roles of workspaces only control knows are left
  alone, and it refuses while any workspace has switched (`tools/migrate-users.mjs`, `GET /admin/identities`).

## 7. Scheduled releases on the Rust engine (added 2026-12-12)

A release that falls due runs with nobody signed in, and the Rust engine takes a write only for a person: the workspace's own write
token and webx-control's acting token (`rust-engine/src/acting.rs`). **Decided 2026-12-12 (the project owner): a due release publishes
as whoever scheduled it**, not as a service identity of its own, and their standing is looked at again when it fires. (A scheduler
identity would be a publisher no one answers for in every workspace, with the right to publish whatever a release names.)

- **The grant** (`webx-control/src/release_grants.rs`, table `release_grants`, one row per workspace and release):
  `PUT /internal/tenants/<key>/release-grants/<release>` `{scheduledAt}` on the broker credential **and the person's own access token**
  (`X-WebX-Access-Token`, as for a change to a workspace's people): a good session of full scope in that workspace, of someone who may
  publish there (a super admin, or a base role that publishes: admin, editor), in a workspace that signs in through control. It replaces
  whoever vouched before. `GET` and `DELETE` need the broker credential only (a delete only takes authority away). It works from five minutes
  before its time to a week after it, and goes with its person (deleting them) and with its workspace.
- **The token**: `POST /internal/engine-token` `{purpose: "release", releaseId, tenantKey}`. The request cannot name anyone; the grant does.
  The token is a job's (`purpose` `job`, `job` `release:<id>`, no session), so the engine needs no change; its role is the person's now.
  Refused, with its reason and an audit row (`engine_token_refused`, actor `release`): `grant_unknown`, `release_not_due`,
  `grant_expired`, `owner_revoked` (gone, disabled, or no longer a member), `owner_cannot_publish`, `owner_mfa_required` (overdue with a
  second factor the workspace requires), `workspace_legacy`, `workspace_not_configured`. A token given is audited as `engine_token_release`.
- **Studio** (`lib/cms/governance.ts`, "Scheduled publishing on the Rust engine"): on a Rust workspace, a change to a release's `state`,
  `scheduledAt` or `items` that leaves it scheduled makes the person making it vouch first, so whoever last changed a scheduled release is
  the one it publishes as, and an author's change is refused (403, webx-control's words) before the release changes. A release that stops
  being scheduled, is deleted or is done has its grant withdrawn. One created already scheduled is refused (400: save it, then schedule it).
  `processDueReleases` publishes each item through `doPublish` as that person, the write token and the release's token around the engine's
  calls only; Studio's own rules (custom role, open review, the workspace an item belongs to) apply to them as to anyone; the audit row is
  theirs, with `actor` `scheduler` and `targetRef` `release:<id>`. A release that cannot publish (no grant, its time changed some other
  way, webx-control refuses, the workspace's write token cannot be had) is marked failed, its note saying why; scheduling it again vouches
  for it afresh. Strapi and WordPress workspaces still publish as the scheduler account.
- **Tests**: `release_grants.rs` (cargo test), `tools/release-grants-test.mjs` (the real binary, tokens verified as an engine does),
  `webx-studio/tests/scheduled-release-rust.test.ts`, and a browser test (a release scheduled in Studio publishes on
  the scheduler's tick; an author cannot schedule one).
