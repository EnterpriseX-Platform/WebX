// Sign-on rules (plan item E2): two switches a workspace's administrator may set, kept next to the rest of the workspace's single
// sign-on settings (the tenant record's `sso`, which governance.ts reads and writes and the generic content routes cannot change):
//
//   requireSso  "Require single sign-on". The workspace's members cannot sign in with a password; the single sign-on they have
//               keeps working.
//   autoCreate  "Create accounts at first sign-in". A first successful single sign-on makes the member, with the lowest role.
//               Off: someone the workspace does not know is refused.
//
// This file is the rules and nothing else: it reads no database and calls no engine, so the places that enforce them (the password
// sign-in route, governance.ts's ssoLogin, the writers of the settings) and tests/sign-on-rules.test.ts all ask the same functions.
//
// Both are off until somebody turns them on, and a workspace that never touches them behaves as it always did: an absent `requireSso`
// is off, and an absent `autoCreate` is what the old single sign-on did (it made anyone the provider vouched for an Editor). Only a
// value somebody chose changes that, so this module never reads "absent" as "false" for `autoCreate`.

export type SsoSettings = {
  enabled?: boolean; issuerUrl?: string; clientId?: string; clientSecretEnc?: string; realm?: string;
  requireSso?: boolean; autoCreate?: boolean;
};

/** What a completed single sign-on sign-in leaves on the person's own record, per workspace (a person has one account, which every
 * workspace they sign in to shares): the fingerprint of the provider settings that sign-in completed with, and when. */
export type SignInProof = { fp?: string; at?: string };
export type SignInProofs = Record<string, SignInProof | undefined>;

/** How recent a sign-in has to be to show that the provider works, for turning "Require single sign-on" on. A provider can stop working
 * with nothing that Studio holds changed (its client secret expires, the client is disabled, the person leaves its directory): a sign-in
 * made recently shows that it works now. */
export const PROOF_MAX_AGE_MS = 24 * 3_600_000;
/** How often a person's record is written again for a sign-in with the same settings, to keep its time near the truth. */
export const PROOF_REFRESH_MS = 3_600_000;

/** The proofs on a record, whatever is stored there: a value that is not an object counts as none. */
export function proofsOf(stored: unknown): SignInProofs {
  return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as SignInProofs) : {};
}

/** Whether `stored` (a person's `provedWith`) says that a sign-in through this workspace's provider, with the settings of
 * `fingerprint`, completed; and, when `maxAgeMs` is given, that it did so that recently. A time in the future (beyond a minute of
 * clock difference) does not count. */
export function proofHolds(stored: unknown, workspaceKey: string, fingerprint: string, maxAgeMs?: number, now: number = Date.now()): boolean {
  const mine = proofsOf(stored)[workspaceKey];
  if (!fingerprint || !mine || mine.fp !== fingerprint) return false;
  if (maxAgeMs === undefined) return true;
  const at = Date.parse(String(mine.at));
  return Number.isFinite(at) && at <= now + 60_000 && now - at <= maxAgeMs;
}

/** Single sign-on is on and complete: a person can really sign in with it (a provider, a client and its secret on file). */
export function ssoIsUsable(s: SsoSettings | null | undefined): boolean {
  return Boolean(s?.enabled && s.issuerUrl && s.clientId && s.clientSecretEnc);
}

/** Whether password sign-in is refused for the workspace. Only while single sign-on can be used: a workspace whose provider was
 * switched off, or never finished, would otherwise have no way in at all. This is the first of the ways out (the others are in
 * docs/sign-on-rules.md): switching the provider off, by hand in the tenant record, ends the rule at once. */
export function requireSsoInForce(s: SsoSettings | null | undefined): boolean {
  return s?.requireSso === true && ssoIsUsable(s);
}

/** What a workspace does with someone its provider vouches for and it does not know:
 *  "as_before"  nothing was ever chosen: they are made an Editor and put on the roster, as the old single sign-on always did
 *  "on"         chosen on: they are made with the lowest role and put on the roster
 *  "off"        chosen off: they are refused */
