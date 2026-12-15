# WebX target architecture: Studio, WebX control plane, three engines

Status: direction decided 2026-11-22. This is the final architecture; the
plan below is how to get there from today. Off the critical path: the
first hub ships on Strapi as it is now, and stays a valid setup of the target.

## The target

```
              Editors                               Visitors
                 │                                     │
                 ▼                                     ▼
        ┌─────────────────┐                  public-site (static build,
        │   WebX Studio   │                  per tenant template)
        │  (the only UI)  │                       │            │
        └────────┬────────┘                       │ content    │ tenants, runtime
                 │                                │ (build)    │ (build + browser)
                 ▼                                │            ▼
   ┌──────────────────────────────┐               │   ┌──────────────────────┐
   │      WebX control plane      │◄──────────────┼───┤ (same control plane) │
   │ tenants · identity · roles · │               │   └──────────────────────┘
   │ governance · bookkeeping ·   │               │
   │ runtime routes               │               │
   └──────┬───────────┬───────────┘               │
          │           │ jobs, schedules, snapshots │
          │           ▼                            │
          │   ┌──────────────────────┐             │
          │   │ Agent worker         │  model: LiteLLM gateway
          │   │ (MicroAgent loop)    │  tools: Studio's governed tools
          │   └──────────────────────┘             │
          │ engine adapter (one contract)          │
          ▼           ▼            ▼               │
     Rust engine   Strapi      WordPress ◄─────────┘
     (WebX's own)  (optional)  (optional)
```

The customer chooses the engine **per tenant** (`tenant.engine`), and one
deployment can mix engines. Studio and the control plane are the same
whichever engine is chosen; an engine only stores and serves content.

| Part | Owns | Does not own |
|---|---|---|
| **WebX Studio** | All editing screens (Visual Builder, entries, media, releases, reviews, users, audit, agent) | Data: it calls the control plane and, through it, the engines |
| **WebX control plane** | Tenant registry; editors' identity (users, login, MFA, SSO); roles, custom roles and field policies; governance (permissions, review and release rules, audit log); bookkeeping (page versions and templates, menus, consent logs, agent threads, jobs and schedules); assistant embeddings; the public runtime routes (forms, captcha, consent, search stats, assistant, tenant contact); the rebuild trigger | Site content |
| **Agent worker** | Running the assistant's background jobs and schedules: it drives MicroAgent (see `webx-agent/README.md`), a Rust agent loop with no I/O of its own (plan approval, tool risk classes, call limits, resumable snapshots, memory, skills, triggers), and supplies its three connections: the model (through the LiteLLM gateway), the tools (Studio's governed tools, so tenant scoping, custom roles and field policies apply unchanged) and the approvals | Data: jobs, schedules, threads, snapshots and memory notes are stored in the control plane; the model itself |
| **Engine** (Rust, Strapi or WordPress) | A tenant's content: entries, drafts and publish, locales, blocks, media; the read API the public-site build uses | Users, tenants, permissions, bookkeeping, runtime routes |
| **public-site** | Rendering | Reads content from the tenant's engine, and tenants and runtime routes from the control plane |

Choices a customer makes:

| Setup | Runs | Fits |
|---|---|---|
| Rust | Studio, control plane, Rust engine, one database | Smallest footprint; no Node CMS; no GPL CKEditor packages; air-gapped builds from a snapshot |
| Strapi | Studio, control plane, Strapi | Teams that want Strapi's ecosystem or already run it (the first deployment today) |
| WordPress | Studio, control plane, WordPress | Organisations already on WordPress |

## Where we are today

