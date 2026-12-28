/** JSON.stringify() does not escape "<", so a CMS-authored string (e.g. an
 * FAQ answer) containing a literal "</script>" breaks out of a
 * `<script type="application/ld+json">` tag and lets an attacker-controlled
 * sibling tag execute — a well-known JSON-in-HTML injection vector. Use for
 * any JSON.stringify() output going into dangerouslySetInnerHTML inside a
 * <script> tag (FaqBlock.tsx/Faqs.tsx's JSON-LD output, for one). */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}