export type AutoCreate = "as_before" | "on" | "off";
export function autoCreateOf(s: SsoSettings | null | undefined): AutoCreate {
  const chosen = s?.autoCreate;
  if (chosen === undefined) return "as_before";
  // only an absent value is "nothing chosen": one that is there and is not true (false, "false", null, 0, written by hand in the engine)
  // is a no, so a hand edit never makes people
  return chosen === true ? "on" : "off";
}

/** What the switch shows: whether a first sign-in makes an account. A workspace that never chose, and has single sign-on on, shows
 * "on" because that is what happens to it (the screen says it is the old way); one with no single sign-on has nothing to show but off. */
export function autoCreateShown(s: SsoSettings | null | undefined): boolean {
  const mode = autoCreateOf(s);
  return mode === "on" || (mode === "as_before" && ssoIsUsable(s));
}

/** What happens when the provider vouches for `email`. `onRoster`: the workspace lists them; `hasAccount`: there is already a
 * single sign-on account for them (the shadow account an earlier sign-in made, in this workspace or another); `listedElsewhere`:
 * some other workspace lists their address. */
export type SsoSignInPlan =
  | { ok: true; createAccount: boolean; role: "editor" | "lowest"; joinRoster: boolean }
  | { ok: false };
export function planSsoSignIn(s: SsoSettings | null | undefined, who: { onRoster: boolean; hasAccount: boolean; listedElsewhere?: boolean }): SsoSignInPlan {
  const mode = autoCreateOf(s);
  // off: the workspace takes only people it already lists. Someone another workspace's sign-in made is not its member either.
  if (mode === "off" && !who.onRoster) return { ok: false };
  // whatever was chosen, a provider makes a person who is new and takes nobody who exists: a workspace's provider is whichever its
  // administrators point it at (anyone may sign up for a workspace and run a provider of their own, which vouches for any address), so
  // what it says of an address says nothing about who holds it. Someone who has an account, or whose address another workspace lists,
  // signs in here once this workspace lists them, which an operator does (webx-control asks the same of an account that is not only
  // its workspace's): Strapi gives an address one account and Studio one workspace. No account is anybody's by the name of the
  // workspace that made it: a name can be taken again once the workspace is gone, and an operator may have listed the person elsewhere
  // since.
  if (!who.onRoster && (who.hasAccount || who.listedElsewhere)) return { ok: false };
  return { ok: true, createAccount: !who.hasAccount, role: mode === "as_before" ? "editor" : "lowest", joinRoster: !who.onRoster };
}

/** The lowest of the engine's roles, for a person made on the spot: Strapi's Author. Nothing higher is ever the fall-back (the old
 * way fell back to the engine's first role, which can be its Super Admin); no Author role means no account is made. */
export function lowestRole<R extends { name: string }>(roles: R[]): R | null {
  return roles.find((r) => r.name.trim().toLowerCase() === "author") ?? null;
}

/** What the screen is told (GET /api/cms/sso/rules): the rules, whether they hold, and what this caller may do with them. */
export type SignOnRulesView = {
  /** what is saved, and whether it is in force (single sign-on has to be on and complete for the requirement to hold) */
  requireSso: boolean; requireSsoInForce: boolean;
  /** whether a first sign-in makes an account, and whether that is only the old way (nothing was chosen: an Editor is made) */
  autoCreate: boolean; autoCreateAsBefore: boolean;
  ssoEnabled: boolean;
  /** whether this caller may change the rules, and may turn the requirement on now (and if not, why) */
  mayChange: boolean;
  mayRequire: { ok: true } | { ok: false; reason: "engine" | "sso_off" | "not_via_sso" | "provider_untested" | "not_admin" | "control" };
  /** how many of the workspace's people have no single sign-on account, only a password: once it is required they cannot sign in at
   * all (the provider's sign-in cannot take over an account the engine already has for their e-mail address). Asked only of someone
   * who may turn the requirement on, and only while it is off. */
  peopleWithoutSso?: number;
  /** C4: set where webx-control keeps the workspace's sign-in; shown, not changed here */
  managedBy?: "control"; mode?: "both" | "control"; allowJit?: boolean; jitRole?: string | null;
};

export type RulesCaller = { email?: string; roles: string[]; isSuperAdmin: boolean; manages?: boolean };

