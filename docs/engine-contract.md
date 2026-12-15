# WebX engine contract

What WebX Studio and the public site need from a content **engine** (today
Strapi 5 or WordPress), written down so a third engine can be built against
it and tested for conformance. Derived from the code as of November 2026:

- write side: `webx-studio/lib/cms/types.ts` (`CmsAdapter`), its two
  implementations `lib/cms/strapi.ts` and `lib/cms/wordpress.ts`, and the
  governance layer `lib/cms/governance.ts` that every Studio call goes through;
- read side: `public-site/lib/cms.ts` (build time) and the browser calls listed
  in section 7 (run time).

Where this document and the code disagree, the code wins; fix the document.

**Rewritten for C6 (decision D4, 2026-12-01).** An engine is a content engine only. What it used to host beside the content now
belongs to the WebX control plane (`webx-control`): the workspaces and who belongs to them, sign-in, sessions, second factors and
roles (C2, C4); the bookkeeping (audit log, page templates and versions, reviews, releases, the agent's threads, custom roles, field
policies, menu items: C3); the visitors' runtime routes and form inboxes, the job queue (C5); and the rebuild trigger (C6). With
`WEBX_CONTROL_OWNS=1` an engine's own copies of those answer 410 (Strapi: `src/middlewares/control-owns.ts`; WordPress: the form
routes in `public-forms-api.php`). What an engine still has to provide: the content model and its entries, drafts and publishing,
locales, media, the read API, and checking who a write is for (section 8a).

## 1. Two consumers, two surfaces

| Consumer | When | Surface | Auth |
|---|---|---|---|
| WebX Studio (server side, BFF) | Editing | **Write API**: `CmsAdapter` (schema, entries, publish, media) | The workspace's own service account (C4 step 10; the shared one where a workspace has none) **plus** webx-control's signed acting token for the person or job (section 8a). Before C4, the editor's own engine session token, kept server-side in an httpOnly cookie: the way a workspace on `legacy` still signs in |
| public-site build | `next build` (static export) | **Read API**: public REST, published content only | None (public read); the workspace list, identity and menus from webx-control (`WEBX_CONTROL_URL`, C2 and C3) |
| Visitor's browser | Run time | **Public runtime API**: assistant, forms, consent, search analytics, tenant contact | None; rate-limited per IP. Served by webx-control (`PUBLIC_CONTROL_URL`, C5); an engine's own copies are switched off with `WEBX_CONTROL_OWNS=1` (C6) |

A read-only engine (section 9) only has to provide the read API. Studio keeps
writing to the existing engine.

## 2. Tenants

Every piece of content belongs to exactly one tenant (a WebX workspace).

| Field | Meaning |
|---|---|
| `key` | Stable id and the public URL segment (`/acme`) |
| `name` | Display name |
| `engine` | `"strapi"` or `"wordpress"`: where this tenant's content lives |
| `publicTemplate` | `"gov-portal"` (default) or the id of another public-site template: which template renders it |
| `brand` | `orgName {th,en}`, `primaryColor` (hex), `logoUrl` |
| `contact` | `phone`, `email`, `address {th,en}` |
| `footerColumns` | `[{ heading {th,en}, links: [{ label {th,en}, url }] }]` |
| `social` | `[{ label, url }]` |
| `domains`, `active`, `adminEmails` | Routing and access (engine-internal; not read by public-site) |

Rules every engine must keep:

- **Isolation.** A request scoped to tenant A never reads or writes tenant B's
  rows. Strapi does this in a document middleware over the `SCOPED` set
  (`strapi-cms/src/index.ts`): reads are filtered, creates are stamped, updates
  and deletes are ownership-checked. WordPress uses the `wtenant` taxonomy.
- **Scope source.** Public requests name the tenant with `?tenant=<key>` (or
  `X-Tenant`, or the Host). Studio requests are scoped by the editor's
  membership (`adminEmails`); super admins are unscoped and must filter
  explicitly (`filter: [{ field: "tenant.key", op: "eq", value }]`).
