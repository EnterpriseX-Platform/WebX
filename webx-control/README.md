# webx-control

The WebX control plane (`../docs/target-architecture.md`, decision D2). It owns
what is about the organisations rather than their content, so that the content
engines (Rust, Strapi, WordPress) keep only content. Built so far, each part
switched on by Studio, Strapi or the public site when a deployment is ready:

- the **tenant registry** and its public routes (C2);
- the **audit log**, **bookkeeping records** (page templates and versions, the agent's threads, reviews and releases) and the **job queue and schedules** the
  agent workers lease from (C3, C5);
- **users, memberships and signed tokens** with a published key (C4, started: Studio's sign-in does not use them yet);
- the **visitors' routes** (C5): cookie consent, search statistics, captcha, the four form inboxes with personal data and files
  encrypted at rest and mail sent over SMTP, and the site assistant.

One small Rust binary (axum; SQLite compiled into it, or Postgres in production; rustls for mail and model calls).

```sh
cargo build --release

# fill the registry once from a snapshot (what Strapi answered for the tenant routes)
target/release/webx-control import --snapshot ../rust-engine/snapshot/snapshot.json --db control.db

WEBX_CONTROL_ADMIN_TOKEN=<secret> target/release/webx-control --db control.db --port 1400
```

## Public routes (no auth)

These are the routes public-site reads at build time, answered exactly as
Strapi answers them:

| Route | Answer |
|---|---|
| `GET /api/tenants/keys` | `{data: [{key, engine, publicTemplate}]}`, in the order the tenants were created |
| `GET /api/tenants/resolve?tenant=<key>` | `{data: {key, name, brand, contact, social, footerColumns, ...}}` |

A request that names no tenant gets the first one created. A key that no tenant
has is a **404**, never another tenant's data (decision D9,
`../docs/engine-contract.md` section 2), as in Strapi and the Rust engine; keys
are matched lower-cased. public-site renders a page asked for such a key (its
`/acmehub/...` routes, when this registry has no hub) under that key, with no
brand. The `--strict-tenants` flag is ignored: this is the
only behaviour. Point a public-site build at it with `WEBX_CONTROL_URL=http://host:1400`;
without that variable public-site reads the tenant routes from the content
engine. The browser's own tenant lookup (`useTenantContact`) follows
public-site's `PUBLIC_CONTROL_URL` when that is set (it is a visitors' route, below), and the CMS address when it is not.

## Configuration

