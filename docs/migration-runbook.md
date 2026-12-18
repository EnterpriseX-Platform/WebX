# Moving the workspaces to webx-control: the runbook

**Status, 2026-12-11: rehearsed from start to end, all twelve phases passed
(in the project's CI, commit `5804f6c`, about 13 minutes); never run on a live system.**
The rehearsal is a CI job of the project's own (`e2e-migration`, not published with this edition): four workspaces (two on Strapi, two on WordPress),
filled with every kind of record the old layout keeps, moved phase by phase in the order below. Each
phase runs as a dry run, then for real, then again (a second run must copy nothing new); what webx-control holds is compared, row by
row, with what the old side held; the switch is turned on, the platform checked through it, turned off again (the rollback) and on again;
and the public sites are built where a phase could change them and compared with the build from before the move. Its report (the job's
summary, and the `e2e-migration-report` artifact) is the evidence.

What moves is in [target-architecture.md](target-architecture.md) (C2 to C6) and [c4-identity-plan.md](c4-identity-plan.md) (people and
sign-in, steps 3 to 11). This page is the order, the commands, the checks and the way back.

## 0. What moves, and what stays

| What | Kept today in | Kept after in | Moved by | Phase |
|---|---|---|---|---|
| The workspace registry (key, engine, public template, domains) | Strapi `tenant` | webx-control registry | `webx-control import --snapshot` | 1 |
| Audit log | Strapi `audit-log` | webx-control audit | `tools/migrate-audit.mjs` | 2 |
| Page templates and versions, the assistant's threads, reviews, releases | Strapi | webx-control records | `tools/migrate-records.mjs` | 2 |
| Field policies, menu items, the workspaces' own records | Strapi | webx-control records | `tools/migrate-records.mjs --types …` | 3 |
| Complaints, applications, registrations, contact messages, their files | Strapi; WordPress | webx-control records and files (encrypted) | `tools/migrate-forms.mjs --move`, `tools/migrate-wp-forms.mjs --move` | 9; the late ones 10 |
| Cookie choices, search statistics | Strapi | webx-control | `tools/migrate-records.mjs --types consent-log,search-stat` | 9; the late ones 10 |
| The assistant's schedules | Strapi | webx-control queue | `tools/migrate-records.mjs --types agent-schedule` | 5 |
| People, their workspaces and roles, custom roles, sign-in settings | Strapi accounts and rosters; WordPress accounts | webx-control | `tools/migrate-users.mjs` | 6 |
| Second factors (authenticator secrets, unused recovery codes) | Strapi `mfa-enrollment` | webx-control | `tools/migrate-mfa.mjs` | 6 |
| Each workspace's own engine account | (the shared scheduler account) | an engine account per workspace, its secret in webx-control | `tools/engine-credentials.mjs` | 8 |
| Content, media, polls | Strapi; WordPress | **stays** | | |

What does not move: the assistant's finished jobs (history; they stay readable in Strapi until it is retired), the document embeddings
(rebuilt from content), the old SSO shadow passwords (deleted in phase 11 by design), and the content itself.

## 1. Before you start

These are the live run's alone; the rehearsal stands them in or shortens them.

- **A Strapi that changes no content when it starts** (WebX `158a39a`, 2026-12-11, or later), with `WEBX_SEED_DEMO` not set
  ([DEPLOY.md](../DEPLOY.md#demo-content-webx_seed_demo)). The phases below restart Strapi several times, and before that change it
  ran its demo seed on every start, which filled whatever it found empty: it put demo tags on real articles, brought back polls,
  pop-ups, menus and pages that had been removed, and after phase 9 would have put a made-up complaint and job application back into
  Strapi. Deploy that change first, then restart Strapi twice and check that its log says `demo content left out` each time and that
  the public sites build the same before and after (`node rust-engine/tools/build-diff.mjs <before> <after>`).
- **Backups** of Strapi's database (`db-backup`), WordPress's (`wp-db-backup`), the upload volumes, and, once it exists, webx-control's
  (its SQLite file on `control-data`, or its Postgres schema). Take them again right before phases 9 and 11: those are the two that
  cannot be undone by turning a switch off (phase 9 deletes the moved submissions from the engines, phase 11 the old sign-in; their
  rollback is a restore).
- **Secrets**, each new and each different: `WEBX_CONTROL_SERVICE_TOKEN`, `WEBX_CONTROL_ADMIN_TOKEN` (the operator's), `WEBX_CONTROL_AUTH_TOKEN`
  (Studio's alone), `WEBX_CONTROL_ENGINE_TOKEN` (the engines'), `WEBX_CONTROL_SIGNING_KEY` (`webx-control keygen`) and
  `WEBX_CONTROL_SECRET_KEY`, which must differ from the signing key. `WEBX_PII_KEY` is **the same value** as Strapi's
  `PII_ENCRYPTION_KEY`, so rows and files move without being encrypted again.
- **An operator's accounts:** a Strapi Super Admin of the operator's own (`STRAPI_OPERATOR_EMAIL`, `STRAPI_OPERATOR_PASSWORD`; the tools
  also read it as `STRAPI_ADMIN_EMAIL` and `STRAPI_ADMIN_PASSWORD`), and a WordPress administrator's application password
  (`WORDPRESS_OPERATOR_USER`, `WORDPRESS_OPERATOR_APP_PASSWORD`, and `WP_USER`, `WP_APP_PASSWORD` for `migrate-wp-forms.mjs`), over HTTPS.
  Never the scheduler's account: each tool run signs in to Strapi once, and Strapi allows 20 sign-ins per account and address in 10
  minutes (`ADMIN_LOGIN_RATE_LIMIT_MAX`), so runs in quick succession as the scheduler would lock Studio's own sign-ins out too. A tool
  that stops with `429 Too many requests` has changed nothing: wait out the 10 minutes and run it again. Keep the limit as it is.
- **Each workspace's organisation provider:** register Studio's callback, `https://<studio>/api/auth/sso/callback/<key>`, before the
  workspace goes to `both` (phase 7).
- **The staff privacy notice** gets its line before a workspace switches (rule R11 in c4-identity-plan.md: sign-in rows in the audit log
  carry the person's address), and the workspace's administrators are told that people, roles, SSO and the second-factor requirement are
  then managed by signing in with the organisation's account.
- **Time the rehearsal cannot:** a test workspace goes first; the first production workspace stays two weeks on `both` before `control` (decision D23); every
  workspace stays on `control` for the soak (30 days) before phase 11; Strapi's old second factors are purged 30 days after phase 11.
- **Strapi keeps 90 days** of audit, page-version and agent-thread rows (it deletes older ones every night). Phase 2 copies what is there
  that day; history older than 90 days is already gone.
- **A copy run again skips what is there and never refreshes it.** Between a copy's last run and its switch, the rows it moves must not
  change: phases 2, 3 and 5 each need a short write freeze (Studio's editors out of the types that move, minutes), and so does phase 9's
  move (the form handlers pause while it runs). That is also why the submissions are not copied ahead of time: people work on them
  (stage, notes), so each is moved, copied and then deleted from its engine, in one go, and is never in two places that can both change.

Every command below runs from a checkout of WebX with the operator's settings in the environment: `STRAPI_URL`, `WEBX_CONTROL_URL` and the
tokens, and `WORDPRESS_URL` (ending `/wp-json`) where WordPress takes part. `docker-compose.yml` passes every switch named below to its
service when it is set in `.env`; each is off while empty.

## 2. The phases

Each phase: what it does, the commands (a dry run first), the check, the switch, and the way back. Do not start a phase before the one
above it has passed its check.

### Phase 1. webx-control, and the workspace registry

1. Start `webx-control` (compose profile `control`) with the secrets above, on its own database.
2. `node rust-engine/tools/export-snapshot.mjs --strapi $STRAPI_URL --out snapshot.json`, then, with webx-control stopped,
   `webx-control import --snapshot snapshot.json --db <its database>` (or `PUT /admin/tenants/<key>` for each workspace).
3. Check: `node webx-control/tools/parity-test.mjs --reference $STRAPI_URL` (its own throwaway copy), and webx-control's
   `/api/tenants/keys` and `/api/tenants/resolve?tenant=<key>&locale=th|en` answer exactly as Strapi's.
4. Switch: build the public sites with `WEBX_CONTROL_URL` set. Check the build is the same as the one before
   (`node rust-engine/tools/build-diff.mjs <before> <after>`).
5. Back: build without `WEBX_CONTROL_URL`.

### Phase 2. Bookkeeping (C3): the audit log, page templates and versions, threads, reviews, releases

1. `node webx-control/tools/migrate-audit.mjs --dry-run`, then without `--dry-run`, then once more (it must add nothing).
2. `node webx-control/tools/migrate-records.mjs --dry-run`, then for real, then once more. A row with no workspace is reported ("had no
   tenant and were left"): no workspace's list shows it today. File such rows under one with `--default-tenant <key>`, or record that
   they stay behind (they go when Strapi does).
3. Check: each type's rows in webx-control (`GET /internal/records/<type>?filter=tenantKey:eq:<key>`, `GET /internal/audit`) are Strapi's,
   with their ids and times.
4. Switch: `WEBX_CONTROL_URL` and `WEBX_CONTROL_SERVICE_TOKEN` on Studio (`webx`) and Strapi. Check Studio lists the moved rows.
5. Back: unset both on both. Studio reads Strapi's rows again; what was written to webx-control meanwhile stays there only (copy it
   back by hand, or keep the switch on).

### Phase 3. What webx-control holds from now on, one type at a time

For `field-policy`, then `menu-item`, then `tenant`:

1. `node webx-control/tools/migrate-records.mjs --types <type> --dry-run`, then for real, then once more; check as in phase 2.
   Menu items have drafts in Strapi and one version in webx-control. The tool copies each item as the public sites show it: its
   published version, or its draft, unpublished, if it was never published. The dry run names how many drafts have changes that
   are not published yet ("N had changes not yet published"). Those changes are not copied, so before the copy, publish or
   discard them in Studio.
2. Switch: add the type to `WEBX_CONTROL_HOLDS` (comma-separated, the same value on Studio and Strapi; the public-site build's needs
   `menu-item`). Strapi reads a held field policy from webx-control with the engine token: give it `WEBX_STRAPI_CONTROL_ENGINE_TOKEN` (the
   value of webx-control's `WEBX_CONTROL_ENGINE_TOKEN`) at the same time. That also turns on Strapi's check of webx-control's acting token
   (c4-identity-plan.md, step 8), which believes the old headers for every workspace still signing in the old way, as all are now; from
   then on Strapi needs webx-control to answer.
3. After `menu-item`: build the public sites with `WEBX_CONTROL_HOLDS=menu-item`; the build must be the same as before.
4. Back: take the type out of `WEBX_CONTROL_HOLDS`. Changes made while it was held stay in webx-control only.
5. `field-policy` only: a policy names the workspace it is for (15 Dec 2026), and the rows made before name none, so they are the platform's: they hold
   every workspace and only an operator changes them, which is why nothing a workspace was held to stops applying when this ships. Studio writes the
   key, so the Strapi image (which adds `tenantKey`) and webx-control go out before Studio: a Studio that is first makes no policy for a workspace (it
   takes the row away again and says why) rather than make one the engine would keep without its workspace. A workspace's administrators write its own
   rows and an operator any row; an Author writes none. Hand the platform's rows to the workspaces when the operator decides to, with
   `node webx-control/tools/assign-field-policies.mjs --holder control` (shows what it would do; `--apply` does it): each workspace gets a copy, and the
   platform's rows go once every workspace holds them. Nothing is loosened on the way, and a second run finds nothing to do. What is handed over is the
   workspace's own from then on: any of its administrators (an Editor or above with no custom role, the one definition) can change or delete it, a lock the
   operator set included, where the platform's row was an operator's alone; `--keep-platform` keeps the rows operator-only. The tenants are still Strapi's
   at this point, so give `STRAPI_URL`, `STRAPI_ADMIN_EMAIL` and `STRAPI_ADMIN_PASSWORD` as well: the tool reads every workspace from that table, the
   inactive ones too, and takes the platform's rows away only when it read as many as the table holds (without those settings it has only webx-control's
   registry, writes nothing and says so; `--keep-platform` makes the copies and leaves the rows).

### Phase 4. Visitors' forms (C5): the settings and the dry runs

Nothing is copied yet: the submissions move in phase 9, just before the public sites send new ones to webx-control.

1. Form settings for the WordPress workspaces, so new references keep their prefixes (`migrate-wp-forms.mjs --dry-run` prints them):
   `PUT /admin/tenants/<key>/forms {"refPrefix": "<its prefix>", "notifyEmail": "…"}` for each, with the prefix WordPress gave it. A PUT replaces all of a
   workspace's form settings.
2. `node webx-control/tools/migrate-forms.mjs --dry-run`: each inbox's count, which must be Strapi's. A row with no workspace is reported;
   settle it now (`--default-tenant <key>` files such rows under one).
3. `node webx-control/tools/migrate-wp-forms.mjs --dry-run`: the same for WordPress; it decrypts with `WEBX_WP_PII_KEY`, so it checks the key.

### Phase 5. The job queue, then the assistant's schedules (C5)

1. When no job is waiting, running or paused in Strapi's queue (Studio's job list; jobs are not copied, so finish or cancel the open
   ones first), switch: `WEBX_CONTROL_QUEUE=1` on Studio. Strapi's schedules stop running there.
2. At once: `node webx-control/tools/migrate-records.mjs --types agent-schedule --dry-run`, then for real, then once more; check each
   schedule's owner, recurrence and next run. Copied before the switch, a schedule could run from Strapi's copy meanwhile and move on
   there, and a copy run again never refreshes one.
3. Back: unset `WEBX_CONTROL_QUEUE` (only between jobs). Strapi's schedules run again from where they were; webx-control's stay as they
   were copied, so before switching on again, compare the two (`GET /internal/schedules?tenantKey=<key>`) and set any that moved on by
   hand.

### Phase 6. People, roles, sign-in settings and second factors (C4 steps 3 and 4)

Only while every workspace still signs in the old way.

1. `node webx-control/tools/migrate-users.mjs --dry-run` (add `WEBX_ENCRYPTION_KEY`, Studio's, to carry SSO client secrets, and
   `WORDPRESS_URL`, `WP_USER`, `WP_APP_PASSWORD`, all three, so that the WordPress workspaces' people come too). Read its report:
   who keeps managing each workspace and who no longer does (only an `admin` without a custom role manages people, roles and SSO in
   webx-control). A workspace with members and no such admin is refused until one is named with `--promote <key>:<email>`.
   WordPress's roles become administrator -> admin, editor -> editor, author and contributor -> author, subscriber -> viewer.
   **Tell the WordPress workspaces' authors:** WordPress let an author publish their own posts; in webx-control an author
   cannot publish, an editor or admin does. Someone on a WordPress workspace's roster with no WordPress account is reported and
   not made a member of it; WordPress's service users are skipped.
2. Then for real, then once more.
3. `node webx-control/tools/migrate-mfa.mjs --dry-run`, then for real, then once more.
4. Check: `GET /admin/users` has every person with their workspaces, role and custom role; `GET /admin/users/<email>/mfa` says enrolled,
   with the same number of recovery codes left; `GET /admin/tenants/<key>/identity` has each workspace's provider. Nobody on no roster
   was copied.

### Phase 7. Signing in through webx-control (C4 steps 6 to 9), one workspace at a time

1. Studio: `WEBX_CONTROL_IDENTITY=both`, `WEBX_CONTROL_AUTH_TOKEN`, and `WEBX_ENGINE_CHECKS_ACTING=1` (Strapi checks acting tokens since
   phase 3). WordPress: `WEBX_WP_CONTROL_URL` and `WEBX_WP_CONTROL_ENGINE_TOKEN` (webx-control's address as the container reaches it,
   and its engine token), then Studio's `WEBX_WORDPRESS_CHECKS_ACTING=1`.
2. For the test workspace first, then each other one: `PUT /admin/tenants/<key>/identity` with `"mode": "both"`, its `issuer`,
   `clientId` and `clientSecret`, and every setting it should keep (a PUT resets what it leaves out, except the client secret).
   Check: its people sign in with the organisation's account and get their role; the old sign-in still works.
3. The first production workspace stays on `both` for two weeks.
4. Then Studio's `WEBX_CONTROL_IDENTITY=control`, and per workspace `"mode": "control"`: the old sign-in is refused to its members.
   That is every workspace webx-control has (`GET /admin/tenants`), one with no people of its own too, such as a hub template's workspace: phase 11
   refuses while any of them still signs in the old way, and names it.
5. Back: `"mode": "legacy"` (a PUT keeps the provider; `DELETE /admin/tenants/<key>/identity` also ends its sessions), or Studio's
   `WEBX_CONTROL_IDENTITY=off` for every workspace at once. Any save of a workspace's sign-in settings starts its soak again.

### Phase 8. Each workspace's own engine account (C4 step 10)

1. Per workspace: `node webx-control/tools/engine-credentials.mjs provision --tenant <key> --engine strapi|wordpress --dry-run`, then
   for real. Check: its people work in Studio as before.
2. Rotation, when needed: `rotate` (WordPress waits `--grace`, 300 s, before withdrawing the old secret).
3. Back: `remove`; Studio uses the shared account again.

### Phase 9. The old submissions move to webx-control, then the public sites send visitors' forms there

Take the backups again first. Steps 2 to 4 are one short window, with the form handlers paused.

1. webx-control: `WEBX_SMTP_URL` and `WEBX_MAIL_FROM` (the notices), `WEBX_PUBLIC_SITE_ORIGINS` (the public sites' origins, for CORS),
   and the form settings of phase 4.
2. `node webx-control/tools/migrate-forms.mjs --move`, then `node webx-control/tools/migrate-wp-forms.mjs --move`: each submission is
   copied with its file, then deleted from its engine. Run each again: it must find none left. References are unique per form type in
   webx-control (the engines never checked): a second row with one it already holds stops the tool with an error and stays in the
   engine; give it a new reference there, tell its sender, and run again.
3. Check: every submission is in webx-control with its reference, its file and, decrypted, the same personal data; Studio lists each
   once; an old complaint is found by its reference (`GET /api/complaints/track/<ref>?tenant=<key>`).
4. Build the public sites with `PUBLIC_CONTROL_URL` set to webx-control's public address, and publish them. This build differs from the
   one before by design (the forms' address is in its scripts); it is the new baseline. Check a complaint through each site gets a
   reference with its workspace's prefix, and its notice is sent. Moving first means webx-control knows every old reference before it
   gives out a new one.
5. The cookie choices and search statistics, now that the sites post them to webx-control:
   `node webx-control/tools/migrate-records.mjs --types consent-log,search-stat --dry-run`, then for real, then once more. Queries that
   look like personal data (an e-mail address, an ID number) are not copied. The copies are marked as Strapi's, so Studio, which still
   reads Strapi's own, counts each once: check its figures did not change.
6. Back: build without `PUBLIC_CONTROL_URL`. New submissions go to the engines again and the moved ones stay in webx-control (Studio lists
   both); tracking a moved one through that build finds nothing, so go back only if you must.

### Phase 10. webx-control owns them (C6)

1. A page a visitor's browser kept from before phase 9 still posts to the engines. Last thing before the switch, run once more:
   `migrate-records.mjs --types consent-log,search-stat`, `migrate-forms.mjs --move` and `migrate-wp-forms.mjs --move`; each takes only
   what came that way. Check webx-control holds every submission.
2. Switch: `WEBX_CONTROL_OWNS=1` on Studio, Strapi and WordPress (one `.env` value in `docker-compose.yml` reaches all three). The engines'
   routes for the moved types answer 410 Gone (a page from before phase 9 now fails to send, and a reload fixes it); Studio reads them
   from webx-control alone.
3. Check: the public sites' build is the same as phase 9's; Studio's cookie-choice and search figures are as before, less the queries
   that were not copied.
4. Back: unset `WEBX_CONTROL_OWNS`; the engines' routes answer again.

### Phase 11. Retiring the engines' own sign-in (C4 step 11)

After the soak: every workspace on `control` for 30 days.

1. `node webx-control/tools/retire-legacy.mjs --keep <the emergency Strapi Super Admin's e-mail> [--keep-wp <login>]`: a dry run of
   what it would do; applying is refused (exit 3) until every workspace has been on `control` for the soak.
2. With the backups taken: `--apply`. Every person's Strapi account becomes inactive (service accounts and `--keep` stay), the old SSO's
   shadow passwords are deleted, and WordPress people lose their application passwords and become subscribers.
3. Switch: `WEBX_LEGACY_SIGN_IN=off` on Studio and Strapi (the old routes answer 410), then rotate Studio's `WEBX_ENCRYPTION_KEY`.
4. Thirty days later: `node webx-control/tools/retire-legacy.mjs purge-mfa --apply` (a dry run without `--apply` first).
5. Back: a restore from the backups.

## 3. What the rehearsal found

All fixed. The first three would have broken something on the live sites.

- **The demo articles' addresses changed on every Strapi restart:** the start-up seed published two articles again each time (`ec560fd`;
  section 1 says to deploy it before anything else).
- **The public sites would have lost their menus** once webx-control held them: every menu item was copied as a draft (`086c9c2`).
- **People signed in through webx-control were refused the search statistics and the datasets** behind the chart blocks (`d5d0f0f`:
  Studio has to run that change or a later one before phase 7).
- **Phase 11 refuses while any workspace still signs in the old way**, one with no people of its own too (a hub template's workspace). Phase 7 says to move
  every one.
- **Strapi's sign-in limit stops the tools** when they all sign in as the scheduler's account, and would lock Studio out with them.
  Section 1 says to use an account of the operator's own.

## 4. What the rehearsal does not show

- A real organisation provider (a stand-in issues the tokens), real mail (notices wait in the outbox), HTTPS, Postgres (its own test:
  `webx-control/tools/copy-db-test.mjs`), a live site's volume of rows, and the soaks.
- Moving a Strapi workspace's content to the Rust engine (R5): these four workspaces keep their engines. The tool for it has its own
  test; how to use it is in `rust-engine/README.md`, "Moving a Strapi workspace here".