- **Unknown or missing tenant (decision D9, since 2026-11-27).** A request
  that names a tenant (`?tenant=<key>`, or `X-Tenant`; keys are matched
  lower-cased) gets that tenant or nothing. For a key that no active tenant
  has, a list is empty, one document or any write is a 404, and the tenant
  lookup (`/api/tenants/resolve`) is a 404 `NotFoundError`, so a typo never
  serves another organisation's content. Only a request that names no tenant
  falls back: to a Host that matches a tenant's `domains`, then to the default
  tenant (the one `WEBX_DEFAULT_TENANT` names, else the first created). Strapi does this in its tenant
  middleware and document middleware (`strapi-cms/src/middlewares/tenant.ts`,
  `src/index.ts`), the Rust read engine and webx-control's tenant and
  visitors' routes do the same, and WordPress reads nothing for a key it has
  no `wtenant` term for (public-site looks the term up first); its own public
  form routes (`public-forms-api.php`, which public-site uses only while
  `PUBLIC_CONTROL_URL` is unset, decision D6) keep a submission for such a
  key with no tenant, in no workspace's inbox. The
  conformance suite's `unknown-tenant` case checks every engine (section 9).
  public-site renders a page asked for a key that is not registered (a hub
  template's key in a CMS without that hub, a static export's `_` placeholder) under
  that key, with no brand (`getTenant` in `public-site/lib/cms.ts`).

## 3. Locales

- Locales are `th` (default) and `en`. A localized content type has a separate
  row per locale under the same `documentId`; a missing locale is an empty
  result (HTTP 200 with no row), not an error. Through the adapter,
  `entries.get` of a locale that was never written resolves (never throws) to
  `null` or to an object without a `documentId`; Strapi's adapter returns the
  latter and the Visual Builder tests for the missing `documentId`. An unknown
  `documentId` is a `CmsError` with status 404.
- Every read takes `locale`; the response is in that locale only.
- WordPress has no per-locale rows: the English version of a page's blocks is a
  sibling field `blocks_en` on the same entry, and `ContentTypeInfo.localized`
  is always `false`.

## 4. Content model

Identifiers: `documentId` (string, stable across locales and versions) is the
id Studio uses; `id` (number) is engine-internal. Every row has `createdAt`,
`updatedAt`, and when published `publishedAt`.

Content types the public site reads (Strapi uid → REST plural):

| Type | Plural | Localized | Key fields |
|---|---|---|---|
| `api::page.page` | `pages` | yes | `title`, `slug` (unique per tenant + locale, a plain string), `seoDescription`, `blocks` (dynamic zone, section 5) |
| `api::article.article` | `articles` | yes | `title`, `slug`, `excerpt`, `body` (HTML), `publishDate`, `coverImage` (media), `categoryLabel` |
| `api::faq.faq` | `faqs` | yes | `question`, `answer`, `order` |
| `api::service.service` | `services` | yes | `title`, `description`, `url`, `order` |
| `api::dataset.dataset` | `datasets` | yes | `key`, `title`, `description`, `sourceName`, `sourceUrl`, `license`, `fields` (JSON: `[{key, label{th,en}, type, unit, valueLabels}]`), `rows` (JSON array of records), `verified`, `updatedOn`, `updateCycle` |
| `api::menu-item.menu-item` | `menu-items` | no | `label`, `labelEn`, `url`, `order`, `openNewTab`, `column`, `megaMenu` (JSON) |
| `api::home-page.home-page` | `home-pages` | yes | gov-portal home: `hero`, `featuredPromo`, `stats` |
| also read by gov-portal | `banners`, `videos`, `awards`, `jobs`, collection pages | — | see `public-site/lib/cms.ts` |

Studio additionally edits: `landing` (A/B landing pages), `block-type` (custom
blocks), `icon`, `page-template`, `page-version` (history), `release`
(scheduled publishing), `review`, form inboxes (`complaint`, `application`,
`registration`, `contact-message`), `consent-log`, `search-stat`, `tenant`,
`audit-log`, plus the governance types (custom roles, field policies, MFA, SSO).

## 5. Blocks

