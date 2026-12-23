/* Where the gate's code page sends a person once the code is right, and what it writes into its form.
 *
 * The page's address (?to=) and its form (the field `to`) both carry the place to go on to, and a request can put anything there. It is taken
 * as a path of this site under /admin or not at all, and it is written into the page as text, never as markup. */

/** The longest place the page takes; the panel's own addresses are far shorter. */
const LONGEST = 2048;
/** /admin itself, or /admin followed by a slash, a question mark or a hash: /administrator is not under /admin. */
const UNDER_ADMIN = /^\/admin(?=$|[/?#])/;
/** What a browser sends as it is in a path: printable ASCII with no space, and none of the three characters that HTML reads as markup. A control
 * character, a space or a character beyond ASCII is sent percent-encoded, so a place that holds one is not a path the panel gave out. */
const NOT_SENT_AS_IT_IS = /[^\x21-\x7e]|[<>"]/;
/** A dot segment, written with dots or with their percent-encoding: the browser takes it out of the path, so it could end up outside /admin. */
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=$|[/?#])/i;

/** The place `to` names when it is a plain path of this site under /admin, and /admin for anything else. Anything else is: not a path under
 * /admin (the address of another site, a scheme, /administrator, a list or a number instead of a text), one with a second slash (`//host` is
 * another site's address, and `/admin//x` is not a path the panel gave out), a backslash (a browser reads it as a slash), a dot segment, a
 * character a browser would not send as it is, or a place longer than the page takes. */
export function adminTarget(to: unknown): string {
  if (typeof to !== 'string' || to.length > LONGEST) return '/admin';
  if (!UNDER_ADMIN.test(to) || NOT_SENT_AS_IT_IS.test(to) || DOT_SEGMENT.test(to)) return '/admin';
  if (to.includes('//') || to.includes('\\')) return '/admin';
  return to;
}

/** `text` as the value of an attribute written between double quotes. */
export function escapeAttribute(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
