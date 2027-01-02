// The CmsAdapter contract — every UI component talks to this, never to a
// specific engine's REST conventions directly. See docs/TECHNICAL.md and the
// Engine Adapter Blueprint for the architecture this sets up (engine
// implementations: lib/cms/strapi.ts, lib/cms/wordpress.ts, lib/cms/rust.ts).

// gte/lte serve the agent's monthly run-count query (governance.ts's
// enforceAgentRunLimit filters audit-log rows by `at >= <month start>`) —
// lib/cms/strapi.ts's buildQuery turns each op into Strapi's own `$<op>`
// filter operator.
export type FilterOp = "eq" | "ne" | "contains" | "gte" | "lte";

export type EntryQuery = {
  /** field supports dotted relation paths, e.g. "tenant.key" */
  filter?: { field: string; op: FilterOp; value: any }[];
  sort?: string;
  page?: number;
  pageSize?: number;
  status?: "draft" | "published" | "";
  /** full-text search */
  q?: string;
  /** Only meaningful against a content type with `localized: true`
   * (ContentTypeInfo) — Strapi's `find` reads this from the query string
   * (see @strapi/content-manager's collection-types controller). Omitted
   * entirely for non-localized types. */
  locale?: string;
  /** For a screen that offers changing what it lists: also answer which of the listed entries this person may not change or delete
   * (EntryList.cannot). */
  access?: boolean;
};

export type EntryList<T = any> = {
  data: T[];
  total: number;
  pageCount: number;
  /** Answered when EntryQuery.access asks it: the documentIds of the listed entries this person may not change, and of those they may
   * not delete, as a change and a delete of each are answered (lib/cms/governance.ts, entryAccess). Left out, nothing is known of it. */
  cannot?: { update: string[]; delete: string[] };
};

export type ContentTypeInfo = {
  uid: string;
  name: string;
  api: string;
  /** REST plural path segment (e.g. "articles") — Strapi's own info.pluralName,
   * needed anywhere a caller builds a public REST URL from a uid (public-site
   * has no admin session to re-derive this any other way). */
  pluralName: string;
  attributes: Record<string, any>;
  /** Strapi's own pluginOptions.i18n.localized — true only for content types
   * with a real separate per-locale copy. false (WordPress: always false, no
   * such mechanism modeled here) means translate_fields must refuse: writing
   * a "translation" onto a non-localized entry would silently overwrite its
   * only copy instead of producing a second-language version. */
  localized: boolean;
};

export type MediaAsset = {
  id: number;
  documentId?: string;
  url: string;
  mime?: string;
  name?: string;
  /** Thumbnail URL when the backend generated one (Strapi's responsive
   * formats) — falls back to `url` itself when absent (e.g. WordPress,
   * or a non-image file), same as MediaLibrary.tsx's own display logic. */
  thumbnailUrl?: string;
  width?: number;
  height?: number;
  caption?: string;
  alt?: string;
  tags?: string;
};

export type MediaAssetList = { data: MediaAsset[]; total: number; page: number; pageSize: number };

export type CurrentUser = {
  id: any;
  email?: string;
  roles: string[];
  /** Matches Strapi's own super-admin check (role code first, name as fallback). */
  isSuperAdmin: boolean;
  /** C4 step 7, for a workspace whose people webx-control keeps: the person's custom role there as webx-control says (null: none).
   * Left out, it comes from the engine's tenant row (customRoleAssignments). */
  customRole?: string | null;
  /** C4 step 7, the same: whether they may manage the workspace (D22: an admin without a custom role, or a super admin). It is the
   * word of webx-control for a session it made, and false for the engine's own sign-in where it keeps the workspace's people, even an
   * operator's. Left out, the engine's account decides (signOnRules.mayChangeSignOnRules: no custom role, and an Editor at least). */
  manages?: boolean;
};

export type AdminUser = {
  id: any;
  firstname?: string;
  lastname?: string;
  email: string;
  isActive?: boolean;
  roles: string[];
  /** C4 step 7, a member of a workspace whose people webx-control keeps: their role (admin, editor, author, viewer) and custom role
   * there, and whether they have a second factor in webx-control. Absent for a workspace whose engine keeps its people. */
  controlRole?: string | null;
  customRole?: string | null;
  mfaEnrolled?: boolean;
};

export type NewUserInput = {
  email: string;
  firstname: string;
  lastname: string;
  /** Opaque per engine — a Strapi role's numeric id, or a WordPress role
   * slug (e.g. "editor") — exactly what that adapter's own listRoles()
   * already returns as `{id, name}`. */
  roleId: string | number;
  /** Omit to generate one (the admin-creates-a-user flow — the temp
   * password is shown once, never chosen by the admin). Pass one when the
   * account holder is choosing their own password in the same request (the
   * self-serve signup flow) — there's nothing to "show once" if they just
   * typed it themselves. */
  password?: string;
};

/** removed: the caller's workspace membership is always revoked.
 * accountDeleted: whether the underlying Strapi/WordPress account was also
 * deleted — only true when that email has no remaining membership in ANY
 * workspace, so removing someone from one tenant never breaks their access
 * to another they're also a member of. */
export type RemoveUserResult = { removed: boolean; accountDeleted: boolean };