A page is an ordered list of blocks. On the wire each block is an object with
`__component: "block.<name>"`, an `id`, and its fields; nested components
(items) are arrays of objects. Media fields are expanded objects with `url`
(relative to the engine, or absolute). Blocks the hub template draws:

| Block | Fields (main) |
|---|---|
| `block.hero` | `kicker`, `heading`, `headingAccent`, `subheading`, `ctaLabel`, `ctaUrl`, `image` |
| `block.richtext` | `body` (HTML, sanitised on render) |
| `block.feature-grid` | `heading`, `columns` (`"2"`/`"3"`/`"4"`), `items[] {icon, title, text, url}` |
| `block.stat-row` | `items[] {label, value}` |
| `block.tabs` | `heading`, `items[] {title, body}` |
| `block.blockquote` | `quote`, `attribution` |
| `block.image` | `image`, `caption`, `full` |
| `block.spacer` | `size` (`sm`/`md`/`lg`), `style` (`space`/`line`) |
| `block.embed` | `src`, `title`, `height` |
| `block.cta-banner` | `heading`, `text`, `buttonLabel`, `buttonUrl` |
| `block.chart` | `eyebrow`, `title`, `intro`, `datasetKey`, `chartType` (`line`/`bar`), `xField`, `yField`, `seriesField`, `filter` (`"k=v,v;k2=v"`), `invertY`, `showTable` |
| `block.dataset-download` | `eyebrow`, `title`, `intro`, `datasetKeys` (comma list), `showDictionary` |
| `block.news-panel` | `newsTabLabel` (items come from `articles`) |
| `block.faq` | `heading` (items come from `faqs`) |
| `block.assistant` | `eyebrow`, `title`, `intro`, `placeholder`, `suggestions[]`, `disclaimer` |
| `block.form` | form definition (see `lib/formFieldDefs.ts`) |

Other templates also use `highlights`, `featured-promo`, `video-channel`,
`awards`, `collection-list`, `comparison`, `logo-cloud`, `team-grid`,
`testimonials` and `custom` (an instance of a tenant-defined `block-type`). The
JSON schemas are in `strapi-cms/src/components/block/`.

**Dialects.** Studio's Visual Builder works in one block dialect per template
(`webx-studio/lib/blockDialect.ts`): `toBuilder()` on read, `toWire()` on write.
For Strapi tenants the dialect is the identity. WordPress
stores `type` instead of `__component` and different field names. An engine
must round-trip blocks byte-for-byte as written.

## 6. Read API (what the public-site build calls)

All paths are relative to the engine base (`STRAPI_URL`). Every call carries
`tenant=<key>&locale=<th|en>`. The response is `{ "data": [...] }` (an array,
even for one row). Only **published** rows are returned. An unreachable engine
must fail the build (non-2xx or network error); an empty list is a valid
answer.

| Purpose | Request |
|---|---|
| Tenant list | `GET /api/tenants/keys` → `{data: [{key, engine, publicTemplate}]}` |
| One tenant | `GET /api/tenants/resolve?tenant=<key>&locale=th` → `{data: Tenant}` |
| Page by slug | `GET /api/pages?filters[slug][$eq]=<slug>&populate[blocks][populate]=*&pagination[pageSize]=1` |
| Page slugs | `GET /api/pages?fields[0]=slug&pagination[pageSize]=100` |
| Menu | `GET /api/menu-items?sort=order:asc&pagination[pageSize]=50` (not localized; `labelEn` holds English) |
| News | `GET /api/articles?sort=publishDate:desc&populate=coverImage&pagination[pageSize]=100` |
| FAQ | `GET /api/faqs?sort=order:asc&pagination[pageSize]=100` |
| Services | `GET /api/services?sort=order:asc&pagination[pageSize]=100` |
| Datasets | `GET /api/datasets?sort=key:asc&pagination[pageSize]=100` |
| gov-portal home | `GET /api/home-pages?populate[hero][populate]=*&populate[featuredPromo][populate]=*&populate[stats]=true&pagination[pageSize]=1` |
| Media | `GET <url>` from a media object (relative URLs are joined to the engine base) |

