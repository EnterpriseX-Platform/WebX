// WebX-owned write governance — tenant cross-checks, field-level RBAC, and
// audit logging, implemented server-side against whichever CmsAdapter is
// active (Strapi today). Strapi's own strapi.documents.use() hook
// (strapi-cms/src/index.ts) carries the same checks; implementing them here
// means they aren't tied to a Strapi-5-only extension point.
//
// Scope (Phase 1 — see the plan for the full reasoning):
//  - list/get are a thin pass-through for Strapi: read-side tenant filtering
//    happens in Strapi's own hook, for both this path and the public site's
//    direct reads. That is a deliberate, documented boundary, not an
//    oversight. For WordPress (Phase 5), which
//    has no such hook of its own, list/get DO enforce tenant scoping here —
//    see WP_SCOPED below.
//  - create/update/remove/publish/unpublish are fully governed here: tenant
//    stamping + cross-tenant guard, field-RBAC stripping, and the audit-log
//    write. Strapi's own hook keeps doing the same checks independently as a
//    backstop against direct Strapi-admin-panel access; only its audit
//    WRITE is skipped for requests this module makes (see the
//    X-WebX-Governed header in ./strapi.ts and strapi-cms/src/index.ts).
//
// The cross-tenant guard specifically can't use cms.entries.get() to look up
// an existing row's owner: that call goes through the same admin session
// Strapi's own hook scopes by tenant, so a cross-tenant row is invisible to
// it and a guard built on it would let the write through. It uses a
// dedicated, secret-protected internal endpoint instead
// (strapi-cms/src/api/internal) that does the same direct DB lookup Strapi's
// own hook uses for this exact check, unscoped.
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { strapiAdapter } from "./strapi";
import { wordpressAdapter, ensureWtenantTerm, wordpressFieldNames } from "./wordpress";
import { createRustAdapter } from "./rust";
import { engineAuth, releaseToken } from "../engineAuth";
import { CmsError } from "./types";
import { APPROVING_STAGES, CREATED_APPROVED_MESSAGE, OWN_APPROVAL_MESSAGE, TARGET_CHANGE_MESSAGE, createdApprovedRefused, ownApprovalRefused, targetChanged } from "../reviewRules";
import { controlAuditConfig, createControlAuditAdapter } from "./audit-store";
import { CONTROL_READ_COLLECTIONS, createControlRecordsAdapter, fetchControlFile, heldCollections } from "./records-store";
import { compare, controlConsentQuery, DEEPEST, engineCopiesOff, firstRows, mergedList } from "./consent-merge";
import { queryRows } from "./rows-query";
import { controlStatQuery, mergedStats, tenantKeyOf } from "./stat-merge";
import { decorateFormRow, editableFormFields, FORM_UIDS, formInbox, formUidOf } from "./form-merge";
import { controlQueueConfig, createControlQueueAdapter, QUEUE_COLLECTIONS } from "./queue-store";
import type { AdminUser, CmsAdapter, ContentTypeInfo, EntryQuery, EntryList, CurrentUser, NewUserInput, RemoveUserResult, MediaAsset, MediaAssetList, FilterOp } from "./types";
import { digestContentType, wordpressAttributes, type ContentTypeSchema } from "@/lib/agent/schemaDigest";
import { parseCheckpoint } from "@/lib/agent/engine/checkpoint";
import { evaluateJobOwner } from "@/lib/agent/jobs/owner";
import {
  bulkCreateGoal, bulkCreatePlan, isTemplateKey, parseTemplateParams, requiredLevelFor, templateTitle, TemplateError, TEMPLATES,
  type DirectItem, type TemplateKey,
} from "@/lib/agent/jobs/templates";
import { advanceSchedule, controlJob, disableSchedule, dueSchedules, type JobControlAction } from "@/lib/agent/jobs/store.server";
import { authorizationUntil, runScheduleTick, type Prepared, type TickReport } from "@/lib/agent/jobs/schedules";
import { nextOccurrence, parseRecurrence, RecurrenceError, type Recurrence } from "@/lib/agent/recurrence";
import type { AgentJobRow, JobOwner, JobPolicy, OwnerRefusal } from "@/lib/agent/jobs/types";
import { strapiLogin, strapiMe, strapiRefresh, withServiceToken, sessionEngine, sessionWorkspace, actingSession, withActingSession, type ActingSession } from "../strapi";
import { wordpressLogin } from "../wordpress";
import { schedulerStrapiToken, schedulerWpToken } from "../serviceCredentials";
import { controlSessionOrRefuse, identity as identityWiring, replaceAccessToken, viaBroker, workspaceMode, type ControlSession } from "../identity";
import type { Member, WorkspaceSettings } from "../identity-core";
import { requestPublicSiteRebuild, forceRebuildNow, getPublicSiteBuildStatus } from "../publicSiteBuild";
import { genTempPassword, passwordProblem } from "./genPassword";
import { contentTypeUid, editorRoleOf, engineId, isEngineId, resolveEngineRole } from "./engineRef";
import { encrypt, decrypt } from "../crypto";
import { assertIssuerHostIsPublic, issuerIsDiscoveryAddress } from "../oidc";
import {
  STRAPI_URL, STRAPI_INTERNAL_SECRET,
  STRAPI_SCHEDULER_EMAIL, STRAPI_SCHEDULER_PASSWORD,
  WORDPRESS_SCHEDULER_USERNAME, WORDPRESS_SCHEDULER_APP_PASSWORD,
} from "../config";
import { planLimit, planLimitsOn, planIncludesAssistant, agentJobCap, finiteOrUndefined, seatLimitExceeded, tokenBudgetExceeded, agentUsagePercent } from "../plans";
import { generateSecret, otpauthUri, verifyTOTP, generateRecoveryCodes, hashRecoveryCode } from "../totp";
import { beginMfaEnrollment } from "./mfaEnrollment";
import {
  autoCreateOf, autoCreateShown, canRequireSso, lowestRole, MESSAGES as RULE_MESSAGES, mayChangeSignOnRules, planSsoSignIn, proofHolds, proofsOf,
  PROOF_REFRESH_MS, providerChangeBlocked, RULE_ACTIONS, requireSsoInForce, someoneCanStillSignIn, ssoIsUsable, type SignOnRulesView,
} from "./signOnRules";
import { reserveRefusal } from "../refusedSignIns";
import { keycloakAdminToken, listEnabledKeycloakEmails, realmFromIssuerUrl } from "../keycloakAdmin";
import { dialectOf } from "../blockDialect";
import { engineActsForControl, engineChecksRole, rustUrl } from "../controlEngines";
import { workspaceCredential } from "../workspaceCredentials";
import { mayChangeAgreement, parseAgreementInput, readStored, toStored, type AgreementView } from "./serviceAgreement";

// trueOwnerOf()/tenantGuard() below are the dedicated cross-tenant write
// guard for every SCOPED update/delete/publish reaching Strapi through a
// background job's unscoped scheduler credential — without a real
// STRAPI_INTERNAL_SECRET, trueOwnerOf() can't ask Strapi who actually owns
// a document, and the guard fails open (silently disables itself). A
// misconfiguration here (env var missing/empty) is therefore reported once,
// loudly, at import time, so it shows up in server logs immediately instead
// of the guard quietly doing nothing.
if (process.env.NODE_ENV === "production" && !STRAPI_INTERNAL_SECRET) {
  console.error(
    "[governance] STRAPI_INTERNAL_SECRET is not set — the cross-tenant write guard for background/scheduler-credential writes (trueOwnerOf/tenantGuard) is silently disabled. Set it to a real value (must match strapi-cms's own WEBX_INTERNAL_SECRET)."
  );
}

/** Every direct fetch this file makes to Strapi's /admin/* surface needs
 * this — strapi-cms's admin-mfa.ts gates that whole surface behind MFA
 * by default, and this backend is the trusted first-party caller of it (see
 * lib/strapi.ts's own internalHeader() and admin-mfa.ts's comment for why
 * this exemption leaves the gate intact: the secret is never sent to a
 * browser). */
function adminAuthHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return { Authorization: "Bearer " + token, ...(STRAPI_INTERNAL_SECRET ? { "X-Internal-Secret": STRAPI_INTERNAL_SECRET } : {}), ...(extra || {}) };
}

// The one swap point (Phase 2, made per-session in Phase 6): every
// `governed.*` content operation goes through whichever adapter THIS
// session's own login resolved to (see lib/strapi.ts's sessionEngine()) —
// engine is a per-tenant field, not a deployment-wide constant, so the
// adapter is resolved on each call and is not a module-level value. The
// tenant/field-policy/audit-log bookkeeping calls below are a separate,
// deliberately-always-Strapi concern (see strapiBookkeeping) — unaffected by
// this session's own engine.
async function activeAdapter(): Promise<CmsAdapter> {
  const acting = actingSession();
  // a Rust workspace's background job: that engine, on the workspace's own token and the job's (actAsOwner)
  if (acting?.engine === "rust") return rustAdapter();
  // C4 step 6: a person signed in through webx-control works in the workspace their session names, on its engine: Strapi, or
  // WordPress where it checks webx-control's acting token itself (step 9, lib/controlEngines.ts). Any other is refused here too.
  if (!acting) {
    const cs = await controlSessionOrRefuse();
    if (cs) {
      const engine = await workspaceEngine(cs.tenantKey);
      if (!engineActsForControl(engine)) throw new CmsError("This workspace cannot be opened with this sign-in yet.", 409);
      if (engine === "rust") return rustAdapter();
      return engine === "wordpress" ? wordpressAdapter : strapiAdapter;
    }
  }
  return (await sessionEngine()) === "wordpress" ? wordpressAdapter : strapiAdapter;
}

/** A Rust workspace's content (track R3): the engine's write API on the workspace's own write token from webx-control (C4 step 10),
 * with the person's signed token in X-WebX-Acting, which the engine checks and holds the call to (rust-engine/src/acting.rs). A Rust
 * workspace has no sign-in of its own: only a person signed in through webx-control reaches it. One adapter per process (it keeps the
 * engine's type list); the credential is the calling request's. */
let rustAdapterCache: { url: string; adapter: CmsAdapter } | null = null;
function rustAdapter(): CmsAdapter {
  const url = rustUrl();
  if (rustAdapterCache?.url === url) return rustAdapterCache.adapter;
  const auth = async () => {
    const a = await engineAuth("rust");
    if (!a?.acting?.token) throw new CmsError("Unauthenticated", 401);
    return a;
  };
  const adapter = createRustAdapter({
    baseUrl: url,
    token: async () => (await auth()).credential,
    headers: async () => ({ "X-WebX-Acting": (await auth()).acting!.token! }),
  });
  rustAdapterCache = { url, adapter };
  return adapter;
}

/** uid namespace tells you the engine unambiguously (api::* vs wp:*),
 * independent of this session's own resolved engine — used only by the
 * release scheduler below, which may need to publish items from either
 * engine in one pass regardless of which one (if any) authenticated the
 * caller. Every other call site keeps using activeAdapter() above, since
 * normal request handling only ever sees the logged-in session's own
 * engine's uids. */
function adapterFor(uid: string): CmsAdapter {
  return uid.startsWith("wp:") ? wordpressAdapter : strapiAdapter;
}

// Must be kept in sync with the SCOPED set in strapi-cms/src/index.ts —
// there's no shared package between the two apps to enforce this today.
const SCOPED = new Set([
  "api::home-page.home-page",
  "api::article.article", "api::service.service", "api::faq.faq", "api::job.job",
  "api::banner.banner", "api::video.video", "api::award.award",
  "api::complaint.complaint", "api::application.application", "api::registration.registration",
  "api::consent-log.consent-log",
  "api::download.download", "api::ebook.ebook", "api::gallery.gallery", "api::popup.popup", "api::poll.poll",
  "api::landing.landing", "api::page.page",
  "api::blog.blog", "api::catalog.catalog", "api::weblink.weblink", "api::top-graphic.top-graphic",
  "api::event.event", "api::location.location", "api::sitemap-node.sitemap-node",
  "api::menu-item.menu-item", "api::contact-message.contact-message",
  "api::breaking-news.breaking-news",
  // block-type/icon: same shape as everything else here (a real `tenant`
  // relation), and in strapi-cms/src/index.ts's own SCOPED too. Strapi's own
  // side is the one that actually enforces it in practice (interactive
  // editor sessions hit Strapi with their own JWT, so its hook resolves the
  // real caller identity regardless of this file); they are listed here as
  // well so these two get the same redundant explicit stamp (tenantStamp
  // below) every other SCOPED type gets, instead of depending solely on the
  // other layer the way review/release deliberately do for a documented
  // reason (see tenantStamp's own comment) that doesn't apply here.
  "api::block-type.block-type", "api::icon.icon",
]);

// Phase 5 — WordPress-hosted content types that carry tenant scoping (via the
// `wtenant` taxonomy; see lib/cms/wordpress.ts). Unlike SCOPED above,
// WordPress has no pre-existing hook of its own doing any of this, so
// governance.ts enforces both read- and write-side scoping for these types
// (SCOPED's read side is still deliberately left to Strapi's own hook).
const WP_SCOPED = new Set([
  "wp:post", "wp:service", "wp:publication", "wp:faq", "wp:resource", "wp:page",
  "wp:timeline", "wp:mission", "wp:org-unit", "wp:document",
  // The event calendar and the member directory carry the wtenant term as much as the types above (custom-post-types.php attaches the
  // taxonomy to both, and the WordPress backstop governs them), so they are scoped here the same way: a list sends the workspace, a
  // read or write looks at the row's, and a create stamps it. tests/wordpress-scope.test.ts asks, for every type of the adapter
  // (POST_TYPES, wordpress.ts), that it is in this set or named there as global on purpose.
  "wp:event", "wp:member",
  // Phase 7 — native WordPress polls/complaints/applications/breaking-news,
  // replacing the Strapi-backed shared-service layer for WordPress workspaces
  // (wordpress/mu-plugins/public-forms-*.php). wp:breaking-news specifically
  // takes the place of the BOOKKEEPING_UIDS routing below for a WordPress-engine
  // session — see BREAKING_NEWS_UID's own comment.
  "wp:poll", "wp:complaint", "wp:contact-message", "wp:job", "wp:application", "wp:breaking-news",
]);

const TENANT_UID = "api::tenant.tenant";
const BLOCK_TYPE_UID = "api::block-type.block-type";
const FIELD_POLICY_UID = "api::field-policy.field-policy";
const AUDIT_UID = "api::audit-log.audit-log";
// one adapter per control-plane address and token, not one per call
let controlAuditCache: { key: string; adapter: CmsAdapter } | null = null;
function controlAuditAdapter(cfg: { baseUrl: string; token: string }): CmsAdapter {
  const key = cfg.baseUrl + " " + cfg.token;
  if (controlAuditCache?.key !== key) controlAuditCache = { key, adapter: createControlAuditAdapter(cfg) };
  return controlAuditCache.adapter;
}
// page templates, page versions, the agent's threads, reviews and releases live in the control plane once it is configured
// (track C3; CONTROL_RECORD_COLLECTIONS lists them)
let controlRecordsCache: { key: string; adapter: CmsAdapter } | null = null;
let controlQueueCache: { key: string; adapter: CmsAdapter } | null = null;
function bookkeepingAdapter(uid: string): CmsAdapter {
  const queue = QUEUE_COLLECTIONS[uid] ? controlQueueConfig() : null;
  if (queue) {
    const k = queue.baseUrl + " " + queue.token;
    if (controlQueueCache?.key !== k) controlQueueCache = { key: k, adapter: createControlQueueAdapter(queue) };
    return controlQueueCache.adapter;
  }
  if (uid === TENANT_UID) return tenantStore();
  const cfg = controlAuditConfig();
  const held = heldCollections();
  if (!cfg || !held[uid]) return strapiAdapter;
  const key = cfg.baseUrl + " " + cfg.token + " " + Object.values(held).join(",");
  if (controlRecordsCache?.key !== key) controlRecordsCache = { key, adapter: createControlRecordsAdapter(cfg, held) };
  return controlRecordsCache.adapter;
}
/** True when the control plane holds this bookkeeping type (it is configured and the type has moved there, C3's rest only once the
 * operator names it in WEBX_CONTROL_HOLDS) and Strapi does not. A row there carries its workspace's key (`tenantKey`) where Strapi's
 * carries a `tenant` relation, so every place that scopes, stamps or checks the owner of a review, release or menu item asks this. */
function heldByControl(uid: string): boolean {
  return Boolean(controlAuditConfig() && heldCollections()[uid]);
}

/** C3: the workspaces' own records (WEBX_CONTROL_HOLDS=tenant). Read from the control plane; written to Strapi first, which the engines
 * still scope their content by and Strapi's sign-in reads (until C6 turns their copy off), then copied whole to the control plane by
 * the same document id (with Strapi's id, which content relations name, as `strapiId`), so the two never differ by a field. Without
 * the switch this is Strapi. Once Strapi's copies are switched off (C6, WEBX_CONTROL_OWNS=1: an install with no Strapi at all, such as
 * one whose every workspace is on the Rust engine) the record is the control plane's alone and is written there: a write that went to
 * Strapi first could only fail, and every screen that changes the record (Brand, Footer, the MFA requirement) with it. */
let tenantStoreCache: { key: string; adapter: CmsAdapter } | null = null;
export function tenantStore(): CmsAdapter {
  const cfg = controlAuditConfig();
  if (!cfg || !heldByControl(TENANT_UID)) return strapiAdapter;
  const owns = engineCopiesOff();
  const key = cfg.baseUrl + " " + cfg.token + (owns ? " owns" : "");
  if (tenantStoreCache?.key === key) return tenantStoreCache.adapter;
  const ctl = createControlRecordsAdapter(cfg, { [TENANT_UID]: "tenant" });
  const fromControl = (row: any) => (row ? { ...row, id: row.strapiId ?? row.id } : row);
  if (owns) {
    const alone: CmsAdapter = {
      ...strapiAdapter,
      entries: {
        async list<T = any>(uid: string, query?: EntryQuery): Promise<EntryList<T>> {
          const r = await ctl.entries.list<any>(uid, query);
          return { ...r, data: r.data.map(fromControl) as T[] };
        },
        async get<T = any>(uid: string, id: string): Promise<T | null> {
          return fromControl(await ctl.entries.get<any>(uid, id)) as T | null;
        },
        async create<T = any>(uid: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
          return fromControl(await ctl.entries.create<any>(uid, data, opts)) as T;
        },
        async update<T = any>(uid: string, id: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
          return fromControl(await ctl.entries.update<any>(uid, id, data, opts)) as T;
        },
        async remove(uid: string, id: string): Promise<void> {
          await ctl.entries.remove(uid, id);
        },
      },
    };
    tenantStoreCache = { key, adapter: alone };
    return alone;
  }
  /** The control plane's copy of one workspace's record, made the same as Strapi's. */
  async function copy(documentId: string): Promise<void> {
    const row: any = await strapiAdapter.entries.get<any>(TENANT_UID, documentId).catch((e) => (e instanceof CmsError && e.status === 404 ? null : Promise.reject(e)));
    if (!row) {
      await ctl.entries.remove(TENANT_UID, documentId).catch((e) => (e instanceof CmsError && e.status === 404 ? undefined : Promise.reject(e)));
      return;
    }
    const { id, documentId: _d, createdAt: _c, updatedAt: _u, publishedAt: _p, createdBy: _cb, updatedBy: _ub, locale: _l, localizations: _ls, ...data } = row;
    try {
      await ctl.entries.update(TENANT_UID, documentId, { ...data, strapiId: id });
    } catch (e) {
      if (!(e instanceof CmsError && e.status === 404)) throw e;
      const r = await fetch(`${cfg!.baseUrl}/internal/records/tenant/import`, {
        method: "POST", headers: { Authorization: `Bearer ${cfg!.token}`, "Content-Type": "application/json" },
        body: JSON.stringify([{ ...data, strapiId: id, documentId }]), cache: "no-store",
      });
      if (!r.ok) throw new CmsError("The workspace's record could not be copied to webx-control", 502);
    }
  }
  const adapter: CmsAdapter = {
    ...strapiAdapter,
    entries: {
      async list<T = any>(uid: string, query?: EntryQuery): Promise<EntryList<T>> {
        const r = await ctl.entries.list<any>(uid, query);
        return { ...r, data: r.data.map(fromControl) as T[] };
      },
      async get<T = any>(uid: string, id: string): Promise<T | null> {
        return fromControl(await ctl.entries.get<any>(uid, id)) as T | null;
      },
      async create<T = any>(uid: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
        const made: any = await strapiAdapter.entries.create<any>(uid, data, opts);
        await copy(String(made?.documentId));
        return made as T;
      },
      async update<T = any>(uid: string, id: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
        const r: any = await strapiAdapter.entries.update<any>(uid, id, data, opts);
        await copy(String(r?.documentId ?? id));
        return r as T;
      },
      async remove(uid: string, id: string): Promise<void> {
        await strapiAdapter.entries.remove(uid, id);
        await copy(String(id));
      },
    },
  };
  tenantStoreCache = { key, adapter };
  return adapter;
}
// What visitors' browsers reported to the control plane (cookie choices, searches), read next to the engine's own rows
// — the public site writes to one or the other until it is switched, so the screens show both (lib/cms/consent-merge.ts,
// lib/cms/stat-merge.ts).
let controlReadCache: { key: string; adapter: CmsAdapter } | null = null;
function controlReadAdapter(): CmsAdapter | null {
  const cfg = controlAuditConfig();
  if (!cfg) return null;
  const key = cfg.baseUrl + " " + cfg.token;
  if (controlReadCache?.key !== key) controlReadCache = { key, adapter: createControlRecordsAdapter(cfg, CONTROL_READ_COLLECTIONS) };
  return controlReadCache.adapter;
}
/** A form submission as the control plane holds it, or null when it is not there (the engine has it, or it does not exist). */
async function controlHeldForm(uid: string, id: string): Promise<any | null> {
  if (!FORM_UIDS.has(uid)) return null;
  const ctl = controlReadAdapter();
  if (!ctl) return null;
  try {
    return await ctl.entries.get<any>(uid, id);
  } catch (e) {
    if (e instanceof CmsError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}
const RELEASE_UID = "api::release.release";
const MFA_ENROLLMENT_UID = "api::mfa-enrollment.mfa-enrollment";
const SSO_CREDENTIAL_UID = "api::sso-credential.sso-credential";
const CUSTOM_ROLE_UID = "api::custom-role.custom-role";
const MENU_ITEM_UID = "api::menu-item.menu-item";
// Breaking-news banner — not routed like MENU_ITEM_UID (always Strapi): a
// WordPress workspace's breaking-news lives natively in WordPress
// (wp:breaking-news, in WP_SCOPED above), and BreakingNewsManager.tsx picks
// the uid by session engine directly. This uid is for Strapi-engine
// sessions only, which resolve to strapiAdapter via activeAdapter()
// regardless of BOOKKEEPING_UIDS membership, so its absence from that set
// makes no difference to them (see the Phase 7 plan's verification notes).
const BREAKING_NEWS_UID = "api::breaking-news.breaking-news";
const PAGE_VERSION_UID = "api::page-version.page-version";
const PAGE_TEMPLATE_UID = "api::page-template.page-template";
// Review rows reference their target entry only by opaque documentRef +
// contentType strings (see api::review.review's own schema) and their own
// tenant relation, so — like consent-log — no WordPress-side equivalent is
// needed: a review of a "wp:mission" entry is just as representable here as
// one of an "api::article.article" entry. assertReviewApprovedIfEngaged's
// own publish-gate check (below) reads this via strapiBookkeeping and is
// engine-agnostic; ReviewBoard.tsx and EntryEditor.tsx's "submit for review"
// action reach it the same way, as a bookkeeping uid (BOOKKEEPING_UIDS
// below), and not through the CALLING session's own adapter, which for a
// WordPress-engine session has no way to resolve an "api::" uid.
const REVIEW_UID = "api::review.review";
// WebX Agent conversation + run history (Phase 8) — same shape of concern as
// page-version/page-template: authoring/audit metadata, not site content, so
// it lives in Strapi for every engine and joins BOOKKEEPING_UIDS below. Unlike
// those two, a thread also has a per-OWNER boundary the generic bookkeeping
// write-guard below can't express (it only ever checks tenant, not "did this
// specific user's own thread"), so it's blocked outright there — same as
// custom-role/field-policy/audit-log — and only ever written via
// lib/agent/threads.ts's own owner+tenant-filtered functions.
const AGENT_THREAD_UID = "api::agent-thread.agent-thread";
// Background agent jobs (Phase 9): same kind of per-owner bookkeeping as
// threads, written by workers only through strapi-cms's lease endpoints.
const AGENT_JOB_UID = "api::agent-job.agent-job";
const AGENT_SCHEDULE_UID = "api::agent-schedule.agent-schedule";
// Cookie-consent records are written directly to Strapi by public-site
// regardless of the tenant's own engine (see public-site/components/
// CookieConsent.tsx's own comment — it just posts ?tenant=<key> against
// Strapi's consent-logs API, which already accepts any real tenant key,
// WordPress-engine ones included). There is no WordPress-side equivalent
// and none is needed — this only ever needs bookkeeping-style read access
// so a WordPress-engine admin's Cookie Consent page isn't stuck 400ing on
// an "api::" uid its own session's adapter can never resolve.
const CONSENT_LOG_UID = "api::consent-log.consent-log";
// What visitors search for on the public site (aggregated counts, no personal data). Scoped by Strapi's own tenant hook
// when the engine is asked; read next to the control plane's counts when that is configured.
const SEARCH_STAT_UID = "api::search-stat.search-stat";
// The tables behind chart blocks and the open-data downloads, scoped by Strapi's own tenant hook too.
const DATASET_UID = "api::dataset.dataset";
// The search index: lib/vectorstore.ts keeps one row for each entry it indexed, with the entry's text and its workspace's key, in the
// engine, and reads and writes it with its own calls. Not content: see SYSTEM_RECORD_UIDS.
const DOC_EMBEDDING_UID = "api::doc-embedding.doc-embedding";
// The ledger of the payment provider's events already handled (claimStripeEvent below): one row for each, with no workspace in it.
const STRIPE_EVENT_UID = "api::stripe-webhook-event.stripe-webhook-event";
// The A/B test's counters: one row for each view or conversion of a landing page's variant, written by the public site (the engine's
// public create, POST /api/ab-events) and read by the Visual Builder's A/B panel for the page it has open. A row names the page and
// no workspace: see assertCanReadLanding.
const AB_EVENT_UID = "api::ab-event.ab-event";
const LANDING_UID = "api::landing.landing";
// Every uid the Users/Field Access/Audit Log/Releases pages read or write —
// always Strapi-hosted regardless of which engine THIS session authenticated
// against (Phase 5's module header). Without this, a WordPress-session admin
// hitting governed.list("api::audit-log.audit-log", ...) would route through
// the WordPress adapter (which only knows wp:post) and get a hard error.
// custom-role is included so a WordPress-session admin's own custom-role
// enforcement lookups also work (custom roles are engine-agnostic). menu-item
// is included so the Nav Manager works the same way — site-chrome nav items
// always live in Strapi's tenant table regardless of a tenant's content
// engine, same as brand/contact/footerColumns already do. page-version is
// the Visual Builder's undo-safety-net (History panel) for the same reason —
// a WordPress-hosted page (wp:page) still snapshots into Strapi, matching
// every other engine-agnostic bookkeeping type here; see VisualBuilder.tsx's
// saveVersion/loadHistory for the tenantKey filter this requires (WordPress
// post ids are small integers that can collide across tenants, unlike
// Strapi's own document ids). NOTE: api::ab-event.ab-event is deliberately
// NOT included — A/B testing is Strapi/landing.landing-only; the
// Builder's A/B panel is gated behind isLanding, which is never true for a
// wp:page, so there is nothing for this set to route.
// page-template is in for the identical reason page-version is: the
// Builder's saved whole-page block sets are authoring metadata, not site
// content, and a WordPress-session admin has to be able to save and apply
// them too — WordPress has nowhere to keep one, so they live in Strapi for
// every engine. Its own tenantKey string field (not a relation, same shape
// as page-version's) is what scopes them per workspace; see Toolbox.tsx.
// BREAKING_NEWS_UID is deliberately NOT included here (Phase 7) — see its
// own comment above. It is a plain SCOPED-only Strapi uid, exactly like
// complaint/application/contact-message.
const BOOKKEEPING_UIDS = new Set([TENANT_UID, FIELD_POLICY_UID, AUDIT_UID, RELEASE_UID, CUSTOM_ROLE_UID, MENU_ITEM_UID, PAGE_VERSION_UID, PAGE_TEMPLATE_UID, CONSENT_LOG_UID, REVIEW_UID, AGENT_THREAD_UID, AGENT_JOB_UID, AGENT_SCHEDULE_UID]);
/** The BOOKKEEPING_UIDS blocked outright from the generic entries
 * route's WRITE side (assertBookkeepingWriteAllowed, below) — each needs a
 * dedicated writer with its own ownership/ordering logic the generic path
 * can't express, or (audit-log) must never be client-writable at all.
 * field-policy is deliberately NOT in this set — see its own branch in
 * assertBookkeepingWriteAllowed, which guards it a different way (an
 * admin-only check on whose row it is, not an outright block) since FieldAccess.tsx's save()
 * genuinely is its real write path, unlike the ones here. NOT reused for
 * reads: unlike agent-thread (whose own listAgentThreads/getAgentThread
 * genuinely never call governed.list/get — see that section), audit-log's
 * /audit page (AuditLog.tsx) and field-policy's /field-access page
 * (FieldAccess.tsx, and EntryEditor.tsx's own field-policy lookup) both read
 * their data THROUGH this exact generic route — blocking those reads
 * too would break those two real screens. Custom-role has a fully separate
 * read+write path (getCustomRoles/saveCustomRole, its own /api/cms/roles/*
 * route) and CustomRoles.tsx never exercises the generic route, so it takes
 * the same read block as agent-thread (GENERIC_ROUTE_READ_BLOCKED_UIDS
 * below), with no caller to break. */
const GENERIC_ROUTE_WRITE_BLOCKED_UIDS = new Set([CUSTOM_ROLE_UID, AUDIT_UID, AGENT_THREAD_UID, AGENT_JOB_UID, AGENT_SCHEDULE_UID]);
/** BOOKKEEPING_UIDS that carry a real `tenant` RELATION (not a plain
 * tenantKey string) and are ALSO in Strapi's own SCOPED set
 * (strapi-cms/src/index.ts) for the non-bookkeeping case — meaning a
 * bookkeeping-routed read of one of these runs under strapiBookkeeping's
 * scheduler service credential, and Strapi's own tenant-scoping hook derives
 * its filter from that request's identity (the scheduler, unscoped in every
 * tenant's adminEmails), so the hook silently no-ops, exactly as it does
 * for review.review: governed.list/get below is the only thing actually
 * enforcing isolation for these reads. REVIEW_UID has its own separate
 * branch (its get-side needs an extra list-based lookup a plain relation
 * check can't do — see that branch's own comment) rather than joining this
 * set, but uses the identical filter shape. Unlike WP_SCOPED/
 * REVIEW_UID's fail-closed-even-when-unscoped convention, an unscoped caller
 * here gets NO added filter (sees everything) — matching
 * assertBookkeepingWriteAllowed's own "unscoped super admin — allowed, same
 * exemption as everywhere else in this file" convention for these same
 * uids' writes. */
const RELATION_SCOPED_BOOKKEEPING_UIDS = new Set([RELEASE_UID, CONSENT_LOG_UID, MENU_ITEM_UID]);

/** Appends a fail-closed tenant condition to a query's own filter array —
 * but ONLY after stripping any client-supplied condition on that exact same
 * field first. Naively spreading the caller's filter and appending ours
 * after it is NOT reliably safe — a caller who supplies their own
 * condition on the identical field path (e.g. `key eq "other"` when the
 * enforced field is also `key`) ends up with TWO conditions on one field in
 * the resulting query string (lib/cms/strapi.ts's buildQuery emits one
 * `filters[...][$eq]=` param per array entry, so two conditions on the same
 * path become duplicate query-string keys) — and depending on the exact
 * field shape, Strapi's own qs-based parsing sometimes coerces that into an
 * effective OR/IN rather than the intended AND, silently widening instead
 * of narrowing what gets returned: `api::tenant.tenant` with a
 * client-supplied top-level `key eq "other"` alongside an appended
 * `key eq "<caller's own key>"` returns BOTH tenants, not just the
 * caller's own. Here there is only ever one condition per field, ours,
 * never two to conflict. */
/** A filter for a type the control plane holds: Strapi's `tenant.key` is the row's own `tenantKey` there. */
export function heldTenantFilter(filter: NonNullable<EntryQuery["filter"]>): NonNullable<EntryQuery["filter"]> {
  return filter.map((f) => (f.field === "tenant.key" ? { ...f, field: "tenantKey" } : f));
}
function withTenantFilter(existing: EntryQuery["filter"] | undefined, field: string, op: FilterOp, value: any): EntryQuery["filter"] {
  return [...(existing || []).filter((f) => f.field !== field), { field, op, value }];
}
/** Reads blocked outright through the generic entries route — see the
 * comment above for why this is narrower than the write-block set. Without
 * this, any authenticated admin of ANY tenant could open Content > "Agent
 * Thread" (schema listing itself isn't filtered — every bookkeeping type
 * shows up there) and see every tenant's, every user's, agent conversation
 * threads completely unfiltered — governed.list/get's own tenant filter
 * only applies to WP_SCOPED uids, and agent-thread (owner-scoped, not just
 * tenant-scoped) isn't in that set at all. audit-log/field-policy have
 * their own dedicated scoping branches further down (see AUDIT_UID's own
 * branch in governed.list/get); custom-role is blocked here because any
 * authenticated admin of ANY tenant could otherwise read every other
 * workspace's custom-role names and permission matrices via
 * /api/cms/entries/api::custom-role.custom-role. Its own dedicated,
 * properly-tenant-scoped reader (listCustomRoles(), backing
 * /api/cms/roles — the real Roles page's own data source) serves that
 * page, so blocking the generic route here has no legitimate caller to
 * break, same reasoning as audit-log below. */
const GENERIC_ROUTE_READ_BLOCKED_UIDS = new Set([AGENT_THREAD_UID, AGENT_JOB_UID, AGENT_SCHEDULE_UID, CUSTOM_ROLE_UID, SSO_CREDENTIAL_UID, MFA_ENROLLMENT_UID]);
/** E2: Studio's own records of how people sign in. No screen reads or writes them through the generic entries routes (the sign-in code
 * uses the engine adapter directly), and a row of the first is what the sign-on rules take as proof that an account is a single sign-on
 * one (so that whoever turns the requirement on can still sign in): a row anyone with an Editor's rights could write would be no proof.
 * Blocked for reads (above) and writes (assertBookkeepingWriteAllowed). */
const SIGN_IN_RECORD_UIDS = new Set([SSO_CREDENTIAL_UID, MFA_ENROLLMENT_UID]);
/** Rows that Studio's own code, or the public site, makes in the engine for itself, with calls of its own, and that no screen writes
 * through the generic entries routes: the search index (lib/vectorstore.ts, called by app/api/ai/index and app/api/ai/search), the ledger
 * of the payment provider's events (claimStripeEvent), and the A/B counters (the public site writes them). The engine's tenant hook does
 * not look at them (the first carries a `tenantKey` of its own, the others no workspace at all), so an Editor's engine role would reach
 * every row of each, in every workspace, through those routes: the indexed text of another workspace's entries, and the right to write
 * rows into its index, change a handled event or falsify another workspace's counts (tests/system-record-scope.test.ts,
 * tests/ab-event-scope.test.ts). They are written through the routes by an operator only (assertNotSystemRecord), and read there by an
 * operator only (the first two: OPERATOR_ONLY_UIDS) or, by anyone in a workspace, through the page they count (the counters:
 * assertCanReadAbCounts, which the Visual Builder's A/B panel asks); the code that owns them does not go through the generic routes, so
 * nothing it does is affected. */
const SYSTEM_RECORD_UIDS = new Set([DOC_EMBEDDING_UID, STRIPE_EVENT_UID, AB_EVENT_UID]);
/** Of SYSTEM_RECORD_UIDS, the two that no screen of a workspace uses through the generic routes: the search index and the ledger of the
 * payment provider's events. They are the platform's rows and not a workspace's, so an operator, and no one else, reads and writes them
 * there (to look into the index, or to repair a ledger row). An operator is the engine's own Super Admin, who is on no workspace's roster
 * (`eff` is null); anyone who is in a workspace is not one, however they signed in, a super admin of webx-control included (a session of
 * webx-control, and a background job, cannot reach these types at all: assertControlReachable, assertActingUid). */
const OPERATOR_ONLY_UIDS = new Set([DOC_EMBEDDING_UID, STRIPE_EVENT_UID]);

// `requireSso` and `autoCreate` are the sign-on rules (lib/cms/signOnRules.ts), kept with the provider settings on purpose: one place for
// how a workspace signs in, and `sso` is already one of the fields the generic content routes cannot change (TENANT_GOVERNED_FIELDS).
type TenantSso = { enabled: boolean; issuerUrl?: string; clientId?: string; clientSecretEnc?: string; realm?: string; requireSso?: boolean; autoCreate?: boolean };
// `features` is the free-form per-tenant JSON bag ("unset = all
// on" for most flags — see its own schema.json comment); the WebX Agent's
// own policy lives at features.agent (see resolveAgentPolicy below) without
// needing its own migration. `publicTemplate` is VisualBuilder.tsx's own
// Dialect field ("gov-portal", or a template pack's id) — carried here so the
// agent runtime can resolve a caller's block-catalog dialect the same way
// the Builder itself does (open()'s own tenants.list lookup), instead of a
// second, divergent fetch.
type Tenant = { key: string; id: any; documentId?: any; name?: string; brand?: any; engine?: "strapi" | "wordpress" | "rust"; adminEmails?: string[]; plan?: string; subscriptionStatus?: string; stripeCustomerId?: string; stripeSubscriptionId?: string; stripePriceId?: string; sso?: TenantSso; customRoleAssignments?: Record<string, string>; features?: Record<string, any>; publicTemplate?: string; serviceAgreement?: unknown };

// Tenant/field-policy/audit bookkeeping lives in Strapi regardless of which
// engine THIS session is authenticated against (see the module header), and
// regardless of whose session happens to be ambient when the call is made:
// under a Strapi-engine session the ambient token IS the calling admin's own
// valid Strapi session, but that's not true under a WordPress-engine session
// (ambient token is a WordPress Basic-auth string) or inside the release
// scheduler processing a WordPress item (ambient token is that item's
// WordPress service token — see processDueReleases below). Rather than track
// which of those contexts applies, always use the scheduler's Strapi service
// credential for these three functions' own Strapi calls, uniformly —
// bookkeeping does not depend on the calling admin's own Strapi
// permissions, just on Strapi being reachable. Falls back to the
// ambient session only if no service account is configured (the plain
// Strapi-mode behavior).
async function strapiBookkeeping<T>(fn: () => Promise<T>): Promise<T> {
  const token = await schedulerStrapiToken();
  if (!token) return fn();
  return withServiceToken(token, fn);
}

// `read`: the list has been read at least once by this process (E2: an empty list that was read is an install with no workspace yet,
// and one that was never read is not known to be anything). `rank`: where each workspace stands in the list as it was read (the oldest
// first, as the engine reads it), for engineConfirmsPlacement below
let tenantCache: { at: number; byEmail: Map<string, Tenant>; byKey: Map<string, Tenant>; rank: Map<string, number>; read: boolean } =
  { at: 0, byEmail: new Map(), byKey: new Map(), rank: new Map(), read: false };
/** Every workspace record, a page at a time until the engine's own count is reached. A list that stops short would answer "nobody lists
 * this address" for every roster past the end, so a page that fails, or pages that do not add up to the count, make the read a failed
 * one (the caller keeps what it had, and the questions that decide an account's fate refuse, 503).
 *
 * Oldest first, by the engine's own number, which is how the engine reads the list itself (strapi-cms/src/utils/tenants.ts). An engine that
 * is asked for no order answers in the order it keeps its rows in, and a database moves a row when it is written: a record written between
 * two pages then makes one workspace be read twice and another not at all, the pages still adding up to the count; and the workspace that
 * a person two rosters list lands in (the last of them, tenantCacheFrom) would be the one written last, not the newest. The field policies
 * are read in the same way (readAllFieldPolicies).
 *
 * And put in that order here, whoever answered. Where webx-control keeps the workspaces' records (WEBX_CONTROL_HOLDS=tenant) the list comes
 * in the order of the number webx-control gave each record, which is its own and not the engine's, whatever order is asked of it (the
 * `id` of such a row is Strapi's: tenantStore), so the list is put in the engine's order here, and a person two rosters list lands in the
 * workspace the engine places them in, the newest by its own number, and not in the one webx-control made its record for last. */
async function readWorkspaces(): Promise<any[]> {
  const PAGE_SIZE = 500, MAX_PAGES = 200;
  const ORDER = "id:asc";
  const rows: any[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await strapiBookkeeping(() => tenantStore().entries.list<any>(TENANT_UID, page === 1 ? { pageSize: PAGE_SIZE, sort: ORDER } : { page, pageSize: PAGE_SIZE, sort: ORDER }));
    rows.push(...r.data);
    if (rows.length >= (Number.isFinite(r.total) ? r.total : rows.length)) return inEngineOrder(rows);
    if (!r.data.length) break;
  }
  throw new CmsError("The workspace list was not read to its end.", 502);
}
/** The workspace records oldest first by the engine's own number (`id`). A record with no number is one the engine does not know: it goes
 * first, where it can win nobody from a roster the engine reads. The sort is stable: records with one number stay as they came. */
const inEngineOrder = (rows: any[]): any[] => [...rows].sort((a, b) => (Number(a?.id) || 0) - (Number(b?.id) || 0));
/** The copy of the list that `data`, the workspace rows as they were read at `at`, makes. */
function tenantCacheFrom(data: any[], at: number): typeof tenantCache {
  const byEmail = new Map<string, Tenant>();
  const byKey = new Map<string, Tenant>();
  const rank = new Map<string, number>();
  data.forEach((t: any, index: number) => {
    const adminEmails: string[] = t.adminEmails || [];
    rank.set(t.key, index);
    const tenant: Tenant = { key: t.key, id: t.id, documentId: t.documentId, name: t.name, brand: t.brand, engine: t.engine || "strapi", adminEmails, plan: t.plan, subscriptionStatus: t.subscriptionStatus, stripeCustomerId: t.stripeCustomerId, stripeSubscriptionId: t.stripeSubscriptionId, stripePriceId: t.stripePriceId, sso: t.sso, customRoleAssignments: t.customRoleAssignments, features: t.features, publicTemplate: t.publicTemplate, serviceAgreement: t.serviceAgreement };
    byKey.set(t.key, tenant);
    adminEmails.forEach((e: string) => byEmail.set(String(e).toLowerCase(), tenant));
  });
  return { at, byEmail, byKey, rank, read: true };
}
async function refreshTenantCache(): Promise<typeof tenantCache> {
  const began = Date.now();
  if (began - tenantCache.at > 30_000 || tenantCache.byKey.size === 0) {
    let data: any[];
    try { data = await readWorkspaces(); }
    catch { return tenantCache; }
    // what was read replaces the shared copy unless a read that began later has (readWorkspacesNow's rule): a read that is slow to land
    // would otherwise put the roster as it was before a change back over the one a newer read has taken since
    if (began >= tenantCache.at) tenantCache = tenantCacheFrom(data, began);
  }
  return tenantCache;
}
/** The workspace list as it is now, read for the question being asked and answered from that read alone. refreshTenantCache keeps what it
 * had when a read fails, and what it had is whatever any request last read, which can have been read before the change this question is
 * about (another request's read that was under way when this one began lands in the shared copy); a question that decides an account's
 * fate does not take it. A read that fails is no answer (503, in the caller's words). What was read replaces the shared copy unless
 * another read that began later has, so that the others see this read's roster too. */
async function readWorkspacesNow(unavailable: string): Promise<typeof tenantCache> {
  const began = Date.now();
  let data: any[];
  try { data = await readWorkspaces(); }
  catch { throw new CmsError(unavailable, 503); }
  const read = tenantCacheFrom(data, began);
  if (began >= tenantCache.at) {
    tenantCache = read;
    engineSaid.clear();
  }
  return read;
}

// ---- the engine's own map of who belongs to whom --------------------------------------------------------------------------------------
// The engine places a person in a workspace from its own map of who belongs to whom (strapi-cms/src/utils/tenants.ts reads the workspace
// list to its end, as Studio does). An engine that places people from only the first 500 workspaces it holds, and applies no workspace
// at all to an account it cannot place, leaves a person on the roster of the 501st workspace, or any after it, that workspace's here and
// nobody's there: whatever Studio sends the engine on their own session, it does not narrow to a workspace. So Studio does not take such
// a person for a workspace's on its own say: it asks the engine where it places them, and goes on only when the engine says the workspace
// Studio found. An engine that cannot place them (one that answers none) is as good as no roster: the person is told they belong to no
// workspace. Asked only for the workspaces past the first 500, so with fewer than that nothing is asked, ever, where Strapi holds the
// workspaces' records. Where webx-control does (WEBX_CONTROL_HOLDS=tenant) the rosters Studio reads are a copy of Strapi's, made after
// Strapi's change and not after one made in the engine's own admin panel, and the engine places people by Strapi's own: so there it is
// asked about everyone, and a person it places elsewhere, or nowhere, is refused until the copy catches up.
const ENGINE_FIRST_WORKSPACES = 500;
const ENGINE_SAID_FOR_MS = 15_000;
const engineSaid = new Map<string, { at: number; key: string | null }>();

/** The workspace the engine places this address in, or null when it places it in none. Throws (503) when it cannot be asked or its
 * answer is not understood: a person is not let through on a guess. */
async function engineWorkspaceOf(email: string): Promise<string | null> {
  const address = String(email).trim().toLowerCase();
  const hit = engineSaid.get(address);
  if (hit && Date.now() - hit.at < ENGINE_SAID_FOR_MS) return hit.key;
  if (!STRAPI_INTERNAL_SECRET) throw new CmsError("The engine cannot be asked where this person belongs: STRAPI_INTERNAL_SECRET is not set.", 503);
  let r: Response;
  try {
    // the question the engine's custom-role gate asks (strapi-cms/src/api/internal): its answer names the workspace its own map holds
    r = await fetch(
      STRAPI_URL + "/api/internal/custom-role-permissions?email=" + encodeURIComponent(address) + "&uid=" + encodeURIComponent("api::page.page"),
      { headers: { "X-Internal-Secret": STRAPI_INTERNAL_SECRET }, cache: "no-store" },
    );
  } catch { throw new CmsError("The engine could not be asked where this person belongs.", 503); }
  if (!r.ok) throw new CmsError(`The engine could not say where this person belongs (HTTP ${r.status}).`, 503);
  const j: any = await r.json().catch(() => undefined);
  if (!j || typeof j !== "object" || !("tenantKey" in j)) throw new CmsError("The engine's answer to where this person belongs was not understood.", 503);
  const key = typeof j.tenantKey === "string" && j.tenantKey ? j.tenantKey : null;
  if (engineSaid.size > 5000) engineSaid.clear();
  engineSaid.set(address, { at: Date.now(), key });
  return key;
}

/** The workspace a person's roster puts them in (the last roster that lists them), where the engine agrees: for someone whose workspace
 * is past the first 500 it must say the same (engineWorkspaceOf), and so must it for everyone where webx-control holds the workspaces'
 * records; anyone else is as the list says. 403 when it does not. */
async function engineConfirmsPlacement(email: string, placed: Tenant | undefined, cache: typeof tenantCache): Promise<Tenant | null> {
  if (!placed) return null;
  if (!heldByControl(TENANT_UID) && (cache.rank.get(placed.key) ?? 0) < ENGINE_FIRST_WORKSPACES) return placed;
  if ((await engineWorkspaceOf(email)) !== placed.key) {
    // an answer that disagrees with this process's own is not kept (the one that agrees is, for a short while): the engine's map of who
    // belongs to whom is kept for thirty seconds and catches up, and the next request asks again, instead of refusing the person for
    // fifteen seconds more on what was said before it did
    engineSaid.delete(String(email).trim().toLowerCase());
    throw new CmsError("This account belongs to no workspace.", 403);
  }
  return placed;
}
export async function resolveEffectiveTenant(email?: string): Promise<Tenant | null> {
  const acting = actingSession();
  if (acting) {
    // A background job: its owner's own tenant, never unscoped (fail closed).
    if (!email || email.toLowerCase() !== acting.email.toLowerCase()) throw new CmsError("Background jobs act only as their owner.", 403);
    const tenant = await resolveTenantByKey(acting.tenantKey);
    if (!tenant) throw new CmsError("This job's workspace no longer exists.", 403);
    return tenant;
  }
  // C4 step 6: a person signed in through webx-control acts in the workspace their session names, and only there; a super
  // admin too (they move the session to act elsewhere). Never unscoped: under the service credential their engine calls carry,
  // "no workspace" would read every workspace.
  const cs = await controlSessionOrRefuse();
  if (cs) {
    if (!email || email.toLowerCase() !== cs.email) throw new CmsError("This session acts only as the person signed in.", 403);
    const tenant = await resolveTenantByKey(cs.tenantKey);
    if (!tenant) throw new CmsError("This session's workspace is not in the registry.", 403);
    return tenant;
  }
  if (!email) return null;
  const cache = await refreshTenantCache();
  const placed = await engineConfirmsPlacement(email, cache.byEmail.get(email.toLowerCase()), cache);
  await assertSessionIsForPlacement(placed);
  return placed;
}

// ---- the session a workspace's provider opened is that workspace's -----------------------------------------------------------------------
// A provider vouches for an address on behalf of one workspace, and the engine account behind the address is the person's in every
// workspace that lists them, while Studio places them in the last roster that does. So a session workspace A's provider opened is held to
// A: once the person is placed in B (A's administrator removed them and B lists them; an operator listed them on a newer workspace) it is
// not acted on there and not renewed, since B's provider never vouched for them. The session carries the workspace
// (lib/providerSession.ts), and it is held to it here: refused where the person is placed elsewhere, and not renewed
// (providerSessionEnded). A session no provider opened names no workspace and is held to nothing.
const SESSION_OTHER_WORKSPACE = "This sign-in was made for another workspace: sign in again.";

/** 401 when the session this request carries was opened by another workspace's provider than the one the person is placed in. Nothing to
 * decide for a person placed in none (the callers refuse that), nor for a session no provider opened. */
async function assertSessionIsForPlacement(placed: Tenant | null): Promise<void> {
  if (!placed) return;
  const opened = await sessionWorkspace();
  if (opened && opened !== placed.key) throw new CmsError(SESSION_OTHER_WORKSPACE, 401);
}

/** For the renewal of a session a workspace's provider opened (app/api/auth/refresh): whether it ends, because the person it is for is not
 * that workspace's now, by the roster the workspace list gives: listed by another workspace, or by none. The engine's own Super Admin (an
 * operator) is on no roster and is never ended. Throws when it cannot be decided (the route then renews: the next request is held to
 * the same rule and is the one that refuses). */
export async function providerSessionEnded(token: string, workspace: string): Promise<boolean> {
  const me = await strapiMe(token);
  if (!me?.email) return false;
  if ((me.roles || []).some((r: any) => r?.code === "strapi-super-admin" || r?.name === "Super Admin")) return false;
  const { byEmail, byKey } = await refreshTenantCache();
  if (byKey.size === 0) throw new CmsError("The workspace list cannot be read.", 503);
  return byEmail.get(String(me.email).toLowerCase())?.key !== workspace;
}

/** For the frame that draws a page: whether the session this request carries was opened by another workspace's provider than the person is
 * placed in now, so that the frame sends them to sign in again instead of drawing a page whose every question would be refused. */
export async function sessionIsForAnotherWorkspace(email: string): Promise<boolean> {
  const opened = await sessionWorkspace();
  if (!opened) return false;
  const { byEmail, byKey } = await refreshTenantCache();
  if (byKey.size === 0) return false;
  const placed = byEmail.get(String(email).toLowerCase());
  return Boolean(placed) && placed!.key !== opened;
}

/** The engine of a workspace in the registry, or null when there is no such workspace. */
export async function workspaceEngine(key: string): Promise<"strapi" | "wordpress" | "rust" | null> {
  const t = await resolveTenantByKey(key);
  return t ? (t.engine === "wordpress" ? "wordpress" : t.engine === "rust" ? "rust" : "strapi") : null;
}

/** The plan each of these workspaces is on, by key, from the registry; a workspace it does not know, or one with no plan
 * set, is left out. For the app layout: what the engines answer about a signed-in person carries no plan. */
export async function workspacePlans(keys: string[]): Promise<Record<string, string>> {
  const { byKey } = await refreshTenantCache();
  const out: Record<string, string> = {};
  for (const k of keys) {
    const plan = byKey.get(k)?.plan;
    if (plan) out[k] = plan;
  }
  return out;
}

/** The workspace whose roster lists this e-mail (the engines' own sign-in's rule), whatever session the request has: for the
 * password sign-in's check that the person's workspace still allows it (app/api/auth/login). */
export async function rosterTenantKeyOf(email: string): Promise<string | null> {
  const { byEmail, byKey } = await refreshTenantCache();
  // an empty registry is one that could not be read (refreshTenantCache keeps what it had on a failure, and a new process has
  // nothing): that is not "on no workspace's roster"
  if (byKey.size === 0) throw new CmsError("The workspace list cannot be read.", 503);
  return byEmail.get(email.toLowerCase())?.key ?? null;
}

/** The workspaces a person signed in through webx-control may move their session to, with names and brands for the switcher:
 * the ones webx-control lists for the session (lib/identity.ts) that the registry knows. */
export async function controlWorkspaces(cs: ControlSession): Promise<Tenant[]> {
  const out: Tenant[] = [];
  for (const w of cs.workspaces.length ? cs.workspaces : [{ key: cs.tenantKey, role: cs.role }]) {
    const t = await resolveTenantByKey(w.key);
    if (t) out.push(t);
  }
  if (!out.some((t) => t.key === cs.tenantKey)) {
    const t = await resolveTenantByKey(cs.tenantKey);
    if (t) out.unshift(t);
  }
  return out;
}
/** Resolves a tenant by its own `key` (not by admin email) — used wherever a
 * caller names the WORKSPACE they're acting on directly (e.g. creating a
 * user for it) rather than being scoped to it by their own membership. */
async function resolveTenantByKey(key: string): Promise<Tenant | null> {
  const { byKey } = await refreshTenantCache();
  return byKey.get(key) || null;
}
/** The brand settings of a workspace (its accent colour and the like), read from Studio's own copy of the registry: what the content
 * audit measures the accent against. Null for a workspace Studio does not know, and for one with no brand set. */
export async function workspaceBrand(key: string): Promise<{ primaryColor?: string } | null> {
  const brand = (await resolveTenantByKey(key))?.brand;
  return brand && typeof brand === "object" ? brand : null;
}
export function invalidateTenantCache(): void {
  tenantCache.at = 0;
  engineSaid.clear();
}

/** Whether a workspace other than `key` (any workspace, for an empty `key`) lists this address on its roster. An address is one
 * workspace's: Strapi gives it one account, and Studio one workspace (`resolveEffectiveTenant`, the last roster that lists it), so
 * whoever makes an account for an address another workspace lists, or puts it on a second roster, takes it from the first. A member
 * whose people webx-control keeps is on the roster Strapi holds whether or not they have an engine account (a viewer has none).
 * Asked rarely (a first sign-in of someone new, a sign-up, an Add), so the list is read afresh each time: a roster that changed a few
 * seconds ago counts. A list that cannot be read is no answer: this refuses then (503, in the caller's own words), so that no account is
 * made on a guess. */
async function listedByAnotherWorkspace(email: string, key: string, unavailable = "The workspace list cannot be read."): Promise<boolean> {
  const { byKey } = await readWorkspacesNow(unavailable);
  const address = String(email || "").trim().toLowerCase();
  for (const t of byKey.values()) {
    if (t.key !== key && (t.adminEmails || []).some((e) => String(e).trim().toLowerCase() === address)) return true;
  }
  return false;
}

/** Whether a roster lists an address the way Studio reads a roster everywhere (the sign-in's resolver included): the entry, in lower
 * case, is the address, and spaces around an entry make it another address. That is how a person is told to be a member. Asking who
 * ELSE lists an address (listedByAnotherWorkspace) reads past the spaces: a looser reading there can only refuse more, and the engine
 * takes an address with a no-break space after it as another person's, so an entry made of one must not admit anybody. */
function rosterHas(roster: string[] | undefined, address: string): boolean {
  return (roster || []).some((e) => String(e).toLowerCase() === address);
}

/** What public sign-up and Add say of an address that is somebody's already: the same whether a roster lists it or the engine has an
 * account for it that nobody lists, so that asking says nothing of which. */
const SIGN_UP_TAKEN = "That e-mail address already belongs to a workspace.";
const ADD_OTHER_WORKSPACE = "This person is already a member of another workspace: an operator adds them.";

/** The workspace's record read afresh (the 30-second copy is dropped first), or null when the registry has no such workspace. A list
 * that cannot be read is no answer: this refuses (503, in the caller's words) instead of handing back the copy it had, which a write
 * made from it would then take for the roster. */
async function freshTenantByKey(key: string, unavailable: string): Promise<Tenant | null> {
  return (await readWorkspacesNow(unavailable)).byKey.get(key) ?? null;
}

// What puts a person on a workspace's roster or takes them off it (a first sign-in, Add, Remove) takes turns per workspace: Strapi has
// no "append", so each write is the whole list, and two that read it together would drop one of them. People who sign in for the first
// time at the same moment (an organisation's first morning with single sign-on) are the case that is met.
const rosterTurns = new Map<string, Promise<unknown>>();

/** Makes `email` listed (with `listed` false: not listed) on the workspace's roster as the roster is now, never as the copy a request
 * began with: that can be half a minute old, and writing it back would drop whoever was removed, or listed, since. Those in this
 * process take turns, and each write is read back: an entry that another process's write dropped is written again (three times at
 * most, then this refuses, 503). Nothing is written from a roster that could not be read. */
async function settleRoster(key: string, email: string, listed: boolean, unavailable: string): Promise<void> {
  const turn = (rosterTurns.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    for (let writes = 0; ; writes++) {
      const current = await freshTenantByKey(key, unavailable);
      if (!current) throw new CmsError("Unknown workspace", 404);
      const roster = current.adminEmails || [];
      if (rosterHas(roster, email) === listed) return;
      if (writes === 3) throw new CmsError(unavailable, 503);
      const adminEmails = listed ? [...roster, email] : roster.filter((e) => String(e).toLowerCase() !== email);
      await tenantStore().entries.update(TENANT_UID, current.documentId ?? current.id, { adminEmails });
    }
  });
  rosterTurns.set(key, turn);
  try { await turn; } finally { if (rosterTurns.get(key) === turn) rosterTurns.delete(key); }
}
function listOnRoster(key: string, email: string, unavailable = "The workspace list cannot be read."): Promise<void> {
  return settleRoster(key, email, true, unavailable);
}
function unlistFromRoster(key: string, email: string, unavailable = "The workspace list cannot be read."): Promise<void> {
  return settleRoster(key, email, false, unavailable);
}

/** Bringing a person webx-control keeps into Strapi (a place on the roster, an engine account) is not for an address another workspace
 * lists, unless this workspace lists it already: Strapi gives an address one account, and Studio one workspace (the last roster that
 * lists it), so doing it here would take the person from the workspace that has them. Asked before anything is written, by every
 * route that does it: Add, and a role change for a person made on the spot (webx-control's own sign-in makes members that Strapi has
 * not heard of). An operator lists such a person (409). */
async function assertNotAnotherWorkspacesAddress(target: Tenant, email: string, opts: { accountsAsked?: boolean } = {}): Promise<void> {
  if (rosterHas(target.adminEmails, email)) return;
  if (await listedByAnotherWorkspace(email, target.key)) {
    throw new CmsError(ADD_OTHER_WORKSPACE, 409);
  }
  // and an account that is the engine's own (an operator's, the scheduler's) is on no roster by design: listing its address here would
  // narrow it to this workspace. (Only these, not every account no roster lists: a person whose Add or role change stopped half way has
  // one, and the next try finishes it. Add asks for the others itself, which is what `accountsAsked` says it did.)
  if (opts.accountsAsked) return;
  const holder = await withEngineAdapter("strapi", (a) => a.auth.findUserByEmail(email)).catch(() => { throw new CmsError("The account list cannot be read.", 503); });
  if (holder && holder.roles.some(isEngineSuperRole)) throw new CmsError(ADD_OTHER_WORKSPACE, 409);
}

/** The questions Add asks of an address this workspace does not list, before it makes anyone: does another workspace list it, and does the
 * engine hold an account for it that nobody lists. Either is somebody's, and the answer is the same words (sign-up's too: SIGN_UP_TAKEN).
 * A list or an account list that cannot be read is no answer: 503, so that no account is made on a guess. */
async function assertAddressIsNobodyElses(address: string, tenantKey: string): Promise<void> {
  if (await listedByAnotherWorkspace(address, tenantKey)) throw new CmsError(ADD_OTHER_WORKSPACE, 409);
  const holder = await withEngineAdapter("strapi", (a) => a.auth.findUserByEmail(address)).catch(() => { throw new CmsError("The account list cannot be read.", 503); });
  if (holder) throw new CmsError(ADD_OTHER_WORKSPACE, 409);
}

// ---------- Billing (Stripe) ----------
// app/api/webhooks/stripe/route.ts's own writer — deliberately bypasses
// governed.update entirely, the same way the signup flow bypasses
// governed.create (see resolveEffectiveTenant's own signup path): this is a
// system-initiated write with no caller to check permissions for, not a
// request a human or the Agent made. Threading it through governed.update
// would hit assertBookkeepingWriteAllowed's lockedTenantFields guard, which
// exists specifically to block a CALLER from setting these exact fields —
// applying that guard here would make it impossible for the webhook to ever
// do its job. Same strapiBookkeeping (scheduler-credential) pattern the SSO
// config writer above already uses for the identical "webx-studio itself
// writes tenant fields no client should" shape.
export type StripeTenantFields = Partial<Pick<Tenant, "plan" | "subscriptionStatus" | "stripeCustomerId" | "stripeSubscriptionId" | "stripePriceId">>;
export async function applyStripeWebhookUpdate(by: { tenantKey?: string; stripeCustomerId?: string }, fields: StripeTenantFields): Promise<Tenant | null> {
  let target: Tenant | null = by.tenantKey ? await resolveTenantByKey(by.tenantKey) : null;
  if (!target && by.stripeCustomerId) {
    const { data } = await strapiBookkeeping(() =>
      tenantStore().entries.list<any>(TENANT_UID, { pageSize: 1, filter: [{ field: "stripeCustomerId", op: "eq", value: by.stripeCustomerId! }] })
    );
    const t = data[0];
    if (t) target = { key: t.key, id: t.id, documentId: t.documentId };
  }
  if (!target) return null;
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, target!.documentId ?? target!.id, fields));
  invalidateTenantCache();
  const actor: CurrentUser = { id: "stripe-webhook", email: "billing@system", roles: [], isSuperAdmin: true };
  await writeAudit("billing_webhook", TENANT_UID, target.documentId ?? target.id, actor, target.key);
  return target;
}
/** True the first time this exact Stripe event.id is seen; false once it's
 * been claimed before. Stripe redelivers events (including out of order) —
 * this is the idempotency gate app/api/webhooks/stripe/route.ts checks
 * before running any side effect, backed by a real unique DB constraint
 * (eventId) rather than an in-memory set, so it survives a restart or
 * multiple instances. A genuinely unrelated failure (Strapi unreachable,
 * not a duplicate) is NOT swallowed here — it rethrows, so the route
 * responds 500 and Stripe's own retry logic redelivers later, instead of
 * silently treating "couldn't check" the same as "already handled." Only a
 * write that looks like the real unique-constraint conflict (status 400,
 * "unique" in the message — Strapi's own validation-error shape for this)
 * is treated as "already claimed." */
export async function claimStripeEvent(eventId: string, type: string): Promise<boolean> {
  try {
    await strapiBookkeeping(() => strapiAdapter.entries.create(STRIPE_EVENT_UID, { eventId, type, receivedAt: new Date().toISOString() }));
    return true;
  } catch (e) {
    if (e instanceof CmsError && e.status === 400 && /unique/i.test(e.message)) return false;
    throw e;
  }
}
/** Flips a claimed event's row to resolved:true once its tenant update has
 * actually been applied — a row left at its default resolved:false (never
 * called here) means the event was claimed but couldn't be matched to any
 * tenant (neither metadata.tenantKey nor a stripeCustomerId lookup found
 * one), kept for operator visibility into a real misconfiguration. The
 * route returns 200 to Stripe either way so an unresolvable event doesn't
 * sit retrying forever — this is a diagnostics trail, not a retry gate. */
export async function markStripeEventResolved(eventId: string): Promise<void> {
  try {
    const { data } = await strapiBookkeeping(() => strapiAdapter.entries.list<any>(STRIPE_EVENT_UID, { pageSize: 1, filter: [{ field: "eventId", op: "eq", value: eventId }] }));
    const row = data[0];
    if (row) await strapiBookkeeping(() => strapiAdapter.entries.update(STRIPE_EVENT_UID, row.documentId ?? row.id, { resolved: true }));
  } catch { /* best-effort diagnostics only — never let this fail the webhook response */ }
}

/** The logged-in admin's own tenant (name/brand included) — used by
 * app/(app)/layout.tsx to show a WordPress-session admin's real org instead
 * of a generic placeholder (Phase 6; WordPress sessions have no Strapi
 * console/context endpoint of their own to ask). Null for an unscoped/super
 * admin, same as resolveEffectiveTenant. */
export async function resolveMyTenant(): Promise<Tenant | null> {
  const user = await currentUser();
  if (!user?.email) return null;
  return resolveEffectiveTenant(user.email);
}

/** The workspace a request from the signed-in caller works on, by the rule every per-workspace call here follows
 * (assertCanActOnTenant): a caller with a workspace of their own gets it, and naming another one is refused with 403;
 * an unscoped caller gets the one they name, or null when they name none. 401 without a signed-in caller. */
export async function resolveRequestTenantKey(requested?: string): Promise<string | null> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  if (requested) assertCanActOnTenant(eff, requested);
  return eff ? eff.key : requested || null;
}

/** The Status page's "Rebuild now" button — any authenticated admin can
 * force one, engine-agnostic and not tenant-scoped (a rebuild regenerates
 * the whole public site, same as an automatic publish-triggered one would).
 * Audited like every other governed write; skipped when the build didn't
 * actually start (already running — see forceRebuildNow's own reasoning),
 * so a queued-not-started click doesn't leave a misleading audit row. */
export async function rebuildPublicSiteNow(): Promise<{ started: boolean; reason?: string }> {
  const user = await requireUser();
  const result = forceRebuildNow();
  if (result.started) await writeAudit("rebuild_public_site", "public-site", null, user, null);
  return result;
}

export async function publicSiteStatus(): Promise<{ building: boolean; lastBuiltAt: string | null; lastError: string | null }> {
  await requireUser();
  return getPublicSiteBuildStatus();
}

/** Every workspace the caller can act on — unscoped/super admin sees all of
 * them, a workspace-scoped admin sees just their own. Deliberately includes
 * WordPress-engine tenants regardless of the caller's own session engine
 * (unlike the sidebar switcher's /api/console/context, which excludes them
 * because a Strapi session genuinely can't edit WordPress CONTENT through
 * activeAdapter() — see that endpoint's own comment). Users & Roles has no
 * such restriction: governed.auth.* already resolves the right engine and
 * service credential per tenant regardless of the caller's session, so this
 * is what lets the Users & Roles page reach a WordPress workspace that the
 * sidebar itself won't switch to. */
export async function listManageableTenants(): Promise<{ key: string; name?: string; engine: "strapi" | "wordpress" }[]> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  const { byKey } = await refreshTenantCache();
  const all = [...byKey.values()];
  const list = eff ? all.filter((t) => t.key === eff.key) : all;
  return list
    .map((t) => ({ key: t.key, name: t.name, engine: (t.engine || "strapi") as "strapi" | "wordpress" }))
    .sort((a, b) => (a.name || a.key).localeCompare(b.name || b.key));
}

function slugifyOrgKey(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9ก-๙]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

/** Self-serve, fully public signup — no existing account or admin
 * intervention required (see webx-studio/app/signup). Always creates a
 * Strapi-engine, free-plan tenant: a WordPress-engine one needs a real
 * WordPress admin account provisioned by hand (see NewWorkspace.tsx's own
 * note), never something an anonymous request should trigger itself.
 *
 * The new user gets Strapi's "Editor" role, never "Super Admin" — tenant
 * scoping comes entirely from adminEmails/resolveEffectiveTenant, not from
 * the Strapi role itself, so granting Super Admin here would hand every
 * self-serve signup unscoped access to every OTHER tenant too.
 *
 * No email verification: consistent with the rest of this app (see
 * genPassword.ts / the "show once" temp-password flow) — nothing here ever
 * configures SMTP, so this doesn't invent a one-off exception to that. */
export async function selfServeSignup(input: {
  orgName: string; key?: string; firstname: string; lastname: string; email: string; password: string;
}): Promise<{ token: string; refresh: string | null }> {
  const orgName = input.orgName?.trim();
  const key = slugifyOrgKey(input.key || input.orgName || "");
  const email = input.email?.trim().toLowerCase();
  if (!orgName || !key) throw new CmsError("A workspace name is required", 400);
  if (!input.firstname?.trim()) throw new CmsError("Your name is required", 400);
  if (!email || !email.includes("@")) throw new CmsError("A valid email is required", 400);
  // the engine's own rule for a password, which it applies only once the account exists: asked here, before anything is made for it
  const weak = passwordProblem(input.password);
  if (weak) throw new CmsError(weak, 400);

  if (await resolveTenantByKey(key)) throw new CmsError("That workspace name is already taken", 409);
  // an address a workspace lists is that workspace's, with or without an engine account yet, and nothing here proves the address is the
  // visitor's: the first to ask for an account for it must not be a stranger
  if (await listedByAnotherWorkspace(email, "", "Signup is temporarily unavailable")) throw new CmsError(SIGN_UP_TAKEN, 409);

  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("Signup is temporarily unavailable", 500);

  return withServiceToken(token, async () => {
    // an address that has an engine account nobody lists is as much somebody's as one a roster lists, and is told alike (nobody can
    // tell which it was by asking); asked before any record is made, so that nothing is written and taken back
    const holder = await strapiAdapter.auth.findUserByEmail(email).catch(() => { throw new CmsError("Signup is temporarily unavailable", 503); });
    if (holder) throw new CmsError(SIGN_UP_TAKEN, 409);
    const roles = await strapiAdapter.auth.listRoles();
    const editorRole = editorRoleOf(roles); // never the engine's first role: that is its Super Admin
    if (!editorRole) throw new CmsError("Signup is temporarily unavailable", 500);

    let tenant: any;
    try {
      tenant = await tenantStore().entries.create(TENANT_UID, {
        key, name: orgName, active: true, plan: "free", seats: 3, subscriptionStatus: "active",
        adminEmails: [email], engine: "strapi",
        brand: { orgName: { th: orgName, en: orgName } },
      });
    } catch {
      throw new CmsError("That workspace name is already taken", 409);
    }

    try {
      await strapiAdapter.auth.create({
        email, firstname: input.firstname.trim(), lastname: (input.lastname || "").trim(),
        roleId: editorRole.id, password: input.password,
      });
    } catch (e) {
      // A workspace with no real admin account behind it is worse than no
      // workspace at all — don't leave the orphan around.
      await tenantStore().entries.remove(TENANT_UID, tenant.documentId ?? tenant.id).catch(() => {});
      throw e;
    }

    invalidateTenantCache();
    const actor: CurrentUser = { id: "signup", email, roles: [], isSuperAdmin: false };
    await writeAudit("signup", TENANT_UID, tenant.documentId ?? tenant.id, actor, key);

    const login = await strapiLogin(email, input.password);
    if (!login.ok) throw new CmsError("Account created, but automatic sign-in failed — please log in.", 500);
    return { token: login.token, refresh: login.refresh ?? null };
  });
}

// ---------- MFA (real, per-user) ----------
// Unlike strapi-cms's utils/mfa.ts + middlewares/admin-mfa.ts (a single
// shared demo secret gating Strapi's native /admin surface — see
// lib/totp.ts's own header comment), this is wired into webx-studio's
// actual login path with a real secret per admin.

/** Throws (never returns null-for-failure) when the lookup itself couldn't
 * be performed — scheduler credential unavailable, or the Strapi call
 * erroring — so a caller can tell "genuinely not enrolled" (null result)
 * apart from "couldn't check." A transient failure here (Strapi briefly
 * down, or the admin-login rate limiter) must not read as "not enrolled":
 * isMfaEnabled() below would return false and /api/auth/login would let a
 * fully MFA-enrolled admin straight in on password alone, with nothing
 * logged. */
async function findMfaRow(email: string): Promise<any | null> {
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("MFA lookup temporarily unavailable", 503);
  return withServiceToken(token, async () => {
    const { data } = await strapiAdapter.entries.list<any>(MFA_ENROLLMENT_UID, {
      filter: [{ field: "adminEmail", op: "eq", value: email.toLowerCase() }], pageSize: 1,
    });
    return data[0] ?? null;
  });
}

/** Called by the login route BEFORE issuing a session — true only for a
 * user who has completed enrollment (confirmMfaEnrollment below), so MFA is
 * opt-in per admin, not a mandatory global gate. Throws (doesn't swallow)
 * when the enrollment lookup itself fails — see findMfaRow's own comment;
 * the login route must treat that as "refuse to sign in," not "no MFA." */
export async function isMfaEnabled(email: string): Promise<boolean> {
  const row = await findMfaRow(email);
  return Boolean(row?.enabled);
}

export async function mfaEnrollmentStatus(): Promise<{ enabled: boolean; via?: "control"; recoveryCodesLeft?: number }> {
  // C4 step 7: a person signed in through webx-control has their second factor there (step 4), and switches it off with a code
  const cs = await controlSessionOrRefuse();
  if (cs) {
    const st = await viaBroker((b) => b.mfa(cs.token, "status"));
    return { enabled: Boolean(st?.enrolled), via: "control", recoveryCodesLeft: Number(st?.recoveryCodesLeft ?? 0) };
  }
  const user = await requireUser();
  if (!user.email) return { enabled: false };
  return { enabled: await isMfaEnabled(user.email) };
}

/** Compliance dashboard's "Security" dimension — real MFA adoption across a
 * workspace's admin roster (adminEmails), not a hardcoded pass. Same
 * scoping rule as every other per-tenant governed call: a workspace admin
 * can only see their own workspace's number, an unscoped admin can see any. */
export async function complianceSecuritySignal(tenantKey: string): Promise<{ totalAdmins: number; mfaEnabledCount: number; mfaAdoptionPct: number }> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  // C4 step 7: webx-control's members, and their second factors there
  if (await switchedMode(tenantKey)) {
    const members = (await viaBroker((b) => b.members(tenantKey))).filter((m) => !m.disabled);
    const enrolled = members.filter((m) => m.mfaEnrolled).length;
    return { totalAdmins: members.length, mfaEnabledCount: enrolled, mfaAdoptionPct: members.length ? Math.round((enrolled / members.length) * 100) : 100 };
  }
  const emails = target.adminEmails || [];
  const flags = await Promise.all(emails.map((e) => isMfaEnabled(e).catch(() => false)));
  const mfaEnabledCount = flags.filter(Boolean).length;
  return { totalAdmins: emails.length, mfaEnabledCount, mfaAdoptionPct: emails.length ? Math.round((mfaEnabledCount / emails.length) * 100) : 100 };
}

// ---------- SSO (Keycloak/OIDC) ----------
// Strapi CE has no native admin SSO (see webx-studio/README.md) — a
// Keycloak-authenticated identity still needs a real Strapi admin session
// underneath. Bridged via JIT shadow-credential provisioning: the first SSO
// login for an email creates a real Strapi admin account (same auth.create()
// call as selfServeSignup) with a machine-generated password that's
// encrypted and stored here, so later SSO logins can silently re-authenticate
// to Strapi without a human ever seeing that password. SSO logins never call
// isMfaEnabled — the IdP is the trust boundary once SSO is configured.

async function findSsoCredentialRow(email: string, o: { strict?: boolean } = {}): Promise<any | null> {
  const token = await schedulerStrapiToken();
  // `strict`: for a question whose answer must not be "no" when the store cannot be asked (passwordSessionEnds): it throws instead
  if (!token) { if (o.strict) throw new CmsError(RULE_MESSAGES.recordsUnreadable, 503); return null; }
  return withServiceToken(token, async () => {
    const { data } = await strapiAdapter.entries.list<any>(SSO_CREDENTIAL_UID, {
      filter: [{ field: "adminEmail", op: "eq", value: email.toLowerCase() }], pageSize: 1,
    });
    return data[0] ?? null;
  });
}

/** The single sign-on records of an account that has just been deleted from the engine. Left behind, they would say a single sign-on
 * account exists for a person who has none, which is what the sign-on rules go by (and a person added again would find a record whose
 * account is gone). */
async function forgetSsoCredential(email: string): Promise<void> {
  const token = await schedulerStrapiToken();
  if (!token) return;
  await withServiceToken(token, async () => {
    const { data } = await strapiAdapter.entries.list<any>(SSO_CREDENTIAL_UID, {
      filter: [{ field: "adminEmail", op: "eq", value: email.toLowerCase() }], pageSize: 5,
    });
    for (const row of data) await strapiAdapter.entries.remove(SSO_CREDENTIAL_UID, row.documentId ?? row.id);
  });
}

/** Settings-page read — never returns the client secret itself, only
 * whether one is on file. */
export type SsoConfigView = {
  enabled: boolean; issuerUrl?: string; clientId?: string; realm?: string; hasSecret: boolean;
  /** C4 step 7: "control" when webx-control keeps the workspace's sign-in; then also its mode, the address to register at the
   * provider, and what an administrator may set there */
  managedBy?: "control"; mode?: "both" | "control"; callbackPath?: string; allowJit?: boolean; jitRole?: string | null; acceptIdpMfa?: boolean;
  /** Whether this person may save the provider here: the screen offers its Save button only to them (nobody where webx-control keeps it) */
  mayChange: boolean;
};
export async function getTenantSsoConfig(tenantKey: string): Promise<SsoConfigView> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const cs = await controlSettings(tenantKey);
  if (cs) {
    return {
      enabled: true, issuerUrl: cs.issuer ?? undefined, clientId: cs.clientId ?? undefined, hasSecret: cs.hasClientSecret, managedBy: "control",
      mode: cs.mode === "control" ? "control" : "both", callbackPath: `/api/auth/sso/callback/${tenantKey}`, allowJit: cs.allowJit, jitRole: cs.jitRole,
      acceptIdpMfa: cs.acceptIdpMfa, mayChange: false,
    };
  }
  const sso = target.sso || ({} as TenantSso);
  // asked of the checks a save makes itself, so the Save button is offered to those a save lets through and to nobody else
  const mayChange = await lets(async () => {
    await assertControlManager("change the workspace's single sign-on");
    assertAdministrator(caller, eff, "change the provider");
  });
  return { enabled: Boolean(sso.enabled), issuerUrl: sso.issuerUrl, clientId: sso.clientId, realm: sso.realm, hasSecret: Boolean(sso.clientSecretEnc), mayChange };
}

/** Settings-page write. A blank clientSecret means "keep the existing
 * one" — it's never round-tripped back to the browser to be edited. */
export async function saveTenantSsoConfig(tenantKey: string, input: {
  enabled: boolean; issuerUrl?: string; clientId?: string; clientSecret?: string; realm?: string;
}): Promise<void> {
  await assertControlManager("change the workspace's single sign-on");
  assertNotActing("change single sign-on");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  // E2: the record as it is now, not as the 30-second copy last saw it: this writes the whole of `sso` back, and an older copy would
  // undo what another save (the sign-on rules, or this screen on another instance) just did
  invalidateTenantCache();
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  // C4 step 7: where webx-control keeps the workspace's sign-in, its provider is an operator's there. An administrator who picks
  // the provider and adds an existing account could have the provider vouch for that person and act as them (their second factor, their
  // codes); a provider set wrong locks every administrator out. Strapi's own SSO settings are left untouched, for a rollback
  if (await switchedMode(tenantKey)) {
    throw new CmsError("This workspace signs in through webx-control: its provider is set by an operator there.", 409);
  }
  // E2: in every workspace its provider is its administrators' to change, not any member's (see assertAdministrator)
  assertAdministrator(caller, eff, "change the provider");
  // E2: while single sign-on is required, the provider is not changed or switched off from this screen (a typo there would lock
  // everyone out, and whoever made it would find out only when their own session ended): the requirement is turned off first
  if (providerChangeBlocked(target.sso, input, requireInForce(target.sso))) throw new CmsError(RULE_MESSAGES.providerLocked, 409);
  if (input.enabled) {
    if (!input.issuerUrl || !input.clientId) throw new CmsError("Issuer URL and Client ID are required to enable SSO", 400);
    try { new URL(input.issuerUrl); } catch { throw new CmsError("Issuer URL must be a valid URL", 400); }
    if (issuerIsDiscoveryAddress(input.issuerUrl)) throw new CmsError("The issuer URL is the provider's own address, not its /.well-known/ document", 400);
    try { await assertIssuerHostIsPublic(input.issuerUrl); }
    catch { throw new CmsError("Issuer URL must not point at an internal/private address", 400); }
    // JIT provisioning only knows how to bridge into a real Strapi admin
    // session (see ssoLogin) — a WordPress-engine tenant's real content
    // isn't reachable through that session at all, so enabling SSO for one
    // would silently produce a broken login rather than a working one.
    if ((target.engine || "strapi") !== "strapi") {
      throw new CmsError("SSO isn't supported yet for a WordPress-engine workspace — it currently only bridges into a Strapi admin session.", 400);
    }
  }
  // E2: the record as it is now, read again after the checks above (a lookup of the provider's address, and webx-control, take time):
  // `sso` is written back whole, and what another save did meanwhile (the sign-on rules, or this screen on another instance) is kept
  invalidateTenantCache();
  const now = await resolveTenantByKey(tenantKey);
  if (!now) throw new CmsError("Unknown workspace", 404);
  // decided again on the record as it is now: the requirement turned on while the lookups above ran counts
  if (providerChangeBlocked(now.sso, input, requireInForce(now.sso))) throw new CmsError(RULE_MESSAGES.providerLocked, 409);
  const existing = now.sso || ({} as TenantSso);
  // E2: the sign-on rules are not this screen's, and stay as they were. One exception: a requirement saved while the provider was
  // off or unfinished (so not in force) is dropped here, so it cannot come back by itself when the provider is switched on again,
  // with nobody there who has signed in with it.
  const rules: Pick<TenantSso, "requireSso" | "autoCreate"> = {};
  if (existing.autoCreate !== undefined) rules.autoCreate = existing.autoCreate;
  const droppedRequire = existing.requireSso === true && !requireInForce(existing);
  if (existing.requireSso !== undefined) rules.requireSso = droppedRequire ? false : existing.requireSso;
  const sso: TenantSso = {
    enabled: Boolean(input.enabled),
    issuerUrl: input.issuerUrl ?? existing.issuerUrl,
    clientId: input.clientId ?? existing.clientId,
    realm: input.realm ?? existing.realm,
    clientSecretEnc: input.clientSecret ? encrypt(input.clientSecret) : existing.clientSecretEnc,
    ...rules,
  };
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, now.documentId ?? now.id, { sso }));
  invalidateTenantCache();
  await writeAudit("sso_config_update", TENANT_UID, now.documentId ?? now.id, caller, tenantKey);
  if (droppedRequire) await writeAudit(RULE_ACTIONS.requireSso.off, TENANT_UID, now.documentId ?? now.id, caller, tenantKey);
}

/** A fingerprint of the provider settings a single sign-on works with: issuer, client, realm and the secret as it is stored (its
 * ciphertext, so there is no secret in it, and a new secret is a new fingerprint). A person's record keeps, for each workspace, the
 * one their latest sign-in through it completed with (`provedWith`, see rememberSignedIn); the requirement is turned on only by
 * someone whose is the one of the settings now (canRequireSso). */
export function providerFingerprint(sso: TenantSso | null | undefined): string {
  const parts = [sso?.issuerUrl ?? "", sso?.clientId ?? "", sso?.realm ?? "", sso?.clientSecretEnc ?? ""];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

/** Whether "Require single sign-on" holds: it is on, the provider is on and complete (signOnRules.requireSsoInForce), and the
 * provider's secret can be read. A secret that does not decrypt (the encryption key was lost or changed) leaves a provider that is
 * complete on paper and signs nobody in, so the requirement sleeps there like it does for a provider that is off: passwords work,
 * the provider can be put right, and people can be added and removed without the requirement's checks. */
function requireInForce(sso: TenantSso | null | undefined): boolean {
  if (!requireSsoInForce(sso)) return false;
  try { decrypt(sso!.clientSecretEnc!); return true; } catch { return false; }
}

/** This person has just completed a sign-in through workspace `workspaceKey`'s provider, with the settings named by `fingerprint`:
 * written on their own record, under that workspace (one account serves every workspace they sign in to, and a sign-in through one
 * proves nothing about another), which nobody else writes (the workspace's record is written by its administrators' saves, and a
 * write there from a sign-in could undo one of them), so that the requirement can be turned on only by someone who is known to get in
 * with the provider as it is now. Best effort: nobody is refused for it, and nothing is written when the record already says so
 * within the hour, which is the usual case. */
async function rememberSignedIn(row: any, workspaceKey: string, fingerprint: string): Promise<void> {
  if (!row) return;
  const proofs = proofsOf(row.provedWith);
  const now = Date.now();
  if (proofHolds(row.provedWith, workspaceKey, fingerprint, PROOF_REFRESH_MS, now)) return;
  await strapiAdapter.entries.update(SSO_CREDENTIAL_UID, row.documentId ?? row.id, {
    provedWith: { ...proofs, [workspaceKey]: { fp: fingerprint, at: new Date(now).toISOString() } },
  });
}

/** Whether a person's single sign-on record is for the engine account that exists now. It names that account's number: a record left
 * from an account that was deleted in the engine's own admin and made again names the old one, and says nothing of the new. A record
 * that names no account is not held against anyone. */
function recordIsFor(row: any, accountId: unknown): boolean {
  const named = row?.strapiUserId;
  if (named === undefined || named === null || String(named) === "") return true;
  return accountId !== undefined && accountId !== null && String(named) === String(accountId);
}

/** Whether this person can sign in through this workspace's single sign-on and may change its rules: the kind of person the requirement
 * must always leave one of. Their record is for the account that exists now, it says that a sign-in through this workspace's provider,
 * as it is saved now, completed (not that long ago: it is shown that they get in, not that they got in once), their account is
 * active (an account the provider no longer lists is switched off, and stays on the roster), and they are an administrator. When
 * the records cannot be read the answer is an error, not "no": the person asking is told so and nobody is let believe they are the
 * last. */
async function isSsoAdministrator(email: string, workspace: Tenant): Promise<boolean> {
  let row: any = null;
  let account: Awaited<ReturnType<CmsAdapter["auth"]["findUserByEmail"]>> = null;
  try {
    row = await findSsoCredentialRow(email, { strict: true });
    if (row) account = await withEngineAdapter("strapi", (a) => a.auth.findUserByEmail(email));
  } catch { throw new CmsError(RULE_MESSAGES.recordsUnreadable, 503); }
  if (!row || !account || account.isActive === false || !recordIsFor(row, account.id)) return false;
  if (!proofHolds(row.provedWith, workspace.key, providerFingerprint(workspace.sso))) return false;
  return mayChangeSignOnRules({ email, roles: account.roles, isSuperAdmin: account.roles.includes("Super Admin") }, workspace);
}

/** E2: adding people, removing people, changing the provider and changing a custom role are for a workspace's administrators in every
 * workspace: those who may change the sign-on rules (signOnRules.mayChangeSignOnRules). Anyone else, "the lowest role" for a person
 * made on the spot (an Author) included, can neither add an Editor nor set a provider of their own. A custom role is what says who
 * counts as an administrator (a member who holds one is not), so changing one is an administrator's too. Where webx-control keeps a
 * workspace's people, `managerOf` asks the same of the
 * session, and its provider is an operator's. */
function assertAdministrator(caller: CurrentUser, eff: Tenant | null, what: string): void {
  if (!mayChangeSignOnRules(caller, eff)) throw new CmsError(`Only a workspace administrator can ${what}.`, 403);
}

/** Whether a check lets this caller through: a refusal (403) is the answer no, and any other failure is not an answer, so it is
 * thrown on. What the screens ask before they offer a button, with the very checks the button's action makes. (Exported for the
 * tests, which ask it what it answers to each.) */
export async function lets(check: () => void | Promise<void>): Promise<boolean> {
  try { await check(); return true; }
  catch (e) { if (e instanceof CmsError && e.status === 403) return false; throw e; }
}

/** What the administrators' other actions ask (what a workspace pays for, how its agent is set): the very answer adding a person gives
 * (assertAdministrator, which is signOnRules.mayChangeSignOnRules), so a workspace has one definition of its administrators. Where
 * webx-control keeps the workspace's people, its own check of a session it made decides (managerOf, D22), and whoever got in with the
 * engine's own sign-in is told to sign in with their organisation's account (`onOwnSignIn` hears that this, and not their role, is
 * what stands in the way); elsewhere the session must also pass assertControlManager, as the people actions do. A background job is
 * never an administrator. */
async function assertWorkspaceAdministrator(
  caller: CurrentUser, eff: Tenant | null, tenantKey: string | null, what: string, onOwnSignIn?: () => void,
): Promise<void> {
  assertNotActing(what);
  if (tenantKey && (await switchedMode(tenantKey))) {
    if (!(await controlSessionOrRefuse())) onOwnSignIn?.();
    await managerOf(tenantKey, what);
    return;
  }
  await assertControlManager(what);
  assertAdministrator(caller, eff, what);
}

/** What a screen is told before it offers one of those actions: whether this person may take it (the checks it makes itself, not a copy
 * of them), and when they may not, whether it is the way they signed in that stands in the way (`why: "sign-in"`). */
export type AdministratorAccess = { mayChange: boolean; why?: "sign-in" };
async function administratorAccess(caller: CurrentUser, eff: Tenant | null, tenantKey: string | null, what: string): Promise<AdministratorAccess> {
  let ownSignIn = false;
  const mayChange = await lets(() => assertWorkspaceAdministrator(caller, eff, tenantKey, what, () => { ownSignIn = true; }));
  return !mayChange && ownSignIn ? { mayChange, why: "sign-in" } : { mayChange };
}
/** The same, for a read that must still be answered when the check itself cannot be made (webx-control cannot be asked, say): the answer
 * is then left out, the screen offers the action, and the server decides at the click. */
async function administratorAccessIfKnown(caller: CurrentUser, eff: Tenant | null, tenantKey: string | null, what: string): Promise<Partial<AdministratorAccess>> {
  try { return await administratorAccess(caller, eff, tenantKey, what); } catch { return {}; }
}

// ---------- Billing: the administrators' ----------
// Changing the plan, cancelling or resuming the subscription, changing the payment method and reading the invoices (their amounts and
// links) are a workspace's administrators' in every workspace. The routes (app/api/billing) ask
// these after they have found the caller's workspace. The subscription's renewal date is readable by every member (the plan card
// shows it to all), and carries this answer, which is what the Billing screen goes by to leave the buttons out.

/** The billing routes' check (403 with the sentence "Only a workspace administrator can <what>."). */
export async function assertBillingAdministrator(caller: CurrentUser, eff: Tenant | null, what: string): Promise<void> {
  await assertWorkspaceAdministrator(caller, eff, eff?.key ?? null, what);
}
/** What the Billing screen is told, with the subscription's answer. */
export async function billingAccess(caller: CurrentUser, eff: Tenant | null): Promise<Partial<AdministratorAccess>> {
  return administratorAccessIfKnown(caller, eff, eff?.key ?? null, "change the plan");
}

// ---------- Sign-on rules (E2): "Require single sign-on" and "Create accounts at first sign-in" ----------
// Kept in the workspace's `sso` settings (lib/cms/signOnRules.ts has the rules and says why), both off until an administrator turns them
// on. A workspace that signs in through webx-control (C4) keeps how it signs in there, and these are not Studio's to set for it: it
// shows what webx-control says (its mode "control" refuses passwords altogether; its "making people on the spot" is the operator's).

/** The most people whose single sign-on accounts the screen counts: each is a question to the engine (the filter has no "any of"), asked
 * every time the card is opened while the requirement is off, so a big roster would make the screen slow and load the engine. A bigger
 * one is shown without the number; the question before turning the requirement on warns everybody that passwords stop working. */
const PEOPLE_COUNT_LIMIT = 300;
/** How many of these people have no single sign-on account (asked eight at a time; a lookup that fails is not counted against them), or
 * undefined when there are too many to ask about. */
async function peopleWithoutSsoAccount(roster: string[]): Promise<number | undefined> {
  if (roster.length > PEOPLE_COUNT_LIMIT) return undefined;
  let without = 0;
  for (let i = 0; i < roster.length; i += 8) {
    const has = await Promise.all(roster.slice(i, i + 8).map((e) => findSsoCredentialRow(e).then(Boolean, () => true)));
    without += has.filter((h) => !h).length;
  }
  return without;
}

export async function getSignOnRules(tenantKey: string): Promise<SignOnRulesView> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const cs = await controlSettings(tenantKey);
  if (cs) {
    const mode = cs.mode === "control" ? "control" : "both";
    return {
      requireSso: mode === "control", requireSsoInForce: mode === "control", autoCreate: Boolean(cs.allowJit), autoCreateAsBefore: false,
      ssoEnabled: Boolean(cs.issuer && cs.clientId), mayChange: false, mayRequire: { ok: false, reason: "control" },
      managedBy: "control", mode, allowJit: cs.allowJit, jitRole: cs.jitRole,
    };
  }
  const sso = target.sso;
  const mayChange = mayChangeSignOnRules(caller, eff);
  let mayRequire: SignOnRulesView["mayRequire"];
  if (!mayChange) mayRequire = { ok: false, reason: "not_admin" };
  else {
    const onRoster = Boolean(caller.email) && (target.adminEmails || []).some((e) => e.toLowerCase() === caller.email!.toLowerCase());
    // the person's own single sign-on account, asked only when the answer can matter
    const row = ssoIsUsable(sso) && onRoster && caller.email ? await findSsoCredentialRow(caller.email).catch(() => null) : null;
    const account = row && recordIsFor(row, caller.id) ? row : null;
    const verdict = canRequireSso({ settings: sso, engine: target.engine, tenantKey, callerOnRoster: onRoster, callerAccount: account, fingerprint: providerFingerprint(sso) });
    mayRequire = verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
  }
  // what turning the requirement on would do to the people who have only a password: told to the one who may do it, before they do
  const peopleWithoutSso = mayChange && ssoIsUsable(sso) && sso?.requireSso !== true ? await peopleWithoutSsoAccount(target.adminEmails || []) : undefined;
  return {
    requireSso: sso?.requireSso === true, requireSsoInForce: requireInForce(sso),
    autoCreate: autoCreateShown(sso), autoCreateAsBefore: autoCreateOf(sso) === "as_before" && ssoIsUsable(sso),
    ssoEnabled: ssoIsUsable(sso), mayChange, mayRequire, ...(peopleWithoutSso !== undefined ? { peopleWithoutSso } : {}),
  };
}

/** Changes one or both switches; what is left out stays as it was. */
export async function saveSignOnRules(tenantKey: string, input: { requireSso?: unknown; autoCreate?: unknown }): Promise<SignOnRulesView> {
  await assertControlManager("change the workspace's sign-on rules");
  assertNotActing("change the sign-on rules");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  // the record as it is now (see saveTenantSsoConfig): `sso` is written back whole
  invalidateTenantCache();
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  for (const k of ["requireSso", "autoCreate"] as const) {
    if (input[k] !== undefined && typeof input[k] !== "boolean") throw new CmsError(`${k} must be true or false`, 400);
  }
  const wantRequire = input.requireSso as boolean | undefined, wantAuto = input.autoCreate as boolean | undefined;
  if (wantRequire === undefined && wantAuto === undefined) throw new CmsError("Nothing to change", 400);
  if (await switchedMode(tenantKey)) throw new CmsError(RULE_MESSAGES.control, 409);
  if (!mayChangeSignOnRules(caller, eff)) throw new CmsError(RULE_MESSAGES.notAdmin, 403);

  // the caller's own single sign-on account is asked before the record is read again, so that only the write sits after that read;
  // an operator, on no roster, has none to ask for
  const listed = (e: string | undefined, t: Tenant) => Boolean(e) && (t.adminEmails || []).some((x) => x.toLowerCase() === e!.toLowerCase());
  // (strict: an engine that cannot be asked is a 503 that says so, not "you have not signed in through single sign-on")
  const ownRow = wantRequire === true && caller.email && listed(caller.email, target)
    ? await findSsoCredentialRow(caller.email, { strict: true }).catch(() => { throw new CmsError(RULE_MESSAGES.recordsUnreadable, 503); })
    : null;
  const callerAccount = ownRow && recordIsFor(ownRow, caller.id) ? ownRow : null;
  invalidateTenantCache();
  const now = await resolveTenantByKey(tenantKey);
  if (!now) throw new CmsError("Unknown workspace", 404);
  const existing = now.sso || ({} as TenantSso);
  const next: TenantSso = { ...existing, enabled: Boolean(existing.enabled) };
  const changed: string[] = [];
  if (wantRequire !== undefined && wantRequire !== (existing.requireSso === true)) {
    // turning it off is always allowed (it is the way out); turning it on only for someone who has got in through single sign-on,
    // with the provider's settings as they are now
    if (wantRequire) {
      const onRoster = listed(caller.email, now);
      const verdict = canRequireSso({
        settings: existing, engine: now.engine, tenantKey, callerOnRoster: onRoster, callerAccount: onRoster ? callerAccount : null,
        fingerprint: providerFingerprint(existing),
      });
      if (!verdict.ok) throw new CmsError(verdict.message, verdict.status);
    }
    next.requireSso = wantRequire;
    changed.push(wantRequire ? RULE_ACTIONS.requireSso.on : RULE_ACTIONS.requireSso.off);
  }
  // a first choice counts as a change even when it is what the screen showed: it ends the "as_before" state (an Editor is made)
  if (wantAuto !== undefined && existing.autoCreate !== wantAuto) {
    next.autoCreate = wantAuto;
    changed.push(wantAuto ? RULE_ACTIONS.autoCreate.on : RULE_ACTIONS.autoCreate.off);
  }
  if (changed.length) {
    await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, now.documentId ?? now.id, { sso: next }));
    invalidateTenantCache();
    for (const action of changed) await writeAudit(action, TENANT_UID, now.documentId ?? now.id, caller, tenantKey);
  }
  return getSignOnRules(tenantKey);
}

/** For the password sign-in route, before the password is tried: the key of the workspace that requires single sign-on of this
 * person, or null when they may use a password. Someone on no workspace's roster (the engine's own super admin, an operator) is never
 * refused, which is the second way out (docs/sign-on-rules.md). A workspace that signs in through webx-control is not decided here:
 * its mode is (app/api/auth/login). Throws a 503 when the workspace list has never been read by this process: then nobody is let in
 * by password, as the same route does for webx-control's workspaces (C4 step 6). */
export async function passwordSignInRequiresSso(email: string): Promise<string | null> {
  // not rosterTenantKeyOf: that reads an empty list as one that could not be read, which on an install with no
  // workspace yet would refuse every password sign-in, the first operator's too. Here an empty list that was read is "on no roster";
  // only a list this process has never read is refused (and a later failed read keeps the answer of the last good one).
  const { byEmail, read } = await refreshTenantCache();
  if (!read) throw new CmsError("The workspace list cannot be read.", 503);
  // trimmed as well as lower-cased: the engine may read an address with a space around it as the person's own, and a check that did not
  // would let that spelling past the requirement
  const key = byEmail.get(String(email).trim().toLowerCase())?.key ?? null;
  if (!key) return null;
  const target = await resolveTenantByKey(key);
  if (!requireInForce(target?.sso)) return null;
  // single sign-on is for the Strapi engine only (ssoLogin refuses any other): the requirement is only ever turned on for one, but
  // the field is a plain value, and a workspace that cannot sign in by single sign-on must not be locked out by it
  if ((target?.engine || "strapi") !== "strapi") return null;
  if (await switchedMode(key)) return null;
  return key;
}

/** Whether any workspace this process knows requires single sign-on: the renewal of a session asks it first, so that an install where
 * none does renews with no extra call. False when the list cannot be read. */
export async function someWorkspaceRequiresSso(): Promise<boolean> {
  const { byKey, read } = await refreshTenantCache();
  return read && [...byKey.values()].some((t) => (t.engine || "strapi") === "strapi" && requireInForce(t.sso));
}

/** For the renewal of a session (app/api/auth/refresh): whether it is not renewed, because the person's workspace requires single sign-on
 * and a password could have opened it: the account has no single sign-on credential. An account that has one has a password nobody
 * knows (the machine's), so a session of it can only have come from the provider. A session that is not renewed ends with the access
 * token it has, which is how a password session ends soon after the requirement is turned on and not a day later. Throws as
 * passwordSignInRequiresSso does; the route renews the session when it cannot be decided. */
export async function passwordSessionEnds(email: string, accountId?: unknown): Promise<boolean> {
  if (!(await passwordSignInRequiresSso(email))) return false;
  const row = await findSsoCredentialRow(email, { strict: true });
  // a record left from an account that was deleted and made again with a password is no sign of a single sign-on session
  return !row || (accountId !== undefined && !recordIsFor(row, accountId));
}

/** Server-only variant WITH the decrypted secret — only ever called from
 * the two SSO routes, never browser-reachable. `fingerprint` names the settings it was made from (providerFingerprint): the callback
 * hands it back to ssoLogin, which records that a sign-in worked with exactly those. */
export async function resolveSsoRuntimeConfig(tenantKey: string): Promise<{ issuerUrl: string; clientId: string; clientSecret: string; fingerprint: string } | null> {
  const target = await resolveTenantByKey(tenantKey);
  const sso = target?.sso;
  if (!sso?.enabled || !sso.issuerUrl || !sso.clientId || !sso.clientSecretEnc) return null;
  try { return { issuerUrl: sso.issuerUrl, clientId: sso.clientId, clientSecret: decrypt(sso.clientSecretEnc), fingerprint: providerFingerprint(sso) }; }
  catch { return null; }
}

/** Public pre-login check the login page uses before showing an SSO button
 * — deliberately leaks nothing beyond "is SSO on" + a display label. */
export async function ssoLoginAvailable(tenantKey: string): Promise<{ enabled: boolean; label?: string }> {
  const target = await resolveTenantByKey(tenantKey);
  if (!target?.sso?.enabled) return { enabled: false };
  return { enabled: true, label: target.name };
}

// ---------- MFA enforcement (per-tenant "require MFA") ----------
// Real per-user MFA (isMfaEnabled et al., above) is opt-in and always
// available regardless of tenant. This layer lets a workspace ADMINISTRATOR
// require it — off by default, so an un-configured tenant is unaffected.
// Turning it on starts a grace period for anyone not already
// enrolled: a visible reminder, then the app is blocked (but login and
// enrollment itself always work — see startMfaEnrollment's own comment on
// why a hard lock with no way back in would be wrong here). Skipped entirely
// for an SSO-enabled tenant (the IdP is already the trust boundary — see
// isMfaEnabled's own comment) and for a WordPress-engine session (no TOTP
// enrollment path exists there — the login route only ever checks personal
// MFA for a Strapi login).
const MFA_GRACE_DAYS = 14;
type SecurityFeatures = { mfaRequired?: boolean; mfaRequiredAt?: string };
const securityOf = (t: Pick<Tenant, "features">): SecurityFeatures => (t.features || {}).security || {};

/** What the requirement's read and write both say they are about, so the card is offered to exactly those a save lets through. */
const MFA_REQUIREMENT_WHAT = "change whether the workspace requires a second factor";

/** Settings-page read, for the caller's own workspace. `isAdmin` tells the UI
 * whether to offer the toggle at all: whether this person may change it, answered by the checks a save makes (the card is drawn for
 * no one else). The state it shows is every member's to read. */
export async function getSecuritySettings(): Promise<{ mfaRequired: boolean; mfaRequiredAt: string | null; graceDays: number; isAdmin: boolean; ssoEnabled: boolean; managedBy?: "control" }> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  if (!eff) return { mfaRequired: false, mfaRequiredAt: null, graceDays: MFA_GRACE_DAYS, isAdmin: false, ssoEnabled: false };
  // C4 step 7: webx-control's requirement, which it enforces at sign-in whatever the provider (so not hidden for SSO); only a person
  // signed in through it may manage it there
  const cs = await controlSettings(eff.key);
  if (cs) return { mfaRequired: cs.mfaRequired, mfaRequiredAt: cs.mfaRequiredAt, graceDays: MFA_GRACE_DAYS, isAdmin: caller.manages === true, ssoEnabled: false, managedBy: "control" };
  const sec = securityOf(eff);
  // E2: the one definition of an administrator, the one adding a person asks (assertAdministrator); an Author (made on the spot with
  // the lowest role) is not one
  const isAdmin = await lets(async () => {
    await assertControlManager(MFA_REQUIREMENT_WHAT);
    assertAdministrator(caller, eff, MFA_REQUIREMENT_WHAT);
  });
  return { mfaRequired: Boolean(sec.mfaRequired), mfaRequiredAt: sec.mfaRequiredAt || null, graceDays: MFA_GRACE_DAYS, isAdmin, ssoEnabled: Boolean(eff.sso?.enabled) };
}

/** Settings-page write — a workspace administrator only, by the one definition adding a person, the provider, billing and the
 * agent's settings ask too (assertAdministrator: no custom role, and the engine's Editor role at least, or an operator). Where
 * webx-control keeps the workspace's people it is that session's own check (managerOf). Turning it on starts a fresh
 * MFA_GRACE_DAYS window; it isn't restarted by saving it again while already on. */
export async function saveMfaRequirement(mfaRequired: boolean): Promise<void> {
  await assertControlManager("change whether the workspace requires a second factor");
  assertNotActing("change security settings");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  if (!eff) throw new CmsError("This setting applies inside a workspace.", 403);
  // C4 step 7: webx-control's requirement first; Strapi's in step from the same moment, for "both"'s password sign-in and a rollback
  if (await switchedMode(eff.key)) {
    const cs = await managerOf(eff.key, "change whether the workspace requires a second factor");
    const saved = await viaBroker((b) => b.saveSettings(eff.key, cs.token, { mfaRequired }));
    invalidateTenantCache(); // the row as it is now: what is written back is the whole of `features`
    const row = await resolveTenantByKey(eff.key);
    if (!row) throw new CmsError("Unknown workspace", 404);
    const security: SecurityFeatures = { mfaRequired, mfaRequiredAt: mfaRequired ? saved.mfaRequiredAt ?? new Date().toISOString() : undefined };
    await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, row.documentId ?? row.id, { features: { ...(row.features || {}), security } }));
    invalidateTenantCache();
    await writeAudit(mfaRequired ? "security_mfa_require_enable" : "security_mfa_require_disable", TENANT_UID, row.documentId ?? row.id, caller, eff.key);
    return;
  }
  // E2: someone under a custom role and an Author are both turned away: neither can switch the requirement off for everyone
  assertAdministrator(caller, eff, MFA_REQUIREMENT_WHAT);
  const target = await resolveTenantByKey(eff.key);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const existing = securityOf(target);
  const security: SecurityFeatures = {
    mfaRequired,
    mfaRequiredAt: mfaRequired ? (existing.mfaRequired ? existing.mfaRequiredAt : new Date().toISOString()) : undefined,
  };
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, target.documentId ?? target.id, { features: { ...(target.features || {}), security } }));
  invalidateTenantCache();
  await writeAudit(mfaRequired ? "security_mfa_require_enable" : "security_mfa_require_disable", TENANT_UID, target.documentId ?? target.id, caller, eff.key);
}

/** What the app layout / Security.tsx need: is MFA required for this
 * session's workspace, is the CALLER already enrolled, the grace deadline,
 * and whether it has passed. Strapi-engine only — callers must not invoke
 * this for a WordPress session (see the module comment above). */
export async function mfaEnforcementStatus(): Promise<{ required: boolean; enrolled: boolean; deadline: string | null; overdue: boolean }> {
  // C4 step 7: for a person signed in through webx-control, its own answer (it enforces the requirement itself, the `enroll` scope)
  const cs = await controlSessionOrRefuse();
  if (cs) {
    const st = await viaBroker((b) => b.mfa(cs.token, "status"));
    const enrolled = Boolean(st?.enrolled);
    const deadline = typeof st?.deadline === "number" ? new Date(st.deadline * 1000).toISOString() : null;
    return { required: Boolean(st?.required), enrolled, deadline: enrolled ? null : deadline, overdue: Boolean(st?.overdue) || cs.scope === "enroll" };
  }
  const caller = await requireUser();
  const enrolled = await isMfaEnabled(caller.email || "").catch(() => false);
  const eff = await resolveEffectiveTenant(caller.email);
  // C4 step 7: where webx-control keeps the workspace's sign-in its requirement is webx-control's, whatever the provider
  const fromControl = eff ? await controlSettings(eff.key).catch(() => null) : null;
  const sec: SecurityFeatures = fromControl
    ? { mfaRequired: fromControl.mfaRequired, mfaRequiredAt: fromControl.mfaRequiredAt ?? undefined }
    : eff && !eff.sso?.enabled ? securityOf(eff) : {};
  if (!sec.mfaRequired || enrolled) return { required: Boolean(sec.mfaRequired), enrolled, deadline: null, overdue: false };
  const since = sec.mfaRequiredAt ? Date.parse(sec.mfaRequiredAt) : Date.now();
  const deadline = new Date(since + MFA_GRACE_DAYS * 86_400_000).toISOString();
  return { required: true, enrolled, deadline, overdue: Date.now() > since + MFA_GRACE_DAYS * 86_400_000 };
}

/** JIT-provisioning + login orchestration — the callback route's single
 * call once the IdP has confirmed the user's email. */
export async function ssoLogin(tenantKey: string, rawEmail: string, usedSettings?: string, from?: string): Promise<{ token: string; refresh: string | null }> {
  // `from` is the address the callback came from. A provider anyone may run vouches for any address, and what this refuses says
  // something about it: the refusals are counted per address and stop at the number the password sign-in's attempts are held to
  // (lib/refusedSignIns.ts). The place in the count is taken before anything is asked, so that callbacks that arrive at the same moment
  // are each held to it (a count made after the answers is one that all of them pass), and is given back unless this was a refusal
  const place = from ? reserveRefusal(from) : null;
  if (from && !place) throw new CmsError("sso_unavailable", 429);
  let refused = false;
  try {
    return await ssoLoginOnce(tenantKey, rawEmail, usedSettings);
  } catch (e) {
    refused = e instanceof CmsError && e.message === RULE_MESSAGES.unknownUser;
    throw e;
  } finally {
    if (!refused) place?.giveBack();
  }
}
async function ssoLoginOnce(tenantKey: string, rawEmail: string, usedSettings?: string): Promise<{ token: string; refresh: string | null }> {
  const email = rawEmail.trim().toLowerCase();
  const target = await resolveTenantByKey(tenantKey);
  if (!target?.sso?.enabled) throw new CmsError("SSO is not enabled for this workspace", 403);
  // C4 step 7: a workspace that signs in through webx-control gets no shadow account or stored password from this bridge
  if (await switchedMode(tenantKey)) throw new CmsError("This workspace signs in through webx-control.", 403);
  // Defense in depth alongside saveTenantSsoConfig's own check — this is
  // the actual enforcement point, in case sso.enabled ever gets set some
  // other way (e.g. directly in Strapi's admin panel).
  if ((target.engine || "strapi") !== "strapi") throw new CmsError("SSO isn't supported yet for this workspace", 403);

  const schedToken = await schedulerStrapiToken();
  if (!schedToken) throw new CmsError("SSO sign-in is temporarily unavailable", 500);

  return withServiceToken(schedToken, async () => {
    let row = await findSsoCredentialRow(email);

    // E2: what the workspace does with someone it does not know (lib/cms/signOnRules.ts). A workspace that never chose is "as_before":
    // an Editor is made and put on the roster, exactly as below. Chosen on, the account is made with the lowest role; chosen off, only
    // someone already on the roster gets in, so a refused person gets no account and no roster entry from this. Whatever was chosen,
    // someone who has an account, or whose address another workspace lists, is let in only by a workspace that lists them: its provider
    // is whichever its administrators point it at, so it cannot say who holds an address that is somebody else's, and no account is
    // anybody's by the name of the workspace that made it. (Whoever has an account is refused without asking the list; only a person
    // with none is asked about, and the list is read afresh for that.)
    const onRoster = rosterHas(target.adminEmails, email);
    // A person two workspaces list lands in the one the registry resolves them to (the last roster that lists them: a session names
    // no workspace), whichever provider they came through. So this provider signs nobody in to another workspace: it is refused for
    // a person it would not open this workspace for, and they sign in through the workspace they belong to, or with their password.
    if (onRoster) {
      const landsIn = (await refreshTenantCache()).byEmail.get(email);
      if (landsIn && landsIn.key !== tenantKey) throw new CmsError(RULE_MESSAGES.otherWorkspace, 403);
    }
    const listedElsewhere = !onRoster && !row && (await listedByAnotherWorkspace(email, tenantKey, "sso_unavailable"));
    const plan = planSsoSignIn(target.sso, { onRoster, hasAccount: Boolean(row), listedElsewhere });
    if (!plan.ok) throw new CmsError(RULE_MESSAGES.unknownUser, 403);

    if (!row) {
      // First SSO login for this email — same auth.create() call, same
      // "Editor" role (the lowest, when the workspace chose so), same
      // adminEmails roster update as selfServeSignup —
      // except the password is machine-generated and never shown to a
      // human; it's encrypted and stored so future SSO logins can mint a
      // fresh Strapi session without anyone typing it.
      const roles = await strapiAdapter.auth.listRoles();
      const editorRole = plan.role === "lowest" ? lowestRole(roles) : editorRoleOf(roles);
      if (!editorRole) throw new CmsError("SSO sign-in is temporarily unavailable", 500);
      const tempPassword = genTempPassword();
      let created: Awaited<ReturnType<typeof strapiAdapter.auth.create>>;
      try {
        created = await strapiAdapter.auth.create({
          email, firstname: email.split("@")[0] || email, lastname: "(SSO)", roleId: editorRole.id, password: tempPassword,
        });
      } catch (e) {
        // an address that has an engine account nobody lists is refused as one another workspace lists is: nobody can tell which it
        // was by asking. (A person this workspace lists who has a password account is not asked about: this sign-in cannot take that
        // account over.)
        if (!onRoster && e instanceof CmsError && e.status === 400 && (await strapiAdapter.auth.findUserByEmail(email).catch(() => null))) {
          throw new CmsError(RULE_MESSAGES.unknownUser, 403);
        }
        throw e;
      }
      row = await strapiAdapter.entries.create(SSO_CREDENTIAL_UID, {
        adminEmail: email, tenantKey, passwordEnc: encrypt(tempPassword), strapiUserId: String(created.user.id),
      });
      const actor: CurrentUser = { id: "sso", email, roles: [], isSuperAdmin: false };
      await writeAudit("sso_jit_provision", TENANT_UID, target.documentId ?? target.id, actor, tenantKey);
    }

    // Roster membership is per-TARGET-tenant and was checked above on every login, not just when the shadow credential is first
    // created: the same globally-shared shadow account can log into more than one tenant's SSO (see the "one shadow account per
    // email" note) once each of those tenants lists the email in its OWN adminEmails, which a workspace's own provider does only for
    // a person who is new (an operator lists the others). The roster is written as it is now, one write at a time per workspace and read
    // back (listOnRoster): the copy this request began with can be half a minute old, and people who sign in for the first time at
    // the same moment would drop one another.
    if (plan.joinRoster) {
      await listOnRoster(tenantKey, email, "sso_unavailable");
      invalidateTenantCache();
    }

    let password: string;
    try { password = decrypt(row.passwordEnc); }
    catch { throw new CmsError("SSO credential store is corrupted — contact an administrator", 500); }

    let login = await strapiLogin(email, password);
    if (!login.ok && row.strapiUserId && isEngineId(row.strapiUserId)) {
      // Shadow password drifted from Strapi's own record (changed by hand
      // in Strapi's admin panel, or predates a WEBX_ENCRYPTION_KEY
      // rotation). This password is never used interactively by a human —
      // re-mint rather than lock the user out.
      const fresh = genTempPassword();
      const r = await fetch(STRAPI_URL + "/admin/users/" + engineId(row.strapiUserId), {
        method: "PUT", headers: adminAuthHeaders(schedToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({ password: fresh }),
      });
      if (r.ok) {
        await strapiAdapter.entries.update(SSO_CREDENTIAL_UID, row.documentId ?? row.id, { passwordEnc: encrypt(fresh) });
        login = await strapiLogin(email, fresh);
      }
    }
    if (!login.ok) throw new CmsError("SSO sign-in could not complete — contact an administrator", 500);
    // E2: this sign-in has completed with the provider's settings (the callback says which ones it used; as they were read here
    // otherwise): written on the person's own record (best effort, nobody is refused for it), so that "Require single sign-on" can be
    // turned on only by someone who is known to get in with the provider as it is now
    await rememberSignedIn(row, tenantKey, usedSettings ?? providerFingerprint(target.sso)).catch(() => {});
    return { token: login.token, refresh: login.refresh ?? null };
  });
}

/** Periodic reconciliation, triggered externally the same way
 * processDueReleases() is (see app/api/internal/sso/reconcile/route.ts +
 * the sso-reconcile-scheduler compose service) — not an in-process timer,
 * same multi-replica reasoning as the release scheduler.
 *
 * Removing someone from Keycloak does nothing to their WebX access on its
 * own — so this deactivates (not deletes) any SSO-provisioned admin who's
 * no longer enabled in their tenant's realm, and symmetrically reactivates
 * one who reappears. Deactivate rather than remove: reversible, keeps the
 * tenant roster/audit history intact — which matters for something running
 * unattended on a timer.
 *
 * It acts only on a list it can trust: listEnabledKeycloakEmails reads every
 * page and THROWS when the list cannot be read or comes back empty, which
 * lands in the catch below — that workspace is skipped, with an error on the
 * report, and nobody is deactivated on a failed or empty answer.
 *
 * "SSO-provisioned admin of this tenant" is anyone in the tenant's own
 * adminEmails who ALSO has an sso-credential row — checked by the email
 * existing in that table at all, not filtered by the row's own tenantKey,
 * since the same shadow account can be SSO-assigned across more than one
 * tenant and the row only records which tenant first created it (see
 * ssoLogin's own roster-update comment). */
export async function reconcileSsoDeprovisioning(): Promise<{ tenantsChecked: number; deactivated: number; reactivated: number; errors: string[] }> {
  const summary = { tenantsChecked: 0, deactivated: 0, reactivated: 0, errors: [] as string[] };
  const schedToken = await schedulerStrapiToken();
  if (!schedToken) { summary.errors.push("Strapi service credential unavailable"); return summary; }

  return withServiceToken(schedToken, async () => {
    const { data: credRows } = await strapiAdapter.entries.list<any>(SSO_CREDENTIAL_UID, { pageSize: 500 });
    const credByEmail = new Map<string, any>(credRows.map((r: any) => [String(r.adminEmail).toLowerCase(), r]));
    if (!credByEmail.size) return summary; // nobody's ever signed in via SSO — nothing to reconcile

    const { byKey } = await refreshTenantCache();
    const ssoTenants = [...byKey.values()].filter((t) => t.sso?.enabled);

    for (const tenant of ssoTenants) {
      const realm = realmFromIssuerUrl(tenant.sso?.issuerUrl);
      if (!realm) { summary.errors.push(`${tenant.key}: no realm resolvable from issuerUrl`); continue; }
      const ssoAdmins = (tenant.adminEmails || []).filter((e) => credByEmail.has(e.toLowerCase()));
      if (!ssoAdmins.length) { summary.tenantsChecked++; continue; }

      try {
        const adminToken = await keycloakAdminToken();
        if (!adminToken) throw new Error("Keycloak admin credential unavailable/misconfigured");
        const enabledEmails = await listEnabledKeycloakEmails(adminToken, realm);

        for (const email of ssoAdmins) {
          const row = credByEmail.get(email.toLowerCase());
          if (!row?.strapiUserId || !isEngineId(row.strapiUserId)) continue;
          const stillEnabled = enabledEmails.has(email.toLowerCase());
          const actor: CurrentUser = { id: "sso-reconcile", email, roles: [], isSuperAdmin: false };

          const r = await fetch(STRAPI_URL + "/admin/users/" + engineId(row.strapiUserId), { headers: adminAuthHeaders(schedToken) });
          if (!r.ok) continue;
          const current = await r.json();
          const isActive = Boolean(current?.data?.isActive);

          if (!stillEnabled && isActive) {
            const upd = await fetch(STRAPI_URL + "/admin/users/" + engineId(row.strapiUserId), {
              method: "PUT", headers: adminAuthHeaders(schedToken, { "Content-Type": "application/json" }),
              body: JSON.stringify({ isActive: false }),
            });
            if (upd.ok) { summary.deactivated++; await writeAudit("sso_deprovisioned", TENANT_UID, tenant.documentId ?? tenant.id, actor, tenant.key); }
          } else if (stillEnabled && !isActive) {
            const upd = await fetch(STRAPI_URL + "/admin/users/" + engineId(row.strapiUserId), {
              method: "PUT", headers: adminAuthHeaders(schedToken, { "Content-Type": "application/json" }),
              body: JSON.stringify({ isActive: true }),
            });
            if (upd.ok) { summary.reactivated++; await writeAudit("sso_reprovisioned", TENANT_UID, tenant.documentId ?? tenant.id, actor, tenant.key); }
          }
        }
        summary.tenantsChecked++;
      } catch (e: any) {
        summary.errors.push(`${tenant.key}: ${e?.message || "reconciliation failed"}`);
      }
    }
    return summary;
  });
}

// ---------- Custom roles (WebX-owned RBAC layer) ----------
// Strapi's own admin roles are fixed and instance-global, with no tenant
// boundary, and don't exist at all for WordPress-engine tenants — so a
// tenant admin can't define their own "Content Reviewer: can edit but not
// delete or publish" role using Strapi's native role system. This is the
// same shape as field-policy above (WebX-owned, dual-enforced — governed
// here AND backstopped in strapi-cms/src/index.ts's own write hook), but
// covering whole actions as well as field permissions, and tenant-scoped
// (as field-policy's rows are too: see "Field policies" below).

export type CustomRolePermission = {
  view?: boolean; create?: boolean; update?: boolean; delete?: boolean; publish?: boolean;
  // Deny-by-default like every other flag here — a scoped role must be
  // explicitly granted this to save a page/home-page containing a
  // block.embed (raw HTML/CSS/JS, runs on the live site for every visitor).
  // See PAGE_LIKE_UIDS/hasEmbedBlock below for where this is enforced.
  embedCode?: boolean;
  hidden?: string[]; readonly?: string[];
};

// The SCOPED uids whose `blocks` field can contain block.embed — the Custom
// Code block's server-side permission gate (embedCode above) only needs to
// inspect writes to these. NOTE: api::home-page.home-page has no `blocks`
// field at all (fixed hero/stats/featuredPromo components) and is unused by
// the current Visual Builder — the actual page-builder content types are
// page.page (general pages, and a workspace's homepage via its "home-blocks"
// slug — see HomePage.tsx), landing.landing (the splash/enter-site page, a
// smaller block set), and wp:page (WordPress-backed
// pages — see wordpress.ts's ACF_JSON_FIELDS and blockDialect.ts).
const PAGE_LIKE_UIDS = new Set(["api::page.page", "api::landing.landing", "wp:page"]);
function hasEmbedBlock(data: Record<string, any>): boolean {
  let blocks = data?.blocks;
  // This runs on the raw request body BEFORE it reaches wordpress.ts's own
  // JSON encode/decode boundary, so a Builder-originated write always has
  // `blocks` as a real array here regardless of uid — the string case below
  // only exists to defend a direct API caller who posts the wp:page wire
  // format straight through. Unparseable fails CLOSED, deliberately unlike
  // every other check in this file: the cost of a false negative here is
  // raw JS running in every visitor's browser.
  if (typeof blocks === "string") {
    try { blocks = JSON.parse(blocks); } catch { return true; }
  }
  // `__component` is the Strapi dynamic-zone discriminator (page.page /
  // landing.landing); `type` is the wire shape WordPress pages use
  // instead (see blockDialect.ts) — check both so this gate covers every
  // PAGE_LIKE_UIDS entry with one function.
  return Array.isArray(blocks) && blocks.some((b) => b?.__component === "block.embed" || b?.type === "embed");
}
export type CustomRoleInput = { roleKey?: string; name: string; permissions: Record<string, CustomRolePermission> };

let customRoleCache: { at: number; list: any[] } = { at: 0, list: [] };
async function getCustomRoles(): Promise<any[]> {
  const now = Date.now();
  if (now - customRoleCache.at > 15_000) {
    try {
      const { data } = await strapiBookkeeping(() => bookkeepingAdapter(CUSTOM_ROLE_UID).entries.list<any>(CUSTOM_ROLE_UID, { pageSize: 500 }));
      customRoleCache = { at: now, list: data };
    } catch {
      // Deliberately does NOT advance `.at` or clear `.list` on failure —
      // resolveCustomRolePermissions() treats an EMPTY list the same as
      // "no custom role assigned" (fails open, by design), so caching an
      // empty result would let a single transient Strapi blip silently
      // lift every custom-role restriction in this system for the FULL
      // 15s TTL. Keeping the last-known-good list and leaving `.at` stale
      // makes the very next call retry immediately instead.
    }
  }
  return customRoleCache.list;
}
export function invalidateCustomRoleCache(): void { customRoleCache.at = 0; }

export async function listCustomRoles(tenantKey: string): Promise<any[]> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  return (await getCustomRoles()).filter((r) => r.tenantKey === tenantKey);
}

/** The content types a custom role can actually govern — SCOPED for a
 * Strapi-engine tenant, WP_SCOPED for a WordPress one. Keeps the role
 * builder's permission matrix from showing checkboxes for content types
 * enforcement can never act on. */
export async function listGovernableContentTypes(tenantKey: string): Promise<{ uid: string; label: string }[]> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const uids = target.engine === "wordpress" ? WP_SCOPED : SCOPED;
  const all = await withEngineAdapter(target.engine || "strapi", (a) => a.schema.listContentTypes());
  return all.filter((ct) => uids.has(ct.uid)).map((ct) => ({ uid: ct.uid, label: ct.name || ct.uid }));
}

const contentTypeCache: Partial<Record<"strapi" | "wordpress" | "rust", { at: number; list: ContentTypeInfo[] }>> = {};
async function contentTypesForEngine(engine: "strapi" | "wordpress" | "rust"): Promise<ContentTypeInfo[]> {
  const hit = contentTypeCache[engine];
  if (hit && Date.now() - hit.at < 60_000) return hit.list;
  const list = await withEngineAdapter(engine, (a) => a.schema.listContentTypes());
  contentTypeCache[engine] = { at: Date.now(), list };
  return list;
}

/** One content type's fields as the WebX Agent sees them (lib/agent/schemaDigest.ts):
 * only types this workspace governs, fields the caller's role can't see
 * dropped, fields it can't change marked read-only (Strapi field policies and
 * the tenant's custom role, same union stripPolicyFields/stripCustomRoleFields
 * apply on write). Null for any other uid. */
export async function getContentTypeSchema(uid: string): Promise<ContentTypeSchema | null> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  const engine = eff?.engine === "wordpress" ? "wordpress" : eff?.engine === "rust" ? "rust" : "strapi";
  if (!(engine === "wordpress" ? WP_SCOPED : SCOPED).has(uid)) return null;
  const info = (await contentTypesForEngine(engine)).find((ct) => ct.uid === uid);
  if (!info) return null;

  let attributes = info.attributes;
  if (engine === "wordpress") {
    const names = wordpressFieldNames(uid);
    attributes = wordpressAttributes(names?.acf ?? [], names?.json ?? [], names ?? undefined);
  }

  const hidden: string[] = [];
  const readonly: string[] = [];
  if (!user.isSuperAdmin) {
    for (const p of await getFieldPolicies(eff)) {
      if (p.contentType !== uid || !user.roles.includes(p.role)) continue;
      if (Array.isArray(p.hidden)) hidden.push(...p.hidden);
      if (Array.isArray(p.readonly)) readonly.push(...p.readonly);
    }
  }
  const crp = await resolveCustomRolePermissions(user, eff, uid);
  if (crp) {
    hidden.push(...crp.hidden);
    readonly.push(...crp.readonly);
  }
  return digestContentType({ uid, name: info.name, attributes, localized: info.localized }, { hidden, readonly });
}

export async function saveCustomRole(tenantKey: string, input: CustomRoleInput): Promise<any> {
  await assertControlManager("change custom roles");
  assertNotActing("change roles");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  // where the engine keeps the people an administrator changes a role, before anything is looked at or checked (see assertAdministrator)
  const switched = await switchedMode(tenantKey);
  if (!switched) assertAdministrator(caller, eff, "change roles");
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  if (!input.name?.trim()) throw new CmsError("A role name is required", 400);

  // C4 step 7: in a workspace whose people webx-control keeps, only its manager signed in there; webx-control keeps a copy
  if (switched) await managerOf(tenantKey, "change custom roles");
  const forTenant = (await getCustomRoles()).filter((r) => r.tenantKey === tenantKey);

  if (input.roleKey) {
    const existing = forTenant.find((r) => r.roleKey === input.roleKey);
    if (!existing) throw new CmsError("Unknown role", 404);
    const result = await strapiBookkeeping(() =>
      bookkeepingAdapter(CUSTOM_ROLE_UID).entries.update(CUSTOM_ROLE_UID, existing.documentId ?? existing.id, { name: input.name.trim(), permissions: input.permissions || {} }));
    invalidateCustomRoleCache();
    if (switched) await mirrorCustomRole("save", { documentId: existing.documentId, tenantKey, roleKey: existing.roleKey, name: input.name.trim(), permissions: input.permissions || {} });
    await writeAudit("custom_role_update", CUSTOM_ROLE_UID, existing.documentId ?? existing.id, caller, tenantKey);
    return result;
  }

  const roleKey = slugifyOrgKey(input.name);
  if (!roleKey) throw new CmsError("A role name is required", 400);
  if (forTenant.some((r) => r.roleKey === roleKey)) throw new CmsError("A role with that name already exists in this workspace", 409);
  const result = await strapiBookkeeping(() =>
    bookkeepingAdapter(CUSTOM_ROLE_UID).entries.create(CUSTOM_ROLE_UID, { tenantKey, roleKey, name: input.name.trim(), permissions: input.permissions || {} }));
  invalidateCustomRoleCache();
  if (switched) await mirrorCustomRole("save", { documentId: result?.documentId, tenantKey, roleKey, name: input.name.trim(), permissions: input.permissions || {} });
  await writeAudit("custom_role_create", CUSTOM_ROLE_UID, result?.documentId ?? result?.id ?? null, caller, tenantKey);
  return result;
}

export async function deleteCustomRole(tenantKey: string, roleKey: string): Promise<void> {
  await assertControlManager("delete custom roles");
  assertNotActing("change roles");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  // an administrator's, as saving one is, and before any look at which roles there are: a member who is not learns nothing of them
  const switched = await switchedMode(tenantKey);
  if (!switched) assertAdministrator(caller, eff, "change roles");
  const existing = (await getCustomRoles()).find((r) => r.tenantKey === tenantKey && r.roleKey === roleKey);
  if (!existing) throw new CmsError("Unknown role", 404);
  // C4 step 7: in a workspace whose people webx-control keeps, the people who had the role lose it there first (each such change ends
  // their sessions in the workspace, as the token names the custom role), then webx-control's copy of the role goes
  if (switched) {
    const cs = await managerOf(tenantKey, "delete custom roles");
    for (const m of (await viaBroker((b) => b.members(tenantKey))).filter((m) => m.customRole === roleKey && m.role)) {
      await viaBroker((b) => b.saveMember(tenantKey, m.email, cs.token, { role: m.role!, customRole: null }));
    }
  }
  await strapiBookkeeping(() => bookkeepingAdapter(CUSTOM_ROLE_UID).entries.remove(CUSTOM_ROLE_UID, existing.documentId ?? existing.id));
  invalidateCustomRoleCache();
  if (switched) await mirrorCustomRole("remove", { documentId: existing.documentId });

  // Scrub dangling assignments so a stale roleKey doesn't sit as a
  // permanent deny-all for whoever still points at it —
  // resolveCustomRolePermissions fails CLOSED (deny everything) when the
  // assigned role no longer exists, so cleaning up here matters: without
  // it, a user whose role was deleted through this normal path would stay
  // fully locked out instead of falling back to their native admin role,
  // until an admin notices and assigns them a real one again.
  const target = await resolveTenantByKey(tenantKey);
  if (target) {
    const assignments = { ...(target.customRoleAssignments || {}) };
    const touched = Object.entries(assignments).filter(([, rk]) => rk === roleKey);
    if (touched.length) {
      touched.forEach(([email]) => delete assignments[email]);
      await tenantStore().entries.update(TENANT_UID, target.documentId ?? target.id, { customRoleAssignments: assignments });
      invalidateTenantCache();
    }
  }
  await writeAudit("custom_role_delete", CUSTOM_ROLE_UID, existing.documentId ?? existing.id, caller, tenantKey);
}

/** null = unassign. */
export async function assignCustomRole(tenantKey: string, email: string, roleKey: string | null): Promise<void> {
  await assertControlManager("assign custom roles");
  assertNotActing("change roles");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  // C4 step 7: webx-control first, the person's role there kept; then Strapi's assignment in step
  const mode = await switchedMode(tenantKey);
  if (mode) {
    const cs = await managerOf(tenantKey, "assign custom roles");
    await assertCustomRoleOf(tenantKey, roleKey);
    const m = await viaBroker((b) => b.member(tenantKey, email));
    if (!m?.role) throw new CmsError("Not a member of this workspace", 404);
    await assertNotAnotherWorkspacesAddress(target, String(m.email).trim().toLowerCase());
    await viaBroker((b) => b.saveMember(tenantKey, m.email, cs.token, { role: m.role!, customRole: roleKey }));
    await mirrorMemberIn(target, mode, { email: m.email, firstname: "", lastname: "", role: m.role, customRole: roleKey });
    await writeAudit(roleKey ? "custom_role_assign" : "custom_role_unassign", TENANT_UID, target.documentId ?? target.id, caller, tenantKey);
    return;
  }
  assertAdministrator(caller, eff, "change roles"); // Add has asked already: this is for whoever calls it next
  const map = { ...(target.customRoleAssignments || {}) };
  const key = email.toLowerCase();
  if (roleKey) map[key] = roleKey; else delete map[key];
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, target.documentId ?? target.id, { customRoleAssignments: map }));
  invalidateTenantCache();
  await writeAudit(roleKey ? "custom_role_assign" : "custom_role_unassign", TENANT_UID, target.documentId ?? target.id, caller, tenantKey);
}

type ResolvedCustomRolePerms = {
  view: boolean; create: boolean; update: boolean; delete: boolean; publish: boolean; embedCode: boolean; hidden: string[]; readonly: string[];
};

/** null = no custom role in play — caller falls back to the
 * Strapi-role + field-policy behavior. Bypassed for a super admin, for
 * anyone with no resolved tenant, and for any uid outside SCOPED/WP_SCOPED —
 * a custom role only ever governs tenant-owned content. */
async function resolveCustomRolePermissions(user: CurrentUser, eff: Tenant | null, uid: string): Promise<ResolvedCustomRolePerms | null> {
  if (!eff || !user.email || user.isSuperAdmin) return null;
  if (!SCOPED.has(uid) && !WP_SCOPED.has(uid)) return null;
  // C4 step 7: webx-control's word for a person whose workspace it keeps, the tenant row's for the rest
  const roleKey = user.customRole !== undefined ? user.customRole : (eff.customRoleAssignments || {})[user.email.toLowerCase()];
  if (!roleKey) return null;
  const role = (await getCustomRoles()).find((r) => r.tenantKey === eff.key && r.roleKey === roleKey);
  if (!role) {
    // Assigned role vanished without the assignment itself being cleared —
    // deleteCustomRole's own normal path always scrubs assignments in the
    // same operation (see its comment), so reaching this branch means
    // something else deleted the role directly (Strapi's own native admin,
    // or a partial failure between the two steps). Deleting a restrictive
    // role is a natural "revoke access" action; failing OPEN here would
    // instead expand the user back to their full native role. Fail closed:
    // deny every action until an admin assigns a real role again.
    return { view: false, create: false, update: false, delete: false, publish: false, embedCode: false, hidden: [], readonly: [] };
  }
  const perm: CustomRolePermission = (role.permissions || {})[uid] || {};
  return {
    view: Boolean(perm.view), create: Boolean(perm.create), update: Boolean(perm.update),
    delete: Boolean(perm.delete), publish: Boolean(perm.publish), embedCode: Boolean(perm.embedCode),
    hidden: Array.isArray(perm.hidden) ? perm.hidden : [],
    readonly: Array.isArray(perm.readonly) ? perm.readonly : [],
  };
}

/** Sibling to stripPolicyFields below, not merged into it — stripPolicyFields
 * goes by the Strapi role names the policy rows name, while this goes by the
 * custom role assigned in the workspace; the two compose at each call site,
 * giving a free most-restrictive-wins union (a field hidden by either stays
 * hidden). */
function stripCustomRoleFields(crp: ResolvedCustomRolePerms | null, data: Record<string, any>): Record<string, any> {
  if (!crp || !data || typeof data !== "object") return data;
  const forbidden = new Set<string>([...crp.hidden, ...crp.readonly]);
  if (!forbidden.size) return data;
  const out: Record<string, any> = {};
  for (const k of Object.keys(data)) if (!forbidden.has(k)) out[k] = data[k];
  return out;
}

/** Step 1 — requires an already-authenticated session (you enroll MFA on
 * your OWN account, not anyone else's). Generates a fresh secret and stores
 * it un-enabled; nothing about how this user logs in changes until
 * confirmMfaEnrollment verifies a real code from it. Re-enrolling
 * overwrites any previous unconfirmed secret.
 *
 * With MFA already ON this replaces the account's second factor, so it takes
 * a current code (`currentCode`: an authenticator code or a recovery code) —
 * a session alone is not enough to switch a security control off on itself
 * (lib/cms/mfaEnrollment.ts). */
export async function startMfaEnrollment(currentCode?: string): Promise<{ secret: string; otpauthUri: string }> {
  const cs = await controlSessionOrRefuse();
  if (cs) {
    const r = await viaBroker((b) => b.mfa(cs.token, "start", currentCode ? { code: currentCode } : {}));
    return { secret: r.secret, otpauthUri: r.otpauthUri };
  }
  const user = await requireUser();
  if (!user.email) throw new CmsError("Unauthenticated", 401);
  const secret = generateSecret();
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("MFA enrollment is temporarily unavailable", 500);
  await withServiceToken(token, () => beginMfaEnrollment(user.email!, secret, currentCode, {
    find: findMfaRow,
    verifyCurrent: verifyLoginMfaCode,
    save: async (existing, data) => {
      if (existing) await strapiAdapter.entries.update(MFA_ENROLLMENT_UID, String(existing.documentId ?? existing.id), data);
      else await strapiAdapter.entries.create(MFA_ENROLLMENT_UID, data);
    },
  }));
  return { secret, otpauthUri: otpauthUri(secret, user.email) };
}

/** Step 2 — verifies a real code from the authenticator app against the
 * pending secret, and only THEN flips enabled:true. Recovery codes are
 * generated at this exact moment (not at startMfaEnrollment) so a
 * half-finished enrollment never has live, unused recovery codes sitting
 * around. Returns the plaintext codes once — same "show once" convention as
 * genPassword.ts's temp passwords; only their hashes are ever stored. */
export async function confirmMfaEnrollment(code: string): Promise<{ recoveryCodes: string[] }> {
  // webx-control records it, and gives this session a new token: it has just seen the second factor, so it is whole (no longer `enroll`)
  const cs = await controlSessionOrRefuse();
  if (cs) {
    const r = await viaBroker((b) => b.mfa(cs.token, "confirm", { code: String(code || "") }));
    if (typeof r?.accessToken === "string") await replaceAccessToken(cs.sid, r.accessToken, r.absoluteExpiresAt);
    return { recoveryCodes: Array.isArray(r?.recoveryCodes) ? r.recoveryCodes : [] };
  }
  const user = await requireUser();
  if (!user.email) throw new CmsError("Unauthenticated", 401);
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("MFA enrollment is temporarily unavailable", 500);
  return withServiceToken(token, async () => {
    const row = await findMfaRow(user.email!);
    if (!row?.secret) throw new CmsError("Start enrollment first", 400);
    if (!verifyTOTP(row.secret, code)) throw new CmsError("Incorrect code — check your authenticator app and try again", 400);
    const recoveryCodes = generateRecoveryCodes();
    await strapiAdapter.entries.update(MFA_ENROLLMENT_UID, row.documentId ?? row.id, {
      enabled: true, recoveryCodesHash: recoveryCodes.map(hashRecoveryCode), recoveryCodesUsed: [],
    });
    await writeAudit("mfa_enable", MFA_ENROLLMENT_UID, row.documentId ?? row.id, user, null);
    return { recoveryCodes };
  });
}

/** Turns MFA back off for the CALLER's own account — requires their current
 * password as re-proof of identity; an already-open session alone isn't
 * enough to disable a security control on itself. */
export async function disableMfa(password: string, code?: string): Promise<void> {
  // with webx-control a current code or a recovery code switches it off, never a password (SSO people have none, step 4)
  const cs = await controlSessionOrRefuse();
  if (cs) {
    if (!code) throw new CmsError("A code from your authenticator, or a recovery code, is needed to switch it off.", 400);
    const r = await viaBroker((b) => b.mfa(cs.token, "disable", { code }));
    if (typeof r?.accessToken === "string") await replaceAccessToken(cs.sid, r.accessToken, r.absoluteExpiresAt);
    else identityWiring()?.status.forget(cs.sid);
    return;
  }
  const user = await requireUser();
  if (!user.email) throw new CmsError("Unauthenticated", 401);
  const check = await strapiLogin(user.email, password);
  if (!check.ok) throw new CmsError("Incorrect password", 401);
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("MFA is temporarily unavailable", 500);
  await withServiceToken(token, async () => {
    const row = await findMfaRow(user.email!);
    if (row) await strapiAdapter.entries.remove(MFA_ENROLLMENT_UID, row.documentId ?? row.id);
  });
  await writeAudit("mfa_disable", MFA_ENROLLMENT_UID, null, user, null);
}

// A brute-force TOTP code has only 1,000,000 possibilities and nothing else
// protects this path — webx-studio has no rate limiter of its own, and
// Strapi's only guards its native /admin/login, which this never calls
// (the password step already happened, this only checks the second
// factor). A simple in-memory per-email counter on a rolling window, same
// modest scope as strapi-cms's own middlewares/rate-limit.ts.
//
// Multi-replica caveat: this Map is per-process — running more than one
// webx-studio instance behind a load balancer means each replica keeps its
// own independent count, so a caller who can reach N replicas gets
// N × MFA_MAX_ATTEMPTS guesses before this actually engages anywhere. It is
// deliberately not backed by a shared store (Redis or equivalent): that is
// the same infrastructure decision as for the tenant/custom-role caches,
// which are per-process too, and not a one-line change. An operator running
// more than one replica should know this before assuming the attempt cap is
// real across their whole deployment.
const mfaAttempts = new Map<string, { count: number; windowStart: number }>();
const MFA_MAX_ATTEMPTS = 8;
const MFA_WINDOW_MS = 10 * 60_000;
function assertMfaRateLimitOk(email: string): void {
  const rec = mfaAttempts.get(email);
  if (rec && Date.now() - rec.windowStart <= MFA_WINDOW_MS && rec.count >= MFA_MAX_ATTEMPTS) {
    throw new CmsError("Too many attempts — try again later", 429);
  }
}
/** Counts one attempt for `email` and returns the count it went into, so that an attempt that was never put to the test can be given back. */
function recordMfaAttempt(email: string): { count: number; windowStart: number } {
  const now = Date.now();
  const rec = mfaAttempts.get(email);
  if (rec && now - rec.windowStart <= MFA_WINDOW_MS) { rec.count++; return rec; }
  const fresh = { count: 1, windowStart: now };
  mfaAttempts.set(email, fresh);
  return fresh;
}

/** Verifies a login-time MFA code (TOTP or a recovery code) for `email` —
 * called by /api/auth/mfa/verify-login after the password step already
 * succeeded. Recovery codes are single-use: a match gets recorded in
 * recoveryCodesUsed so it can never be replayed. */
export async function verifyLoginMfaCode(email: string, code: string): Promise<boolean> {
  const key = email.toLowerCase();
  assertMfaRateLimitOk(key);
  // The attempt is counted here, before the engine is asked, and not once it has answered: counted afterwards, every request that
  // comes while the first ones are still being answered passes the check above, so codes sent all at the same moment are all tried,
  // whatever the cap. A right code clears the count (below); an attempt that never reached a code, because the engine could not be
  // asked, is given back.
  const counted = recordMfaAttempt(key);
  try {
    const row = await findMfaRow(email);
    if (!row?.enabled || !row.secret) return false;
    if (verifyTOTP(row.secret, code)) { mfaAttempts.delete(key); return true; }

    const hash = hashRecoveryCode(code);
    const hashes: string[] = row.recoveryCodesHash || [];
    const used: string[] = row.recoveryCodesUsed || [];
    if (hashes.includes(hash) && !used.includes(hash)) {
      const token = await schedulerStrapiToken();
      if (token) {
        await withServiceToken(token, () =>
          strapiAdapter.entries.update(MFA_ENROLLMENT_UID, row.documentId ?? row.id, { recoveryCodesUsed: [...used, hash] })
        );
      }
      mfaAttempts.delete(key);
      return true;
    }
    return false;
  } catch (e) {
    if (mfaAttempts.get(key) === counted && counted.count > 0) counted.count--;
    throw e;
  }
}

// ---------- API tokens (external integrators) ----------
// Wraps Strapi's own native admin::api-token — real token generation,
// hashed storage, and per-content-type-action permission scoping already
// exist there (the same mechanism mcp-webx/cli-webx already use — see
// docs/TECHNICAL.md's "least-privilege Strapi API token" note); this isn't
// a new token system, just the UI webx-studio has for it (the
// "API & Tokens" nav page).
//
// Deliberately unscoped-admin-only: Strapi's own permission model scopes a
// token by content-type + action, not by TENANT — a token would read every
// tenant's articles, not just one, regardless of who created it. Letting
// every workspace's own admin mint their own globally-reaching tokens would
// be a real cross-tenant gap, so only an unscoped caller can create or
// revoke one; resolveEffectiveTenant's existing null-vs-tenant distinction
// is what's already used for this same judgment call everywhere else.

export type ApiTokenSummary = {
  id: number; name: string; description?: string;
  type: "read-only" | "full-access" | "custom";
  lifespan: number | null; expiresAt: string | null; lastUsedAt: string | null; createdAt: string;
};

async function requireUnscoped(): Promise<CurrentUser> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  if (eff) throw new CmsError("Only an unscoped administrator can manage API tokens — they aren't tenant-scoped, so a single workspace admin minting one would reach every OTHER workspace's content too.", 403);
  return user;
}

export async function listApiTokens(): Promise<ApiTokenSummary[]> {
  await requireUnscoped();
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("Temporarily unavailable", 500);
  return withServiceToken(token, async () => {
    const r = await fetch(STRAPI_URL + "/admin/api-tokens", { headers: adminAuthHeaders(token), cache: "no-store" });
    if (!r.ok) throw new CmsError("Could not list tokens", r.status);
    const j = await r.json();
    return (j?.data || []).map((t: any) => ({
      id: t.id, name: t.name, description: t.description, type: t.type,
      lifespan: t.lifespan, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, createdAt: t.createdAt,
    }));
  });
}

/** The full catalog of content-type actions a "custom" token can be scoped
 * to — straight passthrough of Strapi's own content-api permissions list,
 * the same data its native admin panel's own custom-token picker uses. */
export async function listApiTokenPermissionCatalog(): Promise<Record<string, { controllers: Record<string, string[]> }>> {
  await requireUnscoped();
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("Temporarily unavailable", 500);
  return withServiceToken(token, async () => {
    const r = await fetch(STRAPI_URL + "/admin/content-api/permissions", { headers: adminAuthHeaders(token), cache: "no-store" });
    if (!r.ok) throw new CmsError("Could not load the permission catalog", r.status);
    const j = await r.json();
    return j?.data || {};
  });
}

export async function createApiToken(input: {
  name: string; description?: string; type: "read-only" | "full-access" | "custom";
  lifespan?: number | null; permissions?: string[];
}): Promise<{ token: ApiTokenSummary; accessKey: string }> {
  const user = await requireUnscoped();
  if (!input.name?.trim()) throw new CmsError("A name is required", 400);
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("Temporarily unavailable", 500);
  return withServiceToken(token, async () => {
    const r = await fetch(STRAPI_URL + "/admin/api-tokens", {
      method: "POST", headers: adminAuthHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        name: input.name.trim(), description: input.description || "", type: input.type,
        lifespan: input.lifespan ?? null,
        permissions: input.type === "custom" ? (input.permissions || []) : null,
      }),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      throw new CmsError(body?.error?.message || "Could not create the token", r.status);
    }
    const j = await r.json();
    const t = j.data;
    await writeAudit("create_api_token", "admin::api-token", t.id, user, null);
    return {
      token: { id: t.id, name: t.name, description: t.description, type: t.type, lifespan: t.lifespan, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, createdAt: t.createdAt },
      accessKey: t.accessKey,
    };
  });
}

export async function deleteApiToken(id: number): Promise<void> {
  if (!Number.isSafeInteger(id) || id < 0) throw new CmsError("That is not a token id.", 400); // the route's Number("x") is NaN
  const user = await requireUnscoped();
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("Temporarily unavailable", 500);
  await withServiceToken(token, async () => {
    const r = await fetch(STRAPI_URL + "/admin/api-tokens/" + id, { method: "DELETE", headers: adminAuthHeaders(token) });
    if (!r.ok) throw new CmsError("Could not delete the token", r.status);
  });
  await writeAudit("delete_api_token", "admin::api-token", id, user, null);
}

// ---------- Field policies ----------
// A policy row says which fields of one content type are hidden or locked for one role: { role, contentType, hidden, readonly }.
// It also names the WORKSPACE it is for (`tenantKey`). A workspace's rows are its own: its people read them, its administrators
// change them (assertBookkeepingWriteAllowed), they apply to its people only, and no one else reads or changes them, so one workspace
// cannot set what applies to another.
// A row that names no workspace is the PLATFORM'S: it applies to every workspace, every member reads it (so that the editor shows
// what is locked, and the Field access screen what the workspace cannot lift), and only an operator changes it. Such a row goes on
// applying to every workspace until the operator hands it on (webx-control/tools/assign-field-policies.mjs gives each workspace a copy
// and takes the platform's row away once every workspace holds one), which they do when they choose to. The engines read the same
// rule (strapi-cms/src/utils/field-policy.ts), and the rows are one table whichever of Strapi or webx-control keeps it.
const POLICY_TTL = 15_000;
/** Strapi's content-manager gives no more than this many rows to a page, whatever page size is asked for (lib/cms/consent-merge.ts). */
const POLICY_CHUNK = 100;
/** A table this long (20,000 rows) is not read to its end: far past anything a deployment holds, and a read that never stops is worse. */
const POLICY_PAGES = 200;

/** Whether a policy row applies to a workspace: it is the workspace's own, or it names none (the platform's). */
function fieldPolicyIsFor(row: { tenantKey?: unknown } | null | undefined, workspaceKey: string): boolean {
  const key = String(row?.tenantKey ?? "");
  return key === "" || key === workspaceKey;
}

/** Every policy row of every workspace, read a page at a time (POLICY_CHUNK, the most Strapi gives to a page) to the end of the table or
 * to POLICY_PAGES pages, so that every row a deployment holds is applied. Paged by id so that no row is read twice or missed between two
 * pages. */
async function readAllFieldPolicies(): Promise<any[]> {
  const rows: any[] = [];
  for (let page = 1; page <= POLICY_PAGES; page++) {
    const r = await strapiBookkeeping(() => bookkeepingAdapter(FIELD_POLICY_UID).entries.list<any>(FIELD_POLICY_UID, { page, pageSize: POLICY_CHUNK, sort: "id:asc" }));
    rows.push(...r.data);
    if (r.data.length < POLICY_CHUNK || (r.total > 0 && rows.length >= r.total)) break;
  }
  return rows;
}

let policyCache: { at: number; list: any[] } = { at: 0, list: [] };
/** How many changes to the policy rows this process has made (invalidateFieldPolicyCache). A read that was under way when one was made may
 * have read the rows as they were before it, and is not kept: it would stand in for the new rows for the whole TTL. */
let policyEpoch = 0;
/** The policy rows that hold a workspace's people (its own and the platform's), or every row for no workspace: an operator is exempt
 * from policy, so that case only ever reads. `strict`: a table that cannot be read is an error, not the rows last read (a screen that
 * listed none would let its administrator make every one again); applying the policy to a write is lenient: it goes by the rows last read. */
async function getFieldPolicies(eff: Tenant | null, strict = false): Promise<any[]> {
  const now = Date.now();
  if (now - policyCache.at > POLICY_TTL) {
    const epoch = policyEpoch;
    try {
      const list = await readAllFieldPolicies();
      // a change was made while the rows were being read: this caller has them as it read them, and none is kept, so the next one reads again
      if (epoch !== policyEpoch) return eff ? list.filter((p) => fieldPolicyIsFor(p, eff.key)) : list;
      policyCache = { at: now, list };
    } catch (e) {
      if (strict) throw e;
      // See getCustomRoles()'s own comment above — same reasoning: an empty
      // policy list reads as "nothing hidden/readonly" (stripPolicyFields' own
      // fail-open), so a transient error must not be cached as one: that
      // would lift every field-visibility restriction for the full TTL, where
      // leaving the cache stale retries on the next call.
    }
  }
  return eff ? policyCache.list.filter((p) => fieldPolicyIsFor(p, eff.key)) : policyCache.list;
}
/** A change to the policy rows is applied at once in this process: they are read again after it, and a read that was under way when it was
 * made is not kept (policyEpoch). Another instance reads them again within POLICY_TTL. */
export function invalidateFieldPolicyCache(): void {
  policyEpoch++;
  policyCache.at = 0;
}

/** A policy made for a workspace must come back naming it. Studio goes out after the engine and webx-control, but an order that was
 * not kept is a mistake someone makes: an engine that does not have `tenantKey` yet answers a create that sends it by keeping the row
 * WITHOUT it (Strapi's content-manager drops a key its type does not have), and a row with no workspace is the platform's, which holds
 * every workspace's people and which a workspace's administrators cannot change. So the row is taken away again and the caller is
 * told, and nothing is made, rather than a policy that was meant for one workspace silently holding all of them. An engine that
 * refuses the key refuses the write as it is, with its own answer. */
async function assertPolicyKeyKept(result: any, sent: Record<string, any>): Promise<void> {
  const want = String(sent?.tenantKey ?? "");
  if (!want || String(result?.tenantKey ?? "") === want) return;
  const id = result?.documentId ?? result?.id;
  let gone = false;
  try {
    if (id != null) {
      await withContentAdapter(FIELD_POLICY_UID, (cms) => cms.entries.remove(FIELD_POLICY_UID, String(id)));
      gone = true;
    }
  } catch { /* said below */ }
  invalidateFieldPolicyCache();
  throw new CmsError(
    "The engine does not keep a workspace on a field policy yet: update it (the Strapi image, and webx-control where it keeps the policies) before Studio. "
      + (gone ? "Nothing was saved." : `The row it made could not be taken away again${id != null ? ` (${id})` : ""}: an operator removes it.`),
    502,
  );
}

async function stripPolicyFields(user: CurrentUser, uid: string, data: Record<string, any>, eff: Tenant | null): Promise<Record<string, any>> {
  if (!data || typeof data !== "object") return data;
  if (user.isSuperAdmin) return data;
  const policies = await getFieldPolicies(eff);
  if (!policies.length) return data;
  const forbidden = new Set<string>();
  for (const p of policies) {
    if (p.contentType === uid && user.roles.includes(p.role)) {
      (Array.isArray(p.hidden) ? p.hidden : []).forEach((f: string) => forbidden.add(f));
      (Array.isArray(p.readonly) ? p.readonly : []).forEach((f: string) => forbidden.add(f));
    }
  }
  if (!forbidden.size) return data;
  const out: Record<string, any> = {};
  for (const k of Object.keys(data)) if (!forbidden.has(k)) out[k] = data[k];
  return out;
}

// Unscoped lookup — see the module header for why this can't use
// cms.entries.get(). Fail-open if the secret isn't configured or the lookup
// errors: matches Strapi's own hook's fail-open-when-unknown behavior, and
// Strapi's hook still backstops the write either way.
async function trueOwnerOf(uid: string, id: string): Promise<string | null> {
  return (await ownerAnswer(uid, id)) ?? null;
}

/** What the engine answers to whose a row of a type it scopes is: the workspace's key; `null`, the row belongs to no workspace (or is not
 * there: the engine answers the same); `undefined`, no answer was had (no shared secret, the engine did not answer or was not
 * understood), which trueOwnerOf takes for `null` and the checks that must tell the two apart do not. */
async function ownerAnswer(uid: string, id: string): Promise<string | null | undefined> {
  if (!STRAPI_INTERNAL_SECRET) return undefined;
  try {
    const r = await fetch(
      STRAPI_URL + "/api/internal/tenant-of?uid=" + encodeURIComponent(uid) + "&id=" + encodeURIComponent(id),
      { headers: { "X-Internal-Secret": STRAPI_INTERNAL_SECRET }, cache: "no-store" }
    );
    if (!r.ok) return undefined;
    const j: any = await r.json();
    if (!j || typeof j !== "object" || !("tenant" in j)) return undefined;
    return j.tenant?.key ?? null;
  } catch { return undefined; }
}

/** A release, a review or a menu item that Strapi holds is changed, published or removed by its own workspace only. Their writes go to the
 * engine on the shared account, which the engine does not narrow, so this is the one check they have: a row that belongs to no workspace
 * (one an operator made, or one made without the stamp) is an operator's, as the rows the control plane holds are (assertOwnsControlRow),
 * and a row that is not there answers like another's, so ids cannot be probed. An answer that could not be had changes nothing here. */
async function assertOwnsStrapiRow(uid: string, id: string, eff: Tenant): Promise<void> {
  const owner = await ownerAnswer(uid, id);
  if (owner !== undefined && owner !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
}

/** Whose a row of a workspace-scoped type is, asked of the engine as trueOwnerOf asks, for a caller that has no hook of the engine's
 * behind it and so must not guess: the release scheduler, which publishes on a credential the engine does not narrow. `null` is the
 * engine's own answer that the row has no workspace. An engine that cannot be asked, or does not take the shared secret, throws, where
 * trueOwnerOf answers null to all of those (an interactive caller can take that for "nobody's", the engine's hook still holds them). */
async function ownerOfRow(uid: string, id: string): Promise<string | null> {
  if (!STRAPI_INTERNAL_SECRET) throw new CmsError("the engine cannot be asked whose it is: STRAPI_INTERNAL_SECRET is not set", 503);
  let r: Response;
  try {
    r = await fetch(
      STRAPI_URL + "/api/internal/tenant-of?uid=" + encodeURIComponent(uid) + "&id=" + encodeURIComponent(id),
      { headers: { "X-Internal-Secret": STRAPI_INTERNAL_SECRET }, cache: "no-store" }
    );
  } catch { throw new CmsError("the engine could not be asked whose it is", 503); }
  if (!r.ok) throw new CmsError(`the engine could not say whose it is (HTTP ${r.status})`, 503);
  const j: any = await r.json().catch(() => undefined);
  if (!j || typeof j !== "object" || !("tenant" in j)) throw new CmsError("the engine's answer to whose it is was not understood", 503);
  return typeof j.tenant?.key === "string" && j.tenant.key ? j.tenant.key : null;
}

/** A Rust workspace's own content: the engine holds every call to the workspace of its write token (rust-engine/src/write.rs),
 * which Studio takes from the workspace being acted in, so what the engine answers with is that workspace's. Strapi, which never
 * saw the entry, could not say. Not for bookkeeping (menus, reviews), which is checked where it is held. */
function scopedByEngine(uid: string, eff: Tenant | null): boolean {
  return eff?.engine === "rust" && !BOOKKEEPING_UIDS.has(uid);
}

async function tenantGuard(uid: string, id: string, eff: Tenant | null, adapter: CmsAdapter): Promise<void> {
  // A background job runs on the scheduler's unscoped credential, so it fails
  // closed: an owner that can't be confirmed as the job's tenant is a
  // refusal, where an interactive session falls back to Strapi's own hook.
  const acting = Boolean(actingSession());
  if (!eff) {
    if (acting) throw new CmsError("Cross-tenant operation not permitted", 403);
    return;
  }
  if (uid.startsWith("wp:")) {
    // No internal-endpoint workaround needed here (contrast trueOwnerOf
    // above): WordPress has no competing scoping hook of its own hiding
    // cross-tenant rows from an authenticated read, so the plain adapter
    // call already sees the entry's real tenant.
    if (!WP_SCOPED.has(uid)) return;
    const row: any = await adapter.entries.get(uid, id);
    const otherTenant = acting ? row?.tenantKey !== eff.key : Boolean(row?.tenantKey && row.tenantKey !== eff.key);
    if (otherTenant) throw new CmsError("Cross-tenant operation not permitted", 403);
    return;
  }
  if (!SCOPED.has(uid) || scopedByEngine(uid, eff)) return;
  const owner = await trueOwnerOf(uid, id);
  if (acting ? owner !== eff.key : owner && owner !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
  // a block type that belongs to no workspace is an entry of the shared library, or an operator's own (blockLibrary below): no workspace's
  // person changes or removes it by its id, as the engine's tenant hook does not let them either (strapi-cms/src/index.ts,
  // PLATFORM_WHEN_NO_WORKSPACE). One that does not exist is not this workspace's either.
  if (!owner && uid === BLOCK_TYPE_UID) throw new CmsError("This block type is not one of this workspace's: install a copy of it to change it.", 403);
}

/** BOOKKEEPING_UIDS writes always execute under the
 * scheduler's Super Admin credential (see withContentAdapter below), and
 * none of these five uids are in SCOPED/WP_SCOPED — so resolveCustomRolePermissions,
 * tenantStamp, and tenantGuard above all no-op for them by construction.
 * Without a check of its own, that combination would let ANY authenticated
 * caller PUT/DELETE any OTHER tenant's own record (or any audit-log/
 * custom-role/field-policy row) via the generic /api/cms/entries/[uid]/[id]
 * route, executed with Super Admin rights regardless of the caller's own
 * permissions. This is the dedicated backstop for that.
 *
 * custom-role already has its own properly-scoped functions
 * (saveCustomRole/deleteCustomRole/assignCustomRole) — nothing in the UI
 * writes it through the generic path, so it's blocked outright rather than
 * half-guarded. audit-log must never be client-writable at all: writeAudit()
 * below writes it directly via strapiBookkeeping, bypassing this function
 * entirely, so blocking the generic path here has no legitimate caller to
 * break. field-policy is NOT blocked outright (see its own branch below,
 * FieldAccess.tsx's save() genuinely is the generic path).
 *
 * tenant and release DO have legitimate generic-path callers (NewWorkspace.tsx
 * creating a new workspace; EntryEditor.tsx appending an item to a release) —
 * for those, allow an unscoped caller freely (matches every other unscoped
 * exemption in this file), and otherwise require the target row's own tenant
 * to match the caller's. */
// Fields on api::tenant.tenant no scoped caller may ever set directly via
// the generic write path (governed.create/update), regardless of any
// field-policy config — plan/subscriptionStatus/seats are billing state a
// tenant admin could otherwise grant themselves for free (without this
// guard a plain PUT of {"plan":"enterprise"} onto a caller's own tenant
// row would succeed), and the stripe* fields
// are how the Stripe webhook links this row to a real Stripe customer/
// subscription — letting a client set them would let someone redirect their
// own billing to a different Stripe customer. These fields are only ever
// meant to be written by code, not a caller: the signup path already
// bypasses governed.create entirely (calls strapiAdapter.entries.create
// directly — see resolveEffectiveTenant's signup flow), and the Stripe
// webhook handler does the same (calls strapiBookkeeping/strapiAdapter
// directly, never governed.update) for exactly this reason — neither needs
// an exemption here because neither one goes through this function at all.
// `serviceAgreement` (E3) is the same kind of field: what the workspace's agreement with the operator promises, written only by
// saveServiceAgreement below, which asks for an operator. A workspace's own administrator who could write it here would be
// writing their own contract.
const TENANT_WRITE_LOCKED_FIELDS = new Set(["plan", "subscriptionStatus", "seats", "stripeCustomerId", "stripeSubscriptionId", "stripePriceId", "serviceAgreement"]);
/** Pure and exported specifically so tests can exercise the lock list
 * without standing up a session/tenant/Strapi — see its one call site in
 * assertBookkeepingWriteAllowed just below. */
export function lockedTenantFields(data?: Record<string, any>): string[] {
  return Object.keys(data || {}).filter((k) => TENANT_WRITE_LOCKED_FIELDS.has(k));
}
/** Tenant fields with a screen of their own and that screen's checks (people, custom-role assignments, single sign-on, the MFA
 * requirement and the assistant's policy under `features`), and the ones that say what the workspace is. A write that changes one is
 * refused through the generic route: any member, a custom role's holder too, could otherwise rewrite their own workspace's roster,
 * assignments, SSO settings and agent policy (the write runs on the scheduler's credential), past every check of those screens, and in a
 * workspace whose people webx-control keeps, past webx-control. A whole form saved back with them unchanged passes. */
const TENANT_GOVERNED_FIELDS = ["adminEmails", "customRoleAssignments", "sso", "engine", "key", "domains", "active"];
const TENANT_GOVERNED_FEATURES = ["security", "agent"];
function stableJson(v: any): string {
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ":" + stableJson(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}
async function governedTenantChanges(eff: Tenant, data?: Record<string, any>): Promise<string[]> {
  if (!data) return [];
  invalidateTenantCache();
  const row: any = (await resolveTenantByKey(eff.key)) ?? eff;
  const same = (field: string, a: any, b: any) =>
    field === "adminEmails"
      ? stableJson([...new Set((a || []).map((e: string) => String(e).toLowerCase()))].sort()) === stableJson([...new Set((b || []).map((e: string) => String(e).toLowerCase()))].sort())
      : stableJson(a ?? null) === stableJson(b ?? null);
  const changed = TENANT_GOVERNED_FIELDS.filter((f) => f in data && !same(f, data[f], row[f] ?? (f === "engine" ? "strapi" : undefined)));
  if ("features" in data) {
    // `features` is written whole: one that leaves these out keeps them as they are (it does not drop them), one that changes them is refused
    const incoming: Record<string, any> = data.features && typeof data.features === "object" && !Array.isArray(data.features) ? { ...data.features } : {};
    for (const f of TENANT_GOVERNED_FEATURES) {
      if (!(f in incoming)) {
        if ((row.features || {})[f] !== undefined) incoming[f] = row.features[f];
      } else if (!same(f, incoming[f], (row.features || {})[f])) {
        changed.push(`features.${f}`);
      }
    }
    data.features = incoming;
  }
  return changed;
}

/** A menu item is published and unpublished only by its own workspace (C3; tenantGuard covers the workspace-scoped content types,
 * which menu items are not): checked where it is held. */
async function assertOwnsMenuItem(uid: string, id: string, eff: Tenant | null): Promise<void> {
  if (uid !== MENU_ITEM_UID || !eff) return;
  if (heldByControl(uid)) return assertOwnsControlRow(uid, id, eff);
  await assertOwnsStrapiRow(uid, id, eff);
}
/** A row the control plane holds (a review, a release) must be the caller's workspace's. A write also re-stamps the row with the
 * caller's key, so without this a caller could take another workspace's row over by updating it. A row with no workspace is nobody's,
 * and refused to a scoped caller; a row that is not there answers like a foreign one, so ids cannot be probed. */
async function assertOwnsControlRow(uid: string, id: string, eff: Tenant): Promise<void> {
  const row: any = await strapiBookkeeping(() => bookkeepingAdapter(uid).entries.get(uid, id)).catch((e) => {
    if (e instanceof CmsError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  });
  if (String(row?.tenantKey || "") !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
}
/** E2: the records of how people sign in (SIGN_IN_RECORD_UIDS), and the rows Studio keeps for itself (SYSTEM_RECORD_UIDS), are no
 * content: no write reaches them, whichever generic route it comes by. The rows Studio keeps for itself may be written by an operator
 * (`operator`: the caller is on no workspace's roster); a sign-in record, never, and a publish or an unpublish of either never (none of
 * the types has a draft), which is why those calls pass no `operator`. */
function assertNotSystemRecord(uid: string, operator = false): void {
  if (SIGN_IN_RECORD_UIDS.has(uid) || (SYSTEM_RECORD_UIDS.has(uid) && !operator)) throw new CmsError("This content type must be managed through its own screen, not written directly.", 403);
}
/** The search index and the payment ledger (OPERATOR_ONLY_UIDS) are read through the generic routes by an operator, who is on no
 * workspace's roster (`eff` is null), and by no one who is in a workspace. */
function assertOperatorForSystemRecord(uid: string, eff: Tenant | null): void {
  if (OPERATOR_ONLY_UIDS.has(uid) && eff) throw new CmsError("This content type must be managed through its own screen, not read directly.", 403);
}
/** The one page a request pins the A/B counters to: a single `documentRef eq <id>` among its filters, or null. */
function pinnedDocumentRef(filter: EntryQuery["filter"] | undefined): string | null {
  const named = (filter || []).filter((f) => f.field === "documentRef");
  if (named.length !== 1 || named[0].op !== "eq") return null;
  const v = named[0].value;
  return typeof v === "string" && v ? v : null;
}
/** The A/B counters name the landing page they count and no workspace, and the engine's tenant hook does not look at them, so a scoped
 * caller reads them through the page: only if they can read the landing page itself, which the engine's hook, the workspace check and
 * the custom roles all answer for (governed.get). A refusal of it, or a page that is not there, is one answer, so ids cannot be probed. */
async function assertCanReadLanding(ref: unknown): Promise<void> {
  if (!(await canReadPage(LANDING_UID, ref))) throw new CmsError("Cross-tenant operation not permitted", 403);
}
/** Whether `ref` names a page of `contentType` that the caller can read: asked of governed.get itself, so that the engine's own hook, the
 * workspace checks and the custom roles all answer it. A refusal and a page that is not there are one answer, so ids cannot be probed. */
async function canReadPage(contentType: unknown, ref: unknown): Promise<boolean> {
  if (typeof contentType !== "string" || typeof ref !== "string" || !ref || !isWorkspaceContentType(contentType)) return false;
  try {
    await governed.get(contentType, ref);
    return true;
  } catch (e) {
    if (e instanceof CmsError && (e.status ?? 500) < 500) return false;
    throw e;
  }
}
/** A release's time is kept as the one text that orders as the time does: ISO 8601 in UTC with milliseconds, which is what the Releases
 * screen writes. The control plane compares and sorts a time as text, and the scheduler's tick asks for the releases that are due by
 * that comparison, so a time written another way (a zone's offset, a date alone, a year that sorts before the digits) would stand at the
 * wrong place in the line, and enough of them could keep other workspaces' releases from being reached. A time that is none is refused;
 * null (or nothing) clears it. */
const RELEASE_TIME_FROM = Date.UTC(1970, 0, 1);
const RELEASE_TIME_BEFORE = Date.UTC(10000, 0, 1);
function canonicalReleaseTime(data: Record<string, any>): Record<string, any> {
  const v = data.scheduledAt;
  if (v === undefined || v === null || v === "") return data;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t) || t < RELEASE_TIME_FROM || t >= RELEASE_TIME_BEFORE) {
    throw new CmsError("A release's time is a date and a time, in ISO 8601, from 1970 to the year 9999.", 400);
  }
  return { ...data, scheduledAt: new Date(t).toISOString() };
}
/** What a release may name: an entry its writer can read. `items` is a plain JSON field that anyone who writes releases could otherwise
 * fill with the id of any entry of any workspace (the tick publishes them as the release's workspace, which refuses an item that is
 * another's, but a release that said so only when it fell due would say it too late). Asked of governed.get, the one answer to
 * "can this person read that entry": the engine's own hook, the workspace checks and the custom roles all give it. Only the items a
 * change ADDS are asked about (the release's stored ones are not): a release that names an entry since deleted can still be scheduled,
 * or have another item taken out. A refusal and an entry that is not there are one answer, so ids cannot be probed. Items the tick
 * would skip (no content type or no entry named) are no one's to check. */
async function assertReleaseItemsReadable(id: string | null, data: Record<string, any>): Promise<void> {
  if (!Array.isArray(data.items)) return;
  const named = (it: any): it is { contentType: string; documentRef: string } =>
    Boolean(it) && typeof it === "object" && typeof it.contentType === "string" && Boolean(it.contentType) && typeof it.documentRef === "string" && Boolean(it.documentRef);
  const keyOf = (it: { contentType: string; documentRef: string }) => it.contentType + "\n" + it.documentRef;
  const kept = new Set<string>();
  if (id) {
    const stored: any = await strapiBookkeeping(() => bookkeepingAdapter(RELEASE_UID).entries.get(RELEASE_UID, id)).catch(() => null);
    for (const it of Array.isArray(stored?.items) ? stored.items : []) if (named(it)) kept.add(keyOf(it));
  }
  const added: { contentType: string; documentRef: string }[] = [];
  for (const it of data.items) {
    if (!named(it) || kept.has(keyOf(it))) continue;
    kept.add(keyOf(it)); // asked once, however often it is named
    added.push(it);
  }
  // Ten at a time: the bar on the content list adds a page of entries in one write, and each is a read of the engine. The first that is
  // refused, in the order they were named, is the one that is said.
  for (let at = 0; at < added.length; at += 10) {
    const answers = await Promise.all(added.slice(at, at + 10).map((it) => governed.get(it.contentType, it.documentRef).then((row) => (row ? null : new CmsError("Not Found", 404)), (e: unknown) => e)));
    for (let i = 0; i < answers.length; i++) {
      const e = answers[i];
      if (!e) continue;
      if (e instanceof CmsError && (e.status ?? 500) < 500) {
        throw new CmsError(`A release names only entries you can read: ${added[at + i].contentType}/${added[at + i].documentRef} is not one.`, 403);
      }
      throw e;
    }
  }
}
/** Who submitted a review's round: the person signed in, never a name the request carries, so the approval rule compares real people.
 * Studio's own server code may name the machine that drafted it (AI translate), which a person then approves like anyone's request. */
function reviewRequester(user: { email?: string | null }, requester?: string): string {
  if (typeof requester === "string" && requester.trim()) return requester.trim();
  return String(user?.email || "").trim() || "unknown";
}
/** A review's update, against the stored review (lib/reviewRules.ts): the entry it names is kept, whoever moves it into "in_review" becomes
 * the submitter of the round, and that person does not approve it. The stored review is read on the scheduler's credential, like
 * assertReviewTargetReadable; a failure to read it refuses the write (the engine's error), and one that is not there is left to
 * tenantGuard's answer. Returns the update with requestedBy set or dropped. */
async function reviewUpdate(id: string, data: Record<string, any>, user: { email?: string | null }): Promise<Record<string, any>> {
  const d: Record<string, any> = { ...data };
  delete d.requestedBy; // never from the request
  if (d.stage === "in_review") d.requestedBy = reviewRequester(user);
  const asks = "contentType" in d || "documentRef" in d || (typeof d.stage === "string" && APPROVING_STAGES.has(d.stage));
  if (!asks) return d;
  const stored: any = await strapiBookkeeping(() => bookkeepingAdapter(REVIEW_UID).entries.get(REVIEW_UID, id));
  if (targetChanged(stored, d)) throw new CmsError(TARGET_CHANGE_MESSAGE, 403);
  if (ownApprovalRefused(stored, d, user?.email)) throw new CmsError(OWN_APPROVAL_MESSAGE, 403);
  return d;
}
/** What a review may name: an entry its writer can read, the question a release's items are asked, for the same reason. `documentRef` is
 * a plain string that anyone who writes reviews can fill with the id of any entry of any workspace, and a review in progress holds that
 * entry back from publishing: filed on another workspace's entry it would stop that workspace publishing it, and its editors could neither
 * see the review nor clear it. Only a change of target is asked about: the Reviews board
 * changes a review's stage, assignee and notes, and the target of a review that is already stored is not asked about again. A refusal and
 * an entry that is not there are one answer, so ids cannot be probed. A review that names no content type or no entry holds nothing back
 * (what holds an entry back is a review of that content type and entry), so there is nothing to ask. */
async function assertReviewTargetReadable(id: string | null, data: Record<string, any>): Promise<void> {
  if (!("documentRef" in data) && !("contentType" in data)) return;
  let contentType = data.contentType, ref = data.documentRef;
  if (id) {
    const stored: any = await strapiBookkeeping(() => bookkeepingAdapter(REVIEW_UID).entries.get(REVIEW_UID, id)).catch(() => null);
    if (!("contentType" in data)) contentType = stored?.contentType;
    if (!("documentRef" in data)) ref = stored?.documentRef;
    if (contentType === stored?.contentType && ref === stored?.documentRef) return; // the target is not changed
  }
  if (typeof contentType !== "string" || !contentType || typeof ref !== "string" || !ref) return;
  const refusal = await governed.get(contentType, ref).then((row) => (row ? null : new CmsError("Not Found", 404)), (e: unknown) => e);
  if (!refusal) return;
  if (refusal instanceof CmsError && (refusal.status ?? 500) < 500) {
    throw new CmsError(`A review names only an entry you can read: ${contentType}/${ref} is not one.`, 403);
  }
  throw refusal;
}
/** A saved page version names the page it is a snapshot of (`contentType` and `documentRef`) and the workspace (`tenantKey`). The
 * engine's tenant hook does not look at the key, and Studio reads and writes the rows on the scheduler's credential, which sees every
 * workspace's, so the rules here are all that scope them (tests/page-version-scope.test.ts). A row's workspace is the one its key
 * names. A row with no key made before VERSIONS_KEYED_FROM (the day from which the Builder sends the key; the engine deletes a
 * version after 90 days: strapi-cms cleanupOldRecords) has the workspace of the page it names. A row with no key made since is
 * nobody's (tenantStamp puts a workspace's key on every version one of its members saves): an operator reads it, no workspace does. */
const VERSIONS_KEYED_FROM = Date.parse("2026-09-06T00:00:00.000Z");
async function versionIsMine(row: Record<string, any> | null | undefined, eff: Tenant): Promise<boolean> {
  if (!row) return false;
  const key = String(row.tenantKey || "");
  if (key) return key === eff.key;
  const madeAt = Date.parse(String(row.createdAt || ""));
  if (!Number.isFinite(madeAt) || madeAt >= VERSIONS_KEYED_FROM) return false;
  return canReadPage(row.contentType, row.documentRef);
}
/** The one page a request pins a list of versions to: a single `documentRef eq` and a single `contentType eq` among its filters. */
function pinnedPage(filter: EntryQuery["filter"] | undefined): { contentType: string; documentRef: string } | null {
  const one = (field: string) => {
    const named = (filter || []).filter((f) => f.field === field);
    return named.length === 1 && named[0].op === "eq" && typeof named[0].value === "string" && named[0].value ? (named[0].value as string) : null;
  };
  const contentType = one("contentType"), documentRef = one("documentRef");
  return contentType && documentRef ? { contentType, documentRef } : null;
}
/** A write to a saved version: the version must be the caller's workspace's (see versionIsMine; one that is not there answers like a
 * foreign one), and it stays a snapshot of the page it was made of. */
async function assertOwnsVersion(id: string, eff: Tenant, data?: Record<string, any>): Promise<void> {
  const row: any = await strapiBookkeeping(() => bookkeepingAdapter(PAGE_VERSION_UID).entries.get(PAGE_VERSION_UID, id)).catch((e) => {
    if (e instanceof CmsError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  });
  if (!(await versionIsMine(row, eff))) throw new CmsError("Cross-tenant operation not permitted", 403);
  for (const field of ["documentRef", "contentType"]) {
    if (data && Object.prototype.hasOwnProperty.call(data, field) && String(data[field] ?? "") !== String(row[field] ?? "")) {
      throw new CmsError("A saved version stays a snapshot of the page it was made of.", 403);
    }
  }
}
/** A scoped caller lists the A/B counters for one page, named by a `documentRef` filter, which they can read (the panel in the Visual
 * Builder asks exactly that); a list that names none, or says anything but "is", is not available to them. */
async function assertCanReadAbCounts(filter: EntryQuery["filter"] | undefined): Promise<void> {
  const ref = pinnedDocumentRef(filter);
  if (!ref) throw new CmsError("A/B counts are read for one page at a time: name it with a documentRef filter.", 403);
  await assertCanReadLanding(ref);
}
async function assertBookkeepingWriteAllowed(uid: string, id: string | null, eff: Tenant | null, user: CurrentUser, data?: Record<string, any>): Promise<void> {
  assertNotSystemRecord(uid, eff === null);
  if (!BOOKKEEPING_UIDS.has(uid)) return;
  if (GENERIC_ROUTE_WRITE_BLOCKED_UIDS.has(uid)) {
    throw new CmsError("This content type must be managed through its own screen, not written directly.", 403);
  }
  // E3: the service agreement is written by saveServiceAgreement and nowhere else (it checks the figures, asks for an operator
  // and audits), so not here, whoever asks. An operator is on no workspace's roster and would pass the checks below, which is why
  // this is above them.
  if (uid === TENANT_UID && data && Object.prototype.hasOwnProperty.call(data, "serviceAgreement")) {
    throw new CmsError("Cannot set serviceAgreement directly — the service agreement is changed from its own card, by an operator, and nowhere else.", 403);
  }
  if (uid === FIELD_POLICY_UID) {
    // Two questions. WHO may write policy: it governs what OTHER roles can see and edit, so only a workspace's administrator (or an
    // unscoped super admin) may, by the one answer adding a person gives (assertWorkspaceAdministrator: from a workspace whose people
    // webx-control keeps, its administrator signed in through it, D22; from any other, the one definition, no custom role and Strapi's
    // Editor role at least). An Author, or someone acting under a custom role, is turned away: they cannot lift the lock on their own
    // role's fields. An operator (no workspace) is not asked.
    if (eff) await assertWorkspaceAdministrator(user, eff, eff.key, "change field access policy");
    // And WHOSE policy: a row is one workspace's (its `tenantKey`), which stamps what a workspace makes (tenantStamp) and is all a
    // workspace's administrator may change or delete, so no administrator changes the policy another workspace's people are held to.
    // A row of no workspace is the platform's (see "Field policies" above): the operator's to change. One that is not there answers
    // like another workspace's, so ids cannot be probed.
    if (eff && id) {
      const row: any = await strapiBookkeeping(() => bookkeepingAdapter(FIELD_POLICY_UID).entries.get(FIELD_POLICY_UID, id)).catch(() => null);
      if (row && !row.tenantKey) throw new CmsError("This policy applies to every workspace: only an operator changes it.", 403);
      if (String(row?.tenantKey || "") !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
    }
    return;
  }
  if (!eff) return; // unscoped super admin — allowed, same exemption as everywhere else in this file
  if (uid === TENANT_UID) {
    // C4 step 7: a workspace is created and removed by an operator: a member who removed their own workspace's row would be on no
    // roster afterwards, and be taken for an operator
    if (!id || data === undefined) throw new CmsError("Workspaces are created and removed by an operator.", 403);
    if (id !== String(eff.documentId ?? eff.id)) throw new CmsError("Cross-tenant operation not permitted", 403);
    // where webx-control keeps the workspace's people, its settings are its administrator's, signed in through webx-control (D22)
    if (await switchedMode(eff.key)) await managerOf(eff.key, "change the workspace's settings");
    const locked = lockedTenantFields(data);
    if (locked.length) throw new CmsError(`Cannot set ${locked.join(", ")} directly — billing state is managed by checkout/webhooks, and the service agreement by an operator, not editable here.`, 403);
    const governedChanges = await governedTenantChanges(eff, data);
    if (governedChanges.length) {
      throw new CmsError(`Cannot change ${governedChanges.join(", ")} here — people, roles, single sign-on, security and the assistant's policy each have their own screen.`, 403);
    }
    return;
  }
  if ((uid === RELEASE_UID || uid === REVIEW_UID) && id) {
    // a scoped caller changes or deletes a release or review of its own workspace only: not another's, and not one that belongs to no
    // workspace, which is an operator's
    if (heldByControl(uid)) {
      await assertOwnsControlRow(uid, id, eff);
    } else {
      await assertOwnsStrapiRow(uid, id, eff);
    }
  }
  if (uid === MENU_ITEM_UID && id) {
    if (heldByControl(uid)) {
      await assertOwnsControlRow(uid, id, eff);
    } else {
      await assertOwnsStrapiRow(uid, id, eff);
    }
  }
  if (uid === BREAKING_NEWS_UID && id) {
    const owner = await trueOwnerOf(uid, id);
    if (owner && owner !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
  }
  if (uid === PAGE_VERSION_UID && id) {
    // Read where the row is held (Strapi, or the control plane once it has page versions), as for the control plane's other rows: a
    // scoped caller changes or deletes a version only if it is their workspace's (its key, or for one from before the key the page's),
    // and one that is not there answers like a foreign one, so ids cannot be probed. trueOwnerOf cannot answer for it (it reads a tenant
    // relation, and this has none). An update cannot move it to another page either.
    await assertOwnsVersion(id, eff, data);
  }
  if (uid === PAGE_TEMPLATE_UID && id) {
    // trueOwnerOf can't answer for this uid — its internal endpoint reads a
    // tenant RELATION and page-template scopes by a plain tenantKey string,
    // so it would return null and wave the write through. Read the row with
    // the same bookkeeping credential the write itself would use instead.
    // A globally-shared template (empty tenantKey) is deliberately NOT
    // editable here: `eff` is non-null, so this caller is workspace-scoped
    // and must own the row outright — sharing one globally is a one-way
    // door only an unscoped super admin can re-open.
    const row: any = await strapiBookkeeping(() => bookkeepingAdapter(PAGE_TEMPLATE_UID).entries.get(PAGE_TEMPLATE_UID, id)).catch(() => null);
    if ((row?.tenantKey || "") !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
  }
}

/** Engine-appropriate tenant stamp for a create/update body — Strapi wants a
 * relation id, WordPress wants its tenant KEY (wordpress.ts resolves that to
 * a wtenant term id itself, since it owns that cache). */
function tenantStamp(uid: string, eff: Tenant | null): Record<string, any> {
  if (!eff) return {};
  // page-template scopes by a plain tenantKey STRING, not a relation (see
  // its schema.json for why), so it can't ride SCOPED's relation stamp
  // below — but it still has to be stamped rather than trusted from the
  // client, or a scoped caller could POST a template carrying another
  // workspace's key. An unscoped super admin (eff === null, returned above)
  // keeps whatever the client sent, which is what lets them save a
  // key-less template shared with every workspace.
  // A page's saved versions are stamped the same way, for the same reason: what the Builder and the agent send is not trusted, and a
  // version made now without its workspace's key would be nobody's (versionIsMine).
  // A field policy is the same: what a member sends is not trusted to say whose it is, or a workspace's administrator could write a row
  // for another's people. The operator's (above) is kept as sent: a row with no key is the platform's, and one with a key is that workspace's.
  if (uid === PAGE_TEMPLATE_UID || uid === PAGE_VERSION_UID || uid === FIELD_POLICY_UID) return { tenantKey: eff.key };
  if (uid.startsWith("wp:")) return WP_SCOPED.has(uid) ? { tenant: eff.key } : {};
  // review.review and release.release both carry a real `tenant` relation
  // (manyToOne -> api::tenant.tenant) in their own schema.json, same shape
  // SCOPED types use — stamped here rather than through SCOPED itself since
  // SCOPED also controls Strapi's own tenant-scoping hook (strapi-cms/src/index.ts)
  // and both are BOOKKEEPING_UIDS whose writes always route through the
  // scheduler's own credential regardless of SCOPED membership, unlike
  // everything else in SCOPED. A review/release row created without the
  // stamp would have tenant:null and belong to no workspace: no scoped list
  // or read returns it, and a scoped caller who holds its id does not change
  // or delete it either (assertOwnsStrapiRow): it is an operator's.
  // The control plane holds them by the workspace's key instead of a relation (heldByControl).
  if ((uid === REVIEW_UID || uid === RELEASE_UID || uid === MENU_ITEM_UID) && heldByControl(uid)) return { tenantKey: eff.key };
  return (SCOPED.has(uid) || uid === REVIEW_UID || uid === RELEASE_UID) ? { tenant: eff.id } : {};
}

// Phase 8 — lets every writeAudit() call site (every governed.*
// write) attribute an action to the WebX Agent without knowing
// anything about it: lib/agent/runtime.ts wraps one run's whole tool-
// execution loop in withAgentActor(runId, fn), and any writeAudit() called
// anywhere underneath that — via governed.update, governed.create, etc. —
// picks up the ambient runId automatically. adminEmail always stays the
// human who ran the agent (the CurrentUser governed.* already resolves from
// THEIR OWN session); only actor/targetRef/the action-name prefix change.
// Same AsyncLocalStorage pattern lib/strapi.ts's tokenOverride already uses
// for the release scheduler's own credential override.
const agentActorStore = new AsyncLocalStorage<{ runId: string }>();
export function withAgentActor<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  return agentActorStore.run({ runId }, fn);
}

async function writeAudit(action: string, uid: string, entryId: any, user: CurrentUser, tenantKey: string | null, via?: { actor: string; targetRef: string }): Promise<void> {
  const agent = agentActorStore.getStore();
  try {
    await withContentAdapter(AUDIT_UID, (a) => a.entries.create(AUDIT_UID, {
      action: agent ? "agent_" + action : action, contentType: uid, entryId: entryId ?? null,
      adminEmail: user.email, tenantKey, at: new Date().toISOString(),
      // `via`: what made the change for the person, where it was not their own hand (a release that fell due)
      ...(agent ? { actor: "agent", targetRef: agent.runId } : via ? { actor: via.actor, targetRef: via.targetRef } : {}),
    }));
  } catch { /* don't let audit failure break the underlying write */ }
}

/** The signed-in user, or a background job's owner (lib/strapi.ts's acting session). */
async function currentUser(): Promise<CurrentUser | null> {
  const acting = actingSession();
  if (acting) return acting.user;
  const cs = await controlSessionOrRefuse();
  if (cs) {
    // a session that may only set up a second factor (`enroll`, the workspace's grace period is over) is nobody to the rest of Studio:
    // its screens refuse it here, the second-factor screens answer before this (C4 step 7). The missing engine credential alone
    // would not stop it, and what webx-control holds, forms and the audit log among it, does not go through the engine
    if (cs.scope !== "full") throw new CmsError("This workspace requires a second factor: set one up first.", 403);
    return controlUser(cs);
  }
  const me = await (await activeAdapter()).auth.me();
  if (!me) return me;
  if (me.isSuperAdmin) {
    // the engine's own super admin (the scheduler, an operator) acts with no workspace and is never turned away here. One who is also on
    // the roster of a workspace whose people webx-control keeps is, signed in this way, no more its administrator than anyone else is
    // (D22, as for adding people): the engine's role is not what makes one there, a session webx-control made is. So every question about
    // administrators (billing, the agent's settings, who sees every job) answers them as it answers an engine Editor there, and yes
    // through a session of webx-control's. A way of asking only: where it cannot be found out they stay as they were
    if (identityWiring() && me.email) {
      try {
        const eff = (await refreshTenantCache()).byEmail.get(me.email.toLowerCase());
        if (eff && (await mayBeSwitched(eff.key))) me.manages = false;
      } catch { /* as they were */ }
    }
    return me;
  }
  // C4 step 7: only the engine's own super admin (the scheduler, an operator) acts with no workspace. Anyone else on no roster is
  // refused: a member who deleted their workspace's row through the generic route, or someone taken off a roster while their
  // session lives, would otherwise act on every workspace
  const cache = await refreshTenantCache();
  if (cache.byKey.size === 0) throw new CmsError("The workspace list cannot be read.", 503);
  const eff = me.email ? await engineConfirmsPlacement(me.email, cache.byEmail.get(me.email.toLowerCase()), cache) : null;
  if (!eff) throw new CmsError("This account belongs to no workspace.", 403);
  await assertSessionIsForPlacement(eff);
  // and where webx-control keeps the workspace's people, managing it is for an administrator signed in through it (D22), never this way
  if (await mayBeSwitched(eff.key)) me.manages = false;
  return me;
}

/** Whether a workspace signs in through webx-control, for who sees what (not where a change goes, which switchedMode asks each time):
 * remembered 30 seconds, and taken as yes when webx-control cannot be asked (the stricter answer). */
const modeSeen = new Map<string, { at: number; switched: boolean }>();
async function mayBeSwitched(tenantKey: string): Promise<boolean> {
  const hit = modeSeen.get(tenantKey);
  if (hit && Date.now() - hit.at < 30_000) return hit.switched;
  let switched: boolean;
  try { switched = (await workspaceMode(tenantKey)) !== "legacy"; } catch { return true; }
  if (modeSeen.size > 5000) modeSeen.clear();
  modeSeen.set(tenantKey, { at: Date.now(), switched });
  return switched;
}

// C4 step 6: who a person signed in through webx-control is to the rest of Studio. Their id and roles are the engine's account
// of the same e-mail, as a background job's owner is (checkOwner below), so what they own and what their roles allow stays the
// same whichever way they signed in while a workspace is on "both"; Strapi acts as that account too (strapi-cms/src/index.ts,
// actingIdentity). Their custom role, and whether they manage the workspace, are webx-control's own (step 7). A session that may only
// set up a second factor gets no roles.
/** What a session made by webx-control may reach through the generic content routes (C4 step 6). Its calls go to
 * Strapi on the scheduler's credential, and Strapi narrows them to the person only for the workspace-scoped types (SCOPED, the same set
 * as strapi-cms/src/index.ts): any other type (MFA enrolments, SSO credentials, embeddings, plugin types, ...) would be read and written
 * as a Super Admin, across every workspace. So such a session reaches the scoped types and the bookkeeping Studio scopes itself, and
 * of the other types Strapi keeps to a workspace (its SCOPED has them; Studio does not govern them as content), the site's datasets
 * and, to read only, what visitors searched for (tests/identity.test.ts keeps the two lists together). */
async function assertControlReachable(uid: string, op: "read" | "write" = "write"): Promise<void> {
  if (actingSession()) return;
  const cs = await controlSessionOrRefuse();
  if (!cs) return;
  // a WordPress workspace's own types (C4 step 9): WordPress holds the call to the person for those (webx-identity.php); a workspace
  // whose engine cannot act for them is refused as a whole, as activeAdapter refuses it
  const engine = await workspaceEngine(cs.tenantKey);
  if (!engineActsForControl(engine)) throw new CmsError("This workspace cannot be opened with this sign-in yet.", 409);
  const scoped = engine === "wordpress" ? WP_SCOPED : SCOPED;
  if (scoped.has(uid) || BOOKKEEPING_UIDS.has(uid)) return;
  if (engine !== "wordpress" && (uid === DATASET_UID || (uid === SEARCH_STAT_UID && op === "read"))) return;
  throw new CmsError("This content type is not available with this sign-in.", 403);
}

/** C4 step 6, where Strapi does not check who is acting itself (step 8): a write to the engine's content from a session made by
 * webx-control reaches Strapi on the scheduler's credential, so Strapi's own rules for the person's role do not narrow it (an
 * Author edits only their own entries and does not publish; there, the call is the scheduler's). Strapi applies only the
 * workspace, field policies and custom roles to it (actingIdentity). There such a write is allowed only to a person whom
 * both sides let write anything: an admin or editor in webx-control (or a super admin) whose Strapi account is an Editor or a
 * Super Admin. Everyone else reads. Bookkeeping and the rows webx-control holds do not depend on Strapi's roles: not here. */
export async function assertControlContentWrite(uid: string | null, what: string): Promise<void> {
  if (actingSession()) return;
  const cs = await controlSessionOrRefuse();
  if (!cs) return;
  // the workspace's own settings, its field policies and its custom roles are managing it (D22), not writing content
  if (uid && MANAGED_UIDS.has(uid)) return assertControlManager(what);
  // other bookkeeping does not depend on Strapi's roles, except what decides what the public site shows: a release publishes its
  // items (as the scheduler, when it is due) and menu items are the site's navigation (C4 step 6)
  if (uid && !CONTENT_LIKE_BOOKKEEPING.has(uid) && (BOOKKEEPING_UIDS.has(uid) || heldByControl(uid))) return;
  // C4 step 8: where Strapi checks webx-control's acting token itself (WEBX_ENGINE_CHECKS_ACTING), it applies the person's base
  // role there (an author writes only their own entries and does not publish, a viewer nothing): an author may write, and the
  // Strapi account's own role does not matter. Where it does not, only an admin or editor whose Strapi account is an Editor or Super Admin.
  // A WordPress workspace is opened this way only where WordPress checks the token, and it applies the role there (step 9)
  const checked = engineChecksRole(await workspaceEngine(cs.tenantKey));
  const user = checked ? null : await currentUser();
  const controlMay = cs.scope === "full" && (cs.superAdmin || cs.role === "admin" || cs.role === "editor" || (checked && cs.role === "author"));
  const strapiMay = checked || Boolean(user?.roles.some((r) => r === "Editor" || r === "Super Admin"));
  if (controlMay && strapiMay) return;
  throw new CmsError(`Your role cannot ${what} with this sign-in yet.`, 403);
}

/** Whether this person changes and deletes only what their engine account made, in a Strapi workspace (governed.entryAccess): an
 * Author. Through a session webx-control made, by the role there, where Strapi holds the call to it (strapiChecksActing; where it does
 * not, an Author writes nothing: assertControlContentWrite); through the engine's own sign-in, by the account's Strapi roles (the Author
 * role's change and delete carry Strapi's is-creator condition). */
async function changesOnlyOwnOnStrapi(user: CurrentUser, eff: Tenant | null): Promise<boolean> {
  if (user.isSuperAdmin || !eff || (eff.engine && eff.engine !== "strapi")) return false;
  const cs = await controlSessionOrRefuse();
  if (cs) return cs.role === "author" && engineChecksRole("strapi");
  return user.roles.includes("Author") && !user.roles.some((r) => r === "Editor" || r === "Super Admin");
}

/** governed.entryAccess's answer: the listed entries this person may not change, and those they may not delete, answered as update and
 * remove answer a change and a delete, so that no change is offered that would only answer 403. Studio's own checks hold for every
 * entry: what the sign-in may write (assertControlContentWrite) and a custom role. Who made an entry is the engine's to say. The Rust
 * engine answers for each entry itself (rust-engine src/main.rs, police). Strapi names each entry's maker (createdBy: the account, or its
 * id), and an Author there changes and deletes only what their engine account made (changesOnlyOwnOnStrapi), the account currentUser's
 * id is: an entry Strapi names no maker for (null) is no one's, so not theirs. An entry that comes with no word of its maker at all is
 * the engine's to answer, and is not listed. */
async function refusedOf(uid: string, listed: EntryList): Promise<{ update: string[]; delete: string[] }> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  const ids = (listed.data as any[]).map((e) => (e?.documentId != null ? String(e.documentId) : null)).filter((id): id is string => id !== null);
  const writes = await lets(() => assertControlContentWrite(uid, "change content"));
  const crp = await resolveCustomRolePermissions(user, eff, uid);
  const update = new Set<string>(writes && (!crp || crp.update) ? [] : ids);
  const remove = new Set<string>(writes && (!crp || crp.delete) ? [] : ids);
  for (const id of listed.cannot?.update ?? []) update.add(id);
  for (const id of listed.cannot?.delete ?? []) remove.add(id);
  if (await changesOnlyOwnOnStrapi(user, eff)) {
    for (const e of listed.data as any[]) {
      if (!e || typeof e !== "object" || e.documentId == null || !("createdBy" in e)) continue;
      const maker = e.createdBy !== null && typeof e.createdBy === "object" ? e.createdBy.id : e.createdBy;
      if (maker == null || String(maker) !== String(user.id)) {
        update.add(String(e.documentId));
        remove.add(String(e.documentId));
      }
    }
  }
  return { update: ids.filter((id) => update.has(id)), delete: ids.filter((id) => remove.has(id)) };
}

const MANAGED_UIDS = new Set([TENANT_UID, FIELD_POLICY_UID, CUSTOM_ROLE_UID]);
const CONTENT_LIKE_BOOKKEEPING = new Set([RELEASE_UID, MENU_ITEM_UID]);

/** D22 for a session made by webx-control: only an admin of the workspace with no custom role (or a super admin) manages it: its
 * people, roles and custom roles, SSO, security, field policies and the assistant's policy. A session from the engines' own sign-in
 * is not asked here (C4 step 7: for a workspace that signs in through webx-control, those screens read and write webx-control). */
export async function assertControlManager(what: string): Promise<void> {
  if (actingSession()) return;
  const cs = await controlSessionOrRefuse();
  if (!cs) return;
  if (cs.scope === "full" && (cs.superAdmin || (cs.role === "admin" && !cs.customRole))) return;
  throw new CmsError(`Only an administrator of this workspace can ${what}.`, 403);
}

// ---------- C4 step 7: a workspace that signs in through webx-control keeps its people and its sign-in there ----------
// (docs/c4-identity-plan.md). For such a workspace ("both" or "control") the Users, Roles, SSO and Security screens read and write
// webx-control (webx-control/src/members.rs), which checks again for itself who may change them (D22), with the person's own access
// token. Strapi is kept in step: its roster, its custom-role assignments and the person's engine account are what the engines' own
// sign-in ("both" keeps it) and Strapi's acting backstop read until step 8, and what a rollback to legacy finds. A workspace on
// legacy is not affected.

/** "both" or "control" when the workspace signs in through webx-control, else null (and always null with the switch off here).
 * Asked each time, never cached: it decides where a change goes. */
async function switchedMode(tenantKey: string): Promise<"both" | "control" | null> {
  const mode = await workspaceMode(tenantKey);
  return mode === "legacy" ? null : mode;
}

/** The workspace's sign-in settings in webx-control when it signs in through it, else null. */
async function controlSettings(tenantKey: string): Promise<WorkspaceSettings | null> {
  if (!(await switchedMode(tenantKey))) return null;
  return viaBroker((b) => b.settings(tenantKey));
}

/** The session that may change a workspace that signs in through webx-control (D22): one made by webx-control in that workspace, of
 * an admin without a custom role or of a super admin. A session from the engines' own sign-in may not: webx-control records who made
 * each change and checks them itself, and could not tell. */
async function managerOf(tenantKey: string, what: string): Promise<ControlSession> {
  assertNotActing(what);
  const cs = await controlSessionOrRefuse();
  if (!cs) throw new CmsError(`This workspace's people and sign-in are kept by webx-control: sign in with your organisation's account to ${what}.`, 403);
  if (cs.tenantKey !== tenantKey) throw new CmsError("Cross-tenant operation not permitted", 403);
  await assertControlManager(what);
  return cs;
}

/** A change of one's own role or membership ends one's own session there (webx-control): forgotten here at once, not 30 s later. */
function forgetIfOwn(cs: ControlSession, email: string): void {
  if (email.toLowerCase() === cs.email.toLowerCase()) identityWiring()?.status.forget(cs.sid);
}

/** The roles Studio gives in a workspace on `engine` that signs in through webx-control: webx-control's catalogue (roles.rs).
 * `viewer` only where the engine checks the acting token itself (Strapi from step 8 with WEBX_ENGINE_CHECKS_ACTING, WordPress from
 * step 9, lib/controlEngines.ts): a viewer has no Strapi account, which Strapi's unsigned acting headers need. A custom role sits on
 * `editor`, as it does on Strapi's Editor. */
const controlRoles = (engine: string | null | undefined) =>
  (engineChecksRole(engine || "strapi") ? ["admin", "editor", "author", "viewer"] : ["admin", "editor", "author"]);
/** The role a person new to Strapi gets there: what "both"'s password sign-in and Strapi's acting backstop go by until step 8. */
const STRAPI_ROLE_FOR: Record<string, string> = { admin: "Editor", editor: "Editor", author: "Author" };

/** A member as the Users screen shows them: their id is their e-mail (what webx-control knows them by). */
function memberView(m: Member): AdminUser {
  const [first, ...rest] = (m.name || "").trim().split(/\s+/);
  return {
    id: m.email, email: m.email, firstname: first || undefined, lastname: rest.join(" ") || undefined, isActive: !m.disabled,
    roles: [m.role || "-", ...(m.customRole ? [m.customRole] : [])], controlRole: m.role, customRole: m.customRole, mfaEnrolled: m.mfaEnrolled,
  };
}

/** The custom role, if one is named, must be one of the workspace's own (400 otherwise). */
async function assertCustomRoleOf(tenantKey: string, roleKey: string | null | undefined): Promise<void> {
  if (!roleKey) return;
  if (!(await getCustomRoles()).some((r) => r.tenantKey === tenantKey && r.roleKey === roleKey)) throw new CmsError("Unknown custom role", 400);
}

/** Strapi kept in step for one person who is now a member: on the workspace's roster, with their custom role assignment, and with an
 * engine account (made for someone new to Strapi, with the role's Strapi equivalent; an account that exists keeps its role, which is
 * the person's in every workspace). Returns that account's password when one was made for "both", where the password sign-in stays,
 * to be shown once; in "control" nobody signs in to the engine with it, so nobody sees it. */
async function mirrorMemberIn(target: Tenant, mode: "both" | "control", p: { email: string; firstname: string; lastname: string; role: string; customRole: string | null }): Promise<string | null> {
  const email = p.email.toLowerCase();
  let password: string | null = null;
  // a role Strapi has no equivalent of (a viewer, from webx-control's copy) gets no account made: it could do nothing there until step 8.
  // Nor does anyone in a WordPress workspace (C4 step 9): WordPress acts for them on webx-control's token, and an account of their own
  // there (for "both"'s application-password sign-in) is an operator's to make, since WordPress makes application passwords itself
  const want = (target.engine || "strapi") === "strapi" ? STRAPI_ROLE_FOR[p.role] : undefined;
  if (want && !(await withEngineAdapter("strapi", (a) => a.auth.findUserByEmail(email)))) {
    const role = (await withEngineAdapter("strapi", (a) => a.auth.listRoles())).find((r) => r.name.toLowerCase() === want.toLowerCase());
    if (!role) throw new CmsError(`Strapi has no ${want} role to give this person`, 500);
    const pw = genTempPassword();
    await withEngineAdapter("strapi", (a) => a.auth.create({ email, firstname: p.firstname || email.split("@")[0], lastname: p.lastname, roleId: role.id, password: pw }));
    password = pw;
  }
  // the roster as it is now, read for this write: one that cannot be read is refused (503), and the copy this process holds is not put back
  // as the roster, which would drop whoever was listed, or taken off, since it was read
  const t = (await freshTenantByKey(target.key, "The workspace list cannot be read.")) ?? target;
  const roster = t.adminEmails || [];
  const assignments = { ...(t.customRoleAssignments || {}) };
  if (p.customRole) assignments[email] = p.customRole; else delete assignments[email];
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, t.documentId ?? t.id, {
    adminEmails: roster.some((e) => e.toLowerCase() === email) ? roster : [...roster, email], customRoleAssignments: assignments,
  }));
  invalidateTenantCache();
  return mode === "both" ? password : null;
}

/** The engines' own all-workspaces roles: Strapi's Super Admin, WordPress's administrator (which Studio counts as a super admin). */
function isEngineSuperRole(name: string): boolean {
  return name === "Super Admin" || name.toLowerCase() === "administrator";
}

/** Someone added to a workspace whose people webx-control keeps (governed.auth.create): the seat limit counted on webx-control's
 * members, a role of webx-control's (or a custom role, on `editor`), webx-control first, then Strapi in step. */
async function addControlMember(target: Tenant, mode: "both" | "control", input: NewUserInput, caller: CurrentUser): Promise<{ user: AdminUser; tempPassword: string | null }> {
  const cs = await managerOf(target.key, "add people");
  const email = String(input.email || "").trim().toLowerCase();
  if (!email.includes("@")) throw new CmsError("A valid email is required", 400);
  let role = String(input.roleId ?? "");
  let customRole: string | null = null;
  if (role.startsWith("custom:")) {
    customRole = role.slice("custom:".length);
    role = "editor";
  }
  if (!controlRoles(target.engine).includes(role)) throw new CmsError(`The role must be one of ${controlRoles(target.engine).join(", ")}, or a custom role.`, 400);
  await assertCustomRoleOf(target.key, customRole);
  const members = await viaBroker((b) => b.members(target.key));
  const already = members.some((m) => m.email === email);
  if (!already && seatLimitExceeded(target.plan, members.length)) {
    throw new CmsError(`This workspace has reached its ${planLimit(target.plan).seats}-seat plan limit — upgrade to add more users.`, 403);
  }
  // C4 step 7: an engine account that is not already this workspace's (a Super Admin, the scheduler, someone on another
  // workspace's roster) is an operator's to add. Strapi gives an e-mail one workspace, so putting it on this roster moves it here:
  // the scheduler or an operator would be narrowed to this workspace, another workspace's member taken from it
  // The roster is Strapi's whichever engine the workspace is on, and so are the operators' and the scheduler's accounts: an address that has
  // one is asked about in every workspace, a WordPress or Rust one too (a Rust workspace has no engine accounts of its own), or the
  // address would be listed here and the operator it names narrowed to this workspace. A WordPress workspace's own accounts are asked as well
  // For a person webx-control has already (one it made on the spot at a sign-in, whom no roster lists, or one whose Add stopped half way: Add
  // is how Strapi is brought in step) only the engine's own accounts are asked about, an operator's or the scheduler's, as a role change
  // asks: listing such an address would narrow that account to this workspace. A new member is asked
  // about every account that is not only this workspace's.
  const onThisRoster = (target.adminEmails || []).some((e) => e.toLowerCase() === email);
  const engines: ("strapi" | "wordpress")[] = target.engine === "wordpress" ? ["strapi", "wordpress"] : ["strapi"];
  for (const engine of engines) {
    const account = await withEngineAdapter(engine, (a) => a.auth.findUserByEmail(email));
    if (account && (account.roles.some(isEngineSuperRole) || (!already && !onThisRoster))) {
      throw new CmsError("This person already has an account that is not only this workspace's: an operator adds them.", 409);
    }
  }
  // and an address another workspace lists is theirs whether or not the engine has an account for it yet (a viewer has none), and
  // whether or not webx-control has them here already (a person it made on the spot is on no roster): see the helper
  await assertNotAnotherWorkspacesAddress(target, email, { accountsAsked: true });
  const firstname = String(input.firstname || "").trim();
  const lastname = String(input.lastname || "").trim();
  const name = [firstname, lastname].filter(Boolean).join(" ");
  const { member } = await viaBroker((b) => b.saveMember(target.key, email, cs.token, { role, customRole, ...(name ? { name } : {}) }));
  let tempPassword: string | null;
  try {
    tempPassword = await mirrorMemberIn(target, mode, { email, firstname, lastname, role, customRole });
  } catch {
    // webx-control has them, which is what counts; adding them again brings Strapi in step (nothing else changes the second time)
    throw new CmsError("Added in webx-control, but Strapi could not be brought in step: add them again to finish.", 502);
  }
  await writeAudit("create_user", "admin::user", email, caller, target.key);
  return { user: memberView(member), tempPassword };
}

/** Strapi kept in step for one person who is no longer a member: off the roster and its assignments; their engine account goes once no
 * workspace lists them, and only theirs (looked up by their e-mail), never a Super Admin's. */
async function mirrorMemberOut(target: Tenant, rawEmail: string): Promise<boolean> {
  const email = rawEmail.toLowerCase();
  const t = (await freshTenantByKey(target.key, "The workspace list cannot be read.")) ?? target; // as in mirrorMemberIn
  const assignments = { ...(t.customRoleAssignments || {}) };
  delete assignments[email];
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, t.documentId ?? t.id, {
    adminEmails: (t.adminEmails || []).filter((e) => e.toLowerCase() !== email), customRoleAssignments: assignments,
  }));
  invalidateTenantCache();
  return removeEngineAccountIfUnlisted(t.engine === "wordpress" ? "wordpress" : "strapi", email);
}

/** Deletes the engine account of `email` when no workspace's roster lists it any more: looked up by that e-mail (never an id a browser
 * sent), and never one with the Super Admin role, which belongs to no workspace. True when it was deleted. */
async function removeEngineAccountIfUnlisted(engine: "strapi" | "wordpress", email: string): Promise<boolean> {
  // whether anybody lists the address is answered from a read of its own (a copy up to half a minute old can lack a roster that listed the
  // address since, and the account would go): a list that cannot be read leaves the account, which is a cleanup nit
  let byKey: Map<string, Tenant>;
  try { ({ byKey } = await readWorkspacesNow("The workspace list cannot be read.")); } catch { return false; }
  if ([...byKey.values()].some((t) => (t.adminEmails || []).some((e) => e.toLowerCase() === email))) return false;
  try {
    const account = await withEngineAdapter(engine, (a) => a.auth.findUserByEmail(email));
    if (!account || account.roles.some((r) => r === "Super Admin" || r.toLowerCase() === "administrator")) return false;
    await withEngineAdapter(engine, (a) => a.auth.remove(account.id));
    // E2: and the record that said it was a single sign-on account (a failure here leaves a record behind, not a failed removal)
    if (engine === "strapi") await forgetSsoCredential(email).catch(() => {});
    return true;
  } catch {
    return false; // the membership is already gone: an account left behind is a cleanup nit, not a reason to fail the removal
  }
}

/** The workspace's custom roles as webx-control keeps a copy of them (records `custom-role`, which the engines read from step 8):
 * written next to Strapi's for a workspace that signs in through webx-control, by the same document id. */
async function mirrorCustomRole(op: "save" | "remove", row: { documentId?: string; tenantKey?: string; roleKey?: string; name?: string; permissions?: any }): Promise<void> {
  const cfg = controlAuditConfig();
  if (!cfg) {
    // not silently: the engines read this copy from step 8; tools/migrate-users.mjs makes it again before then
    console.warn("[governance] webx-control's copy of custom roles is not kept: set WEBX_CONTROL_SERVICE_TOKEN");
    return;
  }
  if (!row.documentId) return;
  const at = (path: string, init: RequestInit) => fetch(cfg.baseUrl + path, {
    ...init, cache: "no-store", signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
  });
  const id = encodeURIComponent(row.documentId);
  if (op === "remove") {
    const r = await at(`/internal/records/custom-role/${id}`, { method: "DELETE" });
    if (!r.ok && r.status !== 404) throw new CmsError("webx-control's copy of the custom role could not be removed", 502);
    return;
  }
  const data = { tenantKey: row.tenantKey, roleKey: row.roleKey, name: row.name, permissions: row.permissions || {} };
  let r = await at(`/internal/records/custom-role/${id}`, { method: "PUT", body: JSON.stringify({ data }) });
  if (r.status === 404) r = await at("/internal/records/custom-role/import", { method: "POST", body: JSON.stringify([{ ...data, documentId: row.documentId }]) });
  if (!r.ok) throw new CmsError("webx-control's copy of the custom role could not be saved", 502);
}

/** A background job that writes content (the draft levels) runs as its owner on the scheduler's credential, so with a session made
 * by webx-control only someone who may write content starts one (C4 step 6). */
export async function assertControlJobLevel(level: AgentLevel): Promise<void> {
  if (AGENT_LEVEL_RANK[level] >= AGENT_LEVEL_RANK.draft) await assertControlContentWrite(null, "start a background job that writes content");
}

const engineAccounts = new Map<string, { at: number; account: AdminUser | null }>();
async function controlUser(cs: ControlSession): Promise<CurrentUser> {
  // their account in the engine of the session's workspace (a WordPress workspace's from C4 step 9; a Rust workspace has none, R3)
  const ws = await workspaceEngine(cs.tenantKey);
  const engine = ws === "wordpress" ? "wordpress" : "strapi";
  const cacheKey = `${ws ?? "strapi"}:${cs.email}`;
  let hit = engineAccounts.get(cacheKey);
  if (!hit || Date.now() - hit.at > 30_000) {
    let account: AdminUser | null = null;
    try { account = ws === "rust" ? null : await withEngineAdapter(engine, (a) => a.auth.findUserByEmail(cs.email)); } catch { account = null; }
    hit = { at: Date.now(), account };
    if (engineAccounts.size > 5000) engineAccounts.clear();
    engineAccounts.set(cacheKey, hit);
  }
  const account = hit.account && hit.account.isActive !== false ? hit.account : null;
  return {
    id: account ? account.id : `control:${cs.uid}`,
    email: cs.email,
    roles: account && cs.scope === "full" ? account.roles : [],
    isSuperAdmin: cs.superAdmin && cs.scope === "full",
    // step 7: the custom role and who manages the workspace are webx-control's (its session names them)
    customRole: cs.customRole,
    manages: cs.scope === "full" && (cs.superAdmin || (cs.role === "admin" && !cs.customRole)),
  };
}

export async function requireUser(): Promise<CurrentUser> {
  const user = await currentUser();
  if (!user) throw new CmsError("Unauthenticated", 401);
  return user;
}

/** In a background job, governed.* reaches only tenant content, plus the review
 * and page-version rows the agent's tools file. Returns the acting session. */
function assertActingUid(uid: string) {
  const acting = actingSession();
  if (acting && !SCOPED.has(uid) && !WP_SCOPED.has(uid) && uid !== REVIEW_UID && uid !== PAGE_VERSION_UID) {
    throw new CmsError("This content type is not available to background jobs.", 403);
  }
  return acting;
}

/** For what a background job must never do, whatever its owner may. */
export function assertNotActing(what: string): void {
  if (actingSession()) throw new CmsError(`Background jobs cannot ${what}.`, 403);
}

// ---------- WebX Agent policy (Phase 8) ----------
// Admin-granted autonomy, resolved the same way every other WebX-owned
// permission layer in this file is: a tenant-wide default (stored in the
// free-form tenant.features JSON — no schema migration, same place
// SSO/analytics/liveChat settings live) with an optional
// per-custom-role override that can only ever RESTRICT it further, never
// widen it — most-restrictive-wins, same convention stripPolicyFields/
// stripCustomRoleFields compose with.
export type AgentLevel = "off" | "read" | "suggest" | "draft" | "draft_submit";
const AGENT_LEVELS: AgentLevel[] = ["off", "read", "suggest", "draft", "draft_submit"];
const AGENT_LEVEL_RANK: Record<AgentLevel, number> = { off: 0, read: 1, suggest: 2, draft: 3, draft_submit: 4 };
function isAgentLevel(v: any): v is AgentLevel { return AGENT_LEVELS.includes(v); }
/** Most-restrictive-wins merge of a tenant-wide default with a per-role
 * override (resolveAgentPolicy's own use below) — exported (this file's
 * internals are otherwise all module-private, see this file's header note on
 * why every cross-cutting feature lives directly in here) purely so
 * tests/agent-tools.test.ts can exercise the real merge rule directly rather
 * than a re-implemented copy. */
export function clampAgentLevel(a: AgentLevel, b: AgentLevel): AgentLevel { return AGENT_LEVEL_RANK[a] <= AGENT_LEVEL_RANK[b] ? a : b; }

/** tools/contentTypes: null = no allowlist beyond the level itself (unset =
 * all on, matching features' own established convention) — a non-null array
 * is an intersection filter, never additive. `reason` is set only when
 * level is "off", for the empty-state UI to explain why (Free plan vs. a
 * workspace admin never having turned it on vs. AGENT_ENABLED=0). */
export type AgentPolicy = {
  level: AgentLevel; tools: string[] | null; contentTypes: string[] | null; tenantKey: string | null; model: string;
  reason?: "disabled" | "unscoped" | "plan" | "not_granted" | "engine";
  /** The tenant's own publicTemplate/engine — lib/agent/tools.ts's
   * page-building tools (get_page_blocks/insert_blocks/replace_block/
   * remove_block/list_block_types) need this to translate a page's stored
   * blocks through blockDialect.ts's toBuilder/toWire (a no-op for
   * "gov-portal", the dialect of every tenant with no template pack of its
   * own) and to pick the right page uid ("wp:page" vs "api::page.page"/
   * "api::landing.landing"). Defaults match VisualBuilder.tsx's own
   * fallbacks for an unresolved tenant or one with no publicTemplate. */
  dialect: string; engine: "strapi" | "wordpress" | "rust";
};

/** Resolved fresh on every call — cheap (rides the existing 30s tenant cache
 * and 15s custom-role cache, no extra network round trip beyond those) — so
 * callers can safely re-check it before every tool call, not just once per
 * run, and a workspace admin flipping the level to "off" mid-run takes
 * effect on the very next tool call. */
export async function resolveAgentPolicy(user: CurrentUser): Promise<AgentPolicy> {
  const empty: AgentPolicy = { level: "off", tools: null, contentTypes: null, tenantKey: null, model: "", dialect: "gov-portal", engine: "strapi" };
  if (process.env.AGENT_ENABLED === "0") return { ...empty, reason: "disabled" };
  const eff = await resolveEffectiveTenant(user.email);
  // Unscoped/super-admin sessions (the scheduler, ops/support staff) have no
  // single workspace whose admin could have granted a policy — deliberately
  // conservative rather than defaulting an unscoped, cross-tenant-reach
  // session to some ambient autonomy level.
  if (!eff) return { ...empty, reason: "unscoped" };
  const dialect = dialectOf(eff.publicTemplate);
  const engine = eff.engine === "wordpress" ? "wordpress" : eff.engine === "rust" ? "rust" : "strapi";
  // a Rust workspace (R3) is reached on webx-control's acting token alone: off where this Studio is not set up for that
  if (engine === "rust" && !engineActsForControl("rust")) return { ...empty, tenantKey: eff.key, dialect, engine, reason: "engine" };
  // the free plan has no assistant; with the plan limits off (WEBX_PLAN_LIMITS, lib/plans.ts) no workspace is on a plan that keeps it back
  if (!planIncludesAssistant(eff.plan)) return { ...empty, tenantKey: eff.key, dialect, engine, reason: "plan" };

  const tenantAgent = (eff.features || {}).agent || {};
  let level: AgentLevel = isAgentLevel(tenantAgent.level) ? tenantAgent.level : "off";
  let tools: string[] | null = Array.isArray(tenantAgent.tools) ? tenantAgent.tools : null;
  let contentTypes: string[] | null = Array.isArray(tenantAgent.contentTypes) ? tenantAgent.contentTypes : null;
  const reason = level === "off" ? "not_granted" : undefined;

  // Per-role override, reserved key "__agent" — role.permissions is keyed by
  // real content-type uid everywhere else (CustomRolePermission), and every
  // real uid is either "api::x.x" or "wp:x"; "__agent" can never collide.
  if (!user.isSuperAdmin) {
    // C4 step 7: webx-control's word on the custom role where it keeps the workspace's people
    const roleKey = user.customRole !== undefined ? user.customRole : (eff.customRoleAssignments || {})[(user.email || "").toLowerCase()];
    if (roleKey) {
      const role = (await getCustomRoles()).find((r) => r.tenantKey === eff.key && r.roleKey === roleKey);
      const roleAgent = role?.permissions?.__agent;
      if (roleAgent && isAgentLevel(roleAgent.level)) {
        level = clampAgentLevel(level, roleAgent.level);
        if (Array.isArray(roleAgent.tools)) tools = tools ? tools.filter((t) => roleAgent.tools.includes(t)) : roleAgent.tools;
        if (Array.isArray(roleAgent.contentTypes)) contentTypes = contentTypes ? contentTypes.filter((c) => roleAgent.contentTypes.includes(c)) : roleAgent.contentTypes;
      }
    }
  }
  const model = tenantAgent.model || (tenantAgent.local ? "webx-local" : "");
  return { level, tools, contentTypes, tenantKey: eff.key, model, dialect, engine, reason: level === "off" ? reason : undefined };
}

/** Workspace-default settings form (AgentSettings.tsx) reads/writes only
 * this — the tenant-wide default; a per-role override is edited alongside
 * that role's other permissions in CustomRoles.tsx, under the same
 * reserved "__agent" key resolveAgentPolicy reads above. */
export type AgentTenantSettings = {
  level: AgentLevel; tools?: string[]; contentTypes?: string[]; model?: string; local?: boolean;
  /** Background jobs and schedules (Phase 9): off until a workspace admin turns them on. */
  background?: boolean; schedules?: boolean;
};

/** What the settings screen is given: the workspace's settings, as any member may read them (what the agent may do for them is theirs
 * to know), and whether this person may change them, which is what the screen goes by to offer the form: the very checks a save
 * makes, answered by assertWorkspaceAdministrator. Left out when they cannot be made (the screen offers, and the save decides). */
export type AgentPolicyView = AgentTenantSettings & Partial<AdministratorAccess>;

export async function getAgentPolicy(tenantKey: string): Promise<AgentPolicyView> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const a = (target.features || {}).agent || {};
  return {
    level: isAgentLevel(a.level) ? a.level : "off",
    tools: Array.isArray(a.tools) ? a.tools : undefined,
    contentTypes: Array.isArray(a.contentTypes) ? a.contentTypes : undefined,
    model: a.model || undefined, local: Boolean(a.local),
    background: Boolean(a.background), schedules: Boolean(a.schedules),
    ...(await administratorAccessIfKnown(caller, eff, tenantKey, "change the agent's settings")),
  };
}

export async function saveAgentPolicy(tenantKey: string, input: AgentTenantSettings): Promise<void> {
  assertNotActing("change the agent's settings");
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  // The agent's autonomy is a workspace administrator's to set, in every workspace (assertWorkspaceAdministrator: one definition of
  // an administrator, the one adding a person asks): an editor under a custom role, or the lowest role (an Author), must not be able
  // to give the agent more reach than their own role has everywhere else in this file. Where webx-control keeps the workspace's
  // people, only its administrator signed in through it (C4 step 7, D22).
  await assertWorkspaceAdministrator(caller, eff, tenantKey, "change the agent's settings");
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  if (!isAgentLevel(input.level)) throw new CmsError("Invalid autonomy level", 400);
  const features = {
    ...(target.features || {}),
    agent: {
      level: input.level, tools: input.tools, contentTypes: input.contentTypes, model: input.model, local: Boolean(input.local),
      background: Boolean(input.background), schedules: Boolean(input.schedules),
    },
  };
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, target.documentId ?? target.id, { features }));
  invalidateTenantCache();
  await writeAudit("agent_policy_update", TENANT_UID, target.documentId ?? target.id, caller, tenantKey);
}

// ---------- Service agreement (E3) ----------
// The figures a workspace's agreement with whoever runs the service promises (lib/cms/serviceAgreement.ts has the rules). They are kept
// on the workspace's own row, in the field the generic content routes cannot write (TENANT_WRITE_LOCKED_FIELDS), next to the plan
// and the billing state: a person with the workspace's own administrator rights is shown them and cannot change them. Only an
// operator can (CurrentUser.isSuperAdmin: the engine's Super Admin, or a super admin signed in through webx-control; the engine's
// Super Admin role is never given out from inside a workspace, see the user screens above), and a person on a workspace's roster
// can read their own workspace's only.

function agreementView(target: Tenant, caller: CurrentUser): AgreementView {
  const { figures, updatedAt } = readStored(target.serviceAgreement);
  return { tenant: target.key, figures, updatedAt, canEdit: mayChangeAgreement(caller) };
}

/** A workspace's agreement as its own people see it (`tenantKey` empty: the caller's own workspace). */
export async function getServiceAgreement(tenantKey?: string): Promise<AgreementView> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  const key = tenantKey || eff?.key || "";
  if (!key) throw new CmsError("Say which workspace.", 400);
  assertCanActOnTenant(eff, key);
  const target = await resolveTenantByKey(key);
  if (!target) throw new CmsError("Unknown workspace", 404);
  return agreementView(target, caller);
}

/** Replaces a workspace's agreement with the figures sent (one that is left out is not set). An operator only: the answer to anyone
 * else is the same whatever they send, and the figures are checked after that. Audited. */
export async function saveServiceAgreement(tenantKey: string, input: unknown): Promise<AgreementView> {
  assertNotActing("change the service agreement");
  const caller = await requireUser();
  if (!mayChangeAgreement(caller)) throw new CmsError("Only an operator can change the service agreement.", 403);
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const target = await resolveTenantByKey(tenantKey);
  if (!target) throw new CmsError("Unknown workspace", 404);
  const parsed = parseAgreementInput(input);
  if (!parsed.ok) throw new CmsError(parsed.message, 400);
  const savedAt = new Date().toISOString();
  const stored = toStored(parsed.figures, savedAt);
  await strapiBookkeeping(() => tenantStore().entries.update(TENANT_UID, target.documentId ?? target.id, { serviceAgreement: stored }));
  invalidateTenantCache();
  await writeAudit("service_agreement_update", TENANT_UID, target.documentId ?? target.id, caller, tenantKey);
  return { tenant: target.key, figures: parsed.figures, updatedAt: stored ? savedAt : null, canEdit: true };
}

/** Monthly agent-run budget (PLAN_LIMITS.agentRuns) — counted from the
 * agent_run audit row runtime.ts writes once at the start of every run
 * (same "enforcement counts the same way it's displayed" discipline as
 * enforceItemLimit/tenantItemCount above). Fails open on a lookup error —
 * a broken counter should never be the reason a run can't start. */
async function enforceAgentRunLimit(eff: Tenant | null): Promise<void> {
  if (!eff) return;
  const limit = planLimit(eff.plan).agentRuns;
  if (!Number.isFinite(limit)) return;
  const monthStart = new Date();
  monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  try {
    const { total } = await withContentAdapter(AUDIT_UID, (a) => a.entries.list<any>(AUDIT_UID, {
      pageSize: 1,
      filter: [
        { field: "tenantKey", op: "eq", value: eff.key },
        { field: "action", op: "eq", value: "agent_run" },
        { field: "at", op: "gte", value: monthStart.toISOString() },
      ],
    }));
    if (total >= limit) throw new CmsError(`This workspace has reached its ${limit}-run monthly agent limit — upgrade to raise it.`, 403);
  } catch (e) {
    if (e instanceof CmsError) throw e;
    // the count lookup itself failed — fail open, same as every other
    // limit/gate check in this file
  }
}

/** The one exported entry point runtime.ts calls, once, at the start of a
 * run — keeps Tenant itself fully private to this module. */
export async function checkAgentRunBudget(user: CurrentUser): Promise<void> {
  const eff = await resolveEffectiveTenant(user.email);
  return enforceAgentRunLimit(eff);
}

/** Sums one numeric field across every row matching `filter` on `uid`,
 * created since `monthStart` — shared by enforceAgentTokenBudget's two
 * sources (background jobs' tokensUsed, interactive runs' audit-log
 * tokens). Paginates rather than trusting one page: a busy Pro workspace
 * can accumulate more rows in a month than fit in one request — a check
 * that only needs a count (see enforceItemLimit) can read just `total` from
 * page 1; this one needs every row's own value. */
async function sumMonthlyField(uid: string, tenantKey: string, monthStart: Date, field: string): Promise<number> {
  let sum = 0;
  let page = 1;
  const pageSize = 500;
  for (;;) {
    const { data, total } = await withContentAdapter(uid, (a) => a.entries.list<any>(uid, {
      page, pageSize,
      filter: [
        { field: "tenantKey", op: "eq", value: tenantKey },
        { field: "createdAt", op: "gte", value: monthStart.toISOString() },
      ],
    }));
    for (const row of data) sum += Number(row?.[field]) || 0;
    if (page * pageSize >= total || data.length === 0) break;
    page++;
  }
  return sum;
}

/** This calendar month's real AI-token usage for a workspace, from the same
 * two sources enforceAgentTokenBudget checks against:
 *   - background jobs' own `tokensUsed` (the running total jobs/runner.ts's
 *     checkpoint already tracks per job, from the checkpoint's own
 *     prompt+completion counters — see that file's tokensOf());
 *   - interactive chat runs' token deltas, recorded by recordAgentRunUsage
 *     below onto a dedicated audit-log row per run (agent-thread's own
 *     `usage` JSON field only ever holds the LATEST run's numbers, not a
 *     history; see that content type's own schema comment).
 * Shared by enforceAgentTokenBudget (the gate) and getAgentUsageSummary
 * below (the Billing page's own display) — one real number, not two
 * separately-maintained ideas of "how much has this workspace used". */
async function monthlyAgentTokenUsage(eff: Tenant): Promise<number> {
  const monthStart = new Date();
  monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const [fromJobs, fromChat] = await Promise.all([
    sumMonthlyField(AGENT_JOB_UID, eff.key, monthStart, "tokensUsed"),
    sumMonthlyField(AUDIT_UID, eff.key, monthStart, "tokens"),
  ]);
  return fromJobs + fromChat;
}

/** Monthly AI-token budget (PLAN_LIMITS.agentMonthlyJobTokens) — see
 * lib/plans.ts's own comment on it. Same "count what's already
 * persisted, don't invent a new counter" discipline
 * enforceAgentRunLimit/enforceItemLimit use. */
async function enforceAgentTokenBudget(eff: Tenant | null): Promise<void> {
  if (!eff) return;
  if (!Number.isFinite(planLimit(eff.plan).agentMonthlyJobTokens)) return; // unlimited plan — skip the sums entirely
  try {
    const used = await monthlyAgentTokenUsage(eff);
    if (tokenBudgetExceeded(eff.plan, used)) {
      throw new CmsError("This workspace has reached its monthly AI usage limit — talk to us about Enterprise to raise it.", 403);
    }
  } catch (e) {
    if (e instanceof CmsError) throw e;
    // the lookup itself failed — fail open, same posture as every other
    // limit/gate check in this file
  }
}

/** The one exported entry point app/api/agent/run/route.ts calls, once,
 * before opening the SSE stream — a mid-stream 403 would be an awkward,
 * non-standard shape (see that route's own header comment on why its
 * checkAgentRunBudget call already works this way). Keeps Tenant itself
 * fully private to this module. */
export async function checkAgentTokenBudget(user: CurrentUser): Promise<void> {
  const eff = await resolveEffectiveTenant(user.email);
  return enforceAgentTokenBudget(eff);
}

/** Billing.tsx's own AI-usage bar. Deliberately never sends the raw
 * used/limit token numbers to the browser — only a 0–100 percent (or a
 * status for the two plan shapes a percentage can't describe) — same
 * posture as the pricing page's own "fair usage, managed automatically"
 * copy: a real limit is enforced, but the actual number stays server-side
 * so it can be retuned later without a client change, and so it never
 * shows up in a network response a technically curious admin could
 * inspect (see agentUsagePercent's own comment in lib/plans.ts).
 *
 *   - "unavailable": this plan has no AI at all (Free) — Billing.tsx hides
 *     the row entirely rather than showing 0%, which would read as "you
 *     have a budget and haven't used it" instead of "not on this plan".
 *   - "unlimited": Enterprise's real Infinity — shown as a filled/labeled
 *     bar with no percentage math to do (dividing by Infinity isn't a
 *     percentage).
 *   - "metered": the normal Pro case — a real percentage of a real budget.
 *
 * Fails open to {status: "metered", percentUsed: 0} on a lookup error,
 * same posture as the enforcement gate itself — a broken counter should
 * show as "0% used", not break the billing page. */
export type AgentUsageSummary = { status: "unavailable" } | { status: "unlimited" } | { status: "metered"; percentUsed: number };

export async function getAgentUsageSummary(user: CurrentUser): Promise<AgentUsageSummary> {
  const eff = await resolveEffectiveTenant(user.email);
  const limit = planLimit(eff?.plan).agentMonthlyJobTokens;
  if (!eff || limit <= 0) return { status: "unavailable" };
  if (!Number.isFinite(limit)) return { status: "unlimited" };
  try {
    const used = await monthlyAgentTokenUsage(eff);
    return { status: "metered", percentUsed: agentUsagePercent(eff.plan, used) };
  } catch {
    return { status: "metered", percentUsed: 0 };
  }
}

/** The metering row enforceAgentRunLimit/checkAgentRunBudget counts —
 * written explicitly (not via writeAudit's own ambient-actor prefixing,
 * since this call IS the thing announcing an agent run started, not a
 * governed.* side effect happening to occur during one) once per run, right
 * after checkAgentRunBudget passes. Never throws — a metering write failing
 * should not be the reason a run can't proceed. */
export async function recordAgentRunStart(user: CurrentUser, runId: string): Promise<void> {
  const eff = await resolveEffectiveTenant(user.email);
  try {
    await withContentAdapter(AUDIT_UID, (a) => a.entries.create(AUDIT_UID, {
      action: "agent_run", contentType: "agent", entryId: runId,
      adminEmail: user.email, tenantKey: eff?.key ?? null, at: new Date().toISOString(),
      actor: "agent", targetRef: runId,
    }));
  } catch { /* metering only — never block a run over this */ }
}

/** The completion-time counterpart to recordAgentRunStart, written once a
 * run's real token usage is known (runtime.ts, right after runSlice
 * returns) — a separate row rather than updating the start-time one, since
 * this file's audit rows are treated as append-only everywhere else. Only
 * this row's `tokens` field feeds enforceAgentTokenBudget's monthly sum;
 * the `agent_run` row from recordAgentRunStart is left at 0/untouched and
 * still only used for the run-count budget. Never throws — same posture as
 * recordAgentRunStart. */
export async function recordAgentRunUsage(user: CurrentUser, runId: string, tokens: number): Promise<void> {
  if (!(tokens > 0)) return;
  const eff = await resolveEffectiveTenant(user.email);
  try {
    await withContentAdapter(AUDIT_UID, (a) => a.entries.create(AUDIT_UID, {
      action: "agent_run_usage", contentType: "agent", entryId: runId,
      adminEmail: user.email, tenantKey: eff?.key ?? null, at: new Date().toISOString(),
      actor: "agent", targetRef: runId, tokens: Math.round(tokens),
    }));
  } catch { /* metering only — never block a run over this */ }
}

// ---------- Agent background jobs (Phase 9) ----------
// Jobs are Strapi bookkeeping (AGENT_JOB_UID, blocked from the generic entries
// route like agent threads). Workers change them only through strapi-cms's
// lease endpoints (lib/agent/jobs/store.server.ts). People create and read
// them here, and cancel/pause/resume/answer through the same compare-and-set
// endpoint. A job's owner and the workspace's administrators (isWorkspaceAdmin:
// the one rule adding a person, billing and the agent's settings ask too) can
// see and control it, so an admin can stop a departed colleague's job; anyone
// else, an Author included, keeps their own and gets a 404 for the rest.

function jobPolicyOf(p: AgentPolicy): JobPolicy {
  return { level: p.level, tools: p.tools, contentTypes: p.contentTypes, model: p.model, dialect: p.dialect, engine: p.engine, tenantKey: p.tenantKey };
}

/** A job as the browser sees it: no checkpoint, lease or saved policy. */
function agentJobView(row: any): any {
  if (!row || typeof row !== "object") return row;
  const { checkpoint, events, leaseToken, leaseOwner, policySnapshot, crashSeq, ...rest } = row;
  return rest;
}

/** Who sees and controls every job and schedule of the workspace: its administrators, by the one rule (signOnRules.mayChangeSignOnRules:
 * webx-control's word for a person whose workspace it keeps (D22), else a member with no custom role who is at least an Editor, or an
 * operator). Everyone else has their own and no one else's. A background job's own session is never one, whoever started it (as it is
 * never one for the plan or the agent's settings). */
const isWorkspaceAdmin = (eff: Tenant, user: CurrentUser) => !actingSession() && mayChangeSignOnRules(user, eff);

async function loadJobForCaller(id: string, user: CurrentUser): Promise<any> {
  const eff = await resolveEffectiveTenant(user.email);
  const row: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_JOB_UID).entries.get(AGENT_JOB_UID, id)).catch(() => null);
  const isOwner = (row?.ownerEmail || "").toLowerCase() === (user.email || "").toLowerCase();
  if (!row || !eff || row.tenantKey !== eff.key || !(isOwner || isWorkspaceAdmin(eff, user))) throw new CmsError("Unknown job", 404);
  return row;
}

async function countJobs(tenantKey: string, runState: string): Promise<number> {
  const { total } = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_JOB_UID).entries.list<any>(AGENT_JOB_UID, {
    pageSize: 1, filter: [{ field: "tenantKey", op: "eq", value: tenantKey }, { field: "runState", op: "eq", value: runState }],
  }));
  return total;
}

export type AgentJobInput = {
  title?: string; goal?: string; template?: string; params?: Record<string, any>;
  threadId?: string; lang?: "en" | "th"; budget?: { maxTokens?: number; maxMinutes?: number };
};

type JobPlanLimits = ReturnType<typeof planLimit>;

/** Every job needs a workspace, an agent that isn't off, a plan that includes jobs, and background jobs turned on. */
async function jobPreconditions(user: CurrentUser): Promise<{ eff: Tenant; policy: AgentPolicy; limits: JobPlanLimits }> {
  const eff = await resolveEffectiveTenant(user.email);
  if (!eff) throw new CmsError("Background jobs run inside a workspace.", 403);
  const policy = await resolveAgentPolicy(user);
  if (policy.level === "off") throw new CmsError("The agent is not available in this workspace.", 403);
  const limits = planLimit(eff.plan);
  if (!limits.agentConcurrentJobs) throw new CmsError("Background jobs need a paid plan.", 403);
  if (!eff.features?.agent?.background) {
    throw new CmsError("Background jobs are turned off for this workspace. A workspace administrator can turn them on in Agent settings.", 403);
  }
  return { eff, policy, limits };
}

/** The panel's status check: the caller's agent policy, whether this workspace runs background jobs, and whether this person is one
 * of its administrators (`admin`: what the screens go by to leave out a link to what only they may change, the agent's settings and
 * the plan; the server decides again at every action). Any member may ask it. */
export async function resolveAgentStatus(user: CurrentUser): Promise<AgentPolicy & { background: boolean; schedules: boolean; admin: boolean }> {
  const policy = await resolveAgentPolicy(user);
  const workspace = await resolveEffectiveTenant(user.email);
  const eff = policy.level === "off" ? null : workspace;
  const limits = eff ? planLimit(eff.plan) : null;
  const agent = eff?.features?.agent;
  return {
    ...policy,
    background: Boolean(agent?.background && limits?.agentConcurrentJobs),
    schedules: Boolean(agent?.background && agent?.schedules && limits?.agentSchedules),
    admin: mayChangeSignOnRules(user, workspace),
  };
}

// Job templates (lib/agent/jobs/templates.ts). Parameters are checked and the
// work is listed here, as the person starting the job, so the preview shows
// exactly what the job will do and a job never covers more than its owner can
// see.

const TEMPLATE_TOOL: Partial<Record<TemplateKey, string>> = { bulk_create: "create_draft_entry", bulk_translate: "translate_fields", audit_all: "audit_entry" };
/** Rough AI tokens per item, for the preview's estimate only. */
const TOKENS_PER_ITEM: Partial<Record<TemplateKey, number>> = { bulk_create: 6000, bulk_translate: 1500, audit_all: 0 };
const PREVIEW_ITEMS = 20;
const ENTRY_TITLE_FIELDS = ["title", "name", "subject", "question", "heading", "label"];

type ExpandedJob = {
  template: TemplateKey; title: string; goal: string; params: Record<string, any>; requiredLevel: AgentLevel;
  count: number; items: { title: string; detail?: string }[]; estimatedTokens: number | null;
};

const entryTitle = (e: any): string =>
  String(ENTRY_TITLE_FIELDS.map((k) => e?.[k]).find((v) => typeof v === "string" && v.trim()) || e?.documentId || e?.id || "").slice(0, 100);

async function entriesForJob(uid: string, o: { q?: string; updatedSince?: string; ids?: string[]; max: number }): Promise<DirectItem[]> {
  const out: DirectItem[] = [];
  if (o.ids?.length) {
    for (const id of o.ids.slice(0, o.max)) {
      const e: any = await governed.get(uid, id).catch(() => null);
      if (e) out.push({ uid, id: String(e.documentId ?? id), title: entryTitle(e) });
    }
    return out;
  }
  const filter: NonNullable<EntryQuery["filter"]> = o.updatedSince ? [{ field: "updatedAt", op: "gte", value: o.updatedSince }] : [];
  for (let page = 1; out.length < o.max && page <= 20; page++) {
    const r = await governed.list(uid, { page, pageSize: 100, sort: "updatedAt:DESC", ...(o.q ? { q: o.q } : {}), ...(filter.length ? { filter } : {}) });
    for (const e of r.data as any[]) {
      const id = String(e?.documentId ?? e?.id ?? "");
      if (id) out.push({ uid, id, title: entryTitle(e) });
      if (out.length >= o.max) break;
    }
    if (page >= (r.pageCount || 1)) break;
  }
  return out;
}

async function expandJob(eff: Tenant, policy: AgentPolicy, rawKey: unknown, rawParams: unknown, lang: "en" | "th"): Promise<ExpandedJob> {
  if (!isTemplateKey(rawKey)) throw new CmsError("Unknown job template.", 400);
  const key = rawKey;
  let p: any;
  try {
    p = parseTemplateParams(key, rawParams);
  } catch (e) {
    if (e instanceof TemplateError) throw new CmsError(e.message, 400);
    throw e;
  }
  const requiredLevel = requiredLevelFor(key, p, policy.level);
  if (AGENT_LEVEL_RANK[policy.level] < AGENT_LEVEL_RANK[requiredLevel]) {
    throw new CmsError(`This job needs the agent's "${requiredLevel}" autonomy level, and this workspace grants "${policy.level}".`, 403);
  }
  const tool = TEMPLATE_TOOL[key];
  if (tool && policy.tools && !policy.tools.includes(tool)) {
    throw new CmsError(`This job uses the ${tool} tool, which isn't enabled for the agent in this workspace.`, 403);
  }

  const uids: string[] = key === "bulk_translate" ? [p.contentType] : key === "custom" ? [] : p.contentTypes;
  const names: Record<string, string> = {};
  if (uids.length) {
    const governable = await listGovernableContentTypes(eff.key);
    for (const u of uids) {
      const ct = governable.find((c) => c.uid === u);
      if (!ct) throw new CmsError(`${u} isn't a content type in this workspace.`, 400);
      if (policy.contentTypes && !policy.contentTypes.includes(u)) throw new CmsError(`The agent isn't allowed to work with ${ct.label} in this workspace.`, 403);
      names[u] = ct.label;
    }
  }
  const title = templateTitle(key, p, names, lang);

  if (key === "custom") {
    return { template: key, title, goal: p.goal, params: p.tools ? { tools: p.tools } : {}, requiredLevel, count: 0, items: [], estimatedTokens: null };
  }
  if (key === "bulk_create") {
    const schemas: ContentTypeSchema[] = [];
    for (const u of uids) {
      const s = await getContentTypeSchema(u);
      if (s) schemas.push(s);
    }
    const plan = bulkCreatePlan(p, names);
    return {
      template: key, title, goal: bulkCreateGoal(p, schemas), params: { ...p, plan }, requiredLevel, count: plan.length,
      items: plan.slice(0, PREVIEW_ITEMS).map((i) => ({ title: i.title })), estimatedTokens: plan.length * (TOKENS_PER_ITEM.bulk_create ?? 0),
    };
  }
  let items: DirectItem[] = [];
  if (key === "bulk_translate") {
    items = await entriesForJob(p.contentType, p);
  } else {
    for (const u of uids) {
      if (items.length >= p.max) break;
      items.push(...(await entriesForJob(u, { updatedSince: p.updatedSince, max: p.max - items.length })));
    }
  }
  const goal = key === "bulk_translate"
    ? `Translate ${items.length} ${names[p.contentType]} entries into ${p.targetLocale} and file each translation for review.`
    : `Audit ${items.length} entries of ${uids.map((u) => names[u]).join(", ")}.`;
  return {
    template: key, title, goal, params: { ...p, items }, requiredLevel, count: items.length,
    items: items.slice(0, PREVIEW_ITEMS).map((i) => ({ title: i.title || i.id, detail: names[i.uid] || i.uid })),
    estimatedTokens: items.length * (TOKENS_PER_ITEM[key] ?? 0),
  };
}

type NewJob = {
  template: TemplateKey; title: string; goal: string; params: Record<string, any>; requiredLevel: AgentLevel;
  lang: "en" | "th"; threadId: string | null; budget?: AgentJobInput["budget"]; checkpoint?: unknown;
};

/** A Rust workspace's jobs (R3) reach the engine on webx-control's token for the job, which it gives only for a job in its own
 * queue: without that queue none is made, rather than one that could never reach the engine. */
function assertJobsEngine(eff: Tenant): void {
  if (eff.engine === "rust" && !controlQueueConfig()) throw new CmsError("Background jobs for this workspace need webx-control's job queue (WEBX_CONTROL_QUEUE=1).", 409);
}

async function insertAgentJob(user: CurrentUser, eff: Tenant, policy: AgentPolicy, limits: JobPlanLimits, j: NewJob): Promise<any> {
  assertJobsEngine(eff);
  await assertControlJobLevel(j.requiredLevel);
  const unfinished = (await countJobs(eff.key, "queued")) + (await countJobs(eff.key, "running")) + (await countJobs(eff.key, "paused"));
  if (unfinished >= limits.agentQueuedJobs) {
    throw new CmsError(`This workspace already has ${unfinished} unfinished background jobs, the most its plan allows. Wait for some to finish or cancel them.`, 429);
  }
  await checkAgentRunBudget(user);
  await enforceAgentTokenBudget(eff);

  const within = (asked: number | undefined, max: number) => (asked && asked > 0 ? Math.min(asked, max) : max);
  const created: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_JOB_UID).entries.create(AGENT_JOB_UID, {
    tenantKey: eff.key, ownerEmail: user.email, ownerUserId: String(user.id), engine: eff.engine || "strapi",
    threadId: j.threadId, template: j.template, title: j.title.trim().slice(0, 120), goal: j.goal, params: j.params,
    lang: j.lang, requiredLevel: j.requiredLevel, policySnapshot: jobPolicyOf(policy), onQuestion: "wait",
    runState: "queued", attempts: 0, checkpointSeq: 0, eventSeq: 0, tokensUsed: 0, checkpoint: j.checkpoint ?? null,
    // no number where the plan sets none (limits off, or an unlimited plan): the runner reads a missing budget as unlimited, and
    // Infinity would be stored as null
    budget: {
      maxTokens: finiteOrUndefined(within(j.budget?.maxTokens, limits.agentJobTokenBudget)),
      maxMinutes: finiteOrUndefined(within(j.budget?.maxMinutes, limits.agentJobMaxMinutes)),
    },
  }));
  await recordAgentRunStart(user, `job:${created?.documentId}`);
  await writeAudit("agent_job_create", AGENT_JOB_UID, created?.documentId ?? null, user, eff.key);
  return agentJobView(created);
}

export async function createAgentJob(input: AgentJobInput): Promise<any> {
  assertNotActing("create background jobs");
  const user = await requireUser();
  const { eff, policy, limits } = await jobPreconditions(user);
  const lang = input.lang === "th" ? "th" : "en";
  const key = input.template || "custom";
  const params = key === "custom" ? { ...(input.params || {}), goal: input.params?.goal ?? input.goal } : input.params;
  const job = await expandJob(eff, policy, key, params, lang);
  if ((job.template === "bulk_translate" || job.template === "audit_all") && !job.count) {
    throw new CmsError("No entries match, so this job would have nothing to do.", 400);
  }
  return insertAgentJob(user, eff, policy, limits, {
    template: job.template, title: String(input.title || job.title), goal: job.goal, params: job.params,
    requiredLevel: job.requiredLevel, lang, threadId: input.threadId || null, budget: input.budget,
  });
}

/** The same checks and listing as starting a job, without starting it. */
export async function previewAgentJob(input: { template?: string; params?: any; lang?: string }): Promise<any> {
  const user = await requireUser();
  const { eff, policy, limits } = await jobPreconditions(user);
  const job = await expandJob(eff, policy, input.template, input.params, input.lang === "th" ? "th" : "en");
  return {
    template: job.template, title: job.title, requiredLevel: job.requiredLevel, count: job.count, items: job.items,
    // null where a job has no token budget (plan limits off): the screens then say what the job is expected to use, with no budget to compare
    estimatedTokens: job.estimatedTokens, tokenBudget: finiteOrUndefined(limits.agentJobTokenBudget) ?? null,
  };
}

/**
 * "Continue in background": a conversation that stopped where it can resume
 * becomes a custom job that picks up from its checkpoint. The conversation
 * gives the checkpoint up, so the chat and the job can't both carry on.
 */
export async function createAgentJobFromThread(threadId: string, lang?: string): Promise<any> {
  assertNotActing("create background jobs");
  const user = await requireUser();
  const thread = await loadOwnedThread(threadId, user);
  const cp = parseCheckpoint(thread.checkpoint);
  if (!cp) throw new CmsError("This conversation has nothing to continue.", 409);
  if (thread.runState === "running") throw new CmsError("This conversation is still running.", 409);
  const { eff, policy, limits } = await jobPreconditions(user);
  if (thread.tenantKey && thread.tenantKey !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
  const firstAsk = cp.history.find((h) => h.kind === "user") as { text?: string } | undefined;
  const goal = String(firstAsk?.text || thread.title || "Continue the conversation").trim().slice(0, 8000);
  const job = await insertAgentJob(user, eff, policy, limits, {
    template: "custom", title: String(thread.title || goal), goal, params: {}, requiredLevel: policy.level,
    lang: lang === "th" || lang === "en" ? lang : cp.lang, threadId,
    // A job has no open editor to hand proposals to, so its draft tools write (within the owner's level).
    checkpoint: { ...cp, mode: "job", ref: { kind: "none" } },
  });
  await strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.update(AGENT_THREAD_UID, threadId, { checkpoint: null, runState: "done" }));
  return job;
}

export async function listAgentJobs(): Promise<any[]> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  if (!eff) return [];
  const filter: NonNullable<EntryQuery["filter"]> = [{ field: "tenantKey", op: "eq", value: eff.key }];
  if (!isWorkspaceAdmin(eff, user)) filter.push({ field: "ownerEmail", op: "eq", value: user.email || "" });
  const { data } = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_JOB_UID).entries.list<any>(AGENT_JOB_UID, { filter, sort: "createdAt:DESC", pageSize: 100 }));
  return data.map(agentJobView);
}

export async function getAgentJob(id: string): Promise<any> {
  const user = await requireUser();
  return agentJobView(await loadJobForCaller(id, user));
}

/** Events after `after` (their seq), for polling, with the job's current state. */
export async function getAgentJobEvents(id: string, after: number): Promise<{ events: any[]; job: any }> {
  const user = await requireUser();
  const row = await loadJobForCaller(id, user);
  const events = (Array.isArray(row.events) ? row.events : []).filter((e: any) => Number(e?.seq) > after);
  return { events, job: agentJobView(row) };
}

const JOB_ACTIONS: JobControlAction[] = ["cancel", "pause", "resume", "answer"];
const JOB_ACTION_DONE: Record<JobControlAction, string> = { cancel: "cancelled", pause: "paused", resume: "resumed", answer: "answered" };
const JOB_STATE_TEXT: Record<string, string> = {
  queued: "is waiting to run", running: "is running", paused: "is paused", done: "has finished", failed: "has failed", cancelled: "was cancelled",
};

export async function controlAgentJob(id: string, action: string, answer?: string): Promise<any> {
  assertNotActing("change background jobs");
  if (!JOB_ACTIONS.includes(action as JobControlAction)) throw new CmsError("Unknown action", 404);
  const user = await requireUser();
  const row = await loadJobForCaller(id, user);
  const r = await controlJob(row.documentId, action as JobControlAction, answer);
  if (!r.ok) {
    const state = JOB_STATE_TEXT[r.job?.runState ?? row.runState] ?? `is ${row.runState}`;
    throw new CmsError(`This job ${state}, so it can't be ${JOB_ACTION_DONE[action as JobControlAction]}.`, 409);
  }
  await writeAudit(`agent_job_${action}`, AGENT_JOB_UID, row.documentId, user, row.tenantKey);
  return r.job;
}

/** For the jobs indicator: active, waiting for an answer, and failed in the last week. */
export async function agentJobsSummary(): Promise<{ active: number; waiting: number; failed: number }> {
  const jobs = await listAgentJobs();
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return {
    active: jobs.filter((j) => j.runState === "queued" || j.runState === "running").length,
    waiting: jobs.filter((j) => j.runState === "paused" && j.stateReason === "needs_input").length,
    failed: jobs.filter((j) => j.runState === "failed" && Date.parse(j.finishedAt || j.updatedAt || "") > weekAgo).length,
  };
}

/** Each workspace's concurrent-job limit for the worker's claim: 0 unless background jobs are on and the plan allows them. */
export async function agentJobCaps(): Promise<{ caps: Record<string, number>; defaultCap: number }> {
  const { byKey } = await refreshTenantCache();
  const caps: Record<string, number> = {};
  for (const [key, t] of byKey) caps[key] = t.features?.agent?.background ? agentJobCap(t.plan) : 0;
  return { caps, defaultCap: 0 };
}

/**
 * Runs `fn` as a background job's owner, or says why the job may no longer
 * act as them (lib/agent/jobs/owner.ts). Checked before every slice: the
 * tenant is re-read, the owner looked up again by email (same account id,
 * still active), and their live policy combined with the one saved when the
 * job was created. Inside `fn` there is no session: the scheduler's
 * credential authenticates, the acting session supplies the identity, and
 * governed.* fails closed on anything outside the owner's tenant.
 */
export async function runAsJobOwner<T>(
  job: AgentJobRow, fn: (owner: JobOwner) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: OwnerRefusal }> {
  const { engine, user, verdict } = await checkOwner(job);
  if (!verdict.ok) return verdict;
  if (!user?.email) return { ok: false, reason: "owner_revoked" };
  const policy = { ...verdict.policy, model: verdict.policy.model || process.env.LITELLM_MODEL || "webx-default" };
  const owner: JobOwner = { user, policy, lang: job.lang === "th" ? "th" : "en" };
  const value = await actAsOwner(engine, job.tenantKey, user, job.documentId, `job:${job.documentId}`, () => fn(owner));
  return { ok: true, value };
}

type OwnedRow = Pick<AgentJobRow, "tenantKey" | "ownerEmail" | "ownerUserId" | "engine" | "requiredLevel" | "policySnapshot">;

/** Whether a job or schedule may still act as its owner, with the facts that decided it (lib/agent/jobs/owner.ts). */
async function checkOwner(row: OwnedRow) {
  invalidateTenantCache();
  const tenant = await resolveTenantByKey(row.tenantKey);
  const engine: "strapi" | "wordpress" | "rust" = tenant?.engine === "wordpress" ? "wordpress" : tenant?.engine === "rust" ? "rust" : "strapi";
  // C4 step 7: where webx-control keeps the workspace's people, it is asked too (and a webx-control that cannot be asked stops this
  // slice, which is tried again, rather than letting it run on the engine's word alone)
  const inControl = tenant && (await switchedMode(tenant.key)) ? { member: await viaBroker((b) => b.member(tenant.key, row.ownerEmail)) } : null;
  // a Rust workspace has no engine accounts (R3): its people are webx-control's, under the id their sessions have (controlUser)
  const member = inControl?.member;
  const account: AdminUser | null = !tenant ? null
    : engine !== "rust" ? await withEngineAdapter(engine, (a) => a.auth.findUserByEmail(row.ownerEmail))
    : member?.uid ? { id: `control:${member.uid}`, email: member.email, roles: [], isActive: !member.disabled } : null;
  const user: CurrentUser | null = account
    ? { id: account.id, email: account.email, roles: account.roles, isSuperAdmin: false, ...(inControl ? { customRole: inControl.member?.customRole ?? null } : {}) }
    : null;
  const live = user ? await resolveAgentPolicy(user) : null;
  let verdict = evaluateJobOwner(row, {
    tenant: tenant ? { key: tenant.key, engine, plan: tenant.plan, adminEmails: tenant.adminEmails, features: tenant.features } : null,
    account: account ? { id: account.id, email: account.email, active: account.isActive !== false } : null,
    livePolicy: live && live.level !== "off" ? jobPolicyOf(live) : null,
    planLimits: planLimitsOn(),
  });
  // the owner must still be one of the workspace's people there (or a super admin), enabled, and for a job that writes, one whose role
  // there writes (as starting it needed, assertControlJobLevel)
  if (verdict.ok && inControl) {
    const m = inControl.member;
    const writes = AGENT_LEVEL_RANK[row.requiredLevel as AgentLevel] >= AGENT_LEVEL_RANK.draft;
    // R7 too (C4 step 7): an owner past the workspace's second-factor deadline without one waits, as webx-control's job tokens do
    if (!m || m.disabled || m.mfaOverdue || (writes && !m.superAdmin && m.role !== "admin" && m.role !== "editor")) verdict = { ok: false, reason: "owner_revoked" };
  }
  return { tenant, engine, user, verdict };
}

/** Runs `fn` in an acting session: the scheduler's credential authenticates, the owner's identity and tenant apply. */
async function actAsOwner<T>(engine: "strapi" | "wordpress" | "rust", tenantKey: string, user: CurrentUser, jobId: string, actorRef: string, fn: () => Promise<T>): Promise<T> {
  // C4 step 10: in a workspace with a service account of its own, a job webx-control holds (whose calls carry its token) works on
  // that account (lib/workspaceCredentials.ts): the engines refuse it without the token, and believe it for its workspace only. The
  // bookkeeping a job does stays on the shared account (strapiBookkeeping puts that in place around it)
  let own: string | null = null;
  if (controlQueueConfig()) {
    try { own = await workspaceCredential(tenantKey, engine); } catch { throw new CmsError("This workspace's engine credential cannot be had", 503); }
  }
  // a Rust workspace has no shared account (R3): its own write token, or nothing
  const token = own ?? (engine === "rust" ? null : engine === "wordpress" ? await schedulerWpToken() : await schedulerStrapiToken());
  if (!token) throw new CmsError("No service credential is configured for background jobs", 500);
  return withServiceToken(token, () =>
    withActingSession({ engine, tenantKey, email: user.email!, user, jobId }, () => withAgentActor(actorRef, fn)));
}

// ---------- Agent schedules (Phase 9, M6) ----------
// A schedule starts a template job on a recurrence (lib/agent/recurrence.ts),
// with its owner's authority for AUTHORIZATION_DAYS after they last saved or
// turned it on. People manage schedules here; the scheduler's tick advances
// them through strapi-cms's compare-and-set endpoints
// (processAgentScheduleTick). The owner and the workspace's administrators can
// see a schedule. Only the owner can change it or turn it on, since that
// authorizes it again as them; an administrator can turn it off or delete it.

export type AgentScheduleInput = {
  name?: string; template?: string; params?: Record<string, any>; recurrence?: unknown; lang?: "en" | "th"; enabled?: boolean;
};

/** A schedule as the browser sees it: no saved policy or tick bookkeeping. */
function agentScheduleView(row: any): any {
  if (!row || typeof row !== "object") return row;
  const { policySnapshot, runSeq, countedJobId, ...rest } = row;
  return rest;
}

async function loadScheduleForCaller(id: string, user: CurrentUser): Promise<{ row: any; eff: Tenant; isOwner: boolean }> {
  const eff = await resolveEffectiveTenant(user.email);
  const row: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.get(AGENT_SCHEDULE_UID, id)).catch(() => null);
  const isOwner = (row?.ownerEmail || "").toLowerCase() === (user.email || "").toLowerCase();
  if (!row || !eff || row.tenantKey !== eff.key || !(isOwner || isWorkspaceAdmin(eff, user))) throw new CmsError("Unknown schedule", 404);
  return { row, eff, isOwner };
}

/** Everything a job needs, plus schedules turned on and a plan that includes them. */
async function schedulePreconditions(user: CurrentUser) {
  const pre = await jobPreconditions(user);
  if (!pre.limits.agentSchedules) throw new CmsError("Schedules need a paid plan.", 403);
  if (!pre.eff.features?.agent?.schedules) {
    throw new CmsError("Schedules are turned off for this workspace. A workspace administrator can turn them on in Agent settings.", 403);
  }
  return pre;
}

/** The same checks as starting the job now; the parameters are stored without listed entries, which each run lists again. */
async function checkSchedule(eff: Tenant, policy: AgentPolicy, input: AgentScheduleInput, lang: "en" | "th") {
  if (!isTemplateKey(input.template) || !TEMPLATES[input.template].schedulable) throw new CmsError("This kind of job can't be scheduled.", 400);
  let recurrence: Recurrence;
  try {
    recurrence = parseRecurrence(input.recurrence);
  } catch (e) {
    if (e instanceof RecurrenceError) throw new CmsError(e.message, 400);
    throw e;
  }
  const job = await expandJob(eff, policy, input.template, input.params, lang);
  await assertControlJobLevel(job.requiredLevel);
  const params: Record<string, any> = { ...parseTemplateParams(input.template, input.params) };
  if (input.template !== "custom" && input.params?.sinceLastRun) params.sinceLastRun = true;
  return { recurrence, job, params };
}

async function countActiveSchedules(tenantKey: string): Promise<number> {
  const { total } = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.list<any>(AGENT_SCHEDULE_UID, {
    pageSize: 1, filter: [{ field: "tenantKey", op: "eq", value: tenantKey }, { field: "enabled", op: "eq", value: true }],
  }));
  return total;
}

export async function listAgentSchedules(): Promise<any[]> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  if (!eff) return [];
  const filter: NonNullable<EntryQuery["filter"]> = [{ field: "tenantKey", op: "eq", value: eff.key }];
  if (!isWorkspaceAdmin(eff, user)) filter.push({ field: "ownerEmail", op: "eq", value: user.email || "" });
  const { data } = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.list<any>(AGENT_SCHEDULE_UID, { filter, sort: "createdAt:DESC", pageSize: 100 }));
  return data.map(agentScheduleView);
}

export async function createAgentSchedule(input: AgentScheduleInput): Promise<any> {
  assertNotActing("create schedules");
  const user = await requireUser();
  const { eff, policy, limits } = await schedulePreconditions(user);
  assertJobsEngine(eff);
  const lang = input.lang === "th" ? "th" : "en";
  const { recurrence, job, params } = await checkSchedule(eff, policy, input, lang);
  const active = await countActiveSchedules(eff.key);
  if (active >= limits.agentSchedules) throw new CmsError(`This workspace already has ${active} active schedules, the most its plan allows.`, 429);
  const now = Date.now();
  const created: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.create(AGENT_SCHEDULE_UID, {
    tenantKey: eff.key, ownerEmail: user.email, ownerUserId: String(user.id), engine: eff.engine || "strapi",
    name: String(input.name || job.title).trim().slice(0, 120), template: job.template, params, lang, recurrence,
    enabled: true, nextRunAt: new Date(nextOccurrence(recurrence, now)).toISOString(), runSeq: 0, consecutiveFailures: 0,
    authorizedAt: new Date(now).toISOString(), authorizedUntil: authorizationUntil(now),
    requiredLevel: job.requiredLevel, policySnapshot: jobPolicyOf(policy),
  }));
  await writeAudit("agent_schedule_create", AGENT_SCHEDULE_UID, created?.documentId ?? null, user, eff.key);
  return agentScheduleView(created);
}

/**
 * `{ enabled: false }` alone turns a schedule off (its owner or a workspace
 * administrator). Anything else is the owner saving it, which also turns it
 * on and authorizes it for another AUTHORIZATION_DAYS.
 */
export async function updateAgentSchedule(id: string, input: AgentScheduleInput): Promise<any> {
  assertNotActing("change schedules");
  const user = await requireUser();
  const { row, eff, isOwner } = await loadScheduleForCaller(id, user);
  const seq = (Number(row.runSeq) || 0) + 1;

  if (input.enabled === false && Object.keys(input).every((k) => k === "enabled")) {
    const patch = { enabled: false, disabledReason: "user", disabledAt: new Date().toISOString(), runSeq: seq };
    await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.update(AGENT_SCHEDULE_UID, row.documentId, patch));
    await writeAudit("agent_schedule_disable", AGENT_SCHEDULE_UID, row.documentId, user, eff.key);
    return agentScheduleView({ ...row, ...patch });
  }

  if (!isOwner) throw new CmsError("Only the person who created this schedule can change it or turn it on.", 403);
  const { policy, limits } = await schedulePreconditions(user);
  const merged: AgentScheduleInput = {
    name: input.name ?? row.name, template: input.template ?? row.template, params: input.params ?? row.params ?? {},
    recurrence: input.recurrence ?? row.recurrence, lang: input.lang ?? row.lang,
  };
  const lang = merged.lang === "th" ? "th" : "en";
  const { recurrence, job, params } = await checkSchedule(eff, policy, merged, lang);
  if (!row.enabled) {
    const active = await countActiveSchedules(eff.key);
    if (active >= limits.agentSchedules) throw new CmsError(`This workspace already has ${active} active schedules, the most its plan allows.`, 429);
  }
  const now = Date.now();
  const patch = {
    name: String(merged.name || job.title).trim().slice(0, 120), template: job.template, params, lang, recurrence,
    enabled: true, nextRunAt: new Date(nextOccurrence(recurrence, now)).toISOString(), runSeq: seq,
    consecutiveFailures: row.enabled ? Number(row.consecutiveFailures) || 0 : 0, disabledReason: null, disabledAt: null,
    authorizedAt: new Date(now).toISOString(), authorizedUntil: authorizationUntil(now),
    requiredLevel: job.requiredLevel, policySnapshot: jobPolicyOf(policy),
  };
  await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.update(AGENT_SCHEDULE_UID, row.documentId, patch));
  await writeAudit("agent_schedule_update", AGENT_SCHEDULE_UID, row.documentId, user, eff.key);
  return agentScheduleView({ ...row, ...patch });
}

export async function deleteAgentSchedule(id: string): Promise<void> {
  assertNotActing("delete schedules");
  const user = await requireUser();
  const { row, eff } = await loadScheduleForCaller(id, user);
  await strapiBookkeeping(() => bookkeepingAdapter(AGENT_SCHEDULE_UID).entries.remove(AGENT_SCHEDULE_UID, row.documentId));
  await writeAudit("agent_schedule_delete", AGENT_SCHEDULE_UID, row.documentId, user, eff.key);
}

/** "Run now": the owner starts the schedule's job at once. The schedule's own timing is unchanged. */
export async function runAgentScheduleNow(id: string): Promise<any> {
  assertNotActing("start jobs");
  const user = await requireUser();
  const { row, isOwner } = await loadScheduleForCaller(id, user);
  if (!isOwner) throw new CmsError("Only the person who created this schedule can run it.", 403);
  return createAgentJob({ template: row.template, params: row.params || {}, lang: row.lang === "th" ? "th" : "en", title: row.name });
}

/** The scheduler's tick: starts due schedules' jobs, and skips or turns off the rest (lib/agent/jobs/schedules.ts). */
export async function processAgentScheduleTick(): Promise<TickReport> {
  const owners = new Map<string, Awaited<ReturnType<typeof checkOwner>>>();
  return runScheduleTick({
    now: () => Date.now(),
    due: () => dueSchedules(),
    async owner(s) {
      const checked = await checkOwner(s);
      owners.set(s.documentId, checked);
      const t = checked.tenant;
      return { verdict: checked.verdict, schedulesOn: Boolean(t?.features?.agent?.schedules && planLimit(t.plan).agentSchedules) };
    },
    async lastJob(jobId) {
      const j: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_JOB_UID).entries.get(AGENT_JOB_UID, jobId)).catch(() => null);
      return j ? { runState: j.runState, outcome: j.outcome } : null;
    },
    async prepare(s, policy) {
      const { tenant, engine, user } = owners.get(s.documentId) ?? (await checkOwner(s));
      if (!tenant || !user?.email) return { disable: "owner_revoked" };
      const limits = planLimit(tenant.plan);
      const lang = s.lang === "th" ? "th" : "en";
      const params: Record<string, any> = { ...(s.params || {}) };
      if (params.sinceLastRun && s.lastRunAt) params.updatedSince = s.lastRunAt;
      const ref = `schedule:${s.documentId}`;
      return actAsOwner(engine, s.tenantKey, user, ref, ref, async (): Promise<Prepared> => {
        let job: ExpandedJob;
        try {
          job = await expandJob(tenant, policy, s.template, params, lang);
        } catch (e) {
          // The owner cannot run this job as saved under the policy now in force: its level, tools or content types.
          if (e instanceof CmsError && (e.status === 400 || e.status === 403)) return { disable: "policy_changed" };
          throw e;
        }
        if (job.template !== "custom" && !job.count) return { skip: "nothing_to_do" };
        const unfinished = (await countJobs(tenant.key, "queued")) + (await countJobs(tenant.key, "running")) + (await countJobs(tenant.key, "paused"));
        if (unfinished >= limits.agentQueuedJobs) return { skip: "plan_limit" };
        try {
          await checkAgentRunBudget(user);
        } catch (e) {
          if (e instanceof CmsError) return { skip: "plan_limit" };
          throw e;
        }
        return {
          job: {
            tenantKey: tenant.key, ownerEmail: s.ownerEmail, ownerUserId: s.ownerUserId, engine, template: job.template,
            title: s.name || job.title, goal: job.goal, params: job.params, lang, requiredLevel: job.requiredLevel,
            policySnapshot: policy, onQuestion: "auto",
            budget: { maxTokens: finiteOrUndefined(limits.agentJobTokenBudget), maxMinutes: finiteOrUndefined(limits.agentJobMaxMinutes) },
          },
        };
      });
    },
    advance: (s, patch) => advanceSchedule(s.documentId, patch),
    disable: (s, reason, patch) => disableSchedule(s.documentId, reason, patch),
    async onStarted(s, jobId) {
      const owner = owners.get(s.documentId)?.user;
      if (!owner) return;
      await recordAgentRunStart(owner, `job:${jobId}`);
      await writeAudit("agent_schedule_run", AGENT_SCHEDULE_UID, s.documentId, owner, s.tenantKey);
    },
    async onDisabled(s, reason) {
      try {
        await withContentAdapter(AUDIT_UID, (a) => a.entries.create(AUDIT_UID, {
          action: "agent_schedule_auto_disable", contentType: AGENT_SCHEDULE_UID, entryId: s.documentId,
          adminEmail: s.ownerEmail, tenantKey: s.tenantKey, at: new Date().toISOString(), actor: "system", targetRef: reason,
        }));
      } catch { /* audit only */ }
    },
  });
}

// ---------- Agent threads (Phase 8) ----------
// AGENT_THREAD_UID is a BOOKKEEPING_UID blocked outright from the generic
// entries route (see assertBookkeepingWriteAllowed above) — same reasoning
// as audit-log: writeAudit() is that uid's own dedicated writer, bypassing
// governed.create/update entirely. These five functions are agent-thread's
// equivalent, with their own OWNER check (not just tenant) on every read and
// write, since a thread can hold a specific editor's own in-progress draft
// conversation — not something every admin in the workspace should browse by
// default. lib/agent/threads.ts is a thin, message-trimming wrapper around
// these; it holds no Strapi access of its own.
export type AgentThreadInput = { tenantKey: string | null; title: string; context: Record<string, any> };
// "runState", not "status" — Strapi 5 reserves "status" as a system field
// (document draft/published state) on every content-manager collection type
// regardless of draftAndPublish, and 400s outright on a custom attribute
// using that name (ValidationError "Invalid status" the moment a
// create/update payload sets it) — see the schema's own comment.
export type AgentThreadPatch = { title?: string; messages?: any[]; runState?: string; lastRunId?: string; usage?: Record<string, any>; checkpoint?: unknown };

/** A thread as the browser sees it. The engine checkpoint (up to ~256KB, and
 * the model's working state rather than anything the UI renders) stays
 * server-side; only whether one exists is exposed, as `resumable`. */
export function agentThreadView(row: any): any {
  if (!row || typeof row !== "object") return row;
  const { checkpoint, ...rest } = row;
  return { ...rest, resumable: Boolean(checkpoint) };
}

async function loadOwnedThread(id: string, user: CurrentUser): Promise<any> {
  const row: any = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.get(AGENT_THREAD_UID, id)).catch(() => null);
  if (!row || (row.ownerEmail || "").toLowerCase() !== (user.email || "").toLowerCase()) {
    throw new CmsError("Unknown thread", 404);
  }
  return row;
}

export async function listAgentThreads(): Promise<any[]> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  const filter: any[] = [{ field: "ownerEmail", op: "eq", value: user.email || "" }];
  if (eff) filter.push({ field: "tenantKey", op: "eq", value: eff.key });
  const { data } = await strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.list<any>(AGENT_THREAD_UID, { filter, sort: "updatedAt:DESC", pageSize: 100 }));
  return data.map(agentThreadView);
}

export async function getAgentThread(id: string): Promise<any> {
  const user = await requireUser();
  return loadOwnedThread(id, user);
}

export async function createAgentThread(input: AgentThreadInput): Promise<any> {
  const user = await requireUser();
  const eff = await resolveEffectiveTenant(user.email);
  if (eff && input.tenantKey && input.tenantKey !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
  return strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.create(AGENT_THREAD_UID, {
    tenantKey: input.tenantKey ?? eff?.key ?? null, ownerEmail: user.email, title: input.title || "New chat",
    context: input.context || {}, messages: [], runState: "idle",
  }));
}

export async function updateAgentThread(id: string, patch: AgentThreadPatch): Promise<void> {
  const user = await requireUser();
  await loadOwnedThread(id, user);
  await strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.update(AGENT_THREAD_UID, id, patch));
}

export async function deleteAgentThread(id: string): Promise<void> {
  const user = await requireUser();
  await loadOwnedThread(id, user);
  await strapiBookkeeping(() => bookkeepingAdapter(AGENT_THREAD_UID).entries.remove(AGENT_THREAD_UID, id));
}

/** Strapi half of what Billing.tsx / contentUsageFor() below show as "items
 * used" (Strapi's own /api/analytics/summary contentTotal) — enforcement has
 * to count the same way it's displayed, or a user would see e.g. "42/50" in
 * the UI and get blocked at a different number underneath. Strapi-engine
 * tenants only; see tenantItemCountWordpress() below for the WordPress half
 * (Analytics.tsx's own content-type breakdown is separate and Strapi-only —
 * see its own file for why).
 * Fails open (returns 0, i.e. "not over limit") on any error: a broken
 * limit check should never be the reason a real content save fails. */
async function tenantItemCount(tenantKey: string): Promise<number> {
  try {
    const token = await schedulerStrapiToken();
    if (!token) return 0;
    const r = await fetch(STRAPI_URL + "/api/analytics/summary?tenant=" + encodeURIComponent(tenantKey), {
      headers: adminAuthHeaders(token), cache: "no-store", // the secret too: with the engine's MFA gate on, its dashboard routes ask for it
    });
    if (!r.ok) return 0;
    const j = await r.json();
    return Number(j?.contentTotal) || 0;
  } catch { return 0; }
}

/** WordPress counterpart — Strapi has no visibility into WordPress content at
 * all (its own /api/analytics/summary above is a set of local DB queries,
 * nothing more), so this counts the same way ContentBrowser's own list calls
 * already do: WP_SCOPED's REST totals (X-WP-Total), filtered by this
 * tenant's wtenant term, summed across every WP_SCOPED type. "Published
 * only" matches tenantItemCount()'s own semantics above (Strapi's summary
 * counts publishedAt:$notNull, not drafts). Authenticates with the
 * scheduler's own WordPress credential — same as ensureWordpressTenantTerm()/
 * processDueReleases() do — so the count is authoritative regardless
 * of the calling user's own read scope, not just what pageSize:1 happens to
 * return for them specifically. Fails open to 0, same contract as above. */
async function tenantItemCountWordpress(tenantKey: string): Promise<number> {
  try {
    const wpToken = await schedulerWpToken();
    if (!wpToken) return 0;
    return await withServiceToken(wpToken, async () => {
      const counts = await Promise.all(
        [...WP_SCOPED].map((uid) =>
          wordpressAdapter.entries
            .list(uid, { pageSize: 1, status: "published", filter: [{ field: "tenant.key", op: "eq", value: tenantKey }] })
            .then((r) => r.total)
            .catch(() => 0)
        )
      );
      return counts.reduce((a, b) => a + b, 0);
    });
  } catch { return 0; }
}

/** Backs the /api/cms/content-usage route — the same number Billing.tsx
 * displays as "used", computed the same way enforceItemLimit() below checks
 * it, so a tenant never sees a usage figure that disagrees with what's
 * actually gating their next create. Same scoping rule as every other
 * per-tenant governed call (e.g. complianceSecuritySignal): a workspace
 * admin can only see their own workspace's number, an unscoped admin can
 * see any. */
export async function contentUsageFor(tenantKey: string): Promise<{ contentTotal: number }> {
  const caller = await requireUser();
  const eff = await resolveEffectiveTenant(caller.email);
  assertCanActOnTenant(eff, tenantKey);
  const tenant = await resolveTenantByKey(tenantKey);
  const total = tenant?.engine === "wordpress" ? await tenantItemCountWordpress(tenantKey) : await tenantItemCount(tenantKey);
  return { contentTotal: total };
}

/** governed.create()'s plan-limit gate — only for a scoped tenant (an
 * unscoped/super-admin create has no tenant to check a limit against, same
 * as tenantStamp() below already treats that case) and only for a SCOPED or
 * WP_SCOPED uid; anything else (tenant, audit-log, custom-role, ...) has no
 * per-item plan limit at all. */
async function enforceItemLimit(eff: Tenant | null, uid: string): Promise<void> {
  if (!eff) return;
  const wp = WP_SCOPED.has(uid);
  if (!SCOPED.has(uid) && !wp) return;
  const limit = planLimit(eff.plan).items;
  if (!Number.isFinite(limit)) return;
  const used = wp ? await tenantItemCountWordpress(eff.key) : await tenantItemCount(eff.key);
  if (used >= limit) {
    throw new CmsError(`This workspace has reached its ${limit}-item plan limit — upgrade to add more content.`, 403);
  }
}

/** Which adapter (and, for bookkeeping uids, which credential) a content
 * operation on `uid` should run against. Bookkeeping uids (tenant,
 * field-policy, audit-log, release — see BOOKKEEPING_UIDS) always resolve to
 * Strapi via the service credential, regardless of this session's own
 * engine — the Users/Field Access/Audit Log/Releases pages need to work the
 * same way for a WordPress-session admin as for a Strapi one. Everything
 * else uses this session's own resolved engine. */
async function withContentAdapter<T>(uid: string, fn: (adapter: CmsAdapter) => Promise<T>): Promise<T> {
  // The audit log lives in the control plane once it is configured (track C3);
  // every audit read and write goes through here, so the scoping around them is unchanged.
  if (uid === AUDIT_UID) {
    const cfg = controlAuditConfig();
    if (cfg) return fn(controlAuditAdapter(cfg));
  }
  if (BOOKKEEPING_UIDS.has(uid)) return strapiBookkeeping(() => fn(bookkeepingAdapter(uid)));
  const adapter = await activeAdapter();
  // The rows Studio keeps for itself (SYSTEM_RECORD_UIDS) are the platform's own records in the engine, which a person's own session
  // does not read: on the Strapi engine they are read and written with the shared account, behind the rules around every call here
  // (assertNotSystemRecord, assertOperatorForSystemRecord, assertCanReadAbCounts). A session made by webx-control reaches none of them
  // (assertControlReachable), so this is only the engine's own sign-in.
  if (SYSTEM_RECORD_UIDS.has(uid) && adapter === strapiAdapter) return strapiBookkeeping(() => fn(adapter));
  return fn(adapter);
}

/** The content type and the entry a call names, checked first, before any lookup or rule that goes by them: the routes hand over what
 * the address of the request said, Next decodes it a segment at a time, and every check below and the engine itself must see the same
 * plain words. An id such as "../api::tenant.tenant/<id>" would otherwise pass each check as an entry of the type before it, and then
 * fold into the workspace registry's address on the scheduler's credential (lib/cms/engineRef.ts). */
function assertContentType(uid: unknown): void {
  contentTypeUid(uid);
}
function assertEntryRef(uid: unknown, id: unknown): void {
  contentTypeUid(uid);
  engineId(id);
}

/** Whether a content type is workspace content: what an editor's entry screen works on, and the only kind of row the engine itself keeps
 * to one workspace for an editor (the SCOPED sets above, and the site's datasets, which Strapi scopes as well). The workspace's own
 * registry, the search embeddings, page templates, the agent's threads, custom roles and credentials are not: an Editor's engine role
 * reaches them, whichever workspace they belong to, so a route that reads an entry by the id its caller sent must ask this before it
 * reads (governed.get refuses some of them, such as another workspace's registry row, and leaves others to the engine, such as the
 * search embeddings). The AI translate route asks it before it reads an entry and sends the text to the provider
 * (tests/ai-translate-scope.test.ts). */
export function isWorkspaceContentType(uid: unknown): boolean {
  return typeof uid === "string" && (SCOPED.has(uid) || WP_SCOPED.has(uid) || uid === DATASET_UID);
}

/** Whether a content type is one of Studio's own records and no content: the bookkeeping types that are not a workspace's content (the
 * workspace registry, field policies, the audit trail, custom roles, releases, reviews, page versions and templates, the agent's own
 * records), the records of how people sign in, and the rows Studio keeps for itself (the search index, the payment ledger, the A/B
 * counters). The WebX Agent's tools take a content type from a model and refuse these (lib/agent/tools.ts, assertContentTypeAllowed):
 * governed.* scopes or refuses each of them as well, but the agent has no use for them, and the calls of its own that write a version or
 * a review do not take their type from a model's words. A menu item and a cookie choice are bookkeeping too and are a workspace's
 * content, so they are not in this. */
export function isStudioRecordType(uid: unknown): boolean {
  return typeof uid === "string" && !isWorkspaceContentType(uid) && (BOOKKEEPING_UIDS.has(uid) || SYSTEM_RECORD_UIDS.has(uid) || SIGN_IN_RECORD_UIDS.has(uid));
}

export const governed = {
  schema: { listContentTypes: async () => (await activeAdapter()).schema.listContentTypes() },
  auth: {
    me: async () => currentUser(),
    /** What the Users and Roles screens may offer this person in a workspace: whether they may add and remove people there (and, where
     * webx-control keeps the people, change a person's role), and whether they may change a custom role, which is the same people's.
     * Answered by the checks those actions make themselves, so no button is offered that would only answer 403. A workspace
     * webx-control keeps is managed from a session webx-control made, whatever the person's role: when that is all that is missing,
     * `why` says "sign-in", and the screen tells them to sign in that way rather than that their role is too low. */
    async access(tenantKey: string): Promise<{ people: boolean; roles: boolean; why?: "sign-in" }> {
      const caller = await requireUser();
      const eff = await resolveEffectiveTenant(caller.email);
      assertCanActOnTenant(eff, tenantKey);
      if (!(await resolveTenantByKey(tenantKey))) throw new CmsError("Unknown workspace", 404);
      let ownSignIn = false;
      const people = await lets(async () => {
        assertNotActing("manage users");
        if (await switchedMode(tenantKey)) {
          ownSignIn = !(await controlSessionOrRefuse());
          await managerOf(tenantKey, "manage people");
          return;
        }
        await assertControlManager("manage people");
        assertAdministrator(caller, eff, "manage people");
      });
      return !people && ownSignIn ? { people, roles: people, why: "sign-in" } : { people, roles: people };
    },
    // listRoles/listUsers/create all take the target WORKSPACE explicitly —
    // resolving engine from that tenant, not from this session's own login,
    // so switching the workspace selector to e.g. a WordPress tenant while
    // on a Strapi session lists the right backend's users, not the wrong one.
    async listRoles(tenantKey?: string) {
      // No tenantKey: unscoped — Field Access's role picker wants Strapi's
      // own roles via this session's engine, not any particular workspace's.
      if (!tenantKey) return (await activeAdapter()).auth.listRoles();
      // the caller's own workspace, or any for an unscoped caller
      const caller = await requireUser();
      const eff = await resolveEffectiveTenant(caller.email);
      assertCanActOnTenant(eff, tenantKey);
      const target = await resolveTenantByKey(tenantKey);
      if (!target) throw new CmsError("Unknown workspace", 404);
      // C4 step 7: a workspace whose people webx-control keeps gives webx-control's roles
      if (await switchedMode(tenantKey)) return controlRoles(target.engine).map((r) => ({ id: r, name: r[0].toUpperCase() + r.slice(1) }));
      const roles = await withEngineAdapter(target.engine || "strapi", (a) => a.auth.listRoles());
      // a workspace's own administrator cannot hand out the engine's Super Admin role, which belongs to no workspace
      return eff ? roles.filter((r) => !isEngineSuperRole(r.name)) : roles;
    },
    async listUsers(tenantKey: string) {
      const caller = await requireUser();
      const eff = await resolveEffectiveTenant(caller.email);
      assertCanActOnTenant(eff, tenantKey);
      const target = await resolveTenantByKey(tenantKey);
      if (!target) throw new CmsError("Unknown workspace", 404);
      // C4 step 7: webx-control's members, with their roles there
      if (await switchedMode(tenantKey)) return (await viaBroker((b) => b.members(tenantKey))).map(memberView);
      const all = await withEngineAdapter(target.engine || "strapi", (a) => a.auth.listUsers());
      // adminEmails is the same per-tenant roster Strapi content RBAC already
      // uses — reused here as "who belongs to this workspace" regardless of
      // which backend actually hosts their login.
      const roster = new Set((target.adminEmails || []).map((e) => e.toLowerCase()));
      if (!roster.size) return [];
      return all.filter((u) => roster.has((u.email || "").toLowerCase()));
    },
    async create(tenantKey: string, input: NewUserInput): Promise<{ user: AdminUser; tempPassword: string | null }> {
      await assertControlManager("add people");
      assertNotActing("manage users");
      const caller = await requireUser();
      const eff = await resolveEffectiveTenant(caller.email);
      assertCanActOnTenant(eff, tenantKey);
      const target = await resolveTenantByKey(tenantKey);
      if (!target) throw new CmsError("Unknown workspace", 404);
      // C4 step 10: a workspace's service account (svc-<key>) is the operator's to make (webx-control/tools/engine-credentials.mjs):
      // the engines take its workspace from its name
      if (/^svc-/i.test(String(input.email || "").trim()) || /^svc-/i.test(String((input as any).username || "").trim())) {
        throw new CmsError("Names starting with svc- are kept for the workspaces' service accounts.", 400);
      }
      const mode = await switchedMode(tenantKey);
      if (mode) return addControlMember(target, mode, input, caller);
      // E2: in every workspace adding people is its administrators' (a workspace webx-control keeps asks the same in addControlMember)
      assertAdministrator(caller, eff, "add people");
      // E2: while single sign-on is required an account made with a password is one nobody can use: the password is refused, and the
      // provider's sign-in cannot take over an account that exists (it would make a second one for the same address). So people join
      // by signing in with the provider, and are not added here
      if ((target.engine || "strapi") === "strapi" && requireInForce(target.sso)) throw new CmsError(RULE_MESSAGES.addWhileRequired, 409);
      // The address as everything else reads it: without spaces around it, in lower case. The engine takes the address with a no-break
      // space after it as another person's, and the account made for that one would be listed here as the first person's.
      const address = String(input.email || "").trim().toLowerCase();
      const onThisRoster = rosterHas(target.adminEmails, address);
      // Seat limit applies to the TARGET tenant regardless of whether the
      // caller is scoped or an unscoped super admin adding someone on a
      // tenant's behalf — unlike content items, there's no "no tenant to
      // check against" case here, since tenantKey always names one.
      const seatLimit = planLimit(target.plan).seats;
      const currentSeats = (target.adminEmails || []).length;
      if (seatLimitExceeded(target.plan, currentSeats)) {
        throw new CmsError(`This workspace has reached its ${seatLimit}-seat plan limit — upgrade to add more users.`, 403);
      }
      // A custom role isn't a real Strapi/WordPress role — it's a WebX
      // governance overlay. The underlying account still needs some real,
      // login-capable base role, same default selfServeSignup/ssoLogin
      // use, with the custom role assigned on top afterward.
      let engineInput = input;
      let customRoleKey: string | null = null;
      // a password the request brings is the engine's to take or refuse, at the moment of activation, when the account is made already: it
      // is asked here instead, with the rest of the request, before the address and before anything is made
      if (input.password && (target.engine || "strapi") === "strapi") {
        const weak = passwordProblem(input.password);
        if (weak) throw new CmsError(weak, 400);
      }
      const roles = await withEngineAdapter(target.engine || "strapi", (a) => a.auth.listRoles());
      if (typeof input.roleId === "string" && input.roleId.startsWith("custom:")) {
        customRoleKey = input.roleId.slice("custom:".length);
        // Case-insensitive (editorRoleOf): WordPress's own listRoles()
        // returns lowercase native slugs ("editor"), not Strapi's
        // capitalized "Editor", and falling through to roles[0], which for
        // WordPress is "administrator", would provision every custom-role
        // WordPress account as a full native admin regardless of what the
        // custom role's permissions say, since nothing in WP's own
        // capability system reflects a custom role at all.
        const base = editorRoleOf(roles); // never the engine's first role: on Strapi that is its Super Admin
        if (!base) throw new CmsError("Could not provision the account's base role", 500);
        engineInput = { ...input, email: address, roleId: base.id };
      } else {
        // the engine's Super Admin role belongs to no workspace: a workspace's own administrator does not hand it out (such an account
        // manages the engine itself, its API tokens included, outside every workspace). The role is found by the id the engine lists
        // and that id goes on, not the text that was sent: the engine reads "01" as 1, and a comparison of text would take it for no
        // role at all (lib/cms/engineRef.ts)
        engineInput = { ...input, email: address, roleId: resolveEngineRole(roles, input.roleId, isEngineSuperRole, Boolean(eff)).id };
      }
      // An address that is somebody's already is refused, and told alike whichever way it is somebody's (nobody can tell which by asking):
      // another workspace lists it, or the engine has an account for it that no roster lists (an operator's, the scheduler's). Asked after
      // everything about the request itself (the seats, the role), so that the two reach this point by the same road, and before anything is
      // made. The operator who lists a person on a second roster is the one who adds them, as webx-control asks (addControlMember), so an
      // operator is not asked. The accounts are Strapi's whichever engine the workspace is on, and so is the roster: a workspace on
      // another engine lists the address here too, and an operator's account found by it would be taken to that workspace
      if (!caller.isSuperAdmin && !onThisRoster) await assertAddressIsNobodyElses(address, tenantKey);
      const result = await withEngineAdapter(target.engine || "strapi", (a) => a.auth.create(engineInput));
      // the roster as it is now, in its turn (a first sign-in may be listing someone at this moment)
      await strapiBookkeeping(() => listOnRoster(tenantKey, address));
      invalidateTenantCache();
      if (customRoleKey) await assignCustomRole(tenantKey, address, customRoleKey);
      // Never the password — it exists only in this call's return value.
      await writeAudit("create_user", "admin::user", result.user.id, caller, tenantKey);
      return result;
    },
    /** C4 step 7: a member's role and custom role, in a workspace whose people webx-control keeps (an engine's own roles are changed
     * in the engine). */
    async setRole(tenantKey: string, email: string, input: { role?: string; customRole?: string | null }): Promise<AdminUser> {
      const caller = await requireUser();
      assertCanActOnTenant(await resolveEffectiveTenant(caller.email), tenantKey);
      const target = await resolveTenantByKey(tenantKey);
      if (!target) throw new CmsError("Unknown workspace", 404);
      const mode = await switchedMode(tenantKey);
      if (!mode) throw new CmsError("Roles are changed here once the workspace signs in through webx-control; until then remove the person and add them again.", 409);
      const cs = await managerOf(tenantKey, "change roles");
      const role = String(input.role || "");
      if (!controlRoles(target.engine).includes(role)) throw new CmsError(`The role must be one of ${controlRoles(target.engine).join(", ")}.`, 400);
      const customRole = input.customRole || null;
      await assertCustomRoleOf(tenantKey, customRole);
      // a member's role: adding someone goes through create, with its seat limit and checks
      const held = await viaBroker((b) => b.member(tenantKey, email));
      if (!held?.role) throw new CmsError("Not a member of this workspace", 404);
      // before webx-control is written: bringing a person it made on the spot into Strapi lists them here (and may make their account)
      await assertNotAnotherWorkspacesAddress(target, String(held.email || email).trim().toLowerCase());
      const { member } = await viaBroker((b) => b.saveMember(tenantKey, email, cs.token, { role, customRole }));
      forgetIfOwn(cs, member.email);
      await mirrorMemberIn(target, mode, { email: member.email, firstname: "", lastname: "", role, customRole });
      await writeAudit("set_user_role", "admin::user", member.email, caller, tenantKey);
      return memberView(member);
    },
    async remove(tenantKey: string, input: { id: any; email: string }): Promise<RemoveUserResult> {
      await assertControlManager("remove people");
      assertNotActing("manage users");
      const caller = await requireUser();
      const eff = await resolveEffectiveTenant(caller.email);
      assertCanActOnTenant(eff, tenantKey);
      const target = await resolveTenantByKey(tenantKey);
      if (!target) throw new CmsError("Unknown workspace", 404);
      const email = String(input.email || "").trim().toLowerCase();
      if (!email) throw new CmsError("Whom to remove: an e-mail is required", 400);

      // C4 step 7: out of webx-control first (it decides who may, and keeps the last administrator), then Strapi in step
      const mode = await switchedMode(tenantKey);
      if (mode) {
        const cs = await managerOf(tenantKey, "remove people");
        const removed = await viaBroker((b) => b.removeMember(tenantKey, email, cs.token));
        forgetIfOwn(cs, email);
        // C4 step 7: when webx-control does not have them (a removal whose Strapi half failed leaves them in Strapi only), Strapi is still
        // brought in step
        const inStrapi = (target.adminEmails || []).some((e) => e.toLowerCase() === email) || Boolean((target.customRoleAssignments || {})[email]);
        if (!removed && !inStrapi) throw new CmsError("Not a member of this workspace", 404);
        const accountDeleted = await mirrorMemberOut(target, email);
        await writeAudit("remove_user", "admin::user", email, caller, tenantKey);
        return { removed: true, accountDeleted };
      }

      // E2: in every workspace removing people is its administrators' (above, a workspace webx-control keeps asks the same of the session)
      assertAdministrator(caller, eff, "remove people");

      // Revoking workspace membership is the primary, always-happens effect
      // — this is what actually controls whether they can reach this
      // tenant's data, same as create() granting it via the same list.
      // Only someone on the roster is removed, and the account deleted afterwards is found by their e-mail, never by an id the browser
      // sent (an e-mail on no roster next to another account's id would otherwise delete that account, a Super Admin's included).
      if (!(target.adminEmails || []).some((e) => e.toLowerCase() === email)) throw new CmsError("Not a member of this workspace", 404);
      const remaining = (target.adminEmails || []).filter((e) => e.toLowerCase() !== email);
      // E2: while single sign-on is required, the last administrator who can sign in with it is not removed: nobody could change the
      // rules after that (an Author the provider made can sign in, and cannot)
      // (only when the person leaving is one of those who count: taking anybody else off cannot make it worse)
      if (requireInForce(target.sso) && (await isSsoAdministrator(email, target)) && !(await someoneCanStillSignIn(remaining, (e) => isSsoAdministrator(e, target)))) {
        throw new CmsError(RULE_MESSAGES.lastSsoMember, 409);
      }
      await strapiBookkeeping(() => unlistFromRoster(tenantKey, email));
      invalidateTenantCache();

      // Only delete the underlying account if this was their last workspace
      // — otherwise removing someone from one tenant would silently break
      // their still-valid access to another — and only theirs, found by e-mail.
      const accountDeleted = await removeEngineAccountIfUnlisted(target.engine === "wordpress" ? "wordpress" : "strapi", email);

      await writeAudit("remove_user", "admin::user", input.id ?? null, caller, tenantKey);
      return { removed: true, accountDeleted };
    },
  },
  media: {
    // Media library (search/tag/reuse/crop/caption). `tenantKey`
    // only matters to the WordPress adapter (Strapi resolves its own
    // caller-tenant server-side via the admin bearer token — see
    // strapi-cms/src/api/media-meta) but resolving it once here, uniformly,
    // is simpler than duplicating resolveEffectiveTenant per call site.
    async upload(file: File): Promise<MediaAsset> {
      assertNotActing("upload media");
      await assertControlContentWrite(null, "upload media");
      const user = await requireUser();
      const eff = await resolveEffectiveTenant(user.email);
      return (await activeAdapter()).media.upload(file, eff?.key);
    },
    async list(opts?: { search?: string; page?: number; pageSize?: number }): Promise<MediaAssetList> {
      const user = await requireUser();
      const eff = await resolveEffectiveTenant(user.email);
      return (await activeAdapter()).media.list({ ...opts, tenantKey: eff?.key });
    },
    async update(id: string, patch: { caption?: string | null; alt?: string | null; tags?: string | null }): Promise<MediaAsset> {
      engineId(id); // one plain segment, before anything else (lib/cms/engineRef.ts)
      assertNotActing("change media");
      await assertControlContentWrite(null, "change media");
      const user = await requireUser();
      const eff = await resolveEffectiveTenant(user.email);
      return (await activeAdapter()).media.update(id, patch, eff?.key);
    },
    async remove(id: string): Promise<void> {
      engineId(id); // one plain segment, before anything else (lib/cms/engineRef.ts)
      assertNotActing("delete media");
      await assertControlContentWrite(null, "delete media");
      const user = await requireUser();
      const eff = await resolveEffectiveTenant(user.email);
      return (await activeAdapter()).media.remove(id, eff?.key);
    },
  },

  async list<T = any>(uid: string, query?: EntryQuery): Promise<EntryList<T>> {
    assertContentType(uid);
    await assertControlReachable(uid, "read");
    const acting = assertActingUid(uid);
    if (GENERIC_ROUTE_READ_BLOCKED_UIDS.has(uid)) {
      throw new CmsError("This content type must be managed through its own screen, not read directly.", 403);
    }
    // Resolved via the REAL session adapter, deliberately NOT via `cms`
    // inside withContentAdapter's callback below: for a BOOKKEEPING_UID,
    // the `cms` the callback receives is strapiAdapter running under
    // strapiBookkeeping's own scheduler credential (see
    // withContentAdapter/strapiBookkeeping/withServiceToken), so
    // `cms.auth.me()` would identify the SCHEDULER, not the real caller —
    // resolveEffectiveTenant(scheduler's email) is always null (the
    // scheduler is in no tenant's adminEmails), which would silently
    // disable both the custom-role view check and any eff-based filter for
    // every bookkeeping type's reads (review.review's among them).
    // activeAdapter() here always reflects the genuine ambient session,
    // bookkeeping override or not.
    // C4 step 7: someone — a session the engine turns down is refused here, not read on as "nobody", which would be unscoped and, for
    // the bookkeeping types, every workspace's rows on the scheduler's credential
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    assertOperatorForSystemRecord(uid, eff);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    if (crp && !crp.view) throw new CmsError("Your role does not permit viewing this content", 403);
    // a row the control plane holds names its workspace by key (`tenantKey`), not by Strapi's relation: a screen's own filter on
    // the relation's key (the Menu screen's `tenant.key`) means that field there, where it would otherwise match no row
    if (heldByControl(uid) && query?.filter?.length) query = { ...query, filter: heldTenantFilter(query.filter) };
    // the A/B counters name a page and no workspace: read for one page the caller can read (see AB_EVENT_UID)
    if (uid === AB_EVENT_UID && eff) await assertCanReadAbCounts(query?.filter);
    // the page a list of versions is of, when the caller can read it: asked here, as the caller, and not inside withContentAdapter's
    // callback below, where a bookkeeping type's calls run on the scheduler's credential, which reads every page of every workspace
    const versionsPage = uid === PAGE_VERSION_UID && eff && !heldByControl(uid) ? pinnedPage(query?.filter) : null;
    const readsVersionsPage = versionsPage ? await canReadPage(versionsPage.contentType, versionsPage.documentRef) : false;
    // A workspace's people read the policies that hold them: its own rows and the platform's, whatever filter they send (a row of
    // another workspace is not among the rows asked of). Answered from the one read of the table that applying them uses
    // (getFieldPolicies), so what a screen shows as locked is what a write is held to; a change made here is seen at once.
    // Unscoped (eff null: an operator) reads every row, as for the other bookkeeping types.
    if (uid === FIELD_POLICY_UID && eff) return queryRows(await getFieldPolicies(eff, true), query) as EntryList<T>;
    return withContentAdapter(uid, async (cms) => {
      if (WP_SCOPED.has(uid)) {
        // No "eff -> pass through unfiltered" fallthrough: a WordPress
        // admin whose own tenant hasn't resolved (e.g. no roster match)
        // must not see every OTHER tenant's content unfiltered when
        // browsing Content. It fails closed, as media.list does for the
        // identical "no tenant resolved" case (see media-meta's
        // controller): an unmatched sentinel key here becomes
        // wordpress.ts's own wtenant=-1 "match nothing" case, same as there.
        // withTenantFilter (see its own comment) strips any client-supplied
        // condition on this same field first — a naive spread-and-append
        // here is not actually safe against a crafted duplicate filter.
        const scope = (q?: EntryQuery): EntryQuery => ({ ...q, filter: withTenantFilter(q?.filter, "tenant.key", "eq", eff?.key ?? "__unscoped__") });
        const ctl = FORM_UIDS.has(uid) ? controlReadAdapter() : null;
        if (!ctl) return cms.entries.list<T>(uid, scope(query));
        // Decision D6: a WordPress tenant's forms move to the control plane as well, so its inbox lists WordPress's submissions
        // and the ones the control plane has taken since, as one (lib/cms/form-merge.ts), each side scoped to the workspace
        // and failing closed alike when none resolved.
        return formInbox(uid, query, eff?.key ?? "__unscoped__", (q) => cms.entries.list<any>(uid, scope(q)), ctl) as Promise<EntryList<T>>;
      }
      if (uid === REVIEW_UID) {
        // Same fail-closed convention as WP_SCOPED above, against the
        // relation's own numeric id (tenantStamp's own stamp shape) rather
        // than a wtenant string key — -1 matches no real tenant. The control plane's rows are scoped by the workspace's key.
        const filter = heldByControl(uid)
          ? withTenantFilter(query?.filter, "tenantKey", "eq", eff?.key ?? "__unscoped__")
          : withTenantFilter(query?.filter, "tenant.id", "eq", eff?.id ?? -1);
        return cms.entries.list<T>(uid, { ...query, filter });
      }
      if (uid === CONSENT_LOG_UID) {
        // Same scoping as the relation branch below (an unscoped caller sees every workspace), and when the control
        // plane is configured the rows it has taken are listed with the engine's own, as one list.
        const filter = eff ? withTenantFilter(query?.filter, "tenant.id", "eq", eff.id) : query?.filter;
        const ctl = controlReadAdapter();
        if (!ctl) return cms.entries.list<T>(uid, { ...query, filter });
        return mergedList<any>(
          (q) => cms.entries.list<any>(uid, { ...q, filter }),
          (q) => ctl.entries.list<any>(uid, controlConsentQuery(q, eff?.key ?? null)),
          query,
        ) as Promise<EntryList<T>>;
      }
      if (uid === SEARCH_STAT_UID) {
        // The engine's own counts (its own tenant hook scopes them), and when the control plane is configured its
        // counts are added to them per query. Scoped by the workspace key there; an unscoped caller gets the workspace the
        // page asked for, or all of them.
        const ctl = controlReadAdapter();
        if (!ctl) return cms.entries.list<T>(uid, query);
        const key = eff ? eff.key : tenantKeyOf(query);
        return mergedStats<any>(
          (q) => cms.entries.list<any>(uid, q),
          (q) => ctl.entries.list<any>(uid, controlStatQuery(q, key)),
          query,
          !!key,
        ) as Promise<EntryList<T>>;
      }
      if (RELATION_SCOPED_BOOKKEEPING_UIDS.has(uid) && eff) {
        // See RELATION_SCOPED_BOOKKEEPING_UIDS's own comment — unlike
        // REVIEW_UID/WP_SCOPED above, no filter is added at all when eff is
        // null (unscoped caller sees every tenant's rows, deliberately). Releases held by the control plane are scoped by key.
        const filter = heldByControl(uid)
          ? withTenantFilter(query?.filter, "tenantKey", "eq", eff.key)
          : withTenantFilter(query?.filter, "tenant.id", "eq", eff.id);
        return cms.entries.list<T>(uid, { ...query, filter });
      }
      if (uid === AUDIT_UID && eff) {
        // audit-log scopes by a plain tenantKey STRING (its schema has no
        // tenant relation), same shape WP_SCOPED uses — unfiltered, the
        // /audit screen (AuditLog.tsx) would show every tenant's full audit
        // trail (who did what, when, in which workspace) to any
        // authenticated admin.
        const filter = withTenantFilter(query?.filter, "tenantKey", "eq", eff.key);
        return cms.entries.list<T>(uid, { ...query, filter });
      }
      if (uid === PAGE_VERSION_UID && eff) {
        // A page's saved versions (whole pages, as an editor saw them) carry their workspace's key as a plain string: the schema has no
        // tenant relation, the engine's own hook does not look at it, and they are read on the scheduler's credential (BOOKKEEPING_UIDS),
        // which sees every workspace's. Unfiltered, any member of any workspace, an Author included, would list all of them. What is
        // matched is the key, whole (see versionIsMine for a row that has none). Unscoped (eff null) sees everything, as for the other
        // bookkeeping types.
        const filter = withTenantFilter(query?.filter, "tenantKey", "eq", eff.key);
        const own = await cms.entries.list<any>(uid, { ...query, filter });
        // The History panel of a page asks for that page's versions, and a version with no key made before VERSIONS_KEYED_FROM is the
        // page's workspace's: those are added for a page the caller can read (readsVersionsPage), and the engine is asked only for the
        // versions made up to VERSIONS_KEYED_FROM.
        if (!readsVersionsPage) return own as EntryList<T>;
        const old = await cms.entries.list<any>(uid, {
          filter: [...(query?.filter || []).filter((f) => f.field !== "tenantKey" && f.field !== "createdAt"), { field: "createdAt", op: "lte", value: new Date(VERSIONS_KEYED_FROM).toISOString() }],
          sort: "createdAt:DESC", pageSize: 100,
        });
        const before = old.data.filter((r: any) => !r.tenantKey && Date.parse(String(r.createdAt || "")) < VERSIONS_KEYED_FROM);
        if (!before.length) return own as EntryList<T>;
        // the caller's page of the two together, in the order they asked for
        const page1 = Math.max(1, query?.page ?? 1), size = Math.max(1, query?.pageSize ?? 25), need = page1 * size;
        if (need > DEEPEST) throw new CmsError(`This list can be paged only ${DEEPEST} rows deep: narrow it`, 400);
        const sort = query?.sort || "createdAt:DESC";
        const [field, dir = "asc"] = sort.split(":");
        const sign = dir.toLowerCase() === "desc" ? -1 : 1;
        const { rows } = await firstRows<any>((q) => cms.entries.list<any>(uid, q), { ...query, filter, sort }, need);
        const all = [...rows, ...before].sort((a, b) => sign * compare(field, a, b));
        const total = own.total + before.length;
        return { data: all.slice((page1 - 1) * size, page1 * size), total, pageCount: Math.ceil(total / size) } as EntryList<T>;
      }
      if (uid === PAGE_TEMPLATE_UID) {
        // Same "own or shared" semantics VisualBuilder.tsx's own client-side
        // .filter() applies for display — applied server-side here so a raw
        // network response (not just the rendered UI) never carries another
        // workspace's private templates. A blank tenantKey means "shared
        // with every workspace" (see the schema's own comment) and must
        // always pass through, which a single relation-style eq filter
        // can't express — post-fetch filtering is the simplest correct way.
        // Unscoped (eff null) sees everything unfiltered, same convention as
        // RELATION_SCOPED_BOOKKEEPING_UIDS above.
        const result = await cms.entries.list<any>(uid, query);
        if (!eff) return result;
        const data = result.data.filter((e: any) => !e.tenantKey || e.tenantKey === eff.key);
        return { ...result, data, total: data.length } as EntryList<T>;
      }
      if (uid === TENANT_UID && eff) {
        // A scoped caller may only ever see their OWN tenant row through the
        // generic route — unscoped (the scheduler, workspace-switcher tools)
        // keeps full cross-tenant reach, since that's its actual job.
        // Several components (ContentBrowser.tsx, VisualBuilder.tsx, etc.)
        // use this request shape for a legitimate self-lookup, so without
        // the filter a scoped caller could substitute another tenant's
        // key/id into it and get back that OTHER tenant's adminEmails, sso
        // config, customRoleAssignments; and a crafted `key eq "<other
        // tenant>"` filter naively appended alongside this one would return
        // BOTH tenants, not just the caller's own (see withTenantFilter's
        // own comment).
        const filter = withTenantFilter(query?.filter, "key", "eq", eff.key);
        return cms.entries.list<T>(uid, { ...query, filter });
      }
      if (acting && SCOPED.has(uid)) {
        // A background job's token is the scheduler's, which Strapi's hook
        // only narrows via the acting headers; filter here too (fail closed).
        const filter = withTenantFilter(query?.filter, "tenant.key", "eq", eff?.key ?? "__no_tenant__");
        return cms.entries.list<T>(uid, { ...query, filter });
      }
      if (FORM_UIDS.has(uid)) {
        // The engine's own submissions (its own tenant hook scopes them), and when the control plane is configured the
        // ones it has taken, scoped here by the workspace key; listed as one (lib/cms/form-merge.ts).
        const ctl = controlReadAdapter();
        if (!ctl) return cms.entries.list<T>(uid, query);
        return formInbox(uid, query, eff?.key ?? null, (q) => cms.entries.list<any>(uid, q), ctl) as Promise<EntryList<T>>;
      }
      return cms.entries.list<T>(uid, query);
    });
  },
  /** For a screen that offers changing what it lists: which of the listed entries this person may not change, and which they may not
   * delete (EntryList.cannot; refusedOf). Where a check cannot be answered now (webx-control not reached, say), the list goes without
   * it, and each change is answered when it is made. */
  async entryAccess<T = any>(uid: string, listed: EntryList<T>): Promise<EntryList<T>> {
    // a background job's owner: no screen asks for them
    if (actingSession()) return listed;
    try {
      return { ...listed, cannot: await refusedOf(uid, listed) };
    } catch (e) {
      if (e instanceof CmsError) return listed;
      throw e;
    }
  },
  async get<T = any>(uid: string, id: string, opts?: { locale?: string }): Promise<T | null> {
    assertEntryRef(uid, id);
    await assertControlReachable(uid, "read");
    const acting = assertActingUid(uid);
    if (GENERIC_ROUTE_READ_BLOCKED_UIDS.has(uid)) {
      throw new CmsError("This content type must be managed through its own screen, not read directly.", 403);
    }
    // See governed.list's own comment just above on why this is resolved
    // via activeAdapter() and not the (possibly bookkeeping-overridden) `cms`
    // the withContentAdapter callback receives.
    const user = await requireUser(); // someone, as in list (C4 step 7)
    const eff = await resolveEffectiveTenant(user.email);
    assertOperatorForSystemRecord(uid, eff);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    // Checked before the fetch below — a denied caller shouldn't pay for
    // (or receive the response of) a read they're not allowed to make.
    if (crp && !crp.view) throw new CmsError("Your role does not permit viewing this content", 403);
    const found = await withContentAdapter(uid, async (cms) => {
      let result: any;
      try {
        result = await cms.entries.get<T>(uid, id, opts);
      } catch (e) {
        // A cookie choice the control plane took has its own ids, so the engine does not know it: look there.
        const ctl = (uid === CONSENT_LOG_UID || FORM_UIDS.has(uid)) && e instanceof CmsError && (e.status === 404 || e.status === 400) ? controlReadAdapter() : null;
        if (!ctl) throw e;
        const row: any = await ctl.entries.get<T>(uid, id).catch(() => null);
        if (!row) throw e;
        if (eff && row.tenantKey !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
        return FORM_UIDS.has(uid) ? decorateFormRow(row) : row;
      }
      if (acting && result && SCOPED.has(uid) && !scopedByEngine(uid, eff) && (await trueOwnerOf(uid, id)) !== eff?.key) {
        // Fail closed: an entry a background job can't confirm as its tenant's is not returned.
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (WP_SCOPED.has(uid) && result && eff && (acting ? result.tenantKey !== eff.key : result.tenantKey && result.tenantKey !== eff.key)) {
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if ((uid === REVIEW_UID || uid === RELEASE_UID || uid === MENU_ITEM_UID) && result && eff && heldByControl(uid) && String(result.tenantKey || "") !== eff.key) {
        // held by the control plane: the row carries its workspace's key itself, so there is no relation to look up
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (uid === REVIEW_UID && result && eff && !heldByControl(uid)) {
        // The content-manager single-document GET doesn't populate a plain
        // relation field into a comparable shape (it comes back as a bare
        // {count} summary), so the tenant match is checked
        // via a real filtered list call instead of trusting `result.tenant`
        // directly. One extra round trip, only on this uid, only on a
        // single-entry read (list already filters server-side above).
        const own = await cms.entries.list<any>(REVIEW_UID, {
          pageSize: 1, filter: [{ field: "documentId", op: "eq", value: id }, { field: "tenant.id", op: "eq", value: eff.id }],
        });
        if (!own.data.length) throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (RELATION_SCOPED_BOOKKEEPING_UIDS.has(uid) && result && eff && !heldByControl(uid)) {
        // Same relation-populate limitation REVIEW_UID's own branch above
        // documents — content-manager's single-document GET doesn't return
        // a comparable shape for a plain relation, so check via a filtered
        // list call instead of trusting `result.tenant` directly.
        const own = await cms.entries.list<any>(uid, {
          pageSize: 1, filter: [{ field: "documentId", op: "eq", value: id }, { field: "tenant.id", op: "eq", value: eff.id }],
        });
        if (!own.data.length) throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (uid === AUDIT_UID && result && eff && result.tenantKey && result.tenantKey !== eff.key) {
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (uid === PAGE_TEMPLATE_UID && result && eff && result.tenantKey && result.tenantKey !== eff.key) {
        throw new CmsError("Cross-tenant operation not permitted", 403); // blank tenantKey = shared, always readable
      }
      // a policy is read by the workspace it is for and by every workspace when it names none (the platform's), as in the list
      if (uid === FIELD_POLICY_UID && result && eff && !fieldPolicyIsFor(result, eff.key)) {
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      if (uid === TENANT_UID && result && eff && result.key !== eff.key) {
        throw new CmsError("Cross-tenant operation not permitted", 403);
      }
      return result;
    });
    // A page version is the caller's workspace's by its key, or, for one with no key made before VERSIONS_KEYED_FROM, by the page it
    // names (versionIsMine): asked here, as the caller, and not above, where a bookkeeping type's calls run on the scheduler's
    // credential, which reads every page.
    if (uid === PAGE_VERSION_UID && found && eff && !(await versionIsMine(found as Record<string, any>, eff))) {
      throw new CmsError("Cross-tenant operation not permitted", 403);
    }
    // A counter is read through the page it counts, as in governed.list, and that is asked here, as the caller, for the same reason: the
    // call above runs on the shared account, which reads every page.
    if (uid === AB_EVENT_UID && found && eff) await assertCanReadLanding((found as Record<string, any>).documentRef);
    return found;
  },
  /** A file attached to a submission the control plane holds (a complaint's attachment, an application's résumé), for an editor who
   * may see that form in that workspace. Served as a download, never inline. */
  async formFile(id: string): Promise<Response> {
    engineId(id); // one plain segment: "." would otherwise ask webx-control for the list of files
    assertNotActing("read a submission's file");
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    const cfg = controlAuditConfig();
    if (!cfg) throw new CmsError("Not Found", 404);
    const r = await fetchControlFile(cfg, id);
    if (r.status === 404) throw new CmsError("Not Found", 404);
    if (!r.ok) throw new CmsError("The file could not be read", 502);
    if (eff && (r.headers.get("x-file-tenant") || "") !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
    // what the workspace's custom roles call this form: wp:complaint in a WordPress workspace (decision D6)
    const uid = formUidOf(r.headers.get("x-file-collection") || "", eff?.engine);
    if (!uid) throw new CmsError("Not Found", 404);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    if (crp && !crp.view) throw new CmsError("Your role does not permit viewing this content", 403);
    const keep = ["content-type", "content-disposition", "x-content-type-options"];
    const headers = new Headers();
    for (const h of keep) { const v = r.headers.get(h); if (v) headers.set(h, v); }
    headers.set("cache-control", "private, no-store");
    return new Response(r.body, { status: 200, headers });
  },
  /** `opts.requester` is for Studio's own server code only (AI translate files its draft as "AI translate"): the browser's route and
   *  the agent's tools call this with two arguments, so a review they file is always the signed-in person's (reviewRequester). */
  async create<T = any>(uid: string, data: Record<string, any>, opts?: { requester?: string }): Promise<T> {
    assertContentType(uid);
    await assertControlReachable(uid);
    assertActingUid(uid);
    await assertControlContentWrite(uid, "create content");
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    await assertBookkeepingWriteAllowed(uid, null, eff, user, data);
    await enforceItemLimit(eff, uid);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    if (crp && !crp.create) throw new CmsError("Your role does not permit creating this content", 403);
    if (crp && !crp.embedCode && PAGE_LIKE_UIDS.has(uid) && hasEmbedBlock(data)) {
      throw new CmsError("Your role does not permit adding custom code blocks", 403);
    }
    let d = await stripPolicyFields(user, uid, data, eff);
    d = stripCustomRoleFields(crp, d);
    d = { ...d, ...tenantStamp(uid, eff) };
    if (uid === RELEASE_UID) {
      d = canonicalReleaseTime(d);
      await assertReleaseItemsReadable(null, d);
    }
    if (uid === REVIEW_UID) {
      if (createdApprovedRefused(d)) throw new CmsError(CREATED_APPROVED_MESSAGE, 403);
      d = { ...d, requestedBy: reviewRequester(user, opts?.requester) };
      await assertReviewTargetReadable(null, d);
    }
    // a release scheduled on a Rust workspace publishes as the person who scheduled it, which they vouch for with the release's own id
    // (vouchForRelease): so it is made first, and scheduled after
    if (uid === RELEASE_UID && eff?.engine === "rust" && d.state === "scheduled") {
      throw new CmsError("Save the release first, then schedule it: a scheduled release publishes as the person who scheduled it.", 400);
    }
    const result: any = await withContentAdapter(uid, (cms) => cms.entries.create<any>(uid, d));
    if (uid === FIELD_POLICY_UID) {
      invalidateFieldPolicyCache();
      await assertPolicyKeyKept(result, d);
    }
    await writeAudit("create", uid, result?.documentId ?? result?.id ?? null, user, eff?.key ?? null);
    if (uid === TENANT_UID && d.engine === "wordpress" && result?.key) {
      await ensureWordpressTenantTerm(result.key);
    }
    return result;
  },
  async update<T = any>(uid: string, id: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T> {
    assertEntryRef(uid, id);
    await assertControlReachable(uid);
    assertActingUid(uid);
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    const held = await controlHeldForm(uid, id);
    if (held) {
      // A submission the control plane took: scoped by its workspace key, changed there (personal data is encrypted by it).
      if (eff && held.tenantKey !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
      const perm = await resolveCustomRolePermissions(user, eff, uid);
      if (perm && !perm.update) throw new CmsError("Your role does not permit updating this content", 403);
      let patch = await stripPolicyFields(user, uid, data, eff);
      patch = editableFormFields(stripCustomRoleFields(perm, patch));
      const changed: any = await controlReadAdapter()!.entries.update<any>(uid, id, patch);
      await writeAudit("update", uid, id, user, eff?.key ?? null);
      return decorateFormRow(changed) as T;
    }
    // a submission webx-control holds is not Strapi's to police; one Strapi holds, and all other content, is
    await assertControlContentWrite(uid, "change content");
    await assertBookkeepingWriteAllowed(uid, id, eff, user, data);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    if (crp && !crp.update) throw new CmsError("Your role does not permit updating this content", 403);
    if (crp && !crp.embedCode && PAGE_LIKE_UIDS.has(uid) && hasEmbedBlock(data)) {
      throw new CmsError("Your role does not permit adding custom code blocks", 403);
    }
    let d = await stripPolicyFields(user, uid, data, eff);
    d = stripCustomRoleFields(crp, d);
    d = { ...d, ...tenantStamp(uid, eff) };
    if (uid === RELEASE_UID) {
      d = canonicalReleaseTime(d);
      await assertReleaseItemsReadable(id, d);
    }
    if (uid === REVIEW_UID) {
      await assertReviewTargetReadable(id, d);
      d = await reviewUpdate(id, d, user);
    }
    const result = await withContentAdapter(uid, async (cms) => {
      await tenantGuard(uid, id, eff, cms);
      // before the release changes, so that a refusal leaves it as it was (see vouchForRelease)
      if (uid === RELEASE_UID && eff?.engine === "rust") await vouchForRelease(id, d, eff, cms);
      return cms.entries.update<T>(uid, id, d, opts);
    });
    if (uid === FIELD_POLICY_UID) invalidateFieldPolicyCache();
    await writeAudit("update", uid, id, user, eff?.key ?? null);
    return result;
  },
  async remove(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
    assertEntryRef(uid, id);
    await assertControlReachable(uid);
    assertNotActing("delete content");
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    const held = await controlHeldForm(uid, id);
    if (held) {
      if (eff && held.tenantKey !== eff.key) throw new CmsError("Cross-tenant operation not permitted", 403);
      const perm = await resolveCustomRolePermissions(user, eff, uid);
      if (perm && !perm.delete) throw new CmsError("Your role does not permit deleting this content", 403);
      await controlReadAdapter()!.entries.remove(uid, id);
      await writeAudit("delete", uid, id, user, eff?.key ?? null);
      return;
    }
    await assertControlContentWrite(uid, "delete content");
    await assertBookkeepingWriteAllowed(uid, id, eff, user);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    if (crp && !crp.delete) throw new CmsError("Your role does not permit deleting this content", 403);
    await withContentAdapter(uid, async (cms) => {
      await tenantGuard(uid, id, eff, cms);
      await cms.entries.remove(uid, id, opts);
    });
    if (uid === FIELD_POLICY_UID) invalidateFieldPolicyCache();
    if (uid === RELEASE_UID && eff?.engine === "rust") await withdrawReleaseGrant(eff.key, id);
    await writeAudit("delete", uid, id, user, eff?.key ?? null);
  },
  async publish(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
    assertEntryRef(uid, id);
    assertNotSystemRecord(uid);
    await assertControlReachable(uid);
    await assertControlContentWrite(uid, "publish");
    assertNotActing("publish content");
    const user = await requireUser();
    await doPublish(uid, id, user, opts);
  },
  async unpublish(uid: string, id: string, opts?: { locale?: string }): Promise<void> {
    assertEntryRef(uid, id);
    assertNotSystemRecord(uid);
    await assertControlReachable(uid);
    await assertControlContentWrite(uid, "unpublish");
    assertNotActing("unpublish content");
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    const crp = await resolveCustomRolePermissions(user, eff, uid);
    // No separate "unpublish" flag in the permission matrix — publish and
    // unpublish share the one checkbox.
    if (crp && !crp.publish) throw new CmsError("Your role does not permit unpublishing this content", 403);
    await assertOwnsMenuItem(uid, id, eff);
    await withContentAdapter(uid, async (cms) => {
      await tenantGuard(uid, id, eff, cms);
      await cms.publish.unpublish(uid, id, opts);
    });
    await writeAudit("unpublish", uid, id, user, eff?.key ?? null);
    // Unpublishing changes what the public site should show too (Phase 7) —
    // not awaited, see requestPublicSiteRebuild's own reasoning.
    requestPublicSiteRebuild(eff?.key);
  },
};

// ReviewBoard.tsx's "Publish" action only appears once a review reaches
// `approved`, but that is only the UI: doPublish() checks too, or any
// publish-permitted user could hit Save/Publish directly and skip an
// in-progress review entirely, ignoring an "in_review"/"changes" state a
// reviewer explicitly hasn't cleared yet. Review rows are opt-in (created by
// EntryEditor.tsx's "submit for review" action, not for every entry — see
// api::review.review's own schema comment), so the check only gates content
// that actually HAS an engaged review, and does not require one for every
// publish everywhere.
// strapiBookkeeping (not activeAdapter/withContentAdapter) is deliberate:
// Review is Strapi-hosted data regardless of which engine the CALLING
// session is on — same reasoning as page-version/page-template, and as
// ReviewBoard.tsx/EntryEditor.tsx's own reads and writes, which go the same
// way because REVIEW_UID is in BOOKKEEPING_UIDS above (see that constant's
// comment). Fails OPEN on a lookup error (e.g. the scheduler token being
// briefly unavailable) — blocking every publish because a status check
// itself failed would be far worse than letting one through unchecked.
async function assertReviewApprovedIfEngaged(uid: string, id: string, eff: Tenant | null = null): Promise<void> {
  try {
    const filter: NonNullable<EntryQuery["filter"]> = [{ field: "documentRef", op: "eq", value: id }, { field: "contentType", op: "eq", value: uid }];
    // The review that gates a publish is the publisher's own workspace's, whichever store holds it (the control plane's rows name their
    // workspace by its key, Strapi's by a relation). An entry id can repeat across workspaces (WordPress post ids), and a review that
    // another workspace filed on an entry that is not theirs gates nothing here: it would otherwise stop this workspace publishing the
    // entry, with a review its editors could neither see nor clear. A review that belongs to no workspace gates none either. Someone on no
    // workspace (an operator) is held back by any: they see every workspace's reviews and may clear them.
    if (eff) filter.push(heldByControl(REVIEW_UID) ? { field: "tenantKey", op: "eq", value: eff.key } : { field: "tenant.id", op: "eq", value: eff.id ?? -1 });
    const { data } = await strapiBookkeeping(() =>
      bookkeepingAdapter(REVIEW_UID).entries.list<any>(REVIEW_UID, { pageSize: 1, sort: "updatedAt:DESC", filter })
    );
    const rv = data[0];
    if (rv && rv.stage !== "approved" && rv.stage !== "published") {
      throw new CmsError(`This entry has an in-progress review (${rv.stage}) — resolve it in Reviews before publishing`, 409);
    }
  } catch (e) {
    if (e instanceof CmsError) throw e;
    // Lookup itself failed (network/credential hiccup) — fail open.
  }
}

// Shared by the public publish() above and processDueReleases() below — the
// scheduler has no admin session, so it calls this directly with a synthetic
// system actor instead of going through requireUser(). `adapter` defaults to
// this session's own active adapter (what the normal publish() path uses);
// the scheduler passes an explicit per-item adapter since
// one release can mix engines regardless of which one this session (if any)
// is authenticated against — see adapterFor above.
async function doPublish(uid: string, id: string, actor: CurrentUser, opts?: { locale?: string }, adapter?: CmsAdapter, onBehalfOf?: Tenant | null, via?: { actor: string; targetRef: string }): Promise<void> {
  // E2: the records of how people sign in, and the rows Studio keeps for itself, are no content, whoever publishes (a scheduled release names its items as it likes)
  assertNotSystemRecord(uid);
  // A scheduled release publishes as the scheduler, who is in no workspace: the workspace that made the release stands in for it
  // (processDueReleases finds it for a release the control plane holds and for one Strapi holds alike), so the same checks run as for
  // that workspace's own editor (an item that is another workspace's is refused) and the audit row is the workspace's own. On a Rust
  // workspace it publishes as the person who scheduled it instead (releasePublisher), and `via` says in the audit row that a release
  // did it.
  const eff = onBehalfOf ?? await resolveEffectiveTenant(actor.email);
  const crp = await resolveCustomRolePermissions(actor, eff, uid);
  if (crp && !crp.publish) throw new CmsError("Your role does not permit publishing this content", 403);
  await assertReviewApprovedIfEngaged(uid, id, eff);
  await assertOwnsMenuItem(uid, id, eff);
  const run = async (ad: CmsAdapter) => { await tenantGuard(uid, id, eff, ad); await ad.publish.publish(uid, id, opts); };
  // Mirrors withContentAdapter's own routing (see that function's header
  // comment) — without this, a bookkeeping uid (e.g. menu-item) published
  // under a WordPress-engine session's activeAdapter() would route through
  // the WordPress adapter, which doesn't know that uid, and fail. unpublish
  // (below) does the same via withContentAdapter; publish matches it,
  // including the service-token credential elevation (not just swapping
  // which adapter object is used).
  if (adapter) await run(adapter);
  else if (BOOKKEEPING_UIDS.has(uid)) await strapiBookkeeping(() => run(bookkeepingAdapter(uid)));
  else await run(await activeAdapter());
  await writeAudit("publish", uid, id, actor, eff?.key ?? null, via);
  // Covers both the direct publish() path and every item the release
  // scheduler publishes (Phase 7) — one debounced rebuild either way, not
  // awaited here (see requestPublicSiteRebuild's own reasoning).
  requestPublicSiteRebuild(eff?.key);
}

const SCHEDULER_ACTOR: CurrentUser = { id: "scheduler", email: "scheduler@webx", roles: [], isSuperAdmin: true };

// The scheduler's service credentials (schedulerStrapiToken, schedulerWpToken) live in lib/serviceCredentials.ts, where
// lib/engineAuth.ts can reach them too (C4 step 6: a person signed in through webx-control calls Strapi with this credential).

/** Creates the wtenant TERM in the shared WordPress instance that matches a
 * new engine:"wordpress" tenant's Strapi Tenant record (the term is the only
 * thing that actually scopes WordPress content). Called from create() below
 * right after a new WordPress tenant is made, under the scheduler's service
 * credentials the same way processDueReleases() authors WordPress content
 * with no ambient session. Best-effort: a WordPress outage or missing
 * scheduler credentials must not fail tenant creation itself — the term can
 * still be added by hand, so failures here are swallowed, not surfaced. */
async function ensureWordpressTenantTerm(key: string): Promise<void> {
  try {
    const wpToken = await schedulerWpToken();
    if (!wpToken) return;
    await withServiceToken(wpToken, () => ensureWtenantTerm(key));
  } catch { /* see comment above — non-fatal */ }
}

/** Runs `fn` against the adapter for a specific ENGINE (not this session's
 * own, per activeAdapter()) — needed by the auth.* calls below, which act on
 * a workspace the caller names, not the one they happen to be logged into.
 * Always goes through that engine's scheduler service credential, same as
 * strapiBookkeeping/ensureWordpressTenantTerm above, for two reasons: (1)
 * there's often no ambient session for the OTHER engine at all, and (2) even
 * when there is one, a workspace-scoped admin's own backend account (a
 * Strapi Editor role, a WordPress non-admin role) typically lacks the native
 * admin::users/create_users permission this needs — WebX's own tenant check
 * in governed.auth below is what actually authorizes the call, not the
 * backend's native RBAC. */
async function withEngineAdapter<T>(engine: "strapi" | "wordpress" | "rust", fn: (adapter: CmsAdapter) => Promise<T>): Promise<T> {
  // a Rust workspace has no shared account (R3): what is asked of it there goes on the calling person's own credential, and its
  // adapter refuses what the engine does not keep (people, roles: webx-control keeps them)
  if (engine === "rust") return fn(rustAdapter());
  if (engine === "wordpress") {
    const token = await schedulerWpToken();
    if (!token) throw new CmsError("No WordPress service credential configured", 500);
    return withServiceToken(token, () => fn(wordpressAdapter));
  }
  const token = await schedulerStrapiToken();
  if (!token) throw new CmsError("No Strapi service credential configured", 500);
  return withServiceToken(token, () => fn(strapiAdapter));
}

/** Throws 403 if the caller is scoped to a tenant other than the one they're
 * trying to act on. `eff === null` means unscoped/super-admin — any tenant. */
function assertCanActOnTenant(eff: Tenant | null, tenantKey: string): void {
  if (eff && eff.key !== tenantKey) throw new CmsError("Cross-tenant operation not permitted", 403);
}

// ---------- The shared block library ----------
// A workspace's administrators share a block type into a library that every workspace's Marketplace lists, with the name of the workspace
// that shared it. Another workspace installs a copy of its own (a create of its own, as any new block type is), and the type that was
// shared stays as it is; sharing it again brings the library's copy up to date. An entry of the library is a block type that belongs to no
// workspace and names the workspace that shared it (sharedFrom) and the type there that it is a copy of (sharedKey). Strapi's tenant hook
// shows no such row to a workspace's people, so Studio reads and writes the library on Strapi's service account (the scheduler, a Super
// Admin that no workspace lists), and neither that hook nor tenantGuard lets a workspace's people change or remove an entry by its id
// (strapi-cms/src/index.ts, PLATFORM_WHEN_NO_WORKSPACE). A workspace's own roles are not given the two fields (strapi-cms/src/setup.ts), so
// only that account writes them. The library is Strapi's: it is not offered where Studio has no Strapi service account that answers (a
// Rust-only installation such as the hub), nor in a WordPress workspace, which keeps no block types.

export type BlockLibraryEntry = {
  /** the entry's own id, to take it out of the library with */
  id: string;
  name: string;
  icon: string;
  fieldsSchema: unknown[];
  template: string;
  visualElements: unknown[] | null;
  /** the workspace that shared it */
  from: { key: string; name: string };
  /** the key of the type it is a copy of, in that workspace */
  sharedKey: string;
  /** when it was shared, or last brought up to date */
  sharedAt: string | null;
  /** whether this person may take it out of the library: an administrator of the workspace that shared it, or an operator */
  mayWithdraw: boolean;
};
export type BlockLibraryState = {
  /** whether this installation has the library at all (see above) */
  available: boolean;
  /** the person's workspace (an entry it shared is its own), or null for an operator */
  workspace: string | null;
  /** whether this person may share their workspace's block types: its administrators may (the one definition, assertAdministrator) */
  mayShare: boolean;
  /** whether this person has a workspace to install a copy into (an operator has none) */
  mayInstall: boolean;
  entries: BlockLibraryEntry[];
};

const NO_LIBRARY = "The shared block library needs Strapi, which this installation does not have.";
const NOT_SHARER = "Only an administrator of the workspace that shared a block type can take it out of the library.";

/** Strapi's service account, for the library's own reads and writes; null where there is none, or it cannot sign in (no Strapi). */
async function libraryToken(): Promise<string | null> {
  try { return await schedulerStrapiToken(); } catch { return null; }
}
/** A WordPress workspace keeps no block types, so it has nothing to share and nowhere to install. */
async function libraryEngineOk(eff: Tenant | null): Promise<boolean> {
  return eff?.engine !== "wordpress" && (await sessionEngine()) !== "wordpress";
}
/** The library's entries that `match` narrows (each field equal to its value), newest first, read on Strapi's service account (`token`):
 * the rows that name the workspace that shared them and belong to no workspace (Strapi's list fills a row's workspace in, null for none;
 * a row that also names a workspace is that workspace's, whatever else it says), one for each shared type (were one shared twice at the
 * same moment, the newer row stands for it). */
async function libraryRows(token: string, match: { field: string; value: string }[] = []): Promise<any[]> {
  const rows: any[] = [];
  await withServiceToken(token, async () => {
    for (let page = 1; page <= 20; page++) {
      const r = await strapiAdapter.entries.list<any>(BLOCK_TYPE_UID, {
        page, pageSize: 100, sort: "updatedAt:desc",
        filter: [{ field: "sharedFrom", op: "ne", value: "" }, ...match.map((m) => ({ field: m.field, op: "eq" as const, value: m.value }))],
      });
      rows.push(...r.data);
      if (page >= r.pageCount) break;
    }
  });
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (!r || r.tenant != null || typeof r.sharedFrom !== "string" || !r.sharedFrom || typeof r.sharedKey !== "string" || !r.sharedKey) return false;
    const pair = r.sharedFrom + "\n" + r.sharedKey;
    if (seen.has(pair)) return false;
    seen.add(pair);
    return true;
  });
}
/** The names of the workspaces `keys` name, from Studio's own copy of the registry (a key it does not know is left out). */
async function workspaceNames(keys: Iterable<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const key of new Set(keys)) {
    const name = (await resolveTenantByKey(key).catch(() => null))?.name;
    if (typeof name === "string" && name) out.set(key, name);
  }
  return out;
}
function libraryEntryOf(r: any, names: Map<string, string>, mayWithdraw: boolean): BlockLibraryEntry {
  return {
    id: String(r.documentId ?? r.id),
    name: typeof r.name === "string" && r.name ? r.name : String(r.sharedKey),
    icon: typeof r.icon === "string" && r.icon ? r.icon : "grid",
    fieldsSchema: Array.isArray(r.fieldsSchema) ? r.fieldsSchema : [],
    template: typeof r.template === "string" ? r.template : "",
    visualElements: Array.isArray(r.visualElements) ? r.visualElements : null,
    from: { key: r.sharedFrom, name: names.get(r.sharedFrom) || r.sharedFrom },
    sharedKey: r.sharedKey,
    sharedAt: typeof r.updatedAt === "string" ? r.updatedAt : null,
    mayWithdraw,
  };
}

export const blockLibrary = {
  /** What the Builder's block type screen offers this person: whether there is a library, whether they may share their workspace's types
   * and install a copy of the library's, and what is in it. */
  async state(): Promise<BlockLibraryState> {
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    const none: BlockLibraryState = { available: false, workspace: eff?.key ?? null, mayShare: false, mayInstall: false, entries: [] };
    // a person in no workspace who is not an operator (an Editor on no workspace's roster) has nothing to share and nowhere to install
    if ((!eff && !user.isSuperAdmin) || !(await libraryEngineOk(eff))) return none;
    const token = await libraryToken();
    if (!token) return none;
    let rows: any[];
    // a Strapi that does not answer, or does not have the library's fields yet (an image older than this Studio), has no library to offer
    try { rows = await libraryRows(token); } catch { return none; }
    // the administrators' own check, so no button is offered that would only answer 403; where it cannot be made (webx-control cannot
    // be asked), the button is offered and the share decides
    const mayShare = eff ? (await administratorAccessIfKnown(user, eff, eff.key, "share a block type")).mayChange !== false : false;
    const names = await workspaceNames(rows.map((r) => r.sharedFrom));
    return {
      available: true, workspace: eff?.key ?? null, mayShare, mayInstall: Boolean(eff),
      entries: rows.map((r) => libraryEntryOf(r, names, eff ? mayShare && r.sharedFrom === eff.key : user.isSuperAdmin)),
    };
  },

  /** Shares block type `docId`, one of the person's workspace's own, into the library, or brings its copy there up to date when it is
   * there already. A workspace's administrators only. */
  async share(docId: string): Promise<BlockLibraryEntry> {
    engineId(docId); // one plain segment, before anything else (lib/cms/engineRef.ts)
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    if (!eff) throw new CmsError("Block types are shared from a workspace: the library names the workspace that shared each one.", 403);
    if (!(await libraryEngineOk(eff))) throw new CmsError("A WordPress workspace keeps no block types to share.", 400);
    await assertWorkspaceAdministrator(user, eff, eff.key, "share a block type");
    const token = await libraryToken();
    if (!token) throw new CmsError(NO_LIBRARY, 503);
    // the type is the workspace's own: on Strapi its workspace is asked of the engine (an entry of the library, or another workspace's type,
    // is not found), and it is read as the person reads it, which the Rust engine keeps to the workspace of the person's token
    if (!scopedByEngine(BLOCK_TYPE_UID, eff) && (await trueOwnerOf(BLOCK_TYPE_UID, docId)) !== eff.key) throw new CmsError("Not Found", 404);
    const type: any = await governed.get(BLOCK_TYPE_UID, docId);
    if (!type || typeof type.key !== "string" || !type.key) throw new CmsError("Not Found", 404);
    const data = {
      name: typeof type.name === "string" && type.name ? type.name : type.key,
      icon: typeof type.icon === "string" && type.icon ? type.icon : "grid",
      fieldsSchema: Array.isArray(type.fieldsSchema) ? type.fieldsSchema : [],
      template: typeof type.template === "string" ? type.template : "",
      visualElements: Array.isArray(type.visualElements) ? type.visualElements : null,
      sharedFrom: eff.key,
      sharedKey: type.key,
    };
    const [same] = await libraryRows(token, [{ field: "sharedFrom", value: eff.key }, { field: "sharedKey", value: type.key }]);
    // a key is unique among every block type the engine keeps, a workspace's own among them
    const key = `library-${eff.key}-${type.key}`.slice(0, 100) + "-" + Math.random().toString(36).slice(2, 8);
    const saved: any = await withServiceToken(token, () => same
      ? strapiAdapter.entries.update<any>(BLOCK_TYPE_UID, String(same.documentId ?? same.id), data)
      : strapiAdapter.entries.create<any>(BLOCK_TYPE_UID, { ...data, key }));
    const id = String(saved?.documentId ?? saved?.id ?? same?.documentId ?? "");
    await writeAudit(same ? "block_library_update" : "block_library_share", BLOCK_TYPE_UID, id || null, user, eff.key);
    return libraryEntryOf({ ...data, documentId: id, updatedAt: saved?.updatedAt }, await workspaceNames([eff.key]), true);
  },

  /** Takes entry `id` out of the library: an administrator of the workspace that shared it may, and an operator. The copies other
   * workspaces installed are theirs, and stay. */
  async withdraw(id: string): Promise<void> {
    engineId(id); // one plain segment, before anything else (lib/cms/engineRef.ts)
    const user = await requireUser();
    const eff = await resolveEffectiveTenant(user.email);
    if (!eff && !user.isSuperAdmin) throw new CmsError(NOT_SHARER, 403);
    const token = await libraryToken();
    if (!token) throw new CmsError(NO_LIBRARY, 503);
    const [row] = await libraryRows(token, [{ field: "documentId", value: id }]);
    if (!row) throw new CmsError("Not Found", 404);
    if (eff) {
      if (row.sharedFrom !== eff.key) throw new CmsError(NOT_SHARER, 403);
      await assertWorkspaceAdministrator(user, eff, eff.key, "take a block type out of the library");
    }
    await withServiceToken(token, () => strapiAdapter.entries.remove(BLOCK_TYPE_UID, String(row.documentId ?? id)));
    await writeAudit("block_library_withdraw", BLOCK_TYPE_UID, id, user, eff?.key ?? null);
  },
};

// ---------- Scheduled publishing on the Rust engine ----------
// A release that falls due runs with nobody signed in, and the Rust engine takes a write only for a person: the workspace's own write
// token and webx-control's acting token for them (rust-engine/src/acting.rs). So on a Rust workspace a release publishes as the person
// who scheduled it, as a background job acts as its owner (actAsOwner). Scheduling needs that person's own session: webx-control checks
// that they may publish in the workspace, and keeps a grant for the release in their name (webx-control/src/release_grants.rs). When the
// release falls due, webx-control gives the engine's token to whoever the grant names, as they stand then (still one of the workspace's
// people, enabled, still allowed to publish, no second factor overdue), and Studio publishes the release's items with it.
//
// Whoever last changed a scheduled release (its time, or what is in it) is the one it publishes as, and must be able to publish: what
// someone else added is not published on the word of a person who never saw it. Studio's own rules apply to the person as they would
// to anyone: their custom role's right to publish each type, a review that is still open, the workspace an item belongs to.

/** The change `data` to release `id` is about to be made (call this first, so that a refusal leaves the release as it was): if the
 * release will be scheduled, the person making the change vouches for it (webx-control refuses anyone who may not publish); if it stops
 * being scheduled, nothing stays that could publish it. `cms` is the adapter that holds the release. */
async function vouchForRelease(id: string, data: Record<string, any>, eff: Tenant, cms: CmsAdapter): Promise<void> {
  if (!["state", "scheduledAt", "items"].some((k) => k in data)) return;
  // what the release will be once the change is made: the change's own word first, the stored row's for what it leaves alone
  const needsRow = !("state" in data) || (data.state === "scheduled" && !("scheduledAt" in data));
  const row: any = needsRow ? await cms.entries.get<any>(RELEASE_UID, id).catch(() => null) : null;
  const state = "state" in data ? data.state : row?.state;
  const at = "scheduledAt" in data ? data.scheduledAt : row?.scheduledAt;
  if (state !== "scheduled") {
    if ("state" in data) await withdrawReleaseGrant(eff.key, id);
    return;
  }
  const when = typeof at === "string" ? Date.parse(at) : NaN;
  if (!Number.isFinite(when)) throw new CmsError("Choose when the release should publish.", 400);
  const cs = await controlSessionOrRefuse();
  if (!cs || cs.tenantKey !== eff.key) throw new CmsError("Sign in through webx-control to schedule a release in this workspace.", 403);
  await viaBroker((b) => b.saveReleaseGrant(eff.key, id, cs.token, { scheduledAt: new Date(when).toISOString() }));
}

/** A release that is not scheduled any more (changed, deleted, or done): nothing is left that could publish it. Best effort: if webx-control
 * does not answer, the grant stays, and is of no use to anything but this release scheduled again, which vouches for it afresh. */
async function withdrawReleaseGrant(tenantKey: string, releaseId: string): Promise<void> {
  try { await viaBroker((b) => b.removeReleaseGrant(tenantKey, releaseId)); } catch { /* see above */ }
}

/** `adapter`, with each call it makes put inside `within`: the credential and the person a call is made for are in place around the
 * engine's calls only, and not around the checks Studio makes itself on the way (the review board, custom roles, the audit log). */
function withinCalls(adapter: CmsAdapter, within: <R>(fn: () => Promise<R>) => Promise<R>): CmsAdapter {
  const e = adapter.entries;
  const p = adapter.publish;
  return {
    ...adapter,
    entries: {
      list: (uid, query) => within(() => e.list(uid, query)),
      get: (uid, id, opts) => within(() => e.get(uid, id, opts)),
      create: (uid, data, opts) => within(() => e.create(uid, data, opts)),
      update: (uid, id, data, opts) => within(() => e.update(uid, id, data, opts)),
      remove: (uid, id, opts) => within(() => e.remove(uid, id, opts)),
    },
    publish: {
      publish: (uid, id, opts) => within(() => p.publish(uid, id, opts)),
      unpublish: (uid, id, opts) => within(() => p.unpublish(uid, id, opts)),
    },
  };
}

/** Who a due release on a Rust workspace publishes as, and the adapter that does it as them. Throws why not, in words for the release's
 * note: nobody scheduled it in Studio, its time was changed some other way, or webx-control will not give the person's token (they left,
 * were disabled, may not publish any more, are overdue with the second factor the workspace requires). */
type ReleasePublisher = { person: CurrentUser; adapter: CmsAdapter };
async function releasePublisher(owner: Tenant, rel: any): Promise<ReleasePublisher> {
  const releaseId = String(rel.documentId ?? rel.id);
  const grant = await viaBroker((b) => b.releaseGrant(owner.key, releaseId));
  const who = grant?.ownerEmail;
  if (!grant || !who) throw new CmsError("Nobody has scheduled this release in Studio, or its schedule was withdrawn: schedule it again.", 409);
  // the time they vouched for is the time it is due; a release whose time changed some other way has nobody's word
  if (Date.parse(grant.scheduledAt) !== Date.parse(rel.scheduledAt)) throw new CmsError("Its time was changed without being scheduled again in Studio: schedule it again.", 409);
  // webx-control looks at the person as they are now, and says why not (the token is kept for the calls that follow)
  await releaseToken(owner.key, releaseId, who);
  const m = await viaBroker((b) => b.member(owner.key, who));
  if (!m || m.disabled) throw new CmsError(`${who}, who scheduled this release, is no longer one of this workspace's people.`, 403);
  let write: string | null = null;
  try { write = await workspaceCredential(owner.key, "rust"); } catch { /* none to use */ }
  if (!write) throw new CmsError("This workspace's engine credential cannot be had.", 503);
  const token = write;
  // as checkOwner makes a job's owner: their id there is the one their sessions have, and Studio's own limits apply to them as to anyone
  const person: CurrentUser = { id: `control:${m.uid ?? m.email}`, email: m.email, roles: [], isSuperAdmin: false, customRole: m.customRole ?? null };
  const session: ActingSession = { engine: "rust", tenantKey: owner.key, email: m.email, user: person, jobId: `release:${releaseId}`, releaseId };
  const adapter = withinCalls(rustAdapter(), (fn) => withServiceToken(token, () => withActingSession(session, fn)));
  return { person, adapter };
}

/** The most due releases one tick takes up, the oldest first: more than any workspace has fall due at once, so it is met only after a
 * long stop, and the rest then follow at the next ticks, none left behind. */
export const RELEASES_PER_TICK = 500;
/** Publish every release whose scheduledAt has passed — engine-agnostic: each
 * item is published against whichever adapter its own contentType uid
 * belongs to (adapterFor), so a single release can mix Strapi and WordPress
 * items. Releases themselves stay Strapi-hosted bookkeeping, like
 * tenant/field-policy/audit (see the module header); strapi-cms's own
 * document-service API reaches only Strapi content, so the publishing is
 * done here, triggered by POST /api/internal/releases/process-due.
 *
 * A release that published nothing must be told apart, in the UI and in the
 * release-scheduler's own health signal, from one that fully succeeded:
 * failures are counted per item and, if any occurred, the release is marked
 * "failed" (with a note listing which items) instead of "done". And a
 * missing scheduler credential throws instead of quietly reporting
 * {processed:0} with a 200, which the release-scheduler's own
 * `curl -sf ... || echo tick failed` would never catch: nothing would fail
 * as far as curl is concerned, so a broken scheduler credential would
 * silently stop all scheduled publishing with nothing observable anywhere. */
export async function processDueReleases(): Promise<{ processed: number; failed: number }> {
  const strapiToken = await schedulerStrapiToken();
  if (!strapiToken) throw new CmsError("Strapi service credential unavailable", 503);
  return withServiceToken(strapiToken, async () => {
    const now = Date.now();
    // wherever the releases are held: the control plane when it holds them (heldByControl), Strapi otherwise
    const store = bookkeepingAdapter(RELEASE_UID);
    // The releases that are due, the oldest first, page after page, up to what one tick takes (the rest follow at the next, oldest first
    // again). One page of whatever is scheduled, due or not, in no order, would be filled by releases dated far ahead, which anyone who
    // writes releases can file, and no other workspace's due release would be reached. All of them are read before the first is
    // published, since publishing moves a release out of what is asked for.
    // Strapi compares a time as a time, the control plane as text, which is the time's order for the form every write is kept in
    // (canonicalReleaseTime); the check on each row below stays exact.
    const { rows: due } = await firstRows<any>((q) => store.entries.list<any>(RELEASE_UID, q), {
      filter: [{ field: "state", op: "eq", value: "scheduled" }, { field: "scheduledAt", op: "lte", value: new Date(now).toISOString() }],
      sort: "scheduledAt:asc",
    }, RELEASES_PER_TICK);
    let processed = 0;
    let failed = 0;
    const waiting: string[] = []; // due releases the engine could not be asked about: left as they are, for the next tick
    for (const rel of due) {
      if (!rel.scheduledAt || new Date(rel.scheduledAt).getTime() > now) continue;
      const items = Array.isArray(rel.items) ? rel.items : [];
      const failedItems: string[] = [];
      const releaseId = String(rel.documentId ?? rel.id);
      // Whose a release is decides what its items publish as: the workspace that made it, which refuses an item that is another's
      // (a release's items are only ever added by someone who writes releases, who could name any entry id) and whose own checks run
      // as they would for its own editor. A release the control plane holds names its workspace (`tenantKey`); a workspace that is
      // gone publishes nothing. One Strapi holds has a `tenant` relation that the engine gives back as a bare count, so the engine's
      // own look-up says whose it is (ownerOfRow). The items are published as that workspace, never as the scheduler, who is in no workspace
      // and is checked by none, so a member of one workspace cannot publish another's draft by naming it. One that belongs to no workspace
      // (a row with no stamp, or one made by an operator, who is on no roster) has nothing to publish as, so it publishes
      // nothing, and says so.
      let owner: Tenant | null;
      let ownerless = "";
      if (rel.tenantKey) {
        owner = await resolveTenantByKey(String(rel.tenantKey));
      } else {
        let key: string | null;
        try { key = await ownerOfRow(RELEASE_UID, releaseId); }
        catch (e: any) { waiting.push(`${releaseId}: ${e?.message || "not asked"}`); continue; } // an engine that does not answer is no reason to fail a release
        owner = key ? await resolveTenantByKey(key) : null;
        if (!owner) ownerless = key ? `This release's workspace (${key}) is not in the registry, so nothing in it is published.` : "This release belongs to no workspace, so nothing in it is published: make it again from the workspace it is for.";
      }
      // A Rust workspace's engine takes a person's or a job's token only, never the scheduler's: its release publishes as the person who
      // scheduled it (releasePublisher). Why it cannot is said for each item, rather than published into Strapi, where a workspace that
      // was moved still has its old copy
      let publisher: ReleasePublisher | null = null;
      let cannot = "";
      if (owner?.engine === "rust" && items.some((it: any) => it?.contentType && it?.documentRef)) {
        try { publisher = await releasePublisher(owner, rel); } catch (e: any) { cannot = e?.message || "the person who scheduled it cannot publish"; }
      }
      for (const it of items) {
        if (!it?.contentType || !it?.documentRef) continue;
        try {
          // items are a plain JSON field that a member who writes releases can fill with anything. A name that is no content type fails
          // this item, as any other refusal does, and never the whole tick: it is checked here, inside the try, so one release's bad name
          // cannot hold back every release after it, in every workspace, for as long as it stays scheduled
          const adapter = adapterFor(contentTypeUid(it.contentType));
          if (rel.tenantKey && !owner) throw new Error(`workspace ${rel.tenantKey} not found`);
          if (ownerless) throw new Error(ownerless);
          if (owner?.engine === "rust") {
            if (!publisher) throw new Error(cannot);
            // the workspace's content goes to its engine as that person; its bookkeeping (menu items) stays where bookkeeping is held
            const as = BOOKKEEPING_UIDS.has(it.contentType) ? undefined : publisher.adapter;
            await doPublish(it.contentType, it.documentRef, publisher.person, undefined, as, owner, { actor: "scheduler", targetRef: `release:${releaseId}` });
          } else if (adapter === wordpressAdapter) {
            const wpToken = await schedulerWpToken();
            if (!wpToken) throw new Error("WordPress service credential unavailable");
            await withServiceToken(wpToken, () => doPublish(it.contentType, it.documentRef, SCHEDULER_ACTOR, undefined, adapter, owner));
          } else {
            await doPublish(it.contentType, it.documentRef, SCHEDULER_ACTOR, undefined, adapter, owner);
          }
        } catch (e: any) {
          failedItems.push(`${it.contentType}/${it.documentRef}: ${e?.message || "publish failed"}`);
        }
      }
      try {
        if (failedItems.length) {
          const note = `[${new Date().toISOString()}] ${failedItems.length}/${items.length} item(s) failed to publish:\n${failedItems.join("\n")}`;
          await store.entries.update(RELEASE_UID, rel.documentId ?? rel.id, {
            state: "failed", note: rel.note ? `${rel.note}\n\n${note}` : note,
          });
          failed++;
        } else {
          await store.entries.update(RELEASE_UID, rel.documentId ?? rel.id, { state: "done", publishedAt: new Date().toISOString() });
          processed++;
        }
        // done or failed, it is not scheduled any more: what vouched for it goes (a failed one is scheduled again, and vouched for again)
        if (owner?.engine === "rust") await withdrawReleaseGrant(owner.key, releaseId);
      } catch { /* the release row itself failed to update — nothing more this loop can do about it */ }
    }
    // A tick that could not check whose some due releases are says so, with an error status (the scheduler's own `curl -f` logs an
    // answer like this), instead of answering 200: those releases stay scheduled and are tried again at the next tick.
    if (waiting.length) {
      throw new CmsError(`${waiting.length} due release(s) could not be checked for whose they are, and stay scheduled for the next tick (${waiting.slice(0, 3).join("; ")}${waiting.length > 3 ? "; and more" : ""})`, 503);
    }
    return { processed, failed };
  });
}