| Concern | Today | Target |
|---|---|---|
| Tenant registry | Strapi (`api::tenant`), read by public-site through `/api/tenants/keys` and `/resolve` | Control plane |
| Studio's records | Strapi, for every tenant, WordPress ones included (`BOOKKEEPING_UIDS` in `webx-studio/lib/cms/governance.ts`: audit log, field policies, custom roles, releases, reviews, page versions, page templates, menu items, consent logs, agent threads, jobs and schedules; of these the audit log, page templates and versions, agent threads, reviews, releases, jobs and schedules are already read from the control plane when it is configured) | Control plane |
| Editors' login | Per engine: Strapi admin users or WordPress application passwords; Studio holds the engine's token in its cookie | Control plane; engines get a per-tenant service credential, and the acting editor is passed along (the pattern `withServiceToken` and `withActingSession` in `webx-studio/lib/strapi.ts` already use for background jobs) |
| Governance | Studio (`governance.ts`); Strapi's own hooks in `strapi-cms/src/index.ts` repeat tenant isolation as a backstop | Control plane; engine-side isolation kept as a backstop |
| Runtime routes | Strapi for Strapi tenants; WordPress plugins for WordPress tenants (`lib/publicCmsRule.mjs`) | Control plane, for every engine |
| Assistant embeddings | Strapi (`api::doc-embedding`) or pgvector (`webx-studio/lib/vectorstore.ts`) | Control plane (pgvector or its own table) |
| Rust engine | Read-only copy of Strapi (`rust-engine/`, snapshot mode) | A full engine with its own store, write API and media |

So most of the work is moving things **out of Strapi into the control plane**.
Once that is done Strapi and WordPress are pure content engines, and the Rust
engine only has to match them, which is much smaller than building a Strapi
replacement: no users, no login, no roles, no runtime routes.

## Size of what moves out of Strapi

Counted in `strapi-cms/` on 2026-11-22: 48 content types (25 with draft and
publish, 11 localized), 37 components; about 3,700 lines of custom code
(`src/index.ts` 352 lines of isolation hooks and audit; controllers, routes and
services 2,491; utilities and middlewares 902: answer, retrieval, LLM, captcha,
MFA/TOTP, PII encryption, rate limit, tenant, SEO, GA4). Of the 48 types, 13
are Studio's bookkeeping, the tenant type is the registry, and the form
inboxes, consent and search-stat types belong to the runtime routes: those go
to the control plane. The rest are site content and stay in the engine.

On the Studio side, the engine adapters are small (`strapi.ts` 324 lines,
`wordpress.ts` 570); `governance.ts` (3,418 lines) already holds the
permission logic and becomes part of the control plane.

## Decisions to make