Query features used: `filters[<field>][$eq]`, `sort=<field>:<asc|desc>`,
`pagination[pageSize]`, `fields[n]`, `populate` (blocks fully populated one
level deep, media expanded). WordPress tenants are read through
`/wp-json/wp/v2/<type>?wtenant=<termId>` and ACF fields instead (`getWp*` in
`public-site/lib/cms.ts`).

## 7. Public runtime API (visitor's browser)

**Not an engine's any more (C5, C6):** webx-control serves these routes (`visitors.rs`, `forms.rs`, `captcha.rs`, `assist.rs`) and the
public sites call it with `PUBLIC_CONTROL_URL`. The table stays as the contract webx-control keeps; an engine that still has its own
copies switches them off with `WEBX_CONTROL_OWNS=1`. Before that: called with `PUBLIC_CMS_URL` (empty means switched off, see
`public-site/lib/publicCms.ts`). All take `?tenant=<key>`, are anonymous and
rate-limited per IP. WordPress tenants call their own routes through
`PUBLIC_WORDPRESS_URL` under the same rule (`lib/publicCmsRule.mjs`).

| Route | Body → response |
|---|---|
| `POST /api/assist/ask` | `{q, locale}` → `{answer, mode: llm\|extractive\|none, sources[{n,kind,title,url}], cited[]}`; rules in `strapi-cms/src/utils/answer.ts` |
| `GET /api/assist/status` | → `{llm: boolean}` |
| `POST /api/search-stats/log` | `{q, locale, results}` → 204 (aggregated, anonymous) |
| `POST /api/consent-logs` | `{data: {consentId, action, categories, language, path, userAgent}}` |
| `GET /api/captcha` | → `{data: {id, question}}` |
| form submit / track | per form definition (`submitEndpoint`, `submitMultipartEndpoint`, `trackEndpoint` in `lib/formFieldDefs.ts`) |
| `GET /api/tenants/resolve` | contact details for gov-portal headers |

## 8. Write API (what Studio calls)

`CmsAdapter` (`webx-studio/lib/cms/types.ts`); every call goes through
`governance.ts`, which adds permission checks, field policies, audit log,
release/review rules and the rebuild trigger. Errors are `CmsError` with the
HTTP status.

| Method | Strapi | WordPress |
|---|---|---|
| `schema.listContentTypes()` → `ContentTypeInfo[]` (`uid, name, api, pluralName, attributes, localized`) | `GET /content-manager/content-types` (collection types under `api::`) | fixed registry (`POST_TYPES`), `localized: false` |
| `entries.list(uid, {filter, sort, page, pageSize, status, q, locale})` → `{data, total, pageCount}` | `GET /content-manager/collection-types/<uid>?filters[a][b][$op]=v&sort&page&pageSize&status&_q&locale` | `GET /wp/v2/<restBase>?status&wtenant&search&page&per_page` (status `publish` ↔ `published`), plus `webx_filter` and `webx_sort` for the title and the type's ACF fields (`wordpress/mu-plugins/webx-list-filters.php`) |
| `entries.get(uid, documentId, {locale})` | `GET …/<uid>/<id>?locale=` | `GET /wp/v2/<restBase>/<id>` |
| `entries.create(uid, data, {locale})` | `POST …/<uid>` (locale in body; new documentId) | `POST /wp/v2/<restBase>` (`tenant` → `wtenant` term) |
| `entries.update(uid, id, data, {locale})` | `PUT …/<uid>/<id>?locale=` (also creates a missing locale) | `POST /wp/v2/<restBase>/<id>` |
| `entries.remove(uid, id, {locale})` | `DELETE …/<uid>/<id>?locale=` | `DELETE /wp/v2/<restBase>/<id>` |
| `publish.publish / unpublish(uid, id, {locale})` | `POST …/<uid>/<id>/actions/publish\|unpublish` | `status: "publish" \| "draft"` |
| `media.upload(file, tenantKey)` → `MediaAsset {id, documentId, url, mime, name, thumbnailUrl, width, height, caption, alt, tags}` | `POST /upload` then claim for tenant `PUT /api/media-meta/<documentId>` | `POST /wp/v2/media` + `wtenant` term |
| `media.list / update / remove` | `/api/media-meta` (tenant-scoped) | `/wp/v2/media?wtenant=` |
| `auth.me / listRoles / listUsers / findUserByEmail / create / remove` | `/admin/users/me`, `/admin/roles`, `/admin/users` (create inactive, then activate with a temp password) | `/wp/v2/users` with application passwords |

