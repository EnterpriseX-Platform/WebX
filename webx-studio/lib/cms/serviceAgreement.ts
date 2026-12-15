// The service agreement (E3): the figures a workspace's agreement with whoever runs the service promises. Studio measures none of
// them. They are typed in by an operator (the party that runs the service, never a workspace's own administrator) and shown to
// the workspace as written; until they are set they are shown as "Not set", never as a sample.
//
// This file is only the rules: what may be typed, in what units, and how what was stored is read back. No session, no network and no
// React, so the server, the form and the tests all read the same rules. Who may save, and where it is kept, is in governance.ts.

/** One workspace's figures; each is `null` until it is set. */
export type AgreementFigures = {
  /** The share of the time the service is to be up, in percent: 0 to 100, up to three decimals (99.95). */
  uptimePercent: number | null;
  /** Recovery time (RTO): how long a failure may last before the service is back, in whole minutes. */
  recoveryTimeMinutes: number | null;
  /** Recovery point (RPO): how far back the latest work may be lost to, as a time, in whole minutes. 0 is no loss. */
  recoveryPointMinutes: number | null;
  /** Where to ask for help, as plain text on one line. Never HTML and never made into a link. */
  supportContact: string | null;
  /** The first and the last day the agreement covers, as YYYY-MM-DD. */
  periodStart: string | null;
  periodEnd: string | null;
};
export type AgreementField = keyof AgreementFigures;

export const AGREEMENT_FIELDS: readonly AgreementField[] = [
  "uptimePercent", "recoveryTimeMinutes", "recoveryPointMinutes", "supportContact", "periodStart", "periodEnd",
];

/** A year of minutes: a longer time than that is a typo for one in a different unit. */
export const MAX_MINUTES = 525_600;
export const MAX_SUPPORT_CHARS = 200;
export const UPTIME_DECIMALS = 3;
/** An agreement's dates are real dates in these years (a year typed as 202 is not 2026). */
export const FIRST_YEAR = 2000;
export const LAST_YEAR = 2200;

export type AgreementProblemCode =
  | "shape" | "unknown" | "type" | "range" | "decimals" | "integer" | "length" | "chars" | "date" | "order";
export type AgreementProblem = { field: AgreementField | "body"; code: AgreementProblemCode };
export type AgreementResult =
  | { ok: true; figures: AgreementFigures }
  | { ok: false; problem: AgreementProblem; message: string };

/** What the workspace is shown, and whether the person asking may change it. */
export type AgreementView = { tenant: string; figures: AgreementFigures; updatedAt: string | null; canEdit: boolean };

/** What is kept on the workspace's row: only the figures that are set, and when they were last saved. */
export type StoredAgreement = Partial<{ [K in AgreementField]: NonNullable<AgreementFigures[K]> }> & { updatedAt?: string };

export const EMPTY_FIGURES: AgreementFigures = {
  uptimePercent: null, recoveryTimeMinutes: null, recoveryPointMinutes: null, supportContact: null, periodStart: null, periodEnd: null,
};

type Check<T> = { ok: true; value: T | null } | { ok: false; code: AgreementProblemCode };
const set = <T,>(value: T | null): Check<T> => ({ ok: true, value });
const refuse = (code: AgreementProblemCode): Check<never> => ({ ok: false, code });

function checkUptime(v: unknown): Check<number> {
  if (v === undefined || v === null) return set(null);
  // a number and nothing else: "99.9" and "99,9%" are text where a number belongs
  if (typeof v !== "number" || !Number.isFinite(v)) return refuse("type");
  if (v < 0 || v > 100) return refuse("range");
  if (Number(v.toFixed(UPTIME_DECIMALS)) !== v) return refuse("decimals");
  return set(v === 0 ? 0 : v);
}

function checkMinutes(v: unknown): Check<number> {
  if (v === undefined || v === null) return set(null);
  if (typeof v !== "number" || !Number.isFinite(v)) return refuse("type");
  if (!Number.isInteger(v)) return refuse("integer");
  if (v < 0 || v > MAX_MINUTES) return refuse("range");
  return set(v === 0 ? 0 : v); // -0 is 0
}