| # | Decision | Recommendation |
|---|---|---|
| D1 | Is this part of the first client's delivery? (decided at handover) | No: a WebX product track. That client keeps Strapi, which is one of the three setups of the target. |
| D2 | Where the control plane runs | A separate service (`webx-control`), not inside Studio's Next.js server: public-site and visitors' browsers must reach the tenant registry and runtime routes, and Studio should not be public. Written in Rust in the same Cargo workspace as the engine, sharing the store, auth and isolation code; the assistant's background loop runs in a separate worker built on MicroAgent (D13), not in Node as first proposed. |
| D3 | Database, built 2026-11-30 | Postgres in production, SQLite for development and CI, same `sqlx` code. The control plane and the Rust engine may share one Postgres (separate schemas) in the Rust setup. Built: both services' SQL goes through one layer, `src/db.rs`, the same file in each (CI compares them). It keeps rusqlite's calls on top of sqlx, so the services' code is the same for both databases. SQLite stays the default. `WEBX_CONTROL_DATABASE_URL` and `WEBX_ENGINE_DATABASE_URL` switch a service to Postgres, each in its own schema (`webx_control`, `webx_engine`, or the one `?schema=` names). Both can share one database, Strapi's included, under its nightly `pg_dump`. The layer handles what differs: placeholders, column types, SQLite's `rowid`, text sorted byte by byte, `PRAGMA user_version`, and SQLite's JSON functions and casts. `copy-db --from <file>` moves a SQLite deployment into an empty schema, keeping ids. CI runs every unit and tool test of both services again on Postgres. Each service holds one connection at a time, as it did with SQLite, so run one instance per schema. |
| D4 | Engine contract | The engine contract (`engine-contract.md`) shrinks to content only: read API (section 6) and the content part of the write API (section 8: schema, entries, publish, media). Users and auth move to a new control-plane section. The read API keeps Strapi's format for Rust, so public-site does not change. |
| D5 | Content model | Keep Strapi's `schema.json` format as WebX's content-model format, with the source of truth in a top-level `content-model/` folder; Strapi's copies are generated from it and CI fails if they differ; the Rust engine reads it directly; WordPress keeps its fixed post-type registry. |
| D6 | WordPress-native forms (Phase 7: polls, complaints, applications, breaking news in WordPress plugins), built 2026-11-28 | Move the form inboxes to the control plane like Strapi's; breaking news is content and stays in WordPress. Built: with `PUBLIC_CONTROL_URL` set, the WordPress workspaces' contact messages, complaints and job applications, and their captcha, go to webx-control (`public-site/lib/wpForms.ts`); each workspace keeps its own reference prefix and staff address there (`PUT /admin/tenants/<key>/forms`: the prefix WordPress gave it; a workspace that sets none gets the deployment's `WEBX_REF_PREFIX` and `WEBX_COMPLAINT_NOTIFY_EMAIL`); Studio's inbox of a WordPress tenant lists WordPress's submissions and webx-control's as one, as a Strapi tenant's does; WordPress's old ones can be moved, optionally, with `webx-control/tools/migrate-wp-forms.mjs` (personal data decrypted from WordPress's key and encrypted under control's, files carried, and with `--move` each post and its file deleted from WordPress). Polls stay in WordPress, as they stay in Strapi: a vote is a count on content. WordPress's own copies were public until 2026-11-30: its REST API gave anyone the complaints, applications and contact messages, and a form's file was an ordinary media upload anyone could list and download. Now only editors who may read a workspace's submissions can read them, and the files are stored encrypted and served only to those editors (`wordpress/mu-plugins/public-forms-privacy.php`). Files stored before that change are protected from WordPress's Settings → WebX Forms (DEPLOY.md). |
| D7 | Migrating existing tenants | Move bookkeeping and identity for every existing tenant, Strapi and WordPress alike, to the control plane while their content stays where it is; no tenant has to change engine. |
| D8 | First Rust tenant | A new test tenant on the hub template; then any customer that chooses the Rust setup. |
| D9 | Unknown or missing tenant, decided and built 2026-11-27 (until then every engine answered an unknown key with the default workspace's content) | An explicit unknown key returns an empty result (a 404 for one document, a write or the tenant lookup) and only a request that names no tenant falls back, so a typo never serves another organisation's content. Strapi, the Rust engine and webx-control do this (webx-control's `--strict-tenants` switch is gone: it is the only behaviour), WordPress already read nothing for such a key (its own form routes, which D6 moves, file it under no tenant), public-site renders a page asked for an unregistered key under that key with no brand, and the conformance suite's `unknown-tenant` case checks every engine (`engine-contract.md` section 2). |
| D10 | Identity (C4), decided 2026-11-24 | webx-control keeps users, workspace membership and roles and signs people in through OIDC providers (Keycloak and the like, as Studio's per-tenant SSO already does). It stores no passwords. A customer with no identity provider needs one; a local-password option can be added later if wanted. |
| D11 | Session (C4), decided 2026-11-24 | webx-control issues a short-lived signed token (user, workspace, role). Studio and every engine verify it with a public key, so no engine has its own login. |
| D12 | Visitor-facing routes (C5), decided 2026-11-24 | They live in webx-control (consent, complaints, applications, forms, tenant lookup for the browser): it validates, rate-limits, stores and notifies, whatever engine a workspace uses. Engines stop serving them. |
| D14 | Form attachments (C5), default taken 2026-11-25, open to change | A complaint's or application's file is kept in webx-control's own database, encrypted with the personal-data key, at most 5 MB, documents and images only with their content checked, served only to Studio as a download. An S3-compatible object store can replace the table later without changing the routes. |
| D15 | E-mail from the control plane (C5), default taken 2026-11-25, open to change | webx-control sends the acknowledgements and the staff notice itself over SMTP (`WEBX_SMTP_URL`), through an outbox written before the send: encrypted while it waits, wiped once sent, retried with growing waits. Strapi's email plugin stops being needed. |
| D16 to D23 | C4 identity, decided 2026-11-30 (asked 2026-11-25): each takes its recommendation, which steps 1 to 5 already follow | Token and session lifetimes (D16): a 15-minute token and a refresh token kept in the control plane that rotates, ending after 8 hours idle or 24 in all. Who completes the OIDC exchange (D17): Studio, with the control plane checking what it asserts. What proves the acting editor to an engine (D18): a signed 60-second token every engine verifies, with a per-workspace service credential that is powerless without it. WordPress application passwords (D19): editors have none; each workspace has one WordPress service user whose password the control plane keeps. MFA (D20): TOTP kept in the control plane, a provider's own MFA trusted only where a workspace turns that on. Existing accounts (D21): copied, then set inactive, with one documented emergency Strapi super admin per deployment. Roles (D22): admin, editor, author and viewer, custom roles only narrowing them, and only an admin without a custom role manages people. Cutover (D23): workspace by workspace behind a global switch, a test workspace first, then the first production workspace on both ways for two weeks; the old way is removed 30 days after the last workspace switches. The 14 rules added while building steps 2 to 5 were confirmed too. All in `docs/c4-identity-plan.md` section 6, with the alternatives weighed. |
| D13 | Assistant worker (C5), decided 2026-11-24 | A separate worker service, built on MicroAgent (see `webx-agent/README.md`; a Rust agent loop with no I/O: plan approval, tool risk classes, limits, resumable snapshots, memory, triggers, skills), not the Node worker D2 first proposed. The worker implements MicroAgent's `Host` (model call through the LiteLLM gateway, tools through Studio's governed tools); jobs, schedules and snapshots are stored in webx-control. |

## Plan

Two tracks. The control-plane track comes first because it decides what an
engine has to do; the Rust track can start alongside it with C1 and R1–R2,
which do not depend on it.

### Track C: WebX control plane (about 7–10 weeks)

| # | Milestone | Effort |
|---|---|---|
| C1 (done 2026-11-27: the suite in `webx-studio/tests/conformance/` covers entries, draft and publish, locales, list, errors, validation, tenant isolation and the media library, and an engine's known gaps are named in its harness, where they run as TODOs; it passes on the in-memory reference engine, the Rust engine and Strapi, and WordPress meets all but one (an edit of a published post goes live at once: WordPress keeps one copy of a post); all three engines run in CI, WordPress in its own job with the Strapi it asks about tenants; its first runs found that WordPress's tenant backstop deleted every post created through the REST API once it could reach Strapi, that WordPress did not scope media writes by tenant (another tenant's editor could change an image), that its lists ignored field filters, and that it published posts with no title, all fixed the same day) | Engine conformance suite: one engine-neutral test set for the adapter interface (contract section 9.3), run against Strapi and WordPress | 3–4 days |
| C2 (done 2026-11-23: `webx-control/` with the tenant registry, public routes and admin API, parity test and build test in CI; `WEBX_CONTROL_URL` in public-site; Studio's own tenant routing and Postgres are not done) | `webx-control` service and store; tenant registry moved, with `/tenants/keys` and `/tenants/resolve` served by it; public-site reads tenants from it; build test identical | 6–8 days |
| C3 (started 2026-11-23: the audit log, then 2026-11-24 page templates and page versions, then 2026-11-25 the agent's threads, reviews and releases, are in webx-control (a review or release names its workspace by key there, which Studio lists, stamps and checks in place of Strapi's `tenant` relation; the publish gate and the release scheduler read them from there, the scheduler publishing each item as the workspace that made the release; the migration reads each workspace's rows from Strapi to get the key; a live CI test), with Studio switching by `WEBX_CONTROL_URL` + `WEBX_CONTROL_SERVICE_TOKEN` and migration tools; jobs and schedules moved with C5's queue; consent logs, search statistics and the four form inboxes are read next to the engine's own; custom roles are stored there too, and since C4 steps 8 and 9 the engines read an acting person's custom role from there; and on 2026-12-01 the rest, each moved when the operator names it in WEBX_CONTROL_HOLDS after copying it (`tools/migrate-records.mjs --types`): field policies (Strapi applies them from `GET /engine/field-policies`), menu items (published by a publishedAt; the public sites' build reads them from `GET /api/menu-items`; publishing and unpublishing one now checks its workspace, which it did not) and the workspaces' own records (read from webx-control; written to Strapi first, which the engines still scope their content by until C6, then copied whole with Strapi's id)) | Bookkeeping moved: the 13 `BOOKKEEPING_UIDS` types behind one control-plane interface in `governance.ts`; data migrated from Strapi; audit log written by the control plane only | 8–12 days |
| C4 (started 2026-11-24: users, memberships and Ed25519 signed tokens with a published key, tested on the real binary; Studio sign-in through it, user migration and engine verification are not done; 2026-11-25: the plan for the rest is written, `docs/c4-identity-plan.md` (steps 0 to 11, a threat model and decisions D16 to D23), and waits for review; of its steps only steps 0 to 5 are built: step 0 (2026-11-25: five fixes that do not change who can sign in: a cross-site check on Studio's API, a current code to replace an MFA factor that is on, a Keycloak user list that is whole or an error, an audit skip that needs the internal secret, a constant-time scheduler secret and no public default scheduler password in production), and, in webx-control only, switched off and with nothing calling them, steps 1 and 2 (2026-11-26: tokens that carry the session, workspace and role and are checked strictly for algorithm, key id, audience and times; a two-key key set so the signing key can be rotated; separate broker and engine credentials; sessions with a refresh token that rotates and ends the session when a replaced one is replayed, sign-in identities, a rule that a workspace's provider is believed only about its own workspace and never about a super admin, ending sessions on every kind of change, a row in the audit table for each event, and the 60-second token an engine verifies; tested on the real binary), then step 3 (2026-11-26: each workspace's sign-in settings with a mode that is legacy until an operator switches it, so no workspace has control sessions before then, a super admin's included; the provider's client secret sealed under a key of control's own; four fixed base roles and custom roles that only narrow them; and a copy of Strapi's people, settings and custom roles that reports who stops managing a workspace and refuses to leave one without an admin), step 4 (2026-11-26: a second factor kept in control, TOTP with no code accepted twice, wrong codes counted per person in the database, recovery codes kept only as tags, a sign-in that waits for the code before any session exists, a session that may only set one up once a workspace's grace period is over, and a copy of Studio's enrolments that keeps people's authenticators) and step 5 (2026-11-26: every engine call of Studio's takes its credential from one module, so the control session can be added there; the content audit takes its workspace from the session); a code review of steps 1 to 5 by three reviewers found nothing critical or high and its 17 findings were fixed (the last, tying a job's engine token to its stored job and its running worker, a day later), and no step that changes who can sign in to Studio starts before the review; the review was answered on 2026-11-30: every recommendation taken (D16 to D23) and the 14 rules added while building confirmed, and step 6, sign-in through webx-control next to the old way, was built the same day: switched off by default and with every workspace still `legacy`, Studio checks the session's tokens as control does and asks it every 30 seconds whether the session still holds (failing closed), keeps the refresh token for `/api/auth` only, moves the session between workspaces and ends it at logout, and calls Strapi as the person through the service credential; tested on the real binary with a mock sign-in provider and in a browser in CI; no workspace switches before step 7; step 6 was reviewed on 2026-12-01 by three reviewers, whose critical, high and medium findings (a session reaching Strapi types outside its workspace's, an OIDC mix-up between workspaces, a fall-back to unscoped mid-request, a proxy path traversal, and, already live for everyone, a filter injection into Strapi's query and an open redirect after sign-in) are fixed with tests; step 7 was built on 2026-12-01, still switched off: for a workspace that signs in through webx-control, its people, roles, provider and MFA requirement are kept there and Studio's Users, SSO and Security screens change them through it, only for an administrator without a custom role signed in that way (webx-control checks again with the person's own token), with Strapi kept in step for the password sign-in "both" keeps; a person sets up their second factor there; a background job's owner is checked there; building it closed four older holes (any member rewriting their workspace's roster, SSO and agent policy through the generic route; deleting any account through the people screen; a workspace administrator handing out the engine's Super Admin role; and a session that may only set up a second factor reaching what webx-control holds); step 7 was reviewed the same day by three reviewers, and what they found is fixed with tests: a critical hole live for everyone (a member deleting their own workspace's row was then taken for an operator), a session the engine turned down reading every workspace's bookkeeping, an administrator able to take over another workspace's person by adding them and picking the provider (the provider is the operator's again), and the password way in of a "both" workspace getting around the second factor kept in webx-control); step 8 was built the same day, off until Strapi has the engine credential: Strapi believes who Studio acts for only from webx-control's signed 60-second token in a workspace that signs in through it, applies that person's role from webx-control (an author changes only their own entries, a viewer only reads), and keeps the old headers only for workspaces still on the old way; tested against a real Strapi in CI; step 9 was built the same day, off until WordPress has the engine credential: WordPress believes who Studio acts for only from webx-control's signed token, holds the call to that person's workspace, role and custom role itself (reads included), and a WordPress workspace can then be signed in to through webx-control; tested against a real WordPress in CI; step 10 was built the same day, off until an operator gives a workspace its own credential: each workspace's own service account on its engine, kept sealed in webx-control and read by Studio per call (audited, limited), believed by the engines for its own workspace only and refused without a token, so a leaked credential gives nothing on its own and never another workspace; a tool provisions, rotates with no downtime and removes it; tested against a real Strapi and WordPress in CI; step 11 was built the same day and is not run: an operator command retires the old sign-in (a dry run unless --apply, refused before every workspace has soaked on "control" and without the emergency super admin to keep; it sets people's Strapi accounts inactive, deletes the old SSO's shadow passwords, takes WordPress people's application passwords and editing role, and purges Strapi's old MFA enrolments 30 days later), then WEBX_LEGACY_SIGN_IN=off retires the old routes (410) and the old acting headers; the CI job e2e-identity checks isolation for Strapi and WordPress workspaces, user management and MFA enforcement with every workspace on "control" and the old sign-in retired) | Identity: users, login, sessions, MFA, SSO and roles in the control plane; Studio logs in to WebX, not to an engine; engines get per-tenant service credentials with the acting editor passed along; e2e `user-management`, `mfa-enforcement` and `cross-tenant-isolation` pass for Strapi and WordPress tenants | About 33 days, the plan's estimate (10–15 before it); steps 6 to 11 are about 19 |
| C5 (started 2026-11-24: `webx-agent`, the worker that drives MicroAgent with a model client, a tool gateway, autonomy levels and resumable snapshots, tested against mocks; Studio's side of the gateway is built (webx-studio/lib/agent/toolGateway.ts and app/api/internal/agent-tools/); the job queue with leasing is in webx-control (`jobs.rs`) and the worker serves it (`webx-agent serve`), tested end to end on the real binaries; the schedule store with due/advance/disable is there too (`schedules.rs`), and Studio can use both: `WEBX_CONTROL_QUEUE=1` (with the control URL and token) moves job creation, listing, control, the workers' leases and the schedule tick to the control plane (`webx-studio/lib/cms/queue-store.ts`), unit-tested, and its list, read and cancel run against a live Studio in CI; existing Strapi jobs are not copied; the first runtime route is built end to end, `POST /api/consent-logs` (`visitors.rs`: size limits, per-address rate limit, CORS for the public sites' origins, stored as given, a summary for the dashboards), with public-site's `PUBLIC_CONTROL_URL` to reach it, Studio's Cookie Consent page and Strapi's analytics reading the control plane's rows next to the engine's, and a live CI run of the Studio reads; search statistics are the second (`search_stats.rs`, with Studio's search insights reading both sources) the captcha the third (`captcha.rs`), and the form inboxes the fourth (`forms.rs`, `pii.rs`, `files.rs`, `outbox.rs`, `mailer.rs`: the four types with personal data encrypted at rest in Strapi's format, references, tracking, captcha, rate limits, file attachments encrypted at rest (D14), mail through an outbox over SMTP (D15), read and edited through the records API; 90+ unit tests and a real-binary test with a fake mail server; Studio's Forms inbox, the generic content screens and Strapi's dashboard read them next to the engine's own, with a file download that checks workspace and role, and a live CI run of all of it; the optional migration from Strapi (`webx-control/tools/migrate-forms.mjs`, rows and files, tested against a fake Strapi); then the WordPress-native forms (2026-11-28, decision D6: the WordPress workspaces' contact messages, complaints and job applications go to webx-control with `PUBLIC_CONTROL_URL` set, each workspace keeping its own reference prefix and staff address, and Studio's inbox of a WordPress tenant reads both places; polls stay in WordPress); public-site's forms and captcha follow `PUBLIC_CONTROL_URL`); the visitors' site assistant is the fifth route (`assist.rs`, `llm.rs`: retrieval over the workspace's published content read from its engine, answers with sources and checked citations or the quoted best passage, simplify, translate and find; tested against a fake engine and a fake LiteLLM); the Studio agent worker is the separate `webx-agent`) | Runtime routes moved: captcha, rate limit, consent logs, search stats, forms with PII encryption, tenant contact, the assistant worker built on MicroAgent (D13: the `Host` implementation, job and schedule storage in the control plane, MicroAgent triggers for schedules, snapshots for resuming after a restart); `PUBLIC_CMS_URL` points at the control plane for every engine | 10–15 days |
| C6 (done 2026-12-01, each part behind a switch: with WEBX_CONTROL_OWNS=1 Strapi's copies of the moved types and routes answer 410 (the bookkeeping, the visitors' rows and routes, the queue, and field policies and menu items once held), WordPress's form routes too, and Studio reads those lists from webx-control alone; the engines keep their content, media, users and the workspaces' records the content names; the engine contract is rewritten for an engine that only holds content (`docs/engine-contract.md`, D4, with section 8a on the acting token every engine checks); and the rebuild trigger is webx-control's (`src/rebuilds.rs`: Studio tells it, with WEBX_CONTROL_REBUILDS=1, and it calls its build hook once things are quiet, one call at a time, every workspace asked for; tested on the real binary)) | Strapi and WordPress as pure content engines: their copies of the moved types and routes switched off; contract rewritten (D4); rebuild trigger from the control plane | 3–5 days |

### Track R: Rust engine as a full engine (about 4–6 weeks)

No users, login or runtime routes: the control plane provides those.

| # | Milestone | Effort |
|---|---|---|
| R1 (done 2026-11-23: `content-model/` with `sync.mjs check|write|adopt`, CI job `content-model`, the Rust exporter reads it; Studio still reads Strapi's content-manager) | `content-model/` as the source of truth (D5); Strapi's copies generated; CI check | 2 days |
| R2 (done 2026-11-23) | Store and database mode for reads: snapshot imported into the store; today's build test identical against the database mode | 5–7 days |
| R3 (done 2026-11-23 as engine write API, per-tenant tokens and adapter `rust.ts`, conformance 11/11; the unique rule (per type, tenant and locale, Strapi's error shape) is in `rust-engine/src/write.rs`; and on 2026-12-01 the rest: `engine: "rust"` is in the tenant type (Strapi's and Studio's) and in Studio's engine resolution, and a Rust workspace's people, who have no engine login, sign in through webx-control (C4) and reach it on the workspace's own write token kept there (C4 step 10) with their signed token, which the engine checks itself and holds the write to (their workspace, base role, custom role; a write token alone does nothing): switched on by WEBX_RUST_URL and WEBX_RUST_CHECKS_ACTING=1 on Studio and the engine credential on the engine; background jobs run there since 2026-12-11, through webx-control's job queue; tested on the real binary in CI) | Content write API: entries, drafts and publish, locales, validation against the content model, unique slug per tenant and locale, tenant isolation, service-credential auth; Studio adapter `rust.ts`; `engine: "rust"` in the tenant type and in Studio's engine resolution | 8–12 days |
| R4 (done: upload, library, edit, delete per tenant 2026-11-23; dimensions, and Strapi's resized formats with its object shape, 2026-12-01) | Media: upload, the same resized formats and object shape as Strapi (`thumbnail`, `small`, `medium`, `large`), list, update, remove; local folder, S3-compatible later | 4–6 days |
| R5 (done 2026-11-23 as a test tool: a hub-template tenant written only through the write API, registered in webx-control as engine `rust`, built into a site; public-site accepts engine `rust` and `WEBX_ENGINE_URLS` per-tenant engine URLs; media URLs of such a tenant are made absolute against its own engine, covered by `public-site/tests/engineUrls*.test.ts`; the content migration tool 2026-12-11: `rust-engine/tools/export-tenant.mjs`, then `webx-read-engine move-in`, drafts and media included, tested against a real Strapi with the public site built from the moved store, and Studio on a moved workspace in a browser, a background job of the assistant's included; **no live workspace has been moved**; a release scheduled in Studio publishes as whoever scheduled it, 2026-12-12: `webx-control/src/release_grants.rs`, docs/c4-identity-plan.md section 7) | First Rust tenant (D8): Strapi-to-Rust content migration tool (drafts and media included); conformance suite (C1) and e2e `studio-roundtrip` pass for it | 4–6 days |

Snapshot mode stays: an engine of any kind can export a snapshot for an
air-gapped public-site build, served by the read-only Rust binary.

### Order

1. C1 and R1 (both small, and everything else is tested with them).
2. C2, with R2 alongside.
3. C3 and C4: the large moves out of Strapi.
4. R3–R5 once C4 has fixed how engines are called (service credential and
   acting editor).
5. C5 and C6.

## The tests that decide "done"

- **Conformance:** the engine suite (C1) passes for Rust, Strapi and WordPress.
- **Read side:** the engine's build test identical for each moved
  piece (tenants from the control plane, content from the Rust database mode).
- **Same site whatever the engine:** a tenant's content migrated from Strapi
  to Rust builds the same site.
- **End to end:** `studio-roundtrip`, `user-management`, `mfa-enforcement` and
  `cross-tenant-isolation` pass for one tenant of each engine.

## Risks

- **MicroAgent is the user's own young crate** (one dependency, MIT). Pin it to a commit in `Cargo.toml`, keep the `Host` adapter thin, and treat its plan approval and risk classes as the assistant's safety boundary: a tool's risk class must be set from the tenant's governed permissions, never left at a default. Studio's existing agent tests (`webx-studio/tests`, `eval/`) are the behaviour the worker has to keep.

- **Identity is security-critical.** Moving login, MFA and SSO out of the
  engines makes them WebX's code to secure. Security review before C4 ships.
- **Engines lose their own users.** Editors no longer log in to Strapi's admin
  or WordPress's dashboard directly. A customer that wants that keeps it, but
  then the engine's own permissions apply, outside WebX governance; that has to
  be documented.
- **Hidden behaviour in Strapi.** Component ids, media format objects, relation
  shapes, i18n defaults. The build test covers the read side; C1 must cover
  the write side before R3.
- **Migration of live tenants.** C3 and C4 move the live records of every
  deployed workspace. Each move needs a dry run, a rollback and a check that the
  built site is unchanged.
- **Three engines to keep in step.** Every new content type or block must work
  in all three. D5 keeps the model in one place; C1 checks the behaviour.

## Effect on the existing plans

- `rust-engine-plan.md`: milestones 1–5 stay as built (snapshot mode).
  Milestone 6 (reading Strapi's Postgres directly) is dropped: the Rust engine
  gets its own store instead.
- `engine-contract.md`: rewritten in C6 (D4). Until then it describes today.
- `hosting-plan.md`: gains the `webx-control` service in every setup.
