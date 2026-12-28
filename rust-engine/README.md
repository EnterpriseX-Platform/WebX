# webx-read-engine

WebX's own content engine, one of the three a workspace can be on (Strapi,
WordPress, this one; `../docs/target-architecture.md`; contract:
`../docs/engine-contract.md`). It started as a read-only stand-in for Strapi's
public REST API, hence the name.

- One small binary (Rust, axum), starts in well under a second.
- `/api` answers a public-site build as Strapi's public REST API does, published
  content only.
- With its own store (`--db`, SQLite or Postgres) it is edited too: drafts,
  publishing and a media library under `/write`, per workspace.
- An existing Strapi workspace moves into it with its drafts and files
  (`move-in`, below).
- Or it serves a **snapshot** exported from Strapi, read-only: no writes, no
  drafts, no auth.
- Understands only the query subset public-site uses; anything else → 400
  with the reason, so a new public-site query fails loudly instead of
  silently getting different data.

People, sign-in, the audit log and the visitor's runtime routes (assistant,
forms, consent, captcha, search analytics) are not the engine's: they are in
`../webx-control`.

## Use

```sh
# 1. export published content from a running Strapi (seconds)
node tools/export-snapshot.mjs                    # -> snapshot/snapshot.json

# 2. run the engine
cargo build --release
target/release/webx-read-engine --port 1338 --snapshot snapshot/snapshot.json --uploads ../strapi-cms/public/uploads

# 3. build public-site against it
cd ../public-site && STRAPI_URL=http://localhost:1338 npm run build
```

`snapshot/` and `fixtures/` are git-ignored: they are content, not code.
Export again after content changes (a publish), then rebuild.

The engine listens on 127.0.0.1. In a container, or when another machine calls it, give `--host 0.0.0.0`
and keep the port on a private network: `/api` asks nobody who they are.

### Own database (SQLite, or Postgres)

The engine has its own durable store, so it can start without an export file
(track R2 of `../docs/target-architecture.md`):

```sh
target/release/webx-read-engine import --snapshot snapshot/snapshot.json --db snapshot/engine.db
target/release/webx-read-engine --db snapshot/engine.db --port 1338
```

`import` replaces the database with the snapshot's content, one row per entry
(table `entries`: type, tenant, locale, seq, document id, the entry's JSON
verbatim so key order is kept), plus the schema, the special answers and the
shape of every collection, so an empty collection is still a 200 with an empty
list. Reads are identical to snapshot mode: the document is rebuilt from the
database at start and served from memory. The database has a version
(`PRAGMA user_version`); the engine refuses another version. The write API
(R3) writes to this same store. SQLite is built into the binary.

In production the store can be Postgres instead (decision D3): set
`WEBX_ENGINE_DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>`
in the environment, and `import`, `token`, `copy-db` and the server use it
(`--db` is then not opened). The engine keeps to the schema `webx_engine`
unless the address ends `?schema=<name>`, so it can share one database with
the control plane (`webx_control`). The code is the same for both databases:
every query goes through `src/db.rs`, the same file as webx-control's (CI
compares them); see webx-control's README, Database. A store made on SQLite
moves over with `copy-db`, into an empty schema, with its ids and the order
drafts were saved in:

```sh
WEBX_ENGINE_DATABASE_URL=postgres://... target/release/webx-read-engine copy-db --from snapshot/engine.db
```

Run one engine per schema: it holds one connection at a time, as with its
SQLite file.

### Write API (R3)

Started with `--db`, the engine also takes writes under `/write`, to the same
store. Each call carries `Authorization: Bearer <token>`; a token belongs to one
tenant and every call is scoped to it (another tenant's entries are 404, and
`?tenant` is ignored). Mint one, shown once (only its hash is stored):

```sh
target/release/webx-read-engine token --db snapshot/engine.db --tenant acme --label studio
target/release/webx-read-engine revoke --db snapshot/engine.db --tenant acme [--label studio]   # stops working at once (C4 step 10)
```