// What cannot be in a line of plain text, as ranges of code points: the control characters (0 to 1F, 7F to 9F), the line and paragraph
// separators (2028, 2029), and the marks that turn text around (202A to 202E, 2066 to 2069), which make a line read in another
// order than it was typed
const NOT_PLAIN: readonly (readonly [number, number])[] = [[0x00, 0x1f], [0x7f, 0x9f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]];
function notPlain(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (NOT_PLAIN.some(([from, to]) => c >= from && c <= to)) return true;
  }
  return false;
}

function checkSupport(v: unknown): Check<string> {
  if (v === undefined || v === null) return set(null);
  if (typeof v !== "string") return refuse("type");
  const s = v.trim();
  if (s === "") return set(null);
  // a code point is at most two UTF-16 units, so more than twice the limit is too long, whatever it is: said before it is scanned
  if (s.length > MAX_SUPPORT_CHARS * 2) return refuse("length");
  if (notPlain(s)) return refuse("chars");
  if ([...s].length > MAX_SUPPORT_CHARS) return refuse("length");
  return set(s);
}

function checkDate(v: unknown): Check<string> {
  if (v === undefined || v === null || v === "") return set(null);
  if (typeof v !== "string") return refuse("type");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return refuse("date");
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < FIRST_YEAR || y > LAST_YEAR) return refuse("date");
  const at = new Date(Date.UTC(y, mo - 1, d));
  // 2026-02-30 becomes 2 March: it is not a day
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return refuse("date");
  return set(v);
}

const CHECKS: { [K in AgreementField]: (v: unknown) => Check<NonNullable<AgreementFigures[K]>> } = {
  uptimePercent: checkUptime,
  recoveryTimeMinutes: checkMinutes,
  recoveryPointMinutes: checkMinutes,
  supportContact: checkSupport,
  periodStart: checkDate,
  periodEnd: checkDate,
};

/** The words the server answers with (English: the form says it in the person's language from the code). */
const LABEL: Record<AgreementField, string> = {
  uptimePercent: "Uptime", recoveryTimeMinutes: "Recovery time", recoveryPointMinutes: "Recovery point",
  supportContact: "Support", periodStart: "Agreement start", periodEnd: "Agreement end",
};

export function problemMessage(p: AgreementProblem): string {
  if (p.field === "body") return "Send the figures as an object.";
  const l = LABEL[p.field];
  switch (p.code) {
    case "type": return p.field === "supportContact" || p.field === "periodStart" || p.field === "periodEnd" ? `${l} must be text.` : `${l} must be a number.`;
    case "range": return p.field === "uptimePercent" ? `${l} must be from 0 to 100 percent.` : `${l} must be from 0 to ${MAX_MINUTES} minutes.`;
    case "decimals": return `${l} can have up to ${UPTIME_DECIMALS} decimals.`;
    case "integer": return `${l} must be a whole number of minutes.`;
    case "length": return `${l} can be up to ${MAX_SUPPORT_CHARS} characters.`;
    case "chars": return `${l} must be plain text on one line.`;
    case "date": return `${l} must be a real date, written YYYY-MM-DD (${FIRST_YEAR} to ${LAST_YEAR}).`;
    case "order": return `${l} cannot be before the start.`;
    default: return `${l} is not one the service agreement has.`;
  }
}

function fail(field: AgreementProblem["field"], code: AgreementProblemCode): AgreementResult {
  const problem = { field, code };
  return { ok: false, problem, message: problemMessage(problem) };
}

/** Checks what a person sent and makes the figures out of it. A figure that is left out, or null, is not set: this describes the
 * whole agreement, it does not change some of it. Anything the agreement does not have is refused (`updatedAt` is the server's
 * own and is passed over, so a form can send back what it was given). The first problem found is the answer. */