The `auth` calls serve only workspaces still on the engines' own sign-in (`legacy`, and `both`'s password way in): a workspace that
signs in through webx-control keeps its people, roles and second factors there (C4 step 7), and a Rust workspace has no engine users
at all (its adapter refuses them).

Publishing semantics: a draft and a published version may exist at once;
editing changes the draft; `publish` copies the draft to the published version,
which is the only one the read API returns. `unpublish` removes the published
version and keeps the draft. Validation: a draft may be saved incomplete
(Strapi does), but an entry missing a required field is never published:
`publish` fails with `CmsError` 400 (an engine may instead refuse the create
with 400). A field declared `"unique": true` in the content model must not repeat
across entries of the same type, tenant and locale: `create` and `update` fail
with 400 `ValidationError`, message `This attribute must be unique`, and
`error.details.errors[]` of `{path: [field], message, name, value}` (Strapi's
shape; null values are not compared). Every publish/unpublish must trigger a public-site
rebuild. Since C6 the trigger is the control plane's: Studio tells it (`POST /internal/rebuilds`, the service credential, with
`WEBX_CONTROL_REBUILDS=1`) and it calls its build hook once things are quiet (`WEBX_REBUILD_HOOK`; webx-control's
`src/rebuilds.rs`). An engine whose own editor saves outside Studio (WordPress's block editor) asks Studio, which passes it on.
Before that: `webx-studio/lib/publicSiteBuild.ts` built the site itself (see `docs/hosting-plan.md`).

Auth for a workspace still on the engines' own sign-in (`legacy`; section 8a is the way for the others): Studio signs in against the engine (`/admin/login` for Strapi; MFA and
SSO are layered in Studio), keeps the token server-side, and sends
`X-WebX-Governed` and `X-Internal-Secret` so the engine trusts governance's own
audit writes and MFA exemption. The two travel as a pair: `X-WebX-Governed` alone
is a claim anyone with an engine login can make, so an engine skips its own
backstop audit row for it only when `X-Internal-Secret` matches its configured
secret (Strapi: `WEBX_INTERNAL_SECRET`, compared in constant time); with no
secret configured it audits every write.

## 8a. Who a write is for (C4, decision D18)

For a workspace that signs in through webx-control, nobody has an engine login. Studio calls the engine on a **service account**
(the workspace's own from C4 step 10, kept in webx-control: Strapi `svc-<key>@<domain>`, WordPress `svc-<key>`, the Rust engine's
per-tenant write token; or the shared scheduler account where a workspace has none) and names the person, or the background job's
owner, in `X-WebX-Acting`: **webx-control's signed 60-second engine token**. Every engine checks it itself and holds the call to that
person; none believes it from any other account.