Flags: `--db control.db` (the SQLite file; see Database for Postgres), `--port 1400`, `--host 127.0.0.1` (the address it listens on: loopback unless told
otherwise, so give `0.0.0.0` in a container or when a proxy on another host reaches it),
`--token-ttl 900` (seconds a signed-in user's token lives), and for sessions `--session-idle 28800` (a session nobody refreshed for this long
ends), `--session-max 86400` (a session ends this long after it began, however busy), `--refresh-grace 20` (the refresh token that was just
replaced still works this long) and `--engine-token-ttl 60` (an engine's acting token). `webx-control keygen` prints 32 random bytes in
base64: a signing key, or a secret key (run it once for each).
Everything else is an environment variable:

| Variable | What it does | Without it |
|---|---|---|
| `WEBX_CONTROL_DATABASE_URL` | `postgres://<user>:<password>@<host>:5432/<database>`: the database is Postgres instead of the `--db` file, in the schema `webx_control` (or the one `?schema=<name>` names). See Database | the SQLite file `--db` names |
| `WEBX_CONTROL_SERVICE_TOKEN` | the bearer token of `/internal/*`: Studio, Strapi's dashboards, the workers and the migration tools | the internal API is off (503) |
| `WEBX_CONTROL_ADMIN_TOKEN` | the bearer token of `/admin/*` (tenants, users) | the admin API is off (503) |
| `WEBX_CONTROL_AUTH_TOKEN` | the **broker credential**, held by Studio alone: the only thing that makes a person's token or session (`/internal/token`, `/internal/sessions`, `/internal/engine-token`). Must differ from every other token here | `/internal/token` takes the service token; the session routes are off (503) |
| `WEBX_CONTROL_ENGINE_TOKEN` | the engines' **read-only** credential for `/engine/*`: it can read, and any write is refused whatever it carries. Must differ from every other token here | `/engine/*` is off (503) |
| `WEBX_CONTROL_SIGNING_KEY` | base64 of 32 bytes: the key sign-in tokens are signed with. Set it in production: a key kept in the database is as exposed as the database file | one is made and kept in the database |
| `WEBX_CONTROL_SIGNING_KEY_PREVIOUS` | during a key rotation: the seed of the key being retired (or the word `database`, for the key stored in the database), still believed for the tokens it made. Only its public half is kept | no previous key |
| `WEBX_CONTROL_SECRET_KEY` | base64 of 32 bytes: what control keeps its own secrets under (a workspace provider's client secret; MFA). Two keys are derived from it, one to seal what must be read back and one to recognise what need not be. Must differ from the signing key. Keep a copy: without it what was sealed cannot be opened | client secrets cannot be stored or read (400, 503); nothing else changes |
| `WEBX_PII_KEY` | base64 of 32 bytes, the **same value as Strapi's `PII_ENCRYPTION_KEY`**: personal data and files are encrypted with it | the form routes and form collections answer 503 |
| `WEBX_PUBLIC_SITE_ORIGINS` | comma-separated origins of the public sites (or `*`) allowed to call the visitors' routes from a browser | only the local development origins |
| `WEBX_TRUSTED_PROXIES` | how many reverse proxies of yours stand in front: the per-address limits use the `X-Forwarded-For` entry the outermost of them added (that many places from the right), never an entry to its left, which the caller writes. `0` when the service is reachable directly: the header is ignored and the connecting address counts | `1` |
| `WEBX_CAPTCHA` | `off` turns the form captcha off (development only) | the captcha is asked |
| `WEBX_SMTP_URL`, `WEBX_MAIL_FROM` | the mail server and sender for the forms' mail | mail is queued and kept, not sent |
| `WEBX_COMPLAINT_NOTIFY_EMAIL` | where a new complaint is reported | staff are not mailed |
| `WEBX_DEFAULT_TENANT` | the key of the default workspace: the one a request that names no workspace is answered for | the first workspace registered |
| `WEBX_SITE_ROOT` | the workspace whose pages are at the root of the public site, which the assistant's source links follow; empty for none, every workspace under its own key | the default workspace |
| `WEBX_REF_PREFIX` | what a form's reference number begins with, for a workspace that has set none of its own: a capital letter followed by 1 to 11 capitals or digits | `REF` |
| `WEBX_ENGINE_URL` | where the site assistant reads a Strapi workspace's content (a workspace's own `engineUrl` wins) | `http://localhost:1337` |
| `LITELLM_URL`, `LITELLM_KEY`, `LITELLM_MODEL`, `LITELLM_ASK_MODEL`, `LITELLM_TIMEOUT_MS` | the model behind the site assistant | the assistant quotes the best passage |

Run it in Docker with `docker compose --profile control up -d --build` (the `webx-control` service in `../docker-compose.yml`, an image built
from `./Dockerfile`, the database on the `control-data` volume). Put it behind the reverse proxy that serves the public sites:
the per-address limits key on the `X-Forwarded-For` entry that proxy adds (`WEBX_TRUSTED_PROXIES`). On SQLite the database is one file: back it
up by copying it while the service is stopped, or with `sqlite3 control.db ".backup copy.db"`.

### Database (decision D3)

SQLite by default, for development and CI: the file `--db` names. In production, Postgres: set `WEBX_CONTROL_DATABASE_URL` (in the
environment, so the password is not on the command line; add `?sslmode=require` when the database is not on your private network).
The code is the same for both: every query goes through `src/db.rs`, which keeps rusqlite's calls on top of sqlx and handles what
differs between the two (it is the same file in `rust-engine`, and CI checks that). The control plane keeps to its own schema,
`webx_control` unless the address ends `?schema=<name>`, so it can share a database with the Rust engine (`webx_engine`) and with
Strapi, whose nightly `pg_dump` (the `db-backup` service) then covers it too. It makes the schema when it is missing; a role that
owns an existing schema needs no other right (`CREATE ROLE webx_control LOGIN PASSWORD '...'; CREATE SCHEMA webx_control
AUTHORIZATION webx_control;`). Run one instance per schema: the captchas and rate limits are kept in memory, and the service uses one
connection at a time.

Moving a deployment from its SQLite file to Postgres: stop the service, then
`WEBX_CONTROL_DATABASE_URL=postgres://... webx-control copy-db --from control.db`, then start it with the variable set. The file is
brought up to this version first, and the schema must be empty (a second copy is refused). Rows keep their ids and order, and the
signing key and everything encrypted come over as they are, so keep `WEBX_PII_KEY` and `WEBX_CONTROL_SECRET_KEY` unchanged. The file
is left as it was: going back is unsetting the variable (anything written to Postgres since is not in it). In Docker:
`docker compose run --rm -e WEBX_CONTROL_DATABASE_URL=... webx-control copy-db --from /data/control.db`.

## Visitors' routes (C5, decision D12)

What a visitor's browser calls without signing in. Anonymous, rate-limited per address, write-only.

| Route | Meaning |
|---|---|
| `POST /api/consent-logs?tenant=<key>` body `{data: {consentId, action, categories, language, path, userAgent}}` | log a cookie choice (PDPA evidence); `201 {data: {documentId, createdAt}}` |
| `POST /api/search-stats/log?tenant=<key>` body `{q, locale, results}` | count one search on the public site, anonymously; `204` whether or not it was kept |
| `POST /api/page-views?tenant=<key>` no body | count one page load on the public site: one more in the workspace's total for today, and nothing else is kept; `204` whether or not it was counted |
| `GET /api/captcha` | `{data: {id, question}}`: a sum such as `3 + 4 = ?` for a form to ask; the answer is never sent |
| `POST /api/assist/ask?tenant=<key>` body `{q, locale}` | the site assistant: `{answer, mode, sources, cited}` |
| `GET /api/assist/status`; `POST /api/assist/simplify`, `/api/assist/translate`, `/api/assist/find` | whether answers are generated (`{llm}`); the model's rewrite in plain Thai, a translation, and the service finder |
| `POST /api/complaints`, `/api/applications`, `/api/registrations`, `/api/contact-messages` `?tenant=<key>` body `{data: {...}, captchaId, captchaAnswer}` | a visitor's form; `201 {data: {documentId, createdAt, ref}}` (`username` for a registration, neither for a contact message) |
| `POST /api/complaints/submit`, `/api/applications/submit` `?tenant=<key>` multipart: `data` (JSON text), `files.attachment` / `files.resume`, `captchaId`, `captchaAnswer` | the same form with a file attached; `201` as above |
| `GET /api/complaints/track/<ref>?tenant=<key>`, `GET /api/applications/track/<ref>?tenant=<key>` | where a submission stands: `{data: {ref, type, subject, date, stage, steps}}` (an application: `ref, jobId, position, date, stage`); 404 for an unknown reference or another workspace's |

The choice is stored as given in the `consent-log` records collection, stamped with the workspace; text is cut at its limit
(`path` and `userAgent` at 512 characters), unknown fields are dropped, `categories` must be an object of at most 2 KB, an
`action` is required, and a body past 16 KB is refused (413). A tenant that is not registered is refused (404, decision D9); a
choice that names none is filed under the first. One address may log 30 times a minute (429 after that). The address is the
one your own proxy added to `X-Forwarded-For` (the last entry when one proxy stands in front; see `WEBX_TRUSTED_PROXIES`), else the
connecting address; an entry the caller wrote to its left is never believed, and an IPv6 address counts as its /64.
**Search statistics** (a port of `strapi-cms/src/api/search-stat`): one row per workspace, language and normalised query, with
`count`, the last `results`, `zeroCount` (how often it found nothing) and `lastAt`; never who searched. The query is trimmed,
single-spaced, lower-cased and cut at 100 characters; an empty one, one with an e-mail address in it, or one with a number of
9 or more digits (a phone, national ID or account number; a list of 4-digit years such as `2566-2570` is fine) is **dropped
without being stored, with the same 204**, so a caller cannot probe what was kept. `locale` is `en` or else `th`; `results` is
clamped to 0..10000. A workspace keeps at most 20,000 different queries (a new one past that is dropped; known ones still
count), a body past 4 KB is refused (413), and an address may search 30 times a minute (its own allowance, apart from the
consent log's). Read with `GET /internal/records/search-stat?filter=tenantKey:eq:<key>&sort=count:DESC&pageSize=500` (service
token; filters `tenantKey` and `locale` eq, `query` contains, and `engineCopy:ne:strapi`, the counts without the part copied from
Strapi; sorts `count` `results` `zeroCount` `lastAt` `query` `createdAt`), which is read-only here but for the copy of Strapi's counts
(`POST /internal/records/search-stat/import`, below). Studio's search insights add these counts to the engine's per query
(`webx-studio/lib/cms/stat-merge.ts`, the top 1000 queries of each, without the copied part while they read Strapi's own too); one
Unicode step of Strapi's normaliser (NFC) is not applied.

**Page views** (`page_views.rs`): one row per workspace and **UTC day**, holding the total of page loads and nothing else. No address,
user agent, cookie, path, referrer, language or visitor id is stored, and none is read to decide what to count. `POST
/api/page-views?tenant=<key>` takes no body (one is not read) and adds 1 to today's total; it answers 204 whether or not the load was
counted, and counts nothing for a request that sends `DNT: 1` or `Sec-GPC: 1` (the address of such a request is not even used for the
limit). One address may be counted 120 times a minute (429 after that; an allowance of its own). A workspace that is not registered is a
404, and naming none is the first workspace. Nothing is counted until something calls the route, and no site does until its build
switches its beacon on (`PUBLIC_PAGE_VIEWS=on` with `PUBLIC_CONTROL_URL`: [docs/page-views.md](../docs/page-views.md) says what is stored and what is not).
The table is made, empty, when the service starts, and nothing is copied into it from anywhere. Read, with the
service token, by `GET /internal/page-views?workspace=<key>&from=YYYY-MM-DD&to=YYYY-MM-DD`: `[{ "date": "2026-12-14", "views": 412 }]`,
oldest first, for the days that have a count (a day with no row is a day nothing was counted, which is not a day with 0). At most 400
days at a time, and no other parameter.

**The assistant** (a port of `strapi-cms/src/api/assist` and its retrieval and answer rules: `assist.rs`, `llm.rs`). `ask` answers a visitor's
question (at most 400 characters; `locale` `en` or else `th`) **only from the workspace's own published content**: its pages (each
block, and each tab or accordion panel as a passage of its own), services, FAQs, articles and datasets, read from the workspace's
content engine through the same read API public-site's build uses (`<engine>/api/pages?populate[blocks][populate]=*&tenant=<key>&locale=…`,
`services`, `faqs`, `articles`, `datasets`, 100 each), at the registry's `engineUrl` or `WEBX_ENGINE_URL` (default
`http://localhost:1337`); a WordPress workspace has no read API of that shape, so nothing to answer from. The corpus is kept for a
minute per workspace and language, and an engine that does not answer gives no answer (`mode: "none"`) and is asked again at once
next time. Retrieval is small and lexical (Latin words, Thai character bigrams, question words dropped, a BM25-like score, the
document whose title is the question first). **The answer always lists its sources** (`{n, kind, title, url}`, the url being where on the
site the passage is shown). With a model (`LITELLM_URL`, `LITELLM_KEY`, `LITELLM_ASK_MODEL`/`LITELLM_MODEL`, `LITELLM_TIMEOUT_MS`, the same
settings as Strapi's) it may use only the numbered sources and cites them as `[1]`, `[2]`; a citation to a number that does not exist is
removed (`mode: "llm"`). With no model, or when it fails, times out or says nothing, the answer **quotes the best passage** and never
generates text of its own (`mode: "extractive"`); nothing found is `mode: "none"` with no sources, and the model is not called.
`simplify`, `translate` and `find` need the model (503 `AI not configured` without it; 502 `AI error` when it fails). All of them
share an allowance of **20 a minute per address** (429). `find` answers from the workspace's services and FAQs and returns the first six
services with their slugs. Test: `node tools/assist-test.mjs` (a fake engine and a fake LiteLLM).

**Forms** (decisions D6 and D12; a port of Strapi's complaint, application, registration and contact-message types, same fields
and rules). A post is rate-limited (30 a minute per address, its own allowance), checked against the captcha (a 400 named
`CaptchaError`, the name the public site looks for; `WEBX_CAPTCHA=off` turns it off for development), then cut to the fields the
form has (text at its limit, e-mail checked, `extra` an object of at most 4 KB, a body past 64 KB refused) and stored under the
workspace in the URL (an unregistered one is refused with a 404, decision D9). **What the server owns
cannot be set by a visitor:** a complaint's or application's `stage` (always 0) and `steps`, its reference `REF-CMP-<Buddhist year>-<6
digits>` (an application's `REF-JOB-...`; `REF` is the deployment's prefix, `WEBX_REF_PREFIX`, or the workspace's own when it has one, see `/admin/tenants/<key>/forms`), a registration's `verified` (always false) and `username` (made from the e-mail's local
part and 4 digits; a password is never stored), a contact message's `handled`. An anonymous complaint is stored with no name, e-mail
or phone. A reference is unique in its collection (a taken random one is retried), and tracking finds it by that alone, inside the
workspace named, answering only the fields shown above and never personal data; it has its own allowance (30 a minute), since a
reference is six digits.

**Personal data is encrypted at rest** (PDPA): a complaint's, application's and contact message's `name`, `email`, `phone`, a
registration's `email`, `firstname`, `lastname`, `phone`. AES-256-GCM in Strapi's format (`iv.ciphertext.tag`, base64), under
`WEBX_PII_KEY` (base64 of 32 bytes). **Give it the same value as Strapi's `PII_ENCRYPTION_KEY`** and a row moved from Strapi needs no
re-encryption (checked against values made by Strapi's Node code). Without the key the form routes and the form collections of the
records API answer 503, so personal data is never stored or read in the clear. Two differences from Strapi, on purpose: what a
visitor or an editor sends is *always* encrypted, a name like `AAAA.AAAA.AAAA` that merely looks encrypted like any other text (Strapi
encrypts those too, and keeps a value that really decrypts under its key, so a row sent back as it was stored is not sealed twice), and a
value that cannot be decrypted is a 500 `PiiError` naming the field, never an empty string. Only an import keeps a value that really
decrypts under the key. The reading
side is Studio's records API (`/internal/records/complaint`, `application`, `registration`, `contact-message`; service token): rows
come back decrypted, a create gets the same reference, stage and username a visitor's post gets, an update re-encrypts what it
changes, and a filter on a personal-data field is a 400 (it would compare ciphertext).

**Changing the key.** With the service stopped, `WEBX_PII_KEY=<old> WEBX_PII_KEY_NEW=<new> webx-control rotate-pii --dry-run` opens
every sealed value (records' personal data, kept files, waiting mails) with the old key and writes nothing; without `--dry-run` it
seals them all again under the new key in one transaction. A value already under the new key is counted and left, so a second run
is harmless; one that opens under neither stops the rotation, naming the row, and nothing is written. Then start the service with
the new key. Backups made before the change still need the old key (`src/rotate_pii.rs`).

**Attachments** (decision D14, default: kept in this service's own database; an object store can replace it later). The multipart
routes take one file per form, as `files.attachment` (complaint) or `files.resume` (application); a file in any other field is
ignored. It must be at most **5 MB** (a body past 6 MB is refused outright, 413), a **document or an image** (pdf, png, jpg, gif,
webp, doc/docx, xls/xlsx, ppt/pptx, odt/ods/odp, rtf, txt, csv) **whose first bytes match its extension** (a program renamed `.pdf`
is refused; so are html, svg, exe and anything not listed), and not empty: Strapi takes anything. The name is cleaned (no path, no
quotes or control characters, 120 characters at most, Thai kept) and the type it is served as is the one the extension gives, never
the client's claim. The bytes are **encrypted at rest** with the same key as the form fields (`iv || ciphertext || tag`), because an
attachment is personal data too. The row keeps `attachment` or `resume` as `{documentId, name, mime, size}`. Only Studio reads the
file, through the internal API with the service token: `GET /internal/files/<documentId>` answers it whole as an attachment with
`X-Content-Type-Options: nosniff` and `Cache-Control: no-store` (never inline); `POST /internal/files?name=<name>&tenant=<key>` (the
body is the file; no type check, for a migration) and `DELETE /internal/files/<documentId>` complete it. Deleting a complaint or an
application through the records API deletes its file.

**Mail** (decision D15; the texts and the cases are the ones Strapi's lifecycles have). A new complaint tells staff (at the workspace's own address,
else `WEBX_COMPLAINT_NOTIFY_EMAIL`, when set) and, unless it is anonymous or has no address, acknowledges the citizen; a new application and a
new registration confirm to their address; a contact message sends nothing. The mail is written to an **outbox first**, so a slow or
absent mail server never delays or fails a visitor's submission, and sent by a loop in the background every couple of seconds. While it
waits, its recipient, subject and text are **encrypted**; once it is sent they are **wiped** (the kind, workspace and times stay). A
mail the server refuses is counted and tried again after a wait that doubles from a minute to an hour; after 8 tries it is given up on and
dropped a week later. Set the server with `WEBX_SMTP_URL` (`smtps://user:pass@host:465` for TLS from the first byte,
`smtp://user:pass@host:587?tls=required` for STARTTLS, `smtp://relay.internal:25` for a plain internal relay; TLS is rustls) and the sender
with `WEBX_MAIL_FROM` (`"แอคมี <no-reply@acme.example>"`). With no server set mail is queued and kept, and sent once one is. `GET
/internal/outbox[?tenant=<key>]` shows the counts (total, sent, pending, failed) and the recent rows (kind, workspace, times, attempts,
last error), never an address or a text.

**Captcha** (a port of `strapi-cms/src/utils/captcha.ts`): `GET /api/captcha` makes a sum of two digits, keeps its answer here and
sends only an `id` and the question. The form routes take `captchaId` and `captchaAnswer` in the body and check them
here: one try per challenge (a wrong answer uses it up), five minutes to answer, at most 20,000 open at once (503 past that), and an
address may ask for 30 a minute (its own allowance). Challenges are held in memory, so a restart makes the open ones fail, as in Strapi.

**CORS.** The public site is on another origin than this service, so a JSON post is preflighted and the answer has to name
that origin. Every `/api/*` route a browser calls (these and the tenant lookups; not `/api/auth/*`, `/internal` or `/admin`)
answers `OPTIONS` with 204 and sends `Access-Control-Allow-Origin` for an allowed origin: the local development ones Strapi
allows (`http://localhost:3100`, `:8080`, `:8095`, `http://127.0.0.1:8080`) and the comma-separated
`WEBX_PUBLIC_SITE_ORIGINS` (a trailing slash is ignored; `*` allows any origin, safe here since these routes are anonymous and
take no cookies). Any other origin gets no permission, so its browser blocks the post. Set it to the public sites' own
addresses, the same variable Strapi's CORS reads.

**Reading the log back** (service token):

| Route | Meaning |
|---|---|
| `GET /internal/records/consent-log?filter=tenantKey:eq:<key>&sort=createdAt:DESC` | list, as any records collection |
| `GET /internal/consent/summary?tenant=<key>&from=<iso>&before=<iso>` | `{data: {total, accept, reject, custom}}` for one workspace (no `tenant`: all) and a creation window, from inclusive, before exclusive; counted as Strapi's analytics counts (an action containing `accept`, or `all`/`opt-in`, is an accept; containing `reject`, or `none`/`opt-out`, a reject; the rest custom); with `exceptEngineCopies=strapi`, without the rows marked as copies of Strapi's (any other value is a 400) |
| `POST /internal/records/consent-log/import` body `[row, ...]` | the copy of Strapi's choices (below): each keeps its `documentId`, times and engine mark, and only what a visitor's choice keeps, cut at the same limits; answers `{added, skipped, refused: [{documentId, reason}]}`, a refused row being one a visitor's post would not have been taken with (no `action`, say) |
| `PUT /internal/records/<collection>/<documentId>/engine-copy` body `{engine: "strapi"}`, `DELETE` the same | mark a row as a copy of one the engine still keeps (`engineCopy`), or take the mark off; any records collection; 400 for an engine other than `strapi`, 404 for no such row. Only this route and an import set the mark (a record's `PUT` leaves it as it is) |
| `POST /internal/records/search-stat/import` body `[row, ...]` | the copy of Strapi's search counts (below), rows as Strapi's (`documentId, tenantKey, query, locale, count, results, zeroCount, lastAt, createdAt, updatedAt`); answers how many were `added`, `merged` (into a query already counted), `updated` (taken before, counted more since), `skipped` (taken before, nothing new), `rejected` (empty or like personal data) and `capped` (new to a workspace already at 20,000) |

**Switching over.** Nothing has to be copied. Point public-site at this service with `PUBLIC_CONTROL_URL=https://control.example.go.th`
(its cookie banner, search reporter, forms with their captcha, site assistant, and the contact lookup then call here; unset, they call
the CMS) and give Strapi and Studio the same
`WEBX_CONTROL_URL` and `WEBX_CONTROL_SERVICE_TOKEN` they use for the audit log. Then **Studio's Cookie Consent page lists the
choices from both places** (`webx-studio/lib/cms/consent-merge.ts`: the control plane's and Strapi's, newest first, scoped to the
workspace; a page may reach 1000 rows deep) and **Strapi's analytics dashboard and monthly report add this service's counts to
its own** and read the audit log from here (`strapi-cms/src/utils/control-plane.ts`; an unreachable control plane is logged and
left out). Evidence already recorded in Strapi therefore stays where it is and stays visible, and the public site can be switched at any moment. Studio
cannot edit or delete a choice held here.

**Copying Strapi's choices and search counts** here, for C6 (once Strapi has `WEBX_CONTROL_OWNS=1` its content-manager answers 410 for
them, and Studio reads this service alone): after the public site posts here, with the same settings as the other types and `--dry-run` first,

```sh
node tools/migrate-records.mjs --types consent-log,search-stat
```

A cookie choice keeps its id and times (the import above). **Strapi keeps its rows, so each copy is marked as one** (`engineCopy:
"strapi"`), and whoever reads both places leaves the marked rows out of this service's side: Strapi's analytics dashboard and monthly
report (`exceptEngineCopies=strapi` on the summaries) and its form export (`filter=engineCopy:ne:strapi`), and Studio's Cookie Consent
page while it also reads Strapi. With `WEBX_CONTROL_OWNS=1` Studio reads this service alone, copies included, and Strapi's analytics
still counts its own table and this service's other rows; turned off again, each side counts what it took itself. So a choice is
counted once before the switch, after it and after a rollback. Search counts are merged: each Strapi row is remembered with what it had
counted (`search_stat_imports`), so a rerun adds only what that row counted since (run it again just before `WEBX_CONTROL_OWNS=1`); a
query a visitor's search would not be counted with (empty, an e-mail address, a long number) is not taken, nor one new to a workspace
that already keeps 20,000; the part of a query's counts that came from Strapi is kept apart, and the `engineCopy:ne:strapi` view
(Studio's search insights while they read Strapi's own counts) leaves it out. `node tools/migrate-records-test.mjs` checks all of it.

**Studio and Strapi's dashboards read the forms from here too, next to the engine's own** (nothing is copied, so the public site can be
switched at any moment, as for the consent log): Studio's Forms inbox and the generic content screens list the submissions of both
places as one (`webx-studio/lib/cms/form-merge.ts`), scoped to the editor's workspace by its key, with the personal data readable; a
submission is read, changed and deleted where it lives, and an editor can change what an editor may (a stage, steps, notes) but not
its reference, workspace or file. A file is shown with a `url` Studio serves (`/api/cms/forms-file/<id>`) after checking the
editor's workspace and their role's permission to see that form; it is always a download. Strapi's analytics adds the counts here
(`GET /internal/forms/summary?tenant=<key>&from=<iso>&before=<iso>&exceptEngineCopies=strapi`: `{data: {complaint, application,
registration, contact-message}}`, without the rows marked as copies of Strapi's, below; no key needed, since no personal data is read)
to its own, in the dashboard and in the monthly report. Studio's switch is the same
two variables as the audit log (`WEBX_CONTROL_URL`, `WEBX_CONTROL_SERVICE_TOKEN`).

**Moving the existing submissions** is optional (Studio and the dashboards read both places) and is for the day Strapi's copy is retired (C6):

```
STRAPI_URL=... STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... WEBX_CONTROL_URL=... WEBX_CONTROL_SERVICE_TOKEN=... \
  node tools/migrate-forms.mjs [--dry-run] [--move] [--default-tenant <key>]
```

It copies each form's rows with their id, reference number, stage, steps and times, asks Strapi for the rows of each tenant to know a row's
workspace (a row with no tenant is reported, and filed under `--default-tenant` if given), downloads each complaint attachment and
application résumé from Strapi's uploads and stores it here (encrypted), and skips what is already here, so it can be run again.
Strapi hands over the personal data decrypted and this service encrypts it again (a value already ciphertext under the key is kept).
`--dry-run` writes nothing; `--move` deletes each row from Strapi once it is verified here (without it a migrated row would be listed
twice by Studio until Strapi's copy is deleted). A copy whose row Strapi keeps is **marked as Strapi's** (`engineCopy: "strapi"`, the
`engine-copy` route above; a rerun marks a copy that lacks the mark), so Strapi's analytics and export, which count Strapi's
table, leave it out of this service's numbers and a submission is counted once; `--move` takes the mark off before it deletes Strapi's
row, and from then on the row is counted here. `node tools/migrate-forms-test.mjs` runs it against the real binary and a fake Strapi.

**Moving WordPress's existing submissions** (decision D6: HOOLI's and Umbrella's complaints, job applications and contact
messages) is optional too, for the day WordPress's copies are retired:

```
WORDPRESS_URL=.../wp-json WP_USER=... WP_APP_PASSWORD=... WEBX_WP_PII_KEY=... WEBX_CONTROL_URL=... WEBX_CONTROL_SERVICE_TOKEN=... \
  node tools/migrate-wp-forms.mjs [--dry-run] [--move] [--default-tenant <key>]
```

It reads the `complaint`, `application` and `contact-message` posts over WordPress's REST API (an administrator's application
password, not a tenant admin's: WordPress lets a tenant's admin delete only that tenant's posts; every status but trash) and writes each
as a row of the collection of the same name: its ACF fields with the reference number, stage, steps (JSON text in WordPress, JSON here)
and date, the post's times, and for a contact message the post's title as the sender's name. A row's workspace is the slug of its post's
`wtenant` term (a post with none is reported, and filed under `--default-tenant` if given). WordPress keeps the name, e-mail and phone
encrypted under its own key (`wordpress/mu-plugins/pii-crypto.php`): the tool decrypts them with `WEBX_WP_PII_KEY` and this service
encrypts them again under `WEBX_PII_KEY`. A value WordPress never encrypted goes as it is; one that does not decrypt (the wrong key)
stops the run, naming the post, before anything is written. Each complaint attachment and application résumé is downloaded from
WordPress's own route, `/webx/v1/form-files/<id>` (decrypted for the tool's credentials, `wordpress/mu-plugins/public-forms-privacy.php`;
from the media library's public address on a WordPress without that route) and stored here, encrypted. A row's id is `wp-<collection>-<post id>`, not the bare post id Studio gives
WordPress's copy (Studio looks an id up here first), so the tool can be run again: what is here is skipped, and a post whose id another
submission holds here stops its form rather than be skipped or deleted. `--dry-run` reads and decrypts and writes nothing; `--move`
deletes each post from WordPress for good once its row is verified here, and then its file (a file WordPress refuses to delete is
reported, to be deleted there). At the end it prints each
workspace's reference prefix (`hooli: HOOLI`, `umbrella: RS`) and the `PUT /admin/tenants/<key>/forms` that keeps it for new
submissions; WordPress's application references read `<prefix>-APP-...` where new ones here read `<prefix>-JOB-...`.
`node tools/migrate-wp-forms-test.mjs` runs it against the real binary and a fake WordPress.

Strapi's `console/export` puts Strapi's rows and this service's in one sheet, the marked copies left out (`filter=engineCopy:ne:strapi`).

## Admin API

`Authorization: Bearer <WEBX_CONTROL_ADMIN_TOKEN>`; without that variable the
admin API is off (503). Only a hash of the token is held in memory.

| Call | Meaning |
|---|---|
| `GET /admin/tenants`, `GET /admin/tenants/<key>` | the registry, with each tenant's `engineUrl` |
| `PUT /admin/tenants/<key>` body `{engine, publicTemplate, engineUrl?, resolve?}` | create (201) or replace (200); `engine` is `strapi`, `wordpress` or `rust`; `key` is 2 to 32 characters of `a-z 0-9 -` |
| `DELETE /admin/tenants/<key>` | remove |

`GET /_health` reports `served`, the number of public tenant requests answered,
so a test can tell the service was really used.

## Audit log (C3, first part)

The audit trail (who did what in which workspace, when; also the agent's run
and token counts that the plan limits read) is stored here, append-only, in
the shape of Strapi's `audit-log` rows. It is behind a service token:
`WEBX_CONTROL_SERVICE_TOKEN` (the `/internal` API is off without it; the admin
token does not open it).

| Call | Meaning |
|---|---|
| `POST /internal/audit` body `{data: {action, tenantKey, adminEmail, ...}}` | append a row (`action` required) |
| `GET /internal/audit?filter=field:op:value&q=&sort=at:desc&page=&pageSize=` | list; ops `eq ne contains gte lte`; fields are the row's; `pageSize` up to 500 |
| `GET /internal/audit/<documentId>` | one row |
| `POST /internal/audit/import` body `[row, ...]` | migration: rows keep their `documentId` and times; ones already there are skipped |

There is no update or delete. **Studio** (`webx-studio/lib/cms/audit-store.ts`)
switches every audit read and write to this when `WEBX_CONTROL_URL` and
`WEBX_CONTROL_SERVICE_TOKEN` are both set; its tenant scoping, the Audit Log
screen and the monthly agent limits work unchanged. Until then audit stays in
Strapi. To move the history first:

```sh
STRAPI_URL=... STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... WEBX_CONTROL_URL=... WEBX_CONTROL_SERVICE_TOKEN=...   node tools/migrate-audit.mjs [--dry-run]
```

It reads Strapi's rows 200 at a time, oldest first, and can be run again (a row already here is skipped); a page Strapi or this
service refuses stops it with exit code 1, saying which, and a rerun adds only what is still missing. `node tools/audit-test.mjs` checks the
API on the real binary and runs Studio's adapter tests against it; `node tools/migrate-audit-test.mjs` runs the copy against the real
binary and a fake Strapi. The other bookkeeping types (custom roles, menu items, the tenant rows and so on)
are still in Strapi, except those under Records below.

## Records (C3, second part)

Page templates, page versions, the agent's threads, reviews and releases are stored here as JSON documents, one
`records` table keyed by collection, behind the same service token:

| Call | Meaning |
|---|---|
| `POST /internal/records/<collection>` body `{data}` | create; the id is chosen here |
| `GET /internal/records/<collection>?filter=field:op:value&sort=field:dir&page=&pageSize=` | list; ops `eq ne contains gte lte`; fields are the record's own (no relation paths) |
| `GET`, `PUT` (merge, `null` clears), `DELETE /internal/records/<collection>/<documentId>` | one record |
| `POST /internal/records/<collection>/import` body `[record, ...]` | migration: records keep their `documentId` and times; ones already there are skipped |

`COLLECTIONS` in `src/records.rs` lists what exists: `custom-role`, `page-template`, `page-version`, `agent-thread`, `review`, `release`, and the visitors' `consent-log` and
the four form inboxes (above).
**Studio** (`webx-studio/lib/cms/records-store.ts`) uses it for page templates, page
versions, the agent's threads (owner-scoped conversation history, with the engine's resumable checkpoint), reviews and releases with the same two variables as audit.
A review or a release names its workspace by `tenantKey` here, where Strapi's carries a `tenant` relation: Studio lists them by it, stamps it on every write
(so a caller's update can never move a row to another workspace), refuses a read or write of another workspace's row, lets the publish gate look up an
entry's review in its own workspace, and has the release scheduler read the due releases from here and publish their items as the workspace that made the release
(an item that is another workspace's is refused). Custom roles can be stored here but Studio does
**not** use that yet: Strapi's own enforcement and the WordPress mu-plugin read them from
Strapi, so they move once that lookup is served from here. To move the existing templates, threads, reviews and releases first:

```sh
STRAPI_URL=... STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... WEBX_CONTROL_URL=... WEBX_CONTROL_SERVICE_TOKEN=...   node tools/migrate-records.mjs [--dry-run] [--default-tenant <key>] [--types <collection>,...]
```

Run it before switching: a shared template (no workspace) that is only in Strapi is invisible once Studio reads here, and so is an
existing thread (it would show as an empty list of conversations), review (a pending approval would vanish from the board and stop
holding back its entry's publish) or release (a scheduled one would never run). A review or release gets its workspace's key by the tool asking Strapi for each
workspace's rows (`/api/tenants/keys`); one no workspace reaches (a row with no workspace stamped on it) is reported and left in Strapi, or filed under `--default-tenant`.
With `--types <collection>,...` it moves only the types named, among them those it moves only when named: C3's last types
(`field-policy`, `menu-item`, `tenant`), the visitors' `consent-log` and `search-stat` (Visitors' routes, above) and the agent's
`agent-schedule` (Job queue, below). A menu item is copied as the public sites show it: its published version, or its draft if it
was never published. Changes in a draft that are not published yet are not copied, and the tool says how many items have them, so
publish or discard those first. It reads through Strapi's content-manager, which answers 410 for a type this service holds once
Strapi has `WEBX_CONTROL_OWNS=1` (`strapi-cms/src/middlewares/control-owns.ts`): copy before that. `node tools/migrate-records-test.mjs`
runs it against the real binary and a fake Strapi.

A field policy names the workspace it is for (`tenantKey`): a workspace's rows hold its people and only its administrators change them. A row that
names none is the platform's: it holds every workspace, and only an operator changes it. `node tools/assign-field-policies.mjs` hands such rows
to the workspaces when the operator decides to (it shows what it would do and writes nothing without `--apply`; `--holder control` when this service keeps
the policies, which `WEBX_CONTROL_HOLDS` says). Each workspace gets a copy; a workspace's own row for the same role and content type keeps what it has and
gets the platform's fields added; the platform's rows go once every workspace holds them, never before, and a failed write leaves them where they are.
Which workspaces there are is read from the tenants table itself, every row of it (an inactive workspace's people are held by its policies all the same, and the
public list leaves it out and stops at 200): Strapi's, or this service's when `WEBX_CONTROL_HOLDS` names `tenant`; with `--holder control` and the tenants still in
Strapi, give `STRAPI_URL`, `STRAPI_ADMIN_EMAIL` and `STRAPI_ADMIN_PASSWORD` too. The platform's rows go only when the number of workspaces read is the number the
table says it holds; otherwise (or when only this service's registry could be read, which gives no count) nothing is written and it says why. Each row it
makes is read back: one the engine kept without its workspace (an engine that does not store a policy's workspace) would hold every workspace, so the run stops there,
takes that row away again and takes no platform row away.
`--to a,b` hands over to some workspaces only (the rows stay), `--keep-platform` keeps them. `node --test tools/field-policy-assign.test.mjs` runs it
against a stand-in Strapi and a stand-in of this service.

## Identity (C4, steps 1 to 4, and what Studio calls from steps 6 and 7)

Decisions D10, D11, D20 and D22; the plan is `../docs/c4-identity-plan.md`. webx-control holds **users** and their **memberships**
(workspace, base role, custom role), **how each workspace signs in**, people's **second factor**, the **sessions** of the people signed
in, and issues the **tokens** that prove them. It stores no passwords: people sign in at their workspace's OIDC provider, Studio completes that exchange
and hands control what the provider said, and control decides. **Nothing calls any of this yet** (Studio's session switch is step 6),
and **a workspace has no sessions until an operator sets its `mode` to `both` or `control`**: every workspace is `legacy` until then,
and with the credentials below unset the routes they open are off (503) and `/internal/token` takes the service token.

### Credentials

| Credential | Held by | Opens |
|---|---|---|
| `WEBX_CONTROL_ADMIN_TOKEN` | operators | `/admin/*` |
| `WEBX_CONTROL_SERVICE_TOKEN` | Studio, Strapi's dashboards, the workers, the tools | the rest of `/internal/*` (audit, records, forms, jobs, ...) |
| `WEBX_CONTROL_AUTH_TOKEN` (the broker credential) | Studio only | `/internal/token`, `/internal/sessions...`, `/internal/engine-token`, `/internal/users/<email>/revoke`, `/internal/tenants/<key>/identity`, and (step 7) `/internal/tenants/<key>/settings` and `/members...`, where a change also needs the acting person's own access token, `/internal/tenants/<key>/release-grants/<release>` (a person who may publish vouches for a scheduled release with their own access token; below), and (C4 step 10) `GET /internal/engines/<key>/credential/<kind>`, a workspace's own engine credential (audited, 60 a minute; set with `PUT /admin/engines/<key>/credential` and `tools/engine-credentials.mjs`) |
| `WEBX_CONTROL_ENGINE_TOKEN` | the engines | `GET /engine/*`, read-only (C4 step 8: Strapi asks `GET /engine/tenants/<key>/sign-in` whether a workspace signs in through control, and then believes who is acting only from control's signed token; step 9: WordPress reads `GET /engine/tenants/<key>/custom-roles` for an acting person's custom role) |

The service token is held in many places and can read personal data, so it must not also be the key that makes anyone's session: once
`WEBX_CONTROL_AUTH_TOKEN` is set, the service token no longer makes tokens (401), and the broker credential reads no audit rows,
records or jobs. The service refuses to start if a new credential has the same value as another one. Each credential's value is taken without
spaces at either end (HTTP drops them from a header, so they cannot be part of one), and checked in constant time.

### Users, workspaces and sign-in identities (admin API)

| Call | Meaning |
|---|---|
| `PUT /admin/users/<email>` body `{name?, disabled?, superAdmin?, memberships: [{tenantKey, role, customRole?}]}` | create (201) or replace (200); email is kept lowercase; `role` is one of the four base roles below (not free text); `customRole` the key of one of the workspace's custom roles; `superAdmin` marks a user tied to no workspace (Studio's unscoped admin); `disabled` and `superAdmin` are `true` or `false` (text such as `"true"` is refused, never read as false). A change that takes something away or may (disabling, a workspace, a role or custom role changed either way, the super admin flag either way) ends the user's sessions; adding a workspace or changing the name does not |
| `GET /admin/users`, `GET /admin/users/<email>`, `DELETE /admin/users/<email>` | the users; deleting ends their sessions (the audit rows stay) |
| `PUT /admin/tenants/<key>/identity` body `{mode?, issuer?, clientId?, clientSecret?, allowJit?, jitRole?, requireVerifiedEmail?, mfaRequired?, mfaRequiredAt?, acceptIdpMfa?}` | how a workspace signs in. `mode`: `legacy` (the default: the engine's own sign-in only, and **no session here, a super admin's included**), `both` or `control`; the last two need `issuer` (an `https` URL, matched exactly; `http` only for a provider on this machine) and `clientId`. `clientSecret` is sealed under `WEBX_CONTROL_SECRET_KEY`, never shown again (the view says `hasClientSecret`); left out it is kept, `null` removes it. `allowJit` lets a person with no account yet whom the provider vouches for be made on the spot with `jitRole` (needed with it, never a role that manages people; off by default); an account that exists is never adopted this way, it needs a membership first. The e-mail must be verified unless `requireVerifiedEmail` is false. `mfaRequired` asks everyone for a second factor (step 4), counting the grace period from `mfaRequiredAt` (kept while it stays on; a migration may give it); `acceptIdpMfa` lets a second factor the provider checked count. Every other field left out takes its default. Setting `legacy` again ends every session in the workspace (a rollback); a new provider ends the sessions made with the old one |
| `GET`, `DELETE /admin/tenants/<key>/identity` | read, or forget the settings: the same as `legacy`, every session in the workspace ends |
| `PUT /admin/tenants/<key>/forms` body `{refPrefix?, notifyEmail?}` | a registered workspace's own settings for its form inboxes (decision D6): the prefix its reference numbers start with (a capital, then capitals or digits, 2 to 12 characters, e.g. `ABC`, `X1`) and the address a new complaint is reported to. WordPress gives each tenant its own; Strapi uses one prefix and one address for all, which is what a workspace without settings gets (`WEBX_REF_PREFIX`, or `REF` when that is unset, and `WEBX_COMPLAINT_NOTIFY_EMAIL`), so a WordPress workspace sets them before its forms move here. `PUT` replaces both (a field left out is unset): 201 when new, 200 after |
| `GET`, `DELETE /admin/tenants/<key>/forms` | read, or forget them (back to the deployment's prefix and address); deleting the workspace forgets them too |
| `GET /admin/identities` | every workspace's sign-in settings (the copy from Strapi reads it to refuse running once any workspace has switched) |
| `GET /admin/users/<email>/identities`, `PUT` body `{identities: [{issuer, subject}]}` | how a person signs in: the (provider, subject) pairs that are them, one per provider. `PUT` replaces the list, and is the only way a **super admin** gets one: no workspace's provider can vouch for a super admin, so they sign in only through an identity an operator linked. Anything removed or changed ends the user's sessions |

### Sign-in and sessions (broker credential)

| Call | Meaning |
|---|---|
| `GET /internal/tenants/<key>/identity` | where to send a person to sign in: `{tenantKey, mode}`, and once the workspace is `both` or `control` also `{issuer, clientId, clientSecret}` (opened; 503 without the secret key). A `legacy` workspace shows nothing more: nothing should need control's copy of its client until it switches. 404 with no settings |
| `POST /internal/sessions` body `{issuer, subject, email, emailVerified, tenantKey, amr?, ip?, userAgent?}` | sign a person in. 201 with `{sessionId, accessToken, accessExpiresAt, refreshToken, idleExpiresAt, absoluteExpiresAt, scope, mfa, mfaDeadline}`; **202** with `{mfaRequired: true, pendingId, expiresAt}` when the person has a second factor (below); or 403 with `error.details.reason`: `workspace_not_configured` or `workspace_legacy` (it does not sign in through control), `issuer_mismatch` (not the workspace's own provider), `email_not_verified`, `unknown_user` (nobody made on the spot), `not_a_member`, `user_disabled`, `subject_changed` (that e-mail already signs in at this provider as someone else; an operator relinks it), `super_admin_needs_operator_link`. The first sign-in of a (provider, subject) links it to the member with that e-mail (someone who has an account and is not a member here is `not_a_member`, even where people are made on the spot); after that the e-mail is not consulted |
| `POST /internal/sessions/mfa` body `{pendingId, code}` | the second step of a sign-in that waited: the code from the person's authenticator, or a recovery code. 201 with the session (multi-factor); 401 `mfa_invalid` (counted), `mfa_pending_expired` (5 minutes, or used); 429 `mfa_locked`; 503 `mfa_unavailable` (no secret key). The sign-in is decided again, so a change in the minutes between counts |
| `POST /internal/sessions/refresh` body `{refreshToken}` | a new access token and a new refresh token. The one just replaced still works for `--refresh-grace` seconds and gets an access token only (two tabs, two replicas); shown again after that it was copied, and the whole session ends (`refresh_reuse`). A wrong secret is a 401 and ends nothing |
| `POST /internal/sessions/<id>/switch` body `{tenantKey}` | move the session to another workspace the person belongs to, that signs in through control, **and whose provider is the one the session was made with** (a super admin may go to any such workspace); a new access token |
| `GET /internal/sessions/<id>` | `{active, reason, tenantKey, scope, mfa, uid, role, crole, sa, workspaces, ...}` for the revocation check Studio keeps for up to 30 seconds; `uid`, `role`, `crole` and `sa` are who the session is now, in its workspace (Studio compares them with the token, as `verify_access` does); `workspaces` lists, for a session that is still good, the workspaces it may move to (the person's memberships, and for a super admin every workspace that signs in through control): Studio's switcher. 404 if unknown |
| `DELETE /internal/sessions/<id>` | logout (idempotent) |
| `POST /internal/users/<email>/revoke` | sign a user out everywhere |
| `POST /internal/engine-token` body `{sessionId, tenantKey?}`, `{purpose: "job", jobId, ownerEmail?, tenantKey?}` or `{purpose: "release", releaseId, tenantKey}` (below) | the 60-second token (`aud` `engine`) an engine verifies: it names the person, the one workspace and the role. Needs a live session whose active workspace is the one named, or a job stored in the queue here that a worker is running now (`running`, its lease not run out): the token is made out to **the stored job's owner and workspace**, never to ones the request names (named ones have to be the same: `job_mismatch`), and the owner must still be enabled, a member, and not overdue with the workspace's second factor. Refusals: `job_unknown`, `job_mismatch`, `job_not_running`, `owner_revoked`, `owner_mfa_required`, `workspace_not_configured`, `workspace_legacy`. The job is written to the audit table, refusals too. For a scheduled release that has fallen due, the token is made out to the person its grant names (the request cannot name anyone), as a job's is (`purpose` `job`, `job` `release:<id>`, no session), and the same checks are made of them as they stand now; refusals add `grant_unknown`, `release_not_due`, `grant_expired` and `owner_cannot_publish` (audited as `engine_token_refused`, actor `release`) |

### A workspace's own administrators (step 7, `src/members.rs`; broker credential)

Once a workspace signs in through control (`both` or `control`), its people, their roles and its MFA requirement are kept here, and
Studio's Users and Security screens read and write them through these routes (its provider is an operator's, through the admin API). Reads take the broker credential alone (Studio
decides who may see a screen); **a change also carries the access token of the person making it** in `X-WebX-Access-Token`, so that neither
the credential nor a person's token alone is enough, and control decides for itself whether that person may (D22): a good session of full
scope in that very workspace, of an admin there without a custom role, or of a super admin. Each change is a row in the audit table under
that person's address, with their session. A `legacy` workspace is refused (409 `workspace_legacy`): its engine keeps its people.

| Call | Meaning |
|---|---|
| `GET /internal/tenants/<key>/settings` | how the workspace signs in, as the operator's view shows it (the client secret only as `hasClientSecret`), in any mode: Studio reads the mode here to know where a workspace's people are kept. 404 with no settings (that is `legacy`) |
| `PUT /internal/tenants/<key>/settings` body `{mfaRequired}` | an administrator requires a second factor of everyone (or stops); the grace period counts from when it was first required. Anything else is the operator's (400): the provider, client and secret, whether the provider's own second factor counts, making people on the spot, the mode, unverified e-mails, `mfaRequiredAt` (an administrator who picks the provider and adds an existing account would take it over). 200 with the settings |
| `GET /internal/tenants/<key>/members` | `[{email, name, role, customRole, disabled, superAdmin, mfaEnrolled, mfaOverdue}]`, by e-mail; `mfaOverdue`: the workspace requires a second factor, its grace period is over and they have none |
| `GET /internal/tenants/<key>/members/<email>` | one of them, or a super admin (who may act in every workspace); 404 for anyone else. Studio asks before each slice of a background job |
| `PUT /internal/tenants/<key>/members/<email>` body `{role, customRole?, name?}` | add a person (201 when control made them) or change their role there (200). Only someone new, or someone whose account is the workspace's alone (no other membership, no sign-in identity at another provider), is added this way; anyone else, and any super admin, is the operator's (409 `operator_required`). `customRole` left out keeps theirs, `null` takes it away; `name` (at most 200 bytes) is used only for a person made here. A change of role or custom role ends their sessions in this workspace, and only here. Disabling and identities are the operator's (400) |
| `DELETE /internal/tenants/<key>/members/<email>` | take them out of the workspace: their sessions here end, their account and other workspaces stay. 404 when they are not a member |

The person's token is taken up to 30 seconds past its end, as Studio takes it, while its session is still good. Refusals carry
`error.details.reason`: `unauthenticated` (no token, or not a live session's), `operator_required`, `mfa_enrolment_required` (an `enroll`
session), `other_workspace` (a session in another workspace), `not_an_administrator`, `last_admin` (409: the workspace would have no
enabled admin without a custom role left, super admins not counted; an operator can still do it), `workspace_legacy`,
`workspace_not_configured`, `bad_request`.
Audit rows: `member_added`, `member_changed`, `member_saved` (content type `webx::membership`) and `workspace_identity_saved` with the
administrator as actor.

Sessions end after `--session-idle` seconds without a refresh and `--session-max` seconds in all, and at once on logout, on a user's
disabling or deletion, on a membership, role or custom role being changed or taken away, on a changed sign-in identity or workspace
provider, on the workspace going back to `legacy`, and on `refresh_reuse`. Every one of these, and every sign-in and refusal, is a row in
the audit table (`sign_in`, `sign_in_refused`, `identity_linked`, `user_provisioned`, `refresh_reuse`, `logout`, `revoke`, `session_switch`,
`engine_token_job`, `engine_token_refused`), each carrying the session id; the access token of an ended session is refused at
`/api/auth/me` at once. An operator's changes are rows too, in the same transaction: `user_created`, `user_saved`, `user_removed` (content
type `webx::user`, with what the user became) and `workspace_identity_saved`, `workspace_identity_removed` (`webx::workspace-identity`,
with the settings, the client secret only as `set`, `kept` or `removed`).

### The second factor (step 4, decision D20)

TOTP as every authenticator app does it (RFC 6238: HMAC-SHA-1, 30-second steps, 6 digits, one step either side) and eight single-use
recovery codes, kept here: the secret sealed under `WEBX_CONTROL_SECRET_KEY` for its user, the recovery codes only as HMAC tags. A code
once accepted is never accepted again (the last step used is kept). Wrong codes are counted in the database per person, wherever they are
given: **8 within 10 minutes lock the person's codes for the rest of the 10 minutes**, on every replica. Replacing the authenticator or
switching it off takes a current code or a recovery code, never a password, and a replacement keeps the old authenticator working until
the new one is confirmed.

At sign-in: a person who has a second factor gives it before any session exists (202, then `POST /internal/sessions/mfa`), unless the
workspace sets `acceptIdpMfa` and its own provider says it checked one (`mfa` in `amr`; a provider is believed only about its own
workspace). A workspace with `mfaRequired` gives its people 14 days from `mfaRequiredAt`; after that **a person without a second factor
gets a session of scope `enroll`**: its tokens say `scope: "enroll"`, it gets no engine token, and it may only set up a second factor,
which makes it whole (multi-factor, scope `full`). A session opened before the deadline ends when the deadline passes (`mfa_required`),
and so does a session made without the second factor of a person who has one; moving a session takes on the requirement of the workspace
it moves to. A background job of an overdue owner gets no engine token (`owner_mfa_required`).

| Call | Meaning |
|---|---|
| `GET /api/auth/mfa/status` (the person's own access token) | `{enrolled, pendingEnrolment, recoveryCodesLeft, lockedUntil, required, deadline, overdue, scope, sessionMfa}` |
| `POST /api/auth/mfa/start` body `{code?}` | `{secret, otpauthUri}` for a new authenticator; with one already set up, `code` from it (or a recovery code) |
| `POST /api/auth/mfa/confirm` body `{code}` | a code from the new authenticator: `{recoveryCodes, accessToken, accessExpiresAt}` (the codes are shown this once; the session is multi-factor and whole from now) |
| `POST /api/auth/mfa/disable` body `{code}` | switch it off |
| `GET /admin/users/<email>/mfa`, `DELETE` | an operator sees whether a person has one (and a lock), or takes it away (a lost phone): their sessions end |
| `PUT /admin/users/<email>/mfa` body `{secret, legacyRecoveryHashes?, replace?}` | copy a factor from Strapi (below). A person whose factor control knows anything about (one set up here, a set-up started, one taken away or switched off) is left alone unless `replace`, which then ends their sessions |

Switching the factor off ends the person's other sessions and the current one stops being multi-factor (where its workspace requires a
factor past the grace period that ends it too; otherwise the answer carries a new access token). Replacing it ends their other sessions:
they were made with the factor that is gone. A factor taken away or switched off leaves a record, so a copy from Strapi never brings it back.

These routes take a session's token in either scope, and only that (a token from `/internal/token` has no session). Each step is a row in
the audit table (content type `webx::mfa`): `mfa_enrolment_started`, `mfa_enabled`, `mfa_disabled`, `mfa_recovery_used`, `mfa_failed`,
`mfa_locked`, `mfa_imported`, `mfa_reset`, and `sign_in_mfa_pending` for a sign-in that waits; a sign-in's own row says `mfa=totp`,
`mfa=recovery`, `mfa=provider` or `scope=enroll`.

**Copying Studio's MFA** (`api::mfa-enrollment` in Strapi): `node tools/migrate-mfa.mjs [--dry-run] [--replace]` (Strapi as for
`migrate-users.mjs`, plus `WEBX_CONTROL_URL` and `WEBX_CONTROL_ADMIN_TOKEN`) copies each finished enrolment: the authenticator secret,
so the app on the person's phone goes on working, and the hashes of the recovery codes they have not used, each accepted once (a new set of
codes replaces them). Copy, not move: Studio keeps using Strapi's rows until a workspace signs in through control. People not in control
yet are reported (run `migrate-users.mjs` first). `node tools/mfa-test.mjs` checks all of this on the real binary.

### Roles (step 3, decision D22)

A member has one of four **base roles**, defined in `src/roles.rs` (a role stored as free text may do nothing):

| Base role | read | create | change own | change any | delete own | delete any | publish | upload media | manage people, sign-in, agent |
|---|---|---|---|---|---|---|---|---|---|
| `admin` | yes | yes | yes | yes | yes | yes | yes | yes | yes, **without a custom role only** |
| `editor` | yes | yes | yes | yes | yes | yes | yes | yes | no |
| `author` | own entries only (as Strapi's Author) | yes | yes | no | yes | no | no | yes | no |
| `viewer` | yes | no | no | no | no | no | no | no | no |

A **custom role** (the records collection `custom-role`: `{tenantKey, roleKey, name, permissions}` per content type) narrows the content a
member's base role allows and never adds to it; it takes managing the workspace away entirely. Tokens carry both (`role`, `crole`).
Engines read the table and a workspace's custom roles with their own credential:

| Call (engine credential) | Meaning |
|---|---|
| `GET /engine/field-policies` | the field policies (role, content type, hidden and read-only fields, `tenantKey`); with `?tenant=<key>` that workspace's rows and the platform's (those naming none), which is what holds its people. Any key is asked about (public sign-up makes keys of up to 40 characters, Thai letters among them): only an empty one, one longer than 256 characters or one with a control character is a 400. All the rows, a page of 500 at a time, not the first page |
| `GET /engine/roles` | `{roles: {admin: [action, ...], ...}, actions, management}` |
| `GET /engine/tenants/<key>/custom-roles` | the workspace's custom roles, by `roleKey` |
| `GET /engine/users/<email>` | who is on a roster: `{email, name, disabled, superAdmin, memberships: [{tenantKey, role, customRole}]}` |

### Tokens and keys

| Call | Meaning |
|---|---|
| `POST /internal/token` body `{email, tenantKey?}` (broker credential; the service token until `WEBX_CONTROL_AUTH_TOKEN` is set) | a signed token for a known, enabled user, tied to no session; with `tenantKey` only for that workspace, which they must belong to (a super admin needs no membership); 403 otherwise |
| `GET /.well-known/jwks.json` | the public keys (Ed25519): the current one and, during a rotation, the previous one. `Cache-Control: max-age=300` |
| `GET /api/auth/me` with `Authorization: Bearer <token>` | who the token is for (`email, uid, tenants, superAdmin, tid, sid, role, crole, mfa, amr, exp`); 401 if it is bad, expired, its session has ended, or the user was disabled or deleted |

A token is a JWT signed with EdDSA, header `{alg, typ, kid}`. Claims: `iss` `webx-control`; `aud` `webx-studio` (a person's session) or
`engine` (the 60-second token); `sub` the e-mail and `uid` the user's stable id (a user deleted and made again is a different `uid`, so
inherits nothing); `sid` the session (null for `/internal/token`); `tid` the one workspace it acts in and `role` the base role there (null
without); `crole` the custom role there (null: none); `sa` and `superAdmin` (a super admin); `mfa` (control considers the session
multi-factor: the person gave a second factor at sign-in or set one up in it, or the provider checked one the workspace believes) and `amr` (what the sign-in used, as the provider said: informational, decide on `mfa`);
`tenants` `[{key, role}]`; `scope` (`full`, or `enroll`: the session may only set up a second factor, and a verifier refuses it everything
else); `iat`, `nbf`, `exp`, `jti`. A job's token adds `purpose` `job` and `job`.

**A verifier** (Studio, an engine) takes the key named by `kid` from the key set it fetched, and refuses a token whose `alg` is not
`EdDSA`, that names no key it has, whose signature, `iss` or `aud` is wrong, that is not valid yet (`nbf`) or has expired (`exp`), or that
lacks any claim above. It may keep the key set five minutes, fetches it again (at most once a minute) when a token names a `kid` it
does not have, and allows 30 seconds of clock difference. `/api/auth/me` and the tools here allow none. An engine that checks only the
signature honours a token until it expires (at most 60 seconds for an engine token); revocation takes effect through short lives.
Control's own check (`/api/auth/me`, the person's MFA routes) also refuses a token that no longer says what is true: its workspace, role,
custom role, super-admin flag or listed memberships against the account as it is now, and a session's token against its session (the
workspace it is in, its scope, its second factor). After a move or any such change the next refresh gives the right one.

**Rotating the signing key.** `webx-control keygen` prints a seed. (1) Put the new seed in `WEBX_CONTROL_SIGNING_KEY` and the old
one in `WEBX_CONTROL_SIGNING_KEY_PREVIOUS` (`database` if the old key was the one control made and kept in its database), restart:
the key set now lists both, new tokens are signed with the new key, old ones still verify. (2) Wait at least the longest token life
(15 minutes, plus the five a verifier may cache the key set), unset `WEBX_CONTROL_SIGNING_KEY_PREVIOUS`, restart: the old key is
refused. **If a key leaks, skip the wait**: set a new `WEBX_CONTROL_SIGNING_KEY`, leave `..._PREVIOUS` unset, restart. Every
outstanding access token dies, and people are not signed out: a refresh token is an opaque value kept in the database, so the next
refresh signs a new token with the new key. A key that control made and kept in its database stays in the file after you move to a
key from the environment: remove it (`DELETE FROM signing_key`, in `sqlite3 control.db` with the service stopped, or in Postgres) once nothing needs the
word `database` any more, and in any case when the database file itself may have been read.

`node tools/identity-test.mjs` and `node tools/sessions-test.mjs` check all of this on the real binary, verifying the tokens with
Node's own crypto and the published keys chosen by `kid`.

**Copying Strapi's people here** (step 3; it switches nothing, every workspace stays `legacy`):

```sh
STRAPI_URL=... STRAPI_ADMIN_EMAIL=... STRAPI_ADMIN_PASSWORD=... WEBX_CONTROL_URL=... WEBX_CONTROL_ADMIN_TOKEN=... WEBX_CONTROL_SERVICE_TOKEN=... \
WEBX_ENCRYPTION_KEY=<Studio's> [WORDPRESS_URL=<Studio's, ending in /wp-json> WP_USER=<an administrator> WP_APP_PASSWORD=<theirs>] \
  node tools/migrate-users.mjs --dry-run [--promote <tenant>:<email> ...]
```

It copies Strapi's admin users (workspaces from each tenant's `adminEmails`; base role from the Strapi role: Super Admin `admin`, Editor
`editor`, Author `author`, anything else `viewer`; the custom role from `customRoleAssignments`; inactive or blocked is disabled; a super
admin on no tenant becomes `superAdmin`), each workspace's sign-in settings as `legacy` (the SSO provider and client, the client secret
decrypted with Studio's `WEBX_ENCRYPTION_KEY` and sealed here, the MFA requirement and its start) and the custom roles (control's copy of
Strapi's workspaces' roles made the same as Strapi's, stale ones removed last). It speaks for the workspaces in Strapi's registry: a
person keeps the memberships of workspaces only control knows, and their custom roles are left alone. **A WordPress workspace's people**
(HOOLI, Umbrella) sign in to Studio today with their WordPress login and an application password, and are placed by the
roster (`adminEmails`) that lists the e-mail WordPress gives for them; so with WordPress's settings (`WORDPRESS_URL`, `WP_USER`,
`WP_APP_PASSWORD`, all three or none; an administrator's application password, as WordPress lists users' e-mail addresses and roles only
to one) the copy reads WordPress's users and makes each one whose e-mail is on a WordPress workspace's roster a member of it, with
the WordPress role: administrator `admin`, editor `editor`, author and contributor `author`, subscriber `viewer` (any other, or none,
`viewer`, said). Service users (`svc-<key>`, `WORDPRESS_SCHEDULER_USERNAME`, `WEBX_WP_SERVICE_ACCOUNTS`) are skipped, and users on no
WordPress workspace's roster are listed by name and not copied (a WordPress administrator among them, whom Studio lets in unscoped
today, is not made a super admin: that is the operator's call). Someone with an account on both engines is one record, each workspace
with its own engine's role (when only the Strapi account is inactive or blocked, the record keeps the WordPress workspaces, where they
still sign in, and leaves out Strapi's); someone on a WordPress workspace's roster with only a Strapi account is not made a member of it (they cannot
work in it today), and is said. Without WordPress's settings the WordPress workspaces are not spoken for: none of their memberships
is decided, what control holds for them stays, and the copy says that their people were not copied. First it prints, per workspace, who keeps managing it
and **who no longer does**: today every member may add people, change roles and SSO, custom role or not, and those without one also security
and the agent's policy; here only an `admin` without a custom role may. It writes nothing and stops when a workspace would be left with no
admin (name one with `--promote`), when a client secret cannot be carried, when control would refuse something (a workspace key, an
address, a custom role's key), or when any workspace control knows already signs in through it. Today's SSO adds anyone the provider
vouches for as Editor; control does not unless the workspace sets `allowJit`, and then only for people with no account yet. Its mapping
is unit-tested (`node --test tools/users-map.test.mjs`) and `node tools/migrate-users-test.mjs` runs it against the real binary, a fake
Strapi and a fake WordPress.

**Not done yet, and the larger part of C4:** Studio's session trusting these tokens, with engines called by a service credential plus
the acting editor (steps 6 and 7; step 5 put every engine call of Studio's behind one place, `webx-studio/lib/engineAuth.ts`); engines verifying them (steps 8 and 9); and the security review D10 and the plan
require before any workspace switches.

## Job queue (C5)

The assistant's background jobs, leased to workers in slices (decision D13). The rules are a port of the ones Studio's
workers use against Strapi (`strapi-cms/src/api/internal/controllers/agent-jobs.ts`), so the Rust worker
(`../webx-agent`) and the Node worker behave alike. All behind the service token.

| Call | Meaning |
|---|---|
| `POST /internal/jobs` body `{data: {tenantKey, ownerEmail, goal, ...}}` | queue a job (always `queued`; `notBefore` and `priority` allowed; other fields are kept) |
| `GET /internal/jobs?tenantKey=&ownerEmail=&runState=&page=&pageSize=`, `GET /internal/jobs/<documentId>` | list (newest first) and read |
| `POST /internal/jobs/claim` `{workerId, limit, caps, defaultCap}` | lease up to `limit` runnable jobs; `caps` is each workspace's running-job limit; one running job per owner |
| `POST /internal/jobs/heartbeat` `{documentId, leaseToken}` | extend the lease; answers `{ok, cancelRequested, pauseRequested}`; `ok: false` means the lease is gone |
| `POST /internal/jobs/checkpoint` `{documentId, leaseToken, checkpoint, checkpointSeq, eventSeq, progress, tokensUsed, events}` | save the run under the lease (also extends it); the newest 200 events are kept |
| `POST /internal/jobs/finish` `{documentId, leaseToken, runState, ...}` | end a slice as `queued`, `paused`, `done`, `failed` or `cancelled`; releases the lease |
| `POST /internal/jobs/control` `{documentId, action, answer?}` | a user's `cancel`, `pause`, `resume` or `answer`: a queued or paused job changes state, a running one gets a flag its worker hears at the next heartbeat |

A lease lasts 90 s. A worker that stops heartbeating loses it: the next claim requeues the job with backoff (30 s, doubling), or
pauses it when it crashed twice with no progress between (`stuck_crash`), or fails it after 5 attempts (`worker_lost`). The clock is
this service's, so workers' clocks do not matter. `node tools/jobs-test.mjs` checks it on the real binary, including two workers
claiming at the same moment and a restart in the middle of a job.

### Schedules

Recurring jobs, the store Studio's tick works against (port of `agent-schedules.ts`; working out the next run stays in Studio, which sends it as `nextRunAt`). Service token.

| Call | Meaning |
|---|---|
| `POST /internal/schedules`, `GET/PUT/DELETE /internal/schedules/<id>`, `GET /internal/schedules?tenantKey=&ownerEmail=` | save, read, change (bumps `runSeq`; `null` clears a field), delete, list |
| `GET /internal/schedules/due` | enabled schedules whose `nextRunAt` has come, soonest first (up to 50) |
| `POST /internal/schedules/advance` `{documentId, expectedSeq, nextRunAt, job?, skipReason?, consecutiveFailures?, countedJobId?}` | compare-and-set on `runSeq`: moves to the next run and, with `job`, queues that occurrence in the same transaction (one job per `idempotencyKey`); answers `{ok, jobId, existing?}` |
| `POST /internal/schedules/disable` `{documentId, expectedSeq, reason}` | turn off with a reason, if still enabled at that `runSeq` |
| `POST /internal/schedules/import` body `[schedule, ...]` | migration: each keeps its `documentId`, `runSeq`, `nextRunAt`, whether it is on, its times and every other field (recurrence, template, the tick's bookkeeping); one already here is skipped, never overwritten; answers `{added, skipped}` |

**Moving Strapi's schedules** (`node tools/migrate-records.mjs --types agent-schedule`, settings as for the other types). **Jobs are not
copied**: a job leased from Strapi's queue cannot carry on here. The order: let Strapi's queue drain (nothing queued, running or paused
that still matters), set Studio's `WEBX_CONTROL_QUEUE=1` (its tick and workers then use this service, and Strapi's schedules stop
moving), then copy the schedules at once. A schedule that came due in between runs at the next tick here; none runs twice, because the
copy is taken after Strapi stopped advancing them. `node tools/migrate-records-test.mjs` checks the copy (a rerun after a schedule
changed here leaves it as it is).

## Moving the engines' data here, in order

Every tool has `--dry-run` and can be run again (what is here already is skipped); its settings are in its header and section above.

1. **People**, while every workspace is `legacy` and before any switches (C4): `migrate-users.mjs`, with WordPress's settings so that
   HOOLI's and Umbrella's people come too, then `migrate-mfa.mjs`.
2. **Bookkeeping**, before Studio gets `WEBX_CONTROL_URL` and `WEBX_CONTROL_SERVICE_TOKEN` (C3): `migrate-audit.mjs` and
   `migrate-records.mjs` (templates, versions, threads, reviews, releases). Then C3's last types one at a time, each before its name
   goes in `WEBX_CONTROL_HOLDS`: `migrate-records.mjs --types field-policy` (then `menu-item`, `tenant`).
3. **The form submissions**, just before the public site posts here (`PUBLIC_CONTROL_URL`, C5), with the form handlers paused:
   `migrate-forms.mjs --move` (Strapi) and `migrate-wp-forms.mjs --move` (WordPress), each run twice (the second finds none left).
   Moved, not copied: people work on a submission (its stage, its notes), and a copy run again never refreshes one, so it is never left
   in two places that can both change. Moved first, this service holds every existing reference before it gives out a new one (references
   are random, and unique per form type here).
4. **Cookie choices and search statistics**, once the public site posts here: `migrate-records.mjs --types consent-log,search-stat`.
   A copy of a row Strapi keeps is marked and counted once (Visitors' routes, above).
5. **The job queue**: let Strapi's queue drain, set Studio's `WEBX_CONTROL_QUEUE=1`, and copy the schedules at once
   (`migrate-records.mjs --types agent-schedule`). Jobs are not copied.
6. **Just before `WEBX_CONTROL_OWNS=1`** (C6): run `migrate-records.mjs --types consent-log,search-stat`, `migrate-forms.mjs --move` and
   `migrate-wp-forms.mjs --move` again, for what pages from before the switch still send the engines. From then on Strapi's
   content-manager answers 410 for these types, so the tools cannot read them.

The order with the commands, checks and ways back is [docs/migration-runbook.md](../docs/migration-runbook.md); `e2e/migration/rehearse.mjs`
(CI job `e2e-migration`) runs it end to end.

## Tests

```sh
cargo test                                                  # registry rules (unit)
node tools/parity-test.mjs --reference http://localhost:1337   # same answers as Strapi; admin API; restart
node tools/build-test.mjs --no-check-export                # a site build reading tenants from here is identical
node tools/visitors-test.mjs                               # the consent route: stored as given, limits, rate limit, CORS, summary, restart
node tools/page-views-test.mjs                             # page views: one total for each day and nothing else stored, Do Not Track, the limit, the read route (WEBX_CONTROL_BIN names a debug build)
node tools/forms-test.mjs                                  # the form inboxes: encryption at rest, references, tracking, captcha, attachments, mail over SMTP
node tools/migrate-forms-test.mjs                          # moving Strapi's submissions and their files here, against a fake Strapi
node tools/migrate-wp-forms-test.mjs                       # moving WordPress's submissions and their files here (personal data decrypted from its key), against a fake WordPress
node tools/migrate-records-test.mjs                        # moving Strapi's templates, versions, threads, reviews (workspace key from the relation) and releases here, and with --types its cookie choices (marked as copies), search counts (merged once) and schedules
node tools/migrate-audit-test.mjs                          # moving Strapi's audit log here, page by page, against a fake Strapi
node tools/identity-test.mjs                               # tokens, keys and rotation, the broker and engine credentials
node tools/sessions-test.mjs                               # sign-in decisions, refresh and theft, ending sessions, workspace mode, roles, the client secret
node tools/release-grants-test.mjs                         # who a scheduled release publishes as: vouching, the token a due release gets, the person as they stand then
node tools/migrate-users-test.mjs                          # copying Strapi's users, sign-in settings and custom roles, and WordPress's people, here, against a fake Strapi and a fake WordPress
node tools/mfa-test.mjs                                    # the second factor: enroll scope, codes at sign-in, replay, lock, recovery codes, copying Studio's
node tools/assist-test.mjs                                 # the assistant: retrieval, answers with sources, the model's failures, simplify/translate/find
node tools/copy-db-test.mjs                                # a SQLite deployment copied into Postgres answers the same (needs WEBX_TEST_DATABASE_URL)
```

On Postgres (decision D3): `WEBX_TEST_DATABASE_URL=postgres://... cargo test` runs every unit test there, each in a schema of its
own that is dropped afterwards; with `WEBX_CONTROL_DATABASE_URL=postgres://...?schema={db}` the tool tests above run unchanged, the
`{db}` becoming a schema named after each `--db` file. CI does both, after the SQLite runs.

`parity-test` compares the tenant list and `resolve` for every tenant in both
locales with the reference (a live Strapi in CI) and exercises the admin API.
`build-test` builds public-site twice against the same engine, once with
`WEBX_CONTROL_URL` set, requires that this service answered requests, and runs
`rust-engine/tools/build-diff.mjs` on the two. CI runs all three (the Rust
engine workflow).

## Not yet

Identity and login (C4), bookkeeping such as the audit log, releases and
reviews (C3), the rest of the visitors' runtime routes (C5: the assistant, search statistics, captcha, forms), and Studio reading the tenant
registry from here for its own routing. Postgres for production (decision D3) is built: see Database.