export function parseAgreementInput(input: unknown): AgreementResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("body", "shape");
  const body = input as Record<string, unknown>;
  for (const k of Object.keys(body)) {
    if (k === "updatedAt") continue;
    if (!(AGREEMENT_FIELDS as readonly string[]).includes(k)) {
      const p: AgreementProblem = { field: "body", code: "unknown" };
      return { ok: false, problem: p, message: `Unknown field "${k.slice(0, 40)}".` };
    }
  }
  const figures: AgreementFigures = { ...EMPTY_FIGURES };
  for (const f of AGREEMENT_FIELDS) {
    const r = (CHECKS[f] as (v: unknown) => Check<any>)(Object.prototype.hasOwnProperty.call(body, f) ? body[f] : undefined);
    if (!r.ok) return fail(f, r.code);
    (figures as Record<AgreementField, unknown>)[f] = r.value;
  }
  if (figures.periodStart && figures.periodEnd && figures.periodEnd < figures.periodStart) return fail("periodEnd", "order");
  return { ok: true, figures };
}

/** What the form holds is text. A number is typed as digits and a dot, nothing else (no sign, no exponent, no unit), and an empty
 * box is a figure that is not set. The rest of the checks are the server's own. */
export function figuresFromForm(form: Partial<Record<AgreementField, string>>): AgreementResult {
  const input: Record<string, unknown> = {};
  for (const f of AGREEMENT_FIELDS) {
    const raw = (form[f] ?? "").trim();
    if (raw === "") { input[f] = null; continue; }
    if (f === "uptimePercent" || f === "recoveryTimeMinutes" || f === "recoveryPointMinutes") {
      if (!/^\d{1,12}(\.\d{1,12})?$/.test(raw)) return fail(f, "type");
      input[f] = Number(raw);
    } else input[f] = raw;
  }
  return parseAgreementInput(input);
}

/** What goes on the workspace's row: the figures that are set and when they were saved, or null when none is. */
export function toStored(figures: AgreementFigures, savedAt: string): StoredAgreement | null {
  const out: Record<string, unknown> = {};
  for (const f of AGREEMENT_FIELDS) if (figures[f] !== null) out[f] = figures[f];
  if (Object.keys(out).length === 0) return null;
  out.updatedAt = savedAt;
  return out as StoredAgreement;
}

/** What the row holds, read back with every figure checked again as it was on the way in: anything the row holds that is not a
 * figure (a hand-edited row, an older version) is not set rather than shown. */
export function readStored(raw: unknown): { figures: AgreementFigures; updatedAt: string | null } {
  let value: unknown = raw;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { value = null; } }
  const figures: AgreementFigures = { ...EMPTY_FIGURES };
  if (!value || typeof value !== "object" || Array.isArray(value)) return { figures, updatedAt: null };
  const row = value as Record<string, unknown>;
  for (const f of AGREEMENT_FIELDS) {
    const r = (CHECKS[f] as (v: unknown) => Check<any>)(Object.prototype.hasOwnProperty.call(row, f) ? row[f] : undefined);
    if (r.ok) (figures as Record<AgreementField, unknown>)[f] = r.value;
  }
  // a hand-written row whose end comes before its start is no agreement's period: neither date is shown
  if (figures.periodStart && figures.periodEnd && figures.periodEnd < figures.periodStart) { figures.periodStart = null; figures.periodEnd = null; }
  const at = row.updatedAt;
  const updatedAt = typeof at === "string" && at.length <= 40 && Number.isFinite(Date.parse(at)) ? at : null;
  return { figures, updatedAt };
}

/** Only an operator may change the figures: the engine's Super Admin, or a super admin signed in through webx-control, whom the
 * rest of Studio already treats as the one who runs the service and belongs to no workspace (CurrentUser.isSuperAdmin). A
 * workspace's own administrator is not one: the engine's Super Admin role is never handed out from inside a workspace. */
export function mayChangeAgreement(user: { isSuperAdmin?: boolean } | null | undefined): boolean {
  return user?.isSuperAdmin === true;
}