/** Thrown by adapter calls on a non-2xx response; `status` lets callers
 * branch on it (e.g. 403 -> "no permission" vs. a generic error message). */
export class CmsError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "CmsError";
    this.status = status;
  }
}

/** Browser-facing auth is tenant-aware — the browser always acts on an
 * explicit WORKSPACE (whichever the UI's tenant switcher currently shows),
 * never an implicit "this session's own engine" the way the server-side
 * per-engine adapters (strapi.ts/wordpress.ts) do internally, or an
 * implicit "the caller's own membership" the way governance.ts's
 * resolveEffectiveTenant does for content. Only `auth` diverges from
 * CmsAdapter; every other member is identical. */
export interface BrowserCmsAdapter extends Omit<CmsAdapter, "auth"> {
  auth: {
    me(): Promise<CurrentUser | null>;
    /** Omit tenantKey for the unscoped behavior (Field Access's
     * role picker, which is always about Strapi's own roles regardless of
     * workspace) — pass it to get the roles of a specific workspace's own
     * engine instead (the new-user modal's role dropdown). */
    listRoles(tenantKey?: string): Promise<{ id: any; name: string }[]>;
    listUsers(tenantKey: string): Promise<AdminUser[]>;
    /** `tempPassword` is null when nobody is to sign in with one: a workspace that signs in only through webx-control (C4 step 7), or
     * a person whose engine account was already there */
    create(tenantKey: string, input: NewUserInput): Promise<{ user: AdminUser; tempPassword: string | null }>;
    remove(tenantKey: string, input: { id: any; email: string }): Promise<RemoveUserResult>;
    /** C4 step 7: a member's role (admin, editor, author) and custom role, where webx-control keeps the workspace's people */
    setRole(tenantKey: string, email: string, input: { role: string; customRole: string | null }): Promise<AdminUser>;
  };
}

export interface CmsAdapter {
  schema: {
    /** Throws CmsError on a non-2xx response. */
    listContentTypes(): Promise<ContentTypeInfo[]>;
  };
  entries: {
    /** Throws CmsError on a non-2xx response. */
    list<T = any>(uid: string, query?: EntryQuery): Promise<EntryList<T>>;
    /** Throws CmsError on a non-2xx response. */
    get<T = any>(uid: string, id: string, opts?: { locale?: string }): Promise<T | null>;
    /** `opts.locale` on a `localized:true` content type: creates that locale
     * directly (Strapi reads `locale` off the request body itself, same as
     * `update` — see @strapi/content-manager's `createDocument`/
     * `updateDocument` controllers). On a documentId that already exists in
     * another locale this is how you add the missing one; there is no
     * separate "create locale" endpoint. */
    create<T = any>(uid: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T>;
    update<T = any>(uid: string, id: string, data: Record<string, any>, opts?: { locale?: string }): Promise<T>;
    remove(uid: string, id: string, opts?: { locale?: string }): Promise<void>;
  };
  publish: {
    publish(uid: string, id: string, opts?: { locale?: string }): Promise<void>;
    unpublish(uid: string, id: string, opts?: { locale?: string }): Promise<void>;
  };
  media: {
    /** `tenantKey` is a no-op for the Strapi adapter (that engine resolves
     * the caller's tenant itself, server-side, from the admin bearer token
     * — see strapi-cms/src/api/media-meta) but is REQUIRED for WordPress,
     * which has no session-to-tenant resolution of its own; governance.ts
     * resolves it once (resolveEffectiveTenant) and passes it to whichever
     * adapter is active uniformly. */
    upload(file: File, tenantKey?: string): Promise<MediaAsset>;
    /** The centralized media library (search/tag/reuse/crop/caption):
     * list this tenant's own previously-uploaded assets, newest first,
     * optionally filtered by a search term against name/caption/
     * alt-text/tags. */
    list(opts?: { search?: string; page?: number; pageSize?: number; tenantKey?: string }): Promise<MediaAssetList>;
    /** Partial update — an omitted field is left untouched, an explicit
     * `null` clears it (matches strapi-cms/src/api/media-meta's own PATCH
     * semantics). */
    update(id: string, patch: { caption?: string | null; alt?: string | null; tags?: string | null }, tenantKey?: string): Promise<MediaAsset>;
    remove(id: string, tenantKey?: string): Promise<void>;
  };
  auth: {
    me(): Promise<CurrentUser | null>;
    listRoles(): Promise<{ id: any; name: string }[]>;
    /** Throws CmsError on a non-2xx response. */
    listUsers(): Promise<AdminUser[]>;
    /** The account with exactly this email, or null — how a background job
     * re-checks that its owner still exists and is active. Throws CmsError on
     * a non-2xx response. */
    findUserByEmail(email: string): Promise<AdminUser | null>;
    /** Creates a real, immediately-usable account with a generated
     * temp password — never emailed, returned once to the caller.
     * Throws CmsError on a non-2xx response from either backend call. */
    create(input: NewUserInput): Promise<{ user: AdminUser; tempPassword: string }>;
    /** Deletes the account outright — no soft-delete/trash on either engine.
     * Throws CmsError on a non-2xx response. */
    remove(id: string | number): Promise<void>;
  };
}
