// What may stand for a content type, an entry or an account wherever Studio puts one into an engine's address, and how a role is named.
//
// The content, media and user routes take these from the address of the request, which Next decodes one segment at a time. An entry id
// of "../api::tenant.tenant/<id>" reached lib/cms/strapi.ts as one string and went into the engine's URL as it was, where fetch folded
// it into another path, on a credential that sees every workspace and past every check governance.ts makes by content type (found in
// the independent review of E3, 15 Dec 2026). So a call is checked once where it enters governance.ts, and each adapter checks again
// where it builds an address: what reaches an engine is one plain segment, never a path, a query or an escape.
import { CmsError } from "./types";

/** A content type as every engine here names it: `api::name.name` (Strapi and the Rust engine) or `wp:name` (WordPress). */
export const CONTENT_TYPE_UID = /^(?:api::[a-z0-9-]{1,64}\.[a-z0-9-]{1,64}|wp:[a-z0-9-]{1,64})$/;

/** An entry, file, account or token id on any of them: Strapi's document ids and numbers, WordPress's numbers, the control plane's UUIDs.
 * No dot, slash, backslash, question mark, hash, percent sign or space: it is one path segment and nothing that could change the request. */
export const ENGINE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** `uid` if it is a content type, else a 400. */
export function contentTypeUid(uid: unknown): string {
  if (typeof uid !== "string" || !CONTENT_TYPE_UID.test(uid)) throw new CmsError("That is not a content type.", 400);
  return uid;
}

/** True when `id` may go into an engine's address (a whole number, or text that is one plain segment). */
export function isEngineId(id: unknown): boolean {
  if (typeof id === "number") return Number.isSafeInteger(id) && id >= 0;
  return typeof id === "string" && ENGINE_ID.test(id);
}

/** `id` as text if it may go into an engine's address, else a 400. */
export function engineId(id: unknown): string {
  if (!isEngineId(id)) throw new CmsError("That is not an id Studio can pass on.", 400);
  return String(id);
}

// The stores that are not Strapi's or WordPress's (the Rust engine's adapter, webx-control's records, audit and queue stores, the sign-in
// broker, the Keycloak clean-up) are given more kinds of id than ENGINE_ID takes: a workspace's key, a person's e-mail address, the control
// plane's own ids. They put each into an address with encodeURIComponent, which leaves a lone "." or ".." as it is, and fetch folds either
// into the path around it ("records/review/.." is "records"). It writes a slash as %2F, which is not a separator to fetch but is one to
// the Rust engine's and webx-control's routes: both take the rest of the path as one wildcard, decode it and split it on "/" themselves, so
// "a/b" there is two segments. Only ids Studio made itself reached these stores when this was written, and governed.* refuses a dot
// already, but a store does not rely on its callers: the independent review of the content route fix (15 Dec 2026) left this open.
const NOT_ONE_SEGMENT = /[\\/?#%\u0000-\u001f\u007f-\u009f]/;

/** True when `id` is one plain path segment of any shape an ordinary id has: a whole number, or text that is not empty, is not "." or
 * "..", and holds no slash, backslash, question mark, hash, percent sign or control character (so no "%2e%2e" either). A space, an "@" or a
 * "+" are fine: an e-mail address, a slug and a UUID all pass. */
export function isPathSegment(id: unknown): boolean {
  if (typeof id === "number") return Number.isSafeInteger(id) && id >= 0;
  if (typeof id !== "string" || id === "" || id === "." || id === ".." || NOT_ONE_SEGMENT.test(id)) return false;
  try { encodeURIComponent(id); return true; } catch { return false; } // half of a surrogate pair cannot be written as an escape
}

/** `id` as one percent-encoded path segment, ready to go between two slashes, else a 400. For a valid id it is what
 * `encodeURIComponent(id)` always gave, so the address a good call goes to does not change. */
export function pathSegment(id: unknown): string {
  if (!isPathSegment(id)) throw new CmsError("That is not an id Studio can pass on.", 400);
  return encodeURIComponent(String(id));
}

/** The engine's Editor role, found by its name, or null. Never the engine's first role instead: on Strapi that is the Super Admin, which
 * belongs to no workspace, so a public sign-up or a first single sign-on sign-in on an engine whose Editor role was renamed or deleted
 * made the person a Super Admin (found in the independent review of the content route fix, 15 Dec 2026). */
export function editorRoleOf<R extends { name: string }>(roles: R[]): R | null {
  return roles.find((r) => typeof r.name === "string" && r.name.toLowerCase() === "editor") ?? null;
}

/** The role a new person is given on an engine, found by the id the engine itself lists for it. The id that goes on is the engine's own,
 * never the text that was sent: an engine reads a role id as a number, so "01" or "1.0" could name a role without ever equalling its id
 * as text, which is how the all-workspaces role slipped past a comparison of text (found in the E3 review). `scoped` is a workspace's own
 * administrator, who may not hand out an all-workspaces role. */
export function resolveEngineRole<R extends { id: unknown; name: string }>(
  roles: R[], requested: unknown, allWorkspaces: (name: string) => boolean, scoped: boolean,
): R {
  if (!roles.length) throw new CmsError("The engine's roles could not be read: try again.", 502);
  const text = typeof requested === "number" ? String(requested) : requested;
  const role = typeof text === "string" ? roles.find((r) => String(r.id) === text) : undefined;
  if (!role) throw new CmsError("That role does not exist.", 400);
  if (scoped && allWorkspaces(role.name)) throw new CmsError("A workspace administrator cannot give the engine's Super Admin role.", 403);
  return role;
}