- **The token**: a JWT signed with EdDSA (Ed25519) under the key its `kid` names in webx-control's published key set
  (`GET /.well-known/jwks.json`; keep it five minutes, fetch again for an unknown `kid` at most once a minute, keep it a day while
  webx-control cannot be reached). Accept only the signature's one canonical base64url spelling, `iss` "webx-control", `aud`
  "engine", `exp` and `nbf` with 30 seconds of leeway, and these claims: `sub` (the e-mail), `uid` (webx-control's id), `jti`,
  `tid` (the workspace key, `[a-z0-9-]{2,32}`), `role` and `crole` (a string or null), `sa` (a boolean), and `sid` for a session or
  `purpose: "job"` with `job`. Anything else: 403.
- **The workspace** is `tid`, whatever the request says: reads, writes, uploads and the tenant a write sets. A workspace's own
  service account acts only for its own workspace, and never without a token.
- **The role** is `role`, from webx-control's catalogue (`GET /engine/roles`): admin and editor do everything; an author creates,
  changes and deletes only what was made for them (recorded as the token's person when it is made) and publishes nothing; a viewer
  reads; a super admin (`sa`) does everything in the workspace; a role the catalogue does not know does nothing.
- **The custom role** is `crole`, whose permissions per content type come from webx-control (`GET /engine/tenants/<key>/custom-roles`,
  with the engines' read-only credential): it only takes away; one webx-control does not have allows nothing.
- **Nothing fails open**: a token, key set or custom role that cannot be checked is a refusal.

Built: Strapi (`strapi-cms/src/utils/webx-token.ts`, `acting-rules.ts`, C4 step 8), WordPress (`wordpress/mu-plugins/webx-identity.php`,
step 9) and the Rust engine (`rust-engine/src/acting.rs`, R3); each has a conformance test of these cases in CI. An engine that still
has a `legacy` workspace keeps believing the old unsigned headers (Strapi) for that workspace only, until C4 step 11 retires them.

### Rust engine's write API

The Rust engine (`rust-engine/`, started with `--db`) exposes the same
operations as `/write/<plural>[/<documentId>[/publish|unpublish]]` instead of
Strapi's admin paths, with a per-tenant bearer token instead of an admin login;
see `rust-engine/README.md`. An adapter for it maps the `CmsAdapter` calls above
onto these, media included (`/write/_media`, an image's `width` and `height` are read from its header on upload; a JPEG, PNG or WebP upload gets Strapi's `formats`, `thumbnail`, `large`, `medium` and `small`, at Strapi's sizes and in its object shape, and `thumbnailUrl` is the thumbnail); users are not in it (control plane, C2).
With webx-control's link set it also needs `X-WebX-Acting` (section 8a) for its token's tenant on every `/write` call; Studio
reaches a Rust workspace only that way (`WEBX_RUST_URL`, `WEBX_RUST_CHECKS_ACTING=1`).

## 9. Conformance

An engine conforms when, for the same content:

1. **Read API:** every request in section 6 returns the same JSON (after
   sorting object keys and ignoring `id`, `createdAt`, `updatedAt`) as the
   reference Strapi engine. A recorded fixture set (one tenant, both locales)
   is the test.
2. **Built site:** `npm run build` of public-site against it produces an `out/`
   folder identical to the build against Strapi (HTML, JSON, CSV,
   `search-index.json`, `sitemap.xml`), apart from Next's build id and the
   order of Next's own React Server Components rows, which changes between
   any two builds; and passes `scripts/check-export.mjs`. The read-only engine
   in `rust-engine/` passes 1 and 2 (`tools/contract-test.mjs`,
   `tools/build-diff.mjs`).
3. **Write API (only for a full engine):** the e2e `studio-roundtrip` and
   `user-management` tests pass against it, and so does the adapter
   conformance suite (`webx-studio/tests/conformance/`: entries, draft and
   publish, locales, list, errors, validation, tenant isolation, a tenant key
   nobody has (section 2) and the media library). It passes on the in-memory reference engine, on Strapi (in CI, the
   `e2e-cross-tenant-isolation` job runs it against that job's freshly seeded
   Strapi) and on the Rust engine (`rust-engine/tools/conformance.mjs`, in
   CI). An engine that does not meet a case yet names it as a gap in its
   harness, with the reason: the case still runs and is reported as a TODO, so
   a gap that closes shows up as a pass. WordPress runs in CI too (the
   `conformance-wordpress` job: WordPress built from `wordpress/`, with the
   Strapi it asks which tenant an editor belongs to) and meets every case but
   one, which its harness names: an edit of a published post goes live at
   once (WordPress keeps one copy of a post). Since 2026-11-27 its media
   writes are scoped by tenant like its content (`custom-role-enforcement.php`),
   its lists apply field filters and sorts (`webx-list-filters.php`), and a
   post needs a title to be published (`webx-content-rules.php`). Users and roles are not engine
   cases: they move to webx-control (C4), whose step 8 adds the acting-token
   cases to this suite.
4. **Isolation:** a cross-tenant request returns nothing (e2e
   `cross-tenant-isolation`).