/** Who is one of a workspace's administrators: who may change the sign-on rules, add people, remove people, change the provider and change
 * a custom role, who may change what the workspace pays for and how its agent is set, and who sees every job and schedule in it
 * (governance.ts asks this for each of those, in every workspace: there is no second definition). The engine's own super admin (an
 * operator, on no workspace) is one. Within a workspace: where webx-control keeps the people, its own word for the session (`manages`,
 * D22: an administrator with no custom role, or a super admin; false for a session the engine's own sign-in made there); everywhere else
 * its administrator, which today is a member with no custom role, and with Strapi's Editor role at least: a person made on the spot
 * with the lowest role (an Author) never changes how the workspace signs in, who is in it, what it pays or how its agent is set. */
export function mayChangeSignOnRules(caller: RulesCaller, workspace: { customRoleAssignments?: Record<string, string> } | null): boolean {
  if (!workspace) return caller.isSuperAdmin;
  if (caller.manages !== undefined) return caller.manages === true;
  if ((workspace.customRoleAssignments || {})[(caller.email || "").toLowerCase()]) return false;
  return caller.isSuperAdmin || caller.roles.some((r) => r.trim().toLowerCase() === "editor");
}

/** What a screen does with an action that only some people may take, given what the server said about this person: `may` is true (offer
 * it), false (leave it out: it could only answer 403), or null while that is not known yet (shown, and not usable until it is: the
 * server decides again at every click). */
export function offerOf(may: boolean | null): { shown: boolean; usable: boolean } {
  return { shown: may !== false, usable: may === true };
}

export type RequireVerdict =
  | { ok: true }
  | { ok: false; reason: "engine" | "sso_off" | "not_via_sso" | "provider_untested"; status: number; message: string };

export const MESSAGES = {
  notAdmin: "Only a workspace administrator can change the sign-on rules.",
  control: "This workspace signs in through webx-control: its sign-on rules are set by an operator there.",
  engine: "Single sign-on is only available for a workspace on the Strapi engine so far.",
  ssoOff: "Turn on single sign-on, and save its provider, before requiring it.",
  notViaSso: "Sign in with your organisation's account first: this can be turned on only by an administrator who got in through single sign-on, so it cannot lock you out.",
  providerUntested: "You have not signed in through single sign-on in the last 24 hours with the provider's current settings. Sign out and sign in again with your organisation's account, then turn this on: that way it cannot lock you out.",
  providerLocked: "Single sign-on is required here. Turn that off before you change or switch off the provider, so nobody is locked out.",
  lastSsoMember: "Single sign-on is required here, and this is the last person who can sign in with it. Another person has to sign in with it first, or the requirement has to be turned off.",
  recordsUnreadable: "The single sign-on records cannot be read just now, so this cannot be checked. Try again in a moment; if it keeps happening, tell whoever runs this installation.",
  addWhileRequired: "Single sign-on is required here, so a person is not added with a password: it would not let them in. They join by signing in with single sign-on, while \"Create accounts at first sign-in\" is on.",
  unknownUser: "unknown_user",
  otherWorkspace: "other_workspace",
  passwordRefused: "This workspace requires single sign-on. Sign in with your organisation's account.",
} as const;

/** The refusals a screen words for itself: its own name for each, and the English the server says. The names are also the reasons
 * `SignOnRulesView.mayRequire` gives for a switch that cannot be turned on. */
export const RULE_FAULTS = {
  not_admin: MESSAGES.notAdmin,
  control: MESSAGES.control,
  engine: MESSAGES.engine,
  sso_off: MESSAGES.ssoOff,
  not_via_sso: MESSAGES.notViaSso,
  provider_untested: MESSAGES.providerUntested,
  provider_locked: MESSAGES.providerLocked,
  last_sso_member: MESSAGES.lastSsoMember,
} as const;
export type RuleFault = keyof typeof RULE_FAULTS;

/** The name of the refusal the server's `error` says, or "" for any other message. */
export function ruleFault(message: unknown): RuleFault | "" {
  for (const [name, english] of Object.entries(RULE_FAULTS)) if (english === message) return name as RuleFault;
  return "";
}