**Who a write is for** (`src/acting.rs`, C4 decision D18). With `WEBX_CONTROL_URL` and `WEBX_CONTROL_ENGINE_TOKEN` set (the
engines' read-only credential, the same value webx-control has), a write token alone does nothing: every `/write` call must also
carry webx-control's signed 60-second engine token in `X-WebX-Acting`, for the write token's own tenant, and is held to the person
it names. Admins and editors do everything; an author creates, changes and deletes only what was made for them (the `owners`
table) and publishes nothing; a viewer reads; a super admin acting in the workspace does everything; an unknown role nothing. A
custom role (read from webx-control's `GET /engine/tenants/<key>/custom-roles`, kept 15 seconds) only takes away, and one
webx-control does not have allows nothing. The token is checked as webx-control checks its own (EdDSA, the published key set kept
five minutes and a day while webx-control is down, `aud` "engine", the times with 30 seconds of leeway). Studio sends it from the
workspace's own write token, which webx-control keeps (`webx-control/tools/engine-credentials.mjs rust`), with
`WEBX_RUST_URL` and `WEBX_RUST_CHECKS_ACTING=1` on Studio. `tools/acting-test.mjs` checks all of this on the real binary.

| Call | Meaning |
|---|---|
| `GET /write/<plural>?locale&status=draft|published|modified&page&pageSize` | the drafts, each with a `status` |
| `GET /write/<plural>/<documentId>?locale` | one draft; a locale never written resolves with `data: null` |
| `POST /write/<plural>?locale` body `{"data": {...}}` | create a draft (new documentId) |
| `PUT /write/<plural>/<documentId>?locale` | change the draft; creates a missing locale |
| `DELETE /write/<plural>/<documentId>[?locale]` | remove draft and published version of that locale; with no `locale`, of every locale (as Strapi) |
| `POST /write/<plural>/<documentId>/publish|unpublish?locale` | copy the draft to the published version the read API serves, or remove it and keep the draft |

**Media fields** hold the whole file, as `/api` serves it. A write names one by
its media library `id` or `documentId` (or `{"id": ...}`), which the engine
fills in with the file; one that is not in this workspace's library is refused
(400). **A type that is not translated** (downloads, galleries, events and so on)
has one entry for every language: writing, publishing or deleting it in one
language does it in all, as Strapi does.

`publish` answers 400 when a field listed in the type's `required` (in the schema
map, which the exporter writes from `content-model/`) is missing. `/api` serves
only published entries, so a draft is never public. After a publish the caller
triggers the site rebuild, as for Strapi.
Without `--db` the engine stays read-only and `/write` answers 405.
`tools/write-test.mjs` checks all of this on the real binary, including
isolation between tenants and a restart, and `tools/conformance.mjs` runs
Studio's engine conformance suite (`webx-studio/tests/conformance`) against it
through the Studio adapter `webx-studio/lib/cms/rust.ts` (11 of 11 cases; CI runs
both). `GET /write/_types` lists the content types for that adapter; the list
call also takes `filters`, `sort`, `_q`, `page` and `pageSize`.

### Media (R4)

The media library is under `/write/_media`, with the same tokens and the same
tenant scoping. Files go to the uploads folder (`--uploads`, the one `/uploads`
serves), one folder per tenant, as `<random>-<safe name>`; the file name can
never carry a path. Metadata is in the store's `media` table. The library takes
pictures, documents, data files, sound and video, by the name's ending; anything
else is a 400 `ValidationError`.

`/uploads` serves each file with the type its name gives and
`X-Content-Type-Options: nosniff`, and every file but a PDF, a sound or a video with
`Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox`:
opened there on its own, a page or a drawing shows, pictures kept inside it too,
but runs nothing and loads nothing from elsewhere. Pictures, sound and video that
a page embeds are not affected, and a PDF, a sound or a video opens in the
browser's own viewer or player. This holds for every file in the folder, those
moved in from Strapi (below) included.

| Call | Meaning |
|---|---|
| `POST /write/_media?name=<file name>`, body = the file, `Content-Type` = its mime | upload (limit 64 MB); returns the asset |
| `GET /write/_media?search&page&pageSize` | the tenant's library, newest first; search matches name, caption, alt text and tags |
| `GET /write/_media/<documentId>` | one asset |
| `PUT /write/_media/<documentId>` body `{caption, alt, tags}` | a key left out stays; `null` clears it |
| `DELETE /write/_media/<documentId>` | removes the row and the file |

An asset is `{id, documentId, url, thumbnailUrl, mime, name, size, width, height, formats, caption, alt, tags}`
with a relative `url` (`/uploads/<tenant>/...`). `width` and `height` (pixels)
are read from the header of a PNG, GIF, JPEG or WebP upload, `null` for any other
file; a database that lacks the columns gets them added at start.

A JPEG, PNG or WebP upload gets Strapi's resized formats, made as Strapi makes
them: `thumbnail` fits inside 245 x 156, and `large`, `medium` and `small` fit
inside 1000, 750 and 500 pixels square, each only when the image is bigger than
it, in the image's own format (a JPEG at quality 80). They are files beside the
image (`thumbnail_<file>`, `large_<file>`, ...), listed in `formats` in Strapi's
shape, `{name, hash, ext, mime, path, width, height, size, sizeInBytes, url}`
(`size` in KB to two decimals); `formats` is `null` when none was made.
`thumbnailUrl` is the thumbnail's url when there is one, else the file itself.
Deleting the image deletes its formats. Unlike Strapi, a GIF (resizing would
drop its animation), a TIFF or an image over 40 megapixels gets no formats, and
the original is kept as uploaded (Strapi may swap in a smaller re-encoded copy).
Resizing uses the `image` crate with only its JPEG, PNG and WebP codecs.

### Unique fields

An attribute with `"unique": true` in `content-model/` (the exporter writes a
`unique` list per type; `fields[name].unique` also counts) is enforced on create
and update: another draft of the same type, tenant and locale with the same
non-null value gives 400 `ValidationError` ("This attribute must be unique",
`details.errors[].path`), as Strapi does. Strapi's rule is global across tenants;
here it is per tenant, which is what the engine's isolation implies. An export
that carries neither the `unique` list nor `fields[name].unique` gives the engine
no unique rule to enforce: export again. The Studio conformance suite (`webx-studio`) has no
case for it; `tools/write-test.mjs` covers it.

### Moving a Strapi workspace here (R5)

Two commands. The first reads the workspace out of a running Strapi (it only
reads), the second takes it into the engine's store. `move-in` writes nothing
without `--apply`.

```sh
# 1. everything of the workspace's: published content, drafts, the media library
STRAPI_API_TOKEN=<a read-only API token from Strapi's admin> \
  node tools/export-tenant.mjs --tenant acme --strapi http://localhost:1337 --out snapshot/move-acme

# 2. look, then move (restart a running engine afterwards)
target/release/webx-read-engine move-in --from snapshot/move-acme --db snapshot/engine.db --uploads uploads
target/release/webx-read-engine move-in --from snapshot/move-acme --db snapshot/engine.db --uploads uploads --apply
```

- Published content reads exactly as it did from Strapi: the same ids, and files
  at the same addresses (`/uploads/<name>`).
- A draft with changes not yet published stays so; an entry never published stays
  a draft.
- The media library comes whole, the files no page shows too, with their resized
  copies. Another workspace's files do not.
- A second `move-in` of the same workspace is refused unless `--replace`, which
  drops what the engine has of it first. Other workspaces in the store are not
  touched.
- Strapi is left as it was, so going back is pointing the workspace at it again
  (what was edited on the engine since is not copied back).

Then the workspace's engine is changed to `rust` in the registry, its write token
is given to webx-control (`webx-control/tools/engine-credentials.mjs rust`), and
Studio and the site build are pointed at the engine (`WEBX_RUST_URL`,
`WEBX_ENGINE_URLS`). Its people sign in through webx-control (the engine has no
accounts), so that comes first (`../docs/migration-runbook.md`). Menus are
Studio's bookkeeping rather than content: have webx-control hold them
(`WEBX_CONTROL_HOLDS` with `menu-item`, on Studio and on the site build).

`tools/move-test.mjs` does all of this against a real Strapi and checks that the
engine answers as Strapi did, file for file, and with `--build` that the public
site built from the moved store is the one Strapi's builds.

### Studio's assistant

It works on a workspace here as on the others, background jobs and schedules
included, given `WEBX_RUST_URL`, `WEBX_RUST_CHECKS_ACTING=1` and, for jobs,
webx-control's job queue (`WEBX_CONTROL_QUEUE=1`): a job reaches the engine on
the workspace's write token and the job's own signed token.

### A tenant that lives on this engine (R5)

A tenant with a token is a tenant of the engine: the read API serves its rows
(a key that no tenant has reads nothing, decision D9). `tools/rust-tenant-test.mjs`
runs the whole story: the hub tenant `acmehub` gets its pages (Thai and English),
FAQs and a news article through `/write` only, is registered in
`../webx-control` with engine `rust`, and a public-site build (tenants from
webx-control, content from this engine) must show what was written. public-site
takes `WEBX_CONTROL_URL` for the tenant routes and, for a tenant whose content is
on another engine than `STRAPI_URL`, `WEBX_ENGINE_URLS='{"tenant":"http://engine"}'`.

## How it decides what to return

Each entry is exported with "one level inside" populated (media, relations,
and components / dynamic zones with `populate=*` inside), which is the
deepest shape public-site asks for. Per request the engine:

1. picks the rows for `?tenant` and `?locale` (keys lower-cased; a missing
   tenant → the default tenant, `acme`; a key that no tenant has → no rows, and
   `/api/tenants/resolve` → 404, exactly like Strapi's tenant middleware since
   decision D9);
2. applies `filters` (`$eq`, `$ne`, `$null`, `$notNull`, `$or`, `$and`,
   relation paths such as `tenant.key`), compared like SQLite does;
3. sorts (`sort=field:asc|desc`, several allowed; NULL first ascending),
   stable on export order (`id` ascending);
4. paginates (`pagination[page]`, `pagination[pageSize]`, default 25, max
   100, as in `strapi-cms/config/api.ts`);
5. trims each entry to `fields` and to what `populate` names, using the
   schema map the exporter writes from strapi-cms's own schema files;
6. returns Strapi's `{data, meta}` envelope. One Strapi quirk is kept on
   purpose: in a sorted list the sort fields come first in each entry, so the
   JSON (and the built site) is byte-identical.

`/api/tenants/keys` and `/api/tenants/resolve` are served from the snapshot
as Strapi answered them. `/api/<plural>/<documentId>` returns one entry.

## Tests

```sh
cargo test                                   # query parsing, filters, trimming, the store (unit)
WEBX_TEST_DATABASE_URL=postgres://... cargo test   # the same on Postgres, each test in a schema of its own
node tools/write-test.mjs                    # the write API end to end, and a restart
node tools/conformance.mjs                   # Studio's conformance suite through the Rust adapter
node tools/copy-db-test.mjs                  # a SQLite store copied into Postgres serves the same (needs WEBX_TEST_DATABASE_URL)
node tools/move-test.mjs [--build]           # a Strapi workspace moved here (needs a throwaway Strapi and its seed passwords)
# with WEBX_ENGINE_DATABASE_URL=postgres://...?schema={db} the tool tests run on Postgres unchanged ({db}: a schema per --db file)

# contract + build test, all steps in one command (needs a running Strapi
# with content on 1337 and the release binary); CI runs exactly this:
node tools/build-test.mjs

# the same steps by hand:
node tools/record-proxy.mjs &                # records every build read, :1338 -> :1337
(cd ../public-site && STRAPI_URL=http://localhost:1338 NEXT_DIST_DIR=.next-ref npm run build)
curl localhost:1338/__save                   # write fixtures/requests.json; then stop the proxy
node tools/export-snapshot.mjs
target/release/webx-read-engine --port 1338 &
node tools/contract-test.mjs                 # every recorded request: same status and JSON
(cd ../public-site && STRAPI_URL=http://localhost:1338 NEXT_DIST_DIR=.next-eng npm run build)
node tools/build-diff.mjs ../public-site/.next-ref ../public-site/.next-eng
```

Both builds use the same address (`:1338`, proxy then engine), so media URLs
baked into pages are the same. `build-diff` ignores Next's random build id and
the order of Next's React Server Components rows inside pages: that order
changes between any two builds, even two against the same engine. Pages must
otherwise match exactly; a one-word change is reported.

Next keeps its fetch cache in `public-site/.next/cache` whatever
`NEXT_DIST_DIR` says, keyed by URL, so by hand delete
`../public-site/.next/cache/fetch-cache` before each build, or the second
build gets the first build's answers. `build-test.mjs` does that, and also
runs the engine build through the recording proxy (engine one port up) and
fails unless it read the same paths as the reference build.

Last run (2026-11-22, `build-test.mjs`, cold cache): contract 192/192
identical; the engine build read the same 192 paths; build 596 files, 0
differences (506 byte-identical, 90 differing only in Next's row order); per
tenant `acme` 437, `initech` 289, `acmehub` 368 files, 0 differences.

Database mode (`build-test.mjs --store db`, 2026-11-23): contract 193/193
identical; the same 193 paths read; build 584 files, 0 differences. Two builds
can differ in JavaScript chunk file names (same size and code, only webpack
module ids differ): that is Next bundling variance, not engine data. If CI
shows it, rerun before suspecting the engine.

## Not covered (yet)

- Moving a WordPress workspace here: `move-in` takes Strapi's content only.
- Scheduled releases publish as whoever scheduled them (docs/c4-identity-plan.md, section 7): webx-control
  keeps a grant for the release in their name and gives the engine's token for them when it is due, so a
  release whose person has left, been disabled or lost the right to publish is marked failed, saying so.
- Field-by-field access rules by Strapi role: people here have webx-control's
  roles and custom roles.

## CI

`.github/workflows/rust-engine.yml` runs `cargo test`, then boots a freshly
seeded Strapi (throwaway sqlite DB and secrets, as in `ci.yml`) and runs
`tools/build-test.mjs`: contract test plus build diff for the whole site and
for each Strapi tenant (`acme` and `initech` on the gov-portal template, `acmehub`);
and `tools/move-test.mjs --build`, a workspace moved from that Strapi.
It runs only when the engine, public-site's Strapi reading code
(`lib/cms.ts`, `lib/publicCms*`, `next.config.mjs`) or Strapi's content types,
components or API settings change, or by hand (workflow_dispatch). There is no
WordPress in CI; the HOOLI and Umbrella pages build from their fallbacks
in both builds, so they are compared too but say nothing about WordPress.

`ci.yml`'s `e2e-rust-workspace` job, which runs on every push to main, uses
Studio on a moved workspace in a browser (`../e2e/tests/rust-workspace.spec.ts`): editing
and publishing, pictures, and a background job of the assistant's.
