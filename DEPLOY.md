# Deploying WebX Studio

Two supported paths. Pick by audience:

| Path | Best for | What you run |
|---|---|---|
| **A. Docker Compose** | self-host, on-prem, air-gapped, a quick full-stack demo | one host, `docker compose up` |
| **B. Managed (Vercel + hosted Strapi)** | public SaaS demo, zero ops | Vercel for the admin, a Strapi host + Postgres |

Both use **Postgres + pgvector** in production (SQLite is dev-only).

---

## A. Docker Compose (full stack)

Brings up Postgres+pgvector, Strapi, WebX, and (optionally) the LiteLLM gateway.

```bash
cp .env.production.example .env
# fill DATABASE_PASSWORD + the 5 Strapi secrets:
node -e "for(const k of['APP_KEYS','API_TOKEN_SALT','ADMIN_JWT_SECRET','TRANSFER_TOKEN_SALT','JWT_SECRET'])console.log(k+'='+require('crypto').randomBytes(16).toString('base64'))"
# (APP_KEYS wants 2+ comma-separated keys — run twice and join with a comma)

docker compose up -d --build              # db + strapi + webx
docker compose --profile ai up -d --build # also start LiteLLM
```

- WebX → http://localhost:3000  ·  Strapi admin → http://localhost:1337/admin
- First run: open the Strapi admin and create the first admin user.
- The stack starts with no demo content. For a demo install, set `WEBX_SEED_DEMO=1` in `.env` for the first start
  ([Demo content](#demo-content-webx_seed_demo)).
- AI: set `LITELLM_URL=http://litellm:4000` (+ a provider key) in `.env`, or
  leave it empty — every AI feature degrades gracefully.
- RAG at scale: set `WEBX_VECTOR=pgvector` and `PGVECTOR_URL` to the bundled db.
- Your own values: `WEBX_DEFAULT_TENANT` (the default workspace) and `WEBX_REF_PREFIX` (what a form's reference number begins
  with) are yours to name in `.env`; left empty they are the first workspace created, and `REF`. Whatever else is particular to
  your deployment, such as a service `docker-compose.yml` does not have, goes in a `docker-compose.override.yml` next to it:
  Docker Compose reads that file on its own and merges it over `docker-compose.yml`, which then stays the same for every
  deployment and can be updated without touching your values.

Services declare `healthcheck`s; `docker compose ps` shows health. Uploads and
DB persist in named volumes (`strapi-uploads`, `db-data`).

---

## B. Managed (Vercel + hosted Strapi)

1. **Strapi** — deploy `strapi-cms/` to a Node host (Render / Railway / a VM)
   with a managed **Postgres** (enable the `pgvector` extension). Set
   `DATABASE_CLIENT=postgres` + `DATABASE_URL` and the five Strapi secrets.
2. **WebX** — import `webx-studio/` into **Vercel**. Set `STRAPI_URL` to the
   Strapi URL, plus `LITELLM_*` / `WEBX_VECTOR` / `PGVECTOR_URL` as needed.
   `output: "standalone"` is already set; Vercel builds it directly.
3. **LiteLLM** (optional) — run as its own service (Render/Fly) with a Redis
   cache; point `LITELLM_URL` at it. Mint per-tenant virtual keys with budgets.

---

## Demo content (`WEBX_SEED_DEMO`)

Strapi can fill its database with demo content (sample workspaces, articles, services, pages and media, and editor accounts)
where the edition carries a demo pack. The Community edition has none: there `WEBX_SEED_DEMO` changes nothing, and Strapi's log
says at every start that this edition has no demo pack. Where there is one, it fills whatever it finds empty, so on a site with
real content it would put tags on real articles, pictures in real galleries and demo analytics ids on a real workspace. Hence:

| `WEBX_SEED_DEMO` | Demo content written |
|---|---|
| not set (the default) | into a fresh database, outside production. With `NODE_ENV=production`, never. |
| `1` | at this start, whatever the database holds. For a demo or test install in production mode: set it, start Strapi once, take it out again. Never on a site with real content. |
| `0` | never, into a fresh database either. |

A database is fresh when it has no workspace and no admin account. A first start that was stopped or failed part way is finished
at the next one. Strapi's log says at every start whether the demo content is being written, and why.

Every start, whatever the setting, still makes sure of what the platform needs, writing only what is missing: the Thai locale,
the roles' and the public's permissions, the scheduler's account, and the default workspace (`WEBX_DEFAULT_TENANT`, else the
first one created) for content that has none.

---

## Production checklist

The items that mention the WordPress engine apply where it is deployed. It is not in the Community edition yet, so the
`docker-compose.yml` here has no WordPress services (`wp-mysql`, `wordpress`, `wp-cli`, `wp-db-backup`) and the `wordpress/` folder
these items name is not in this repository.

- [ ] `WEBX_SEED_DEMO` is not set, so a restart of Strapi changes no content ([Demo content](#demo-content-webx_seed_demo)).
- [ ] All five Strapi secrets + `DATABASE_PASSWORD` set to strong random values.
- [ ] If the engine's admin gate is on (`MFA_ENABLED`, on unless set to `false`): `MFA_SECRET` is a random base32 key of 32 characters, made from 20 random bytes (the gate needs at least 128 bits, not counting zero bytes at the end), enrolled in the authenticators of the people who use the engine's own panel. The gate takes no code while the key is shorter, made of zero bytes only (`A`s), or a key anyone can write: one that holds the sample key that TOTP documentation publishes or the key the TOTP standards test with, holds a part of itself twice, runs in the order of the alphabet or of a keyboard's rows, steps up or down in its bytes, or has few different bytes. The engine's log says why at start. No rule tells words from random characters: make the key with a generator, never by hand. A key of 16 characters (80 bits), which many guides and tools make, is too short: set a longer one and enrol it again. `.env.production.example` shows how to make one with Node. Past thirty wrong codes from all clients together in ten minutes, the gate's page takes no code until the oldest is ten minutes old; Studio's server does not use the page and is not held up, and neither is a browser that passed the gate before, which keeps a pass for 90 days (changing `MFA_SECRET` voids every pass, and so does changing `MFA_COOKIE_SECRET`, or `ADMIN_JWT_SECRET` while that is the one in use, which also voids every gate cookie).
- [ ] HTTPS/TLS terminated in front (reverse proxy / platform).
- [ ] CORS configured for the public WebX origin.
- [ ] The reverse proxies in front named, where the per-address limits and the logs look for a client's address: `TRUST_PROXY` for the engine (off unless set) and `WEBX_TRUSTED_PROXIES` for Studio (one unless set), each the number of your proxies in front of it that add the address they were reached from to the end of `X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`; Caddy and Traefik do it as they are), and only where it is reached through them and no other way. Never more than there are: each one too many lets a caller choose the address it is counted and logged under, where one too few only makes clients share their proxy's count. The engine counts and logs each request by the entry `TRUST_PROXY` names: check the proxy line before you set it, and again whenever your proxies change.
- [x] Studio refuses a state-changing request to its API (`POST`/`PUT`/`PATCH`/`DELETE` under `/api/`) that the browser says another site made, with 403 (`webx-studio/middleware.ts`, `lib/csrf.ts`). Modern browsers say so with `Sec-Fetch-Site`, which needs nothing from you. An older browser is judged by its `Origin`, which must equal the `Host` (or `X-Forwarded-Host`) Studio receives: if your proxy rewrites `Host` to an internal name and does not forward the public one, list the public origin in `WEBX_TRUSTED_ORIGINS` (comma-separated), or those users' own posts get 403. The scheduler routes (`/api/internal/*`, secret-protected) and Stripe's webhook are exempt.
- [ ] `STRAPI_SCHEDULER_PASSWORD` is a private value, the same on Strapi and on Studio. It is the password of a Strapi Super Admin, and the development default is written in this public repository: Studio exits at start in production if it is that default (`webx-studio/lib/startupChecks.ts`), Strapi does not create the account with it in production, and logs an error at every boot while an existing account still accepts it. If your scheduler account still has the development default as its password, change it in Strapi.
- [ ] If you run `webx-control`: its signing key comes from the environment (`WEBX_CONTROL_SIGNING_KEY`, made with `webx-control keygen`; a key it keeps in its database is as exposed as the database file), and its credentials are different private values: `WEBX_CONTROL_SERVICE_TOKEN` and `WEBX_CONTROL_ADMIN_TOKEN`, and, once Studio signs people in through it (C4 step 6, off until Studio's `WEBX_CONTROL_IDENTITY` is set), `WEBX_CONTROL_AUTH_TOKEN` for Studio alone (the same value on Studio) and `WEBX_CONTROL_ENGINE_TOKEN` for the engines. Control refuses to start if either of those two repeats another token's value. Rotating the signing key, and what to do if it leaks, are in `webx-control/README.md` (Identity). Before copying people or a workspace's SSO settings into it (`tools/migrate-users.mjs`), set `WEBX_CONTROL_SECRET_KEY` (another `keygen` value, not the signing key's; control refuses to start if they are the same) and keep a copy of it with your backups: a client secret or authenticator sealed under it cannot be opened without it.
- [ ] Signing in to Studio through `webx-control` (C4 step 6, `docs/c4-identity-plan.md`) stays off until Studio has `WEBX_CONTROL_IDENTITY=both` (or `control`) with `WEBX_CONTROL_URL` and `WEBX_CONTROL_AUTH_TOKEN` (Studio will not start with the switch on and either missing, or with the broker credential equal to the service token), and then applies only to a workspace whose own mode in `webx-control` is `both` or `control` (`PUT /admin/tenants/<key>/identity` with the provider's issuer, client id and client secret; the secret is sealed under `WEBX_CONTROL_SECRET_KEY`). **Switching a real workspace**: a Strapi workspace may go to `both` with step 7 (a review of step 7 first is recommended), and to `control` only after step 8; a WordPress workspace after step 9 (Studio refuses WordPress workspaces this way until then). Before it does, copy its people and second factors (`tools/migrate-users.mjs`, `tools/migrate-mfa.mjs`); for the WordPress workspaces' people run `migrate-users.mjs` with `WORDPRESS_URL` (Studio's, ending in `/wp-json`), `WP_USER` and `WP_APP_PASSWORD` (a WordPress administrator's application password): it copies each WordPress user on a WordPress workspace's roster with their WordPress role (administrator `admin`, editor `editor`, author and contributor `author`, subscriber `viewer`), skips the service accounts, and lists the users on no roster without copying them. Without those settings it copies no WordPress workspace's people and says so. From then on webx-control keeps its people, roles and MFA requirement: they are changed on Studio's Users and Security screens **by an administrator of the workspace without a custom role, signed in with the organisation's account** (a password session can read those screens and change nothing on them), and Strapi's roster, assignments and engine accounts are kept in step for the password sign-in `both` keeps. **The provider is an operator's** (`PUT /admin/tenants/<key>/identity`: issuer, client, secret, whether the provider's own second factor counts, making people on the spot), and so does adding someone who already belongs to another workspace. In such a workspace the password sign-in is refused to whoever's second factor `webx-control` keeps, and to whoever is past the workspace's deadline without one. Studio does not offer the `viewer` role until step 8 is on.
- [ ] **C4 step 11, retire the old sign-in**: only after every workspace has been on `control` for the agreed soak (D23, 30 days after the last one switches) and the security review has signed off. Run `node webx-control/tools/retire-legacy.mjs --keep <the emergency Strapi super admin's e-mail>` first as a dry run (it says what it would change, and why it would refuse), then with `--apply` (see the file's header for its settings). Then set `WEBX_LEGACY_SIGN_IN=off` on Studio and Strapi and rotate `WEBX_ENCRYPTION_KEY`; after 30 days run `retire-legacy.mjs purge-mfa --apply`. This cannot be undone except from a backup: take one first.
- [ ] **C5, copying Strapi's visitors' rows and the agent's schedules to `webx-control`** (the order of every copy is in `webx-control/README.md`, "Moving the engines' data here, in order"): once the public sites use `PUBLIC_CONTROL_URL`, copy Strapi's cookie choices and search counts with `node webx-control/tools/migrate-records.mjs --types consent-log,search-stat` (the same settings as the other types; `--dry-run` first). Strapi keeps its rows and each copy is marked as Strapi's, so Strapi's analytics, monthly report and export, and Studio's lists, count a choice once before `WEBX_CONTROL_OWNS=1`, after it and after a rollback; each Strapi search row is merged once (a rerun adds only what it counted since) and a query that looks like personal data is not taken. **Jobs are not copied**: let Strapi's job queue drain (nothing queued, running or paused that still matters), set Studio's `WEBX_CONTROL_QUEUE=1`, then at once copy the schedules (`--types agent-schedule`; one already in `webx-control` is never overwritten), so none runs twice.
- [ ] **C6, the engines as content engines only** (after C3, C5 and the cutover): just before, run `migrate-records.mjs --types consent-log,search-stat` again (and `migrate-forms.mjs`) for what Strapi took after the first copy, since Strapi's content-manager answers 410 for them afterwards. Set `WEBX_CONTROL_OWNS=1` on Studio (with `WEBX_CONTROL_QUEUE=1`), Strapi and WordPress once the public sites use `PUBLIC_CONTROL_URL`; the engines' copies of what webx-control holds then answer 410 and Studio reads those lists from webx-control alone (the tables stay). The rebuild trigger: `WEBX_CONTROL_REBUILDS=1` on Studio, and on webx-control `WEBX_REBUILD_HOOK` (e.g. `https://<studio>/api/internal/rebuild`, or a deploy pipeline's hook) with `WEBX_REBUILD_HOOK_SECRET` (the same value on Studio), `WEBX_REBUILD_DEBOUNCE_SECS` (20).
- [ ] **C3, the last bookkeeping types to webx-control** (field policies, menu items, the workspaces' own records), one at a time: copy it (`node webx-control/tools/migrate-records.mjs --types field-policy` with the same settings as the other types; `--dry-run` first), then add its name to `WEBX_CONTROL_HOLDS` (comma-separated: `field-policy`, `menu-item`, `tenant`) on Studio and, for `field-policy`, on Strapi (which also needs `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN`), for `menu-item` on the public site's build (with `WEBX_CONTROL_URL`). Studio then reads and writes that type there; a workspace's record is still written to Strapi first (the engines scope their content by it until C6) and copied whole. Taking a name out of the list is the rollback (rows changed meanwhile stay in webx-control: copy them back first if needed).
- [ ] **The platform's own record types** are held apart from a person's own panel session (`docs/sign-on-rules.md`, "Known limits"): roll the engine and Studio out together (an engine alone breaks the owner's read of a page's A/B counters and the AI search index until Studio follows), and take the platform's content types off any role you made by hand in the engine's panel. The engine takes them off Strapi's Editor and Author roles at every start; a role you made keeps its grants, and the panel's home-page list of recently updated entries answers 403 for it while it holds a read on a type the engine withholds.
- [ ] **Field policies belong to workspaces**: deploy the engine first (Strapi adds the optional `tenantKey` to its field policies when it starts, and applies a workspace's rows and the platform's), webx-control next if it holds them (`GET /engine/field-policies?tenant=<key>` answers one workspace's rows; an older webx-control answers every row and the engine narrows them itself), Studio last. A row that names no workspace is the platform's: it holds every workspace and only an operator changes it, so the policies that exist go on applying when you deploy. To let a workspace's administrators manage what held them, hand the rows over: `node webx-control/tools/assign-field-policies.mjs` shows what it would do, `--apply` does it (the same settings as `migrate-records.mjs`; it reads `WEBX_CONTROL_HOLDS` to know whether Strapi or webx-control keeps the rows, or `--holder strapi|control`). It gives each workspace a copy, adds to a workspace's own row for the same role and content type without taking anything away from it, and takes the platform's rows away only once every workspace holds them (it reads every workspace from the tenants table itself, the inactive ones too, and writes nothing when what it read is not as many as the table holds, or when webx-control's registry is all it could read: give `STRAPI_URL`, `STRAPI_ADMIN_EMAIL` and `STRAPI_ADMIN_PASSWORD` with `--holder control` while the tenants are Strapi's; `--to a,b` hands over to some and keeps the rows, `--keep-platform` keeps them for good). A new workspace starts with none of them. What is handed over is the workspace's own from then on: any of its administrators (an Editor or above with no custom role) can change or delete it, a lock an operator set included, where the platform's row was an operator's alone; `--keep-platform` keeps the rows operator-only. Studio and the engines read the policies again within 15 seconds. Who writes a policy is a workspace's administrator (the one definition used for people, the provider and custom roles: Strapi's Editor role at least, and no custom role) for that workspace's own rows, and an operator for any row and for the platform's; an Author, or anyone acting under a custom role, reads the policies that hold them and changes none. The order matters because Studio writes `tenantKey`: a Studio that runs before the engine has the attribute makes no policy for a workspace, since the engine would keep it without its workspace, which makes it the platform's and holds every workspace; Studio takes the row it made away again and answers 502 (an engine that refuses the key answers its own 400), so nothing is widened and nothing is lost, and the policies that exist go on holding every workspace.
- [ ] **C4 step 10, each workspace's own engine credential** (`docs/c4-identity-plan.md`), after steps 8 and 9, workspace by workspace, a test workspace first: `node webx-control/tools/engine-credentials.mjs provision --tenant <key> --engine strapi|wordpress` (with `--dry-run` first; it needs `WEBX_CONTROL_URL`, `WEBX_CONTROL_ADMIN_TOKEN`, and an operator's Strapi Super Admin or WordPress administrator application password, see the file's header) makes the workspace's service account and keeps its secret in `webx-control` (`WEBX_CONTROL_SECRET_KEY` must be set). Studio then calls that workspace's engine on it, always with `webx-control`'s token, for people signed in through `webx-control` and for jobs `webx-control` holds (`WEBX_CONTROL_QUEUE=1`); the engines refuse it on its own and for any other workspace. Rotate with `rotate` (WordPress waits `--grace` seconds before withdrawing the old application password); roll back with `remove`. For a Rust workspace: `webx-read-engine token --tenant <key> --label <label>`, then `engine-credentials.mjs rust --tenant <key> --label <label> --token <token>`; `webx-read-engine revoke --tenant <key> --label <old>` withdraws an old one. Strapi and WordPress must have `WEBX_SERVICE_ACCOUNT_DOMAIN` the same where it is not the default (`svc.webx.internal`).
- [ ] **C4 step 9, WordPress checks who is acting** (`docs/c4-identity-plan.md`), WordPress engine only: deploy `wordpress/mu-plugins/webx-identity.php` and the changed `custom-role-enforcement.php` (copy both in, as the mu-plugin item below says), give the WordPress container `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` (the WordPress engine's Compose service reads them from `WEBX_WP_CONTROL_URL` and `WEBX_WP_CONTROL_ENGINE_TOKEN` in `.env`, the same token webx-control has) and `WORDPRESS_SCHEDULER_USERNAME`, then Studio `WEBX_WORDPRESS_CHECKS_ACTING=1`. WordPress then holds a call Studio makes on the scheduler's application password for a person signed in through `webx-control` to that person, from `webx-control`'s signed token alone: their workspace, their role (an author changes only their own entries and publishes nothing; a viewer only reads), their custom role from `webx-control`. Only then can a WordPress workspace be signed in to through `webx-control`. Other service logins go in `WEBX_WP_SERVICE_ACCOUNTS` (comma-separated logins). Unsetting the variables turns step 9 off (WordPress workspaces then cannot be opened that way).
- [ ] **C4 step 8, Strapi checks who is acting** (`docs/c4-identity-plan.md`): give Strapi `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` (the engines' read-only credential, the same value `webx-control` has) and Studio `WEBX_ENGINE_CHECKS_ACTING=1`. Strapi then believes who a Studio call is made for only from `webx-control`'s signed 60-second token in a workspace that signs in through `webx-control` (and the old headers, checked against its roster, in one that does not), applies that person's role from `webx-control` (an author changes only their own entries and does not publish; a viewer only reads), and Studio offers `viewer`. A background job in a switched workspace gets its token only from `webx-control`'s job queue (`WEBX_CONTROL_QUEUE=1`). `WEBX_LEGACY_ACTING=1` on Strapi believes the old headers everywhere (a rollback); unsetting the two variables turns step 8 off. More service accounts than the scheduler's go in `WEBX_SERVICE_ACCOUNTS` (comma-separated e-mails). A Strapi workspace may go to `control` once this is on. Before a workspace switches, its staff privacy notice says that sign-ins are logged with the address they come from (rule R11). **At the workspace's provider, register exactly `https://<studio>/api/auth/sso/callback/<key>` as the redirect URI of that workspace's client** (its own address, no wildcard: an answer is taken only on the address of the workspace the sign-in was started for, which is what stops an OIDC mix-up between workspaces; the old SSO keeps `/api/auth/sso/callback`). The provider's issuer is its identifier (`https://idp.example/realms/acme`), never its `/.well-known/` document (refused); it must be `https` (`webx-control` takes `http` only for a provider on `localhost`), and in production Studio also refuses a provider on a private address (`webx-studio/lib/oidc.ts`). Rolling back: set the workspace's mode to `legacy` (its sessions end at once) or Studio's switch to `off` (sessions made by `webx-control` are not read).
- [ ] Before a public-site build with `PUBLIC_CONTROL_URL` set: that build sends every workspace's forms to `webx-control`, the WordPress workspaces' included since decision D6. Give each WordPress workspace its own form settings first, or its new reference numbers start with the deployment's `WEBX_REF_PREFIX` (`REF` when that is empty) and its staff notices go to `WEBX_COMPLAINT_NOTIFY_EMAIL`: `PUT /admin/tenants/<key>/forms` with `{"refPrefix": "<its prefix>", "notifyEmail": "<its staff address>"}` (admin token; the prefix is the one WordPress gave it, and its staff address is under WordPress's Settings → WebX Forms). Control needs `WEBX_PII_KEY` for the forms and `WEBX_SMTP_URL` for their mail, and every public site's origin in `WEBX_PUBLIC_SITE_ORIGINS` (the WordPress workspaces' own domains too), or their visitors' browsers are refused when they post a form. Submissions WordPress already holds stay there and Studio lists them next to the new ones; nothing has to be moved (`webx-control/tools/migrate-wp-forms.mjs` moves them when WordPress's copies are retired, see the webx-control README).
- [x] Backups: nightly `pg_dump` + the uploads volume — the `db-backup` service, local disk only (see `BACKUP_KEEP`/`BACKUP_INTERVAL_SECONDS` in `.env.production.example`). Off-site storage is still on you.
- [x] WordPress engine backups: nightly `mysqldump` + the wp-content-data volume — the `wp-db-backup` service (profile `wordpress`), same local-disk-only caveat as above.
- [x] Quarterly restore drill automated (`strapi-cms/scripts/restore-test.js`, DR-Plan.md §3/§6) — restores the latest backup into a disposable scratch database (never the live one) and runs a real integrity check. Schedule it the same way as `backup-db.js` (see DR-Plan.md), just quarterly instead of hourly/nightly.
- [x] Access-log retention: both engines enforce a ≥90-day floor (configurable via `TRAFFIC_LOG_RETENTION_DAYS` on Strapi, `WEBX_ACCESS_LOG_RETENTION_DAYS` on WordPress — `strapi-cms/src/middlewares/traffic-log.ts`, `wordpress/mu-plugins/access-log.php`) with a purge. WordPress logs access through `access-log.php`: deploy it the same way as any other mu-plugin change (see below).
- [x] PII encryption at rest: `contact-message`/`registration` name/email/phone are AES-256-GCM encrypted in the database (`strapi-cms/src/utils/pii-crypto.ts`), transparent decrypt-on-read for the admin API. Requires `PII_ENCRYPTION_KEY` (32 raw bytes, base64) — see `.env.production.example`.
- [ ] `DATABASE_SSL=true` (+ `DATABASE_SSL_CA` if the DB provider needs a custom CA) once Strapi and the database are not on the same trusted private network — off by default for same-network/docker-compose deployments.
- [x] WordPress base image pinned (`wordpress/Dockerfile`'s `FROM wordpress:7.1-php8.3-apache`, not `:latest`, which would silently pull in a new WordPress core / PHP / OS patch level on every rebuild, with no diff to review before it hit production). Bump this string deliberately, on its own change, when the org decides to upgrade — never let a routine rebuild carry a silent core upgrade.
- [ ] File-permission / OS hardening on whatever host actually runs these containers: WordPress's own uploads directory (`wp-content/uploads`) should not be script-executable (`php_admin_flag engine off` in an nginx/Apache location block, or the equivalent for the real reverse proxy in front of it — not configurable from inside this repo, since it depends on the real host's web-server config); container filesystems should run read-only where the image allows it, with only the actual data volumes (`wp-content-data`, `strapi-uploads`, the Postgres/MySQL data dirs) writable; and the containers should run as their images' own non-root user (verify with `docker inspect --format '{{.Config.User}}'` — the official WordPress/Strapi images already default to this, so the risk is a deploy script overriding it with `--user root`, not the base images themselves).
- [ ] Least-privilege Strapi API token for the MCP/CLI (review find/create only
      if those tools are used).
- [ ] Billing (Stripe): `STRIPE_SECRET_KEY`/`STRIPE_PRICE_ID_PRO`/`STRIPE_WEBHOOK_SECRET`/
      `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` set (see "Billing (Stripe)" below) —
      without `STRIPE_SECRET_KEY`, Pro checkout stays disabled (503) and the
      UI degrades to "contact sales."
- [ ] Plan limits (`WEBX_PLAN_LIMITS`): decided on purpose. `off` for an install that sells no plans (nothing limited, no plan
      names, no Plans & Billing page, the billing routes answer "not configured"), `on` for one that does, `auto` for on where
      `STRIPE_SECRET_KEY` is set (the Community edition's default). See "Plan limits and billing" below.
- [ ] PDPA: submission content types are **not** public-readable (verify roles).
- [ ] WordPress engine, if used: deploy `wordpress/mu-plugins/public-forms-privacy.php` and the changed `public-forms-api.php` (copy both in, as the mu-plugin item below says). Until then, WordPress's REST API gives anyone the complaints, job applications and contact messages it holds (`/wp-json/wp/v2/complaint`, `/application`, `/contact-message`). It also lists every file sent with them in the media library, at an address anyone can download from. Once deployed, only editors who may read a workspace's submissions can read them, and new files are stored encrypted. Files stored before then are hidden from the media library at once, but their addresses keep working until they are protected: as an administrator, open Settings → WebX Forms and press **Protect stored files**. wp-admin shows a notice while any are left. Without a browser: `curl -X POST -u <admin>:<application password> https://<wordpress>/wp-json/webx/v1/form-files/protect`, repeated until `"remaining": 0`. Each file is encrypted under `WEBX_WP_PII_KEY` and checked; only then are its unencrypted copies deleted. Keep that key safe, as the personal data already depends on it: without it the files cannot be read. Check afterwards that an old file's address answers 404 and that `/wp-json/wp/v2/complaint` answers 401.
- [ ] If you run `webx-control` (or the Rust engine) in production: give it Postgres rather than its SQLite file, `WEBX_CONTROL_DATABASE_URL` (`WEBX_ENGINE_DATABASE_URL` for the engine). The Compose stack's own `db` will do, in a schema of its own that `db-backup`'s nightly `pg_dump` then covers. A deployment already running on SQLite moves over with `copy-db`. See "webx-control and the Rust engine on Postgres" below.
- [ ] Cookie TTLs match Strapi `auth.sessions.*` lifespans.
- [ ] WordPress engine, if used: after adding or changing a file under
      `wordpress/mu-plugins/`, an image rebuild alone does **not** update an
      already-running deployment — the official WordPress entrypoint only
      seeds mu-plugins into the bind-mounted volume on a genuinely empty
      volume (first boot). On a running deployment, copy the changed file in
      directly and restart:
        ```
        docker compose cp wordpress/mu-plugins/custom-role-enforcement.php \
          wordpress:/var/www/html/wp-content/mu-plugins/
        docker compose restart wordpress
        ```
      (A fresh volume — e.g. a new environment — picks it up automatically
      via the Dockerfile's `COPY mu-plugins/` line, no manual step needed there.)
      The same applies to `wordpress/blocks/` (the native Gutenberg block
      sources) after running `npm run build` there — copy `blocks/build/`
      into the running container's `mu-plugins/webx-blocks/` the same way:
        ```
        docker compose cp wordpress/blocks/build/. \
          wordpress:/var/www/html/wp-content/mu-plugins/webx-blocks/
        docker compose restart wordpress
        ```
      Same again for `wordpress/theme/webx-theme/` (the custom theme) — a fresh volume picks it up and activates it automatically
      via the Dockerfile's `COPY theme/...` line + bootstrap.sh's
      `wp theme activate webx-theme`; an existing deployment needs both a
      manual copy AND activation (themes, unlike mu-plugins, need an
      explicit activation step):
        ```
        docker compose cp wordpress/theme/webx-theme \
          wordpress:/var/www/html/wp-content/themes/webx-theme
        docker compose exec wp-cli wp --path=/var/www/html --allow-root \
          theme activate webx-theme
        ```

## WebX Agent background jobs and schedules

Background jobs (the Jobs tab on `/agent`) run inside the `webx` processes
themselves, so there is nothing extra to deploy for them:

- Each `webx` process starts a worker when it boots (`webx-studio/instrumentation.ts`)
  unless `AGENT_WORKER_ENABLED=0`. Jobs are leased in Strapi, so several
  replicas can share one database; `AGENT_WORKER_CONCURRENCY` (default 3) is
  the number of jobs one process runs at a time.
- Workers reach Strapi's `/api/internal/agent-jobs/*` endpoints with the
  shared internal secret (`STRAPI_INTERNAL_SECRET`), and act as each job's
  owner through the `STRAPI_SCHEDULER_*` service account.
- On `docker compose stop`, running jobs finish their current turn and go
  back to the queue (`stop_grace_period: 30s`). Anything slower is picked up
  again once its lease expires.

Schedules (recurring jobs, the Schedules tab) need a tick. The
`agent-scheduler` service in `docker-compose.yml` calls
`POST /api/internal/agent/tick` with `WEBX_SCHEDULER_SECRET` every
`AGENT_SCHEDULER_INTERVAL_SECONDS` (default 60). On another platform, point
any cron at that endpoint about once a minute; overlapping ticks are safe,
because a schedule only advances by compare-and-set. The tick also wakes the
worker in whichever `webx` process answers it.

Both stay off in every workspace until a workspace administrator turns on
**Background jobs**, and separately **Schedules**, in Agent settings, and the
plan must include them (`webx-studio/lib/plans.ts`). A schedule runs as the
person who saved it for 90 days, then turns itself off until they turn it on
again. It also turns off if they lose access to the workspace, if the agent's
permissions drop below what the job needs, or after three failed runs in a
row. Strapi deletes finished jobs after 90 days (their checkpoints after 7)
and turned-off schedules after 180.

## webx-control and the Rust engine on Postgres (decision D3)

Each is one binary that keeps its data in a SQLite file by default (`--db`). That is what development and CI use. In production,
give each a Postgres database. The code is the same: every query goes through `src/db.rs` (one file, the same in both services).

- **Where.** `WEBX_CONTROL_DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>` for the control plane,
  `WEBX_ENGINE_DATABASE_URL=...` for the engine. Set them in the environment (`.env` for Compose, which passes
  `WEBX_CONTROL_DATABASE_URL` to the `webx-control` service), not on the command line. When one is set, `--db` is not opened.
- **Schemas.** Each service keeps to its own schema: `webx_control` and `webx_engine`, or the one an address names with
  `?schema=<name>`. Both can therefore share one database, Strapi's included. In the Compose stack that is the `db` service,
  for example `postgres://strapi:<DATABASE_PASSWORD>@db:5432/strapi`. `db-backup`'s nightly `pg_dump` then covers them as well.
- **Least privilege.** Rather than Strapi's own user, give each service a role that owns its schema. With the schema already
  there, the service needs no right to create anything in the database:

  ```sql
  CREATE ROLE webx_control LOGIN PASSWORD '<a long random value>';
  CREATE SCHEMA webx_control AUTHORIZATION webx_control;
  ```

- **TLS.** Add `?sslmode=require` to the address (or `sslmode=verify-full&sslrootcert=<ca file>`) when the database is not on
  the same private network.
- **One instance per schema.** Each service uses one connection at a time, as with its SQLite file, and the control plane
  keeps captchas and rate limits in memory. Do not run two replicas against one schema.

**Moving a running deployment off SQLite.** Stop the service and copy its file into the new, empty schema, then start the service
with the variable set:

```bash
docker compose stop webx-control
docker compose run --rm -e WEBX_CONTROL_DATABASE_URL='postgres://...' webx-control copy-db --from /data/control.db
# put WEBX_CONTROL_DATABASE_URL in .env, then
docker compose up -d webx-control
```

The file is brought up to the running version first. The schema must be empty, and a second copy into it is refused. Rows keep
their ids and order. The signing key, the sealed secrets and the encrypted personal data and files come over as they are, so keep
`WEBX_PII_KEY` and `WEBX_CONTROL_SECRET_KEY` unchanged. The SQLite file is left as it was. Going back means unsetting the
variable, and anything written to Postgres since is not in the file. The engine moves the same way:
`WEBX_ENGINE_DATABASE_URL=postgres://... webx-read-engine copy-db --from engine.db`.

CI runs every unit and tool test of both services on SQLite, then again on Postgres, together with these copies.

---

## Plan limits and billing

One setting decides whether plans exist on an install at all: `WEBX_PLAN_LIMITS`. Studio reads it in one place
(`webx-studio/lib/plans.ts`) and its server layout tells the screens, so changing it means recreating the `webx` container and
nothing else.

| Value | What it does |
|---|---|
| `off` | No limit anywhere: content items, users, assistant runs and tokens, background jobs, schedules, and each job's token and time budget. No plan names (beside a workspace, in the overview, on the sign-up page), no upgrade prompts, no Plans & Billing page or menu entry (the page answers 404). The billing routes and `/api/webhooks/stripe` answer exactly as they do with no Stripe key (503 "Billing is not configured", or an empty list), whatever the Stripe variables hold, and write nothing to a workspace. The assistant and background jobs, which the free plan keeps from a workspace, are there for every workspace. |
| `on` | Every limit, plan name and the Plans & Billing page, as the plans define them (the table is `PLAN_LIMITS` in `lib/plans.ts`). Selling a plan also needs the Stripe variables in the next section. |
| `auto` | `on` exactly where `STRIPE_SECRET_KEY` is set, `off` where it is not. |
| empty or unset | The edition's own default: `auto` in the Community edition. |
| anything else | `1`, `true` and `yes` mean `on`; `0`, `false` and `no` mean `off` (capitals and spaces do not matter). Any other word stops Studio from starting, with a message that names the variable. |

So a self-hosted Community install with no Stripe key has no limits and no billing page with nothing set, and one that is set up to
sell plans has them with no second setting. `docker-compose.yml` passes `WEBX_PLAN_LIMITS` to Studio and does **not** pass the
Stripe variables: to sell plans from the Compose stack, add the four below to the `webx` service's `environment:`. With the
setting empty (`auto`) the limits and billing then come on by themselves; `WEBX_PLAN_LIMITS=on` says so outright.

A workspace that someone creates on the sign-up page is stored on the free plan, whether the limits are on or off. With them off
the plan decides nothing; on the day they come on, such a workspace is held to the free plan's numbers until billing changes its
plan, or an operator does in the workspace's record in the engine. Decide that before switching an install that has workspaces from
off to on.

## Billing (Stripe)

Everything in this section applies where the plan limits are on (previous section); with `WEBX_PLAN_LIMITS=off` the billing routes
and the webhook behave as if no Stripe key were set.

Pro ($79/mo) is the only self-serve paid tier — Enterprise stays
sales-assisted (no Checkout, no Price id; a workspace admin manually sets
`plan: "enterprise"` on the tenant record, e.g. via `scheduler@webx.local`'s
Super Admin session, which is the only identity exempt from the
client-write lock described below). Four env vars, all required together:

- `STRIPE_SECRET_KEY` / `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` — from the
  Stripe Dashboard's API keys page. The publishable key is safe to ship to
  the browser (it powers the Elements payment-method form in `Billing.tsx`);
  the secret key must never leave the server.
- `STRIPE_PRICE_ID_PRO` — the recurring monthly Price id (`price_...`, not
  the Product id) for Pro's $79/mo.
- `STRIPE_WEBHOOK_SECRET` — create a webhook endpoint in the Stripe
  Dashboard pointed at `https://<your-domain>/api/webhooks/stripe`,
  subscribed to `checkout.session.completed`, `customer.subscription.updated`,
  `customer.subscription.deleted`, `invoice.payment_failed`, and
  `invoice.paid` — then paste its signing secret here. **This is the one
  step that can't be done from a local/dev environment** — Stripe's servers
  need a real, publicly reachable HTTPS URL to deliver to, so this endpoint
  only gets configured once the app is actually deployed. Until it is, plan/
  subscription changes never reach a tenant's record after checkout —
  Checkout itself will still work, but nothing updates the tenant afterward.
- `/api/webhooks/stripe` is deliberately exempt from `middleware.ts`'s
  session-cookie gate (Stripe's servers carry no session; the route
  authenticates the request itself via `stripe.webhooks.constructEvent`'s
  signature check) — if you ever restructure that middleware, keep this
  route (and `/api/internal/*`, exempt for the same reason) out of the
  cookie requirement, or every real Stripe delivery silently 302s to the
  login page instead of ever reaching the handler.
- `plan`/`subscriptionStatus`/`stripeCustomerId`/`stripeSubscriptionId`/
  `stripePriceId` on the Tenant record can only be set by the webhook
  handler or an unscoped (Super Admin) session — `lib/cms/governance.ts`'s
  `lockedTenantFields` rejects them from any ordinary tenant-scoped write,
  including the Agent's own tools.

## On-prem and air-gapped notes

- Self-host path **A** keeps everything inside your own network — no third-party
  hop, which matters for PDPA. Point AI at a **local model** (`webx-local`/Ollama)
  for sensitive workspaces.
- **DR (RTO/RPO):** run a warm standby — stream Postgres WAL to the DR site and
  replicate the uploads volume; the stack is stateless apart from db + uploads,
  so failover is "point DNS at the standby".
- Penetration test before go-live; the BFF token isolation,
  field-RBAC, rate-limiting, and PDPA role checks are the surfaces to validate.

## `public-site`'s own build-time env vars

`public-site` is a separate static export (`output: "export"`, built with
`npm run build`, deployed to its own static host — not part of the Docker
Compose stack above, and not in the Community edition yet). Its variables are in
`public-site/.env.example` (copy to `.env.local`, gitignored — not committed):

- `PUBLIC_SITE_URL` — the site's real `https://` origin, used to build absolute
  OG/canonical URLs, the RSS feed's `<link>`/`atom:link`, and each `.ics`
  calendar's `UID` domain; also the local dev default. **Set it before
  go-live.** A workspace served on a production domain of its own has a
  variable of its own, listed in `public-site/lib/seo.ts` (`TENANT_SITE_URL`,
  read by `siteUrlFor()`); one without falls back to `PUBLIC_SITE_URL`, so
  with only that set every workspace's meta tags and feed links point at the
  same domain (or `localhost` in dev).
- `NEXT_PUBLIC_WORDPRESS_URL` / `NEXT_PUBLIC_STUDIO_ORIGIN` — WordPress REST
  API base and the Visual Builder preview's allowed parent origin. Both
  default to the standard local dev setup (`localhost:8081`/`localhost:3000`)
  so local dev needs no `.env.local` at all; set both for a real deployment.