/** May "Require single sign-on" be turned on by this person, now? Only when single sign-on is on and complete, and the person has
 * themselves got in through it: they are on the roster, their account is a single sign-on one (its password is a machine's, which
 * nobody knows: `callerAccount` is their own record of that, made for the account that exists now), and their own latest sign-in
 * through THIS workspace's provider completed with the settings it has now (`callerAccount.provedWith` holds, per workspace, the
 * fingerprint of the settings that sign-in used and when; `fingerprint` is that of the settings now) and did so within a day. A
 * provider edited since, with a typo in it, would pass everything else and then let nobody in; so would one that has been moved to a
 * directory the person is not in, or whose client secret has expired at the provider. So the person turning it on can still sign in
 * afterwards, and the workspace has at least one administrator who can. */
export function canRequireSso(p: {
  settings: SsoSettings | null | undefined; engine: string | undefined; tenantKey: string;
  callerOnRoster: boolean; callerAccount: { provedWith?: unknown } | null; fingerprint: string; now?: number;
}): RequireVerdict {
  if ((p.engine || "strapi") !== "strapi") return { ok: false, reason: "engine", status: 400, message: MESSAGES.engine };
  if (!ssoIsUsable(p.settings)) return { ok: false, reason: "sso_off", status: 409, message: MESSAGES.ssoOff };
  if (!p.callerOnRoster || !p.callerAccount) {
    return { ok: false, reason: "not_via_sso", status: 403, message: MESSAGES.notViaSso };
  }
  if (!proofHolds(p.callerAccount.provedWith, p.tenantKey, p.fingerprint, PROOF_MAX_AGE_MS, p.now)) {
    return { ok: false, reason: "provider_untested", status: 409, message: MESSAGES.providerUntested };
  }
  return { ok: true };
}

/** While the rule is in force the provider is not changed or switched off by the screen that edits it: a typo there would lock out
 * everyone, and the person who made it could not even see it until their own session ended. Saving the same values again passes.
 * `inForce` is whether the rule holds, when the caller knows more than the settings say (that the secret can be read). */
export function providerChangeBlocked(existing: SsoSettings | null | undefined, input: {
  enabled: boolean; issuerUrl?: string; clientId?: string; clientSecret?: string; realm?: string;
}, inForce: boolean = requireSsoInForce(existing)): boolean {
  if (!inForce) return false;
  if (!input.enabled) return true;
  if (input.clientSecret) return true; // a new secret cannot be compared with the one on file
  const changes = (now: string | undefined, was: string | undefined) => now !== undefined && now !== (was ?? "");
  return changes(input.issuerUrl, existing?.issuerUrl) || changes(input.clientId, existing?.clientId) || changes(input.realm, existing?.realm);
}

/** Whether someone is still able to sign in with single sign-on once `remaining` (the roster after a removal) is all there is:
 * at least one of them has a single sign-on account. Asked eight people at a time, and stops at the first group with one, so a long
 * roster costs one round of lookups when one of the first eight has one, and a roster with nobody who can costs all of them. A
 * lookup that fails is not an answer of "no": when somebody has an account, that is the answer whoever else could not be asked; when
 * nobody does and somebody could not be asked, the failure is thrown (nobody is let believe they are the last, or not the last). */
export async function someoneCanStillSignIn(remaining: string[], withAccount: (email: string) => Promise<boolean>): Promise<boolean> {
  let failure: { reason: unknown } | null = null;
  for (let i = 0; i < remaining.length; i += 8) {
    const answers = await Promise.allSettled(remaining.slice(i, i + 8).map((e) => withAccount(e.toLowerCase())));
    if (answers.some((a) => a.status === "fulfilled" && a.value)) return true;
    const failed = answers.find((a): a is PromiseRejectedResult => a.status === "rejected");
    if (failed && !failure) failure = { reason: failed.reason };
  }
  if (failure) throw failure.reason;
  return false;
}

/** The audit actions the switches write, by what changed to what. */
export const RULE_ACTIONS = {
  requireSso: { on: "sso_require_enable", off: "sso_require_disable" },
  autoCreate: { on: "sso_autocreate_enable", off: "sso_autocreate_disable" },
} as const;
