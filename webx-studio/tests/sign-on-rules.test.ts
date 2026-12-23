// E2, the sign-on rules (docs/sign-on-rules.md, lib/cms/signOnRules.ts): a workspace's "Require single sign-on" and "Create accounts at first
// sign-in", both off until an administrator turns them on.
//
// Two halves. The first asks the rules themselves, which read no database. The second runs the places that enforce them for real, the
// password sign-in route, the single sign-on login (governance.ts's ssoLogin), the writers of the settings and the removal of a member,
// against a Strapi faked by a store that remembers what was written to it. No provider is contacted and nothing here touches a live
// workspace: every name is a made-up company.
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

import { DICT } from "../lib/i18n";
import {
  autoCreateOf, autoCreateShown, canRequireSso, lowestRole, MESSAGES, mayChangeSignOnRules, planSsoSignIn, providerChangeBlocked, RULE_ACTIONS,
  offerOf, PROOF_MAX_AGE_MS, PROOF_REFRESH_MS, proofHolds, proofsOf, RULE_FAULTS, requireSsoInForce, ruleFault, someoneCanStillSignIn, ssoIsUsable,
} from "../lib/cms/signOnRules";

import { forgetRefusals } from "../lib/refusedSignIns";

if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const SSO = { enabled: true, issuerUrl: "https://idp.example.test/realms/acme", clientId: "webx-studio", clientSecretEnc: "iv.ct.tag" };

describe("the rules: both off until somebody chooses", () => {
  it("a workspace that never touched them requires nothing and keeps the old way of making people", () => {
    for (const s of [undefined, null, {}, { enabled: false }, SSO]) {
      assert.equal(requireSsoInForce(s), false, JSON.stringify(s));
      assert.equal(autoCreateOf(s), "as_before", JSON.stringify(s));
    }
  });

  it("holds only while single sign-on is on and finished: otherwise nobody could get in", () => {
    assert.equal(requireSsoInForce({ ...SSO, requireSso: true }), true);
    for (const broken of [{ enabled: false }, { issuerUrl: "" }, { clientId: "" }, { clientSecretEnc: "" }, { clientSecretEnc: undefined }]) {
      const s = { ...SSO, requireSso: true, ...broken };
      assert.equal(ssoIsUsable(s), false, JSON.stringify(broken));
      assert.equal(requireSsoInForce(s), false, JSON.stringify(broken));
    }
    assert.equal(requireSsoInForce({ ...SSO, requireSso: false }), false);
    assert.equal(requireSsoInForce({ requireSso: true }), false, "a requirement with no provider at all");
  });

  it("never reads a missing choice as 'off': that is only what somebody chose", () => {
    assert.equal(autoCreateOf({ autoCreate: true }), "on");
    assert.equal(autoCreateOf({ autoCreate: false }), "off");
    assert.equal(autoCreateOf({}), "as_before");
    // a value that is there and is not true is a no: written by hand in the engine, it never makes people
    for (const odd of ["false", "true", null, 0, 1, "", "no", []]) assert.equal(autoCreateOf({ autoCreate: odd as any }), "off", JSON.stringify(odd));
    assert.deepEqual(planSsoSignIn({ ...SSO, autoCreate: "false" as any }, { onRoster: false, hasAccount: false }), { ok: false });
    // what the switch shows: on for a workspace with single sign-on that never chose (it is what happens to it), off with no provider
    assert.equal(autoCreateShown(SSO), true);
    assert.equal(autoCreateShown({}), false);
    assert.equal(autoCreateShown({ ...SSO, autoCreate: false }), false);
    assert.equal(autoCreateShown({ autoCreate: true }), true);
  });

  it("makes someone new an Editor while nothing is chosen, the lowest role when chosen on, and refuses them when chosen off", () => {
    const stranger = { onRoster: false, hasAccount: false };
    assert.deepEqual(planSsoSignIn(SSO, stranger), { ok: true, createAccount: true, role: "editor", joinRoster: true });
    assert.deepEqual(planSsoSignIn({ ...SSO, autoCreate: true }, stranger), { ok: true, createAccount: true, role: "lowest", joinRoster: true });
    assert.deepEqual(planSsoSignIn({ ...SSO, autoCreate: false }, stranger), { ok: false });
  });

  it("lets a member in whatever was chosen, and makes no account for one that has an account", () => {
    for (const autoCreate of [undefined, true, false]) {
      const s = { ...SSO, autoCreate };
      assert.deepEqual(planSsoSignIn(s, { onRoster: true, hasAccount: true }), { ok: true, createAccount: false, role: autoCreate === undefined ? "editor" : "lowest", joinRoster: false });
    }
    // an account an earlier sign-in made in another workspace is not made again, and a workspace that does not list the person does not
    // take them, whatever was chosen: its provider is whichever its administrators point it at, so a provider makes people who are new
    // (the account is not this workspace's member, so it is refused: no account is anybody's by the name of the workspace that made it)
    for (const autoCreate of [undefined, true, false]) {
      assert.deepEqual(planSsoSignIn({ ...SSO, autoCreate }, { onRoster: false, hasAccount: true }), { ok: false }, String(autoCreate));
    }
  });

  it("takes the lowest role to be the engine's Author and never anything higher", () => {
    const roles = [{ id: 1, name: "Super Admin" }, { id: 2, name: "Editor" }, { id: 3, name: " author " }];
    assert.equal(lowestRole(roles)?.id, 3);
    assert.equal(lowestRole(roles.slice(0, 2)), null, "no Author role: no account, not the first role the engine lists");
    assert.equal(lowestRole([]), null);
  });

  it("lets an administrator change the rules, and nobody who is not one", () => {
    const ws = { customRoleAssignments: { "cat@acme.test": "reviewer" } };
    assert.equal(mayChangeSignOnRules({ email: "lea@acme.test", roles: ["Editor"], isSuperAdmin: false }, ws), true);
    assert.equal(mayChangeSignOnRules({ email: "ava@acme.test", roles: ["Author"], isSuperAdmin: false }, ws), false, "a person made with the lowest role (an Author) changes none of the sign-on rules");
    assert.equal(mayChangeSignOnRules({ email: "Cat@acme.test", roles: ["Editor"], isSuperAdmin: false }, ws), false, "a custom role is not an administrator");
    assert.equal(mayChangeSignOnRules({ email: "lea@acme.test", roles: ["Editor"], isSuperAdmin: false, manages: false }, ws), false);
    // where webx-control keeps the people its word for the session is the answer both ways (D22): an administrator it made a session for
    // is one with no engine account of their own (a Rust workspace's people have none) or an engine role below Editor, and an Editor it
    // says does not manage the workspace is not, whatever else is known of them
    assert.equal(mayChangeSignOnRules({ email: "lea@acme.test", roles: [], isSuperAdmin: false, manages: true }, ws), true);
    assert.equal(mayChangeSignOnRules({ email: "ava@acme.test", roles: ["Author"], isSuperAdmin: false, manages: true }, ws), true);
    assert.equal(mayChangeSignOnRules({ email: "ops@webx.test", roles: ["Super Admin"], isSuperAdmin: true, manages: false }, ws), false, "webx-control's `false` stands, whatever the engine says of the account");
    assert.equal(mayChangeSignOnRules({ email: "ops@webx.test", roles: ["Super Admin"], isSuperAdmin: true }, null), true, "an operator, on no workspace");
    assert.equal(mayChangeSignOnRules({ email: "lea@acme.test", roles: ["Editor"], isSuperAdmin: false }, null), false);
  });

  it("lets the requirement be turned on only by someone who got in through this workspace's single sign-on, lately, with the provider as it is now", () => {
    const FP = "f".repeat(32); // the fingerprint of the provider's settings now; the person's own record says which their latest sign-in through it used
    const NOW = Date.parse("2026-12-15T12:00:00Z");
    const H = 3_600_000;
    const proof = (age: number, fp = FP, workspace = "acme") => ({ [workspace]: { fp, at: new Date(NOW - age).toISOString() } });
    const base = { settings: SSO, engine: "strapi", tenantKey: "acme", callerOnRoster: true, callerAccount: { provedWith: proof(H) }, fingerprint: FP, now: NOW };
    assert.deepEqual(canRequireSso(base), { ok: true });
    assert.deepEqual(canRequireSso({ ...base, engine: undefined }), { ok: true }, "an engine not named is Strapi, as everywhere");
    const refused = (change: object) => canRequireSso({ ...base, ...change });
    assert.equal((refused({ engine: "wordpress" }) as any).reason, "engine");
    assert.equal((refused({ settings: { ...SSO, enabled: false } }) as any).reason, "sso_off");
    assert.equal((refused({ settings: { ...SSO, clientSecretEnc: "" } }) as any).reason, "sso_off");
    assert.equal((refused({ callerAccount: null }) as any).reason, "not_via_sso", "a password account: no single sign-on record");
    assert.equal((refused({ callerOnRoster: false }) as any).reason, "not_via_sso");
    assert.equal((refused({ callerOnRoster: false }) as any).status, 403);
    assert.equal((refused({ settings: undefined }) as any).reason, "sso_off");
    // the person's latest sign-in through this workspace's provider used other settings than it has now (a typo in them, or a move to
    // another directory the person is not in), or none was ever recorded, or it was too long ago to show that it works now: it would
    // pass everything above and let them out
    const untested = (account: object | null, change: object = {}) => refused({ callerAccount: account, ...change }) as any;
    for (const account of [
      {}, { provedWith: undefined }, { provedWith: {} }, { provedWith: proof(H, "0".repeat(32)) },
      { provedWith: proof(H, FP, "globex") }, // a sign-in through another workspace's provider says nothing about this one's
      { provedWith: proof(PROOF_MAX_AGE_MS + H) }, { provedWith: proof(-2 * 60_000) }, // too old; from the future
      { provedWith: FP }, { provedWith: [FP] }, { provedWith: { acme: FP } }, { provedWith: { acme: { fp: FP } } }, { provedWith: { acme: { fp: FP, at: "not a date" } } },
    ]) {
      const v = untested(account);
      assert.deepEqual([v.ok, v.reason, v.status, v.message], [false, "provider_untested", 409, MESSAGES.providerUntested], JSON.stringify(account));
    }
    assert.equal(untested({ provedWith: proof(H) }, { fingerprint: "" }).reason, "provider_untested", "no fingerprint to compare is no proof");
    assert.equal(untested(null).reason, "not_via_sso", "being signed in through it comes first");
    // a day is a day, and a person in two workspaces is proven for each by their own sign-in through it
    assert.deepEqual(refused({ callerAccount: { provedWith: proof(PROOF_MAX_AGE_MS - 60_000) } }), { ok: true });
    assert.deepEqual(refused({ callerAccount: { provedWith: { ...proof(H, "0".repeat(32), "globex"), ...proof(H) } } }), { ok: true }, "a record another workspace's sign-in made");
  });

  it("reads what a person's record says about a sign-in through a workspace's provider, whatever is stored", () => {
    const FP = "a".repeat(32), NOW = Date.parse("2026-12-15T12:00:00Z");
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    assert.deepEqual(proofsOf(undefined), {});
    for (const odd of [null, "text", 7, true, ["acme"]]) assert.deepEqual(proofsOf(odd), {}, JSON.stringify(odd));
    const stored = { acme: { fp: FP, at: at(-1_000) }, globex: { fp: "b".repeat(32), at: at(-1_000) } };
    assert.equal(proofHolds(stored, "acme", FP, undefined, NOW), true, "any age, when no limit is given");
    assert.equal(proofHolds(stored, "acme", "c".repeat(32), undefined, NOW), false, "other settings");
    assert.equal(proofHolds(stored, "initech", FP, undefined, NOW), false, "another workspace");
    assert.equal(proofHolds(stored, "acme", "", undefined, NOW), false, "an empty fingerprint is none");
    assert.equal(proofHolds({ acme: { fp: FP } }, "acme", FP, undefined, NOW), true, "no time asked for, none needed");
    assert.equal(proofHolds({ acme: { fp: FP } }, "acme", FP, PROOF_REFRESH_MS, NOW), false, "a time asked for, none there");
    assert.equal(proofHolds({ acme: { fp: FP, at: at(-PROOF_REFRESH_MS) } }, "acme", FP, PROOF_REFRESH_MS, NOW), true, "exactly at the limit");
    assert.equal(proofHolds({ acme: { fp: FP, at: at(-PROOF_REFRESH_MS - 1) } }, "acme", FP, PROOF_REFRESH_MS, NOW), false, "a moment past it");
    assert.equal(proofHolds({ acme: { fp: FP, at: at(30_000) } }, "acme", FP, PROOF_REFRESH_MS, NOW), true, "a little clock difference");
    assert.equal(proofHolds({ acme: { fp: FP, at: at(120_000) } }, "acme", FP, PROOF_REFRESH_MS, NOW), false, "from the future");
    assert.equal(PROOF_MAX_AGE_MS, 24 * 3_600_000);
    assert.ok(PROOF_REFRESH_MS < PROOF_MAX_AGE_MS, "a record is written again well before its time would run out");
  });

  it("offers what only an administrator may do to those the server says may, leaves it out for the rest, and does not use it before it knows", () => {
    assert.deepEqual(offerOf(true), { shown: true, usable: true });
    assert.deepEqual(offerOf(false), { shown: false, usable: false }, "a button that could only answer 403 is not drawn");
    assert.deepEqual(offerOf(null), { shown: true, usable: false }, "until the server has said, it is there and cannot be pressed");
  });

  it("holds the provider still while the requirement is in force, and lets the same values be saved again", () => {
    const on = { ...SSO, requireSso: true };
    const same = { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId };
    assert.equal(providerChangeBlocked(on, same), false);
    assert.equal(providerChangeBlocked(on, { enabled: true }), false, "nothing named is nothing changed");
    assert.equal(providerChangeBlocked(on, { ...same, clientSecret: "" }), false);
    assert.equal(providerChangeBlocked(on, { enabled: false }), true);
    assert.equal(providerChangeBlocked(on, { enabled: false }, false), false, "a rule that does not hold (its secret cannot be read) holds nothing still");
    assert.equal(providerChangeBlocked(on, { ...same, issuerUrl: SSO.issuerUrl + "x" }), true);
    assert.equal(providerChangeBlocked(on, { ...same, clientId: "other" }), true);
    assert.equal(providerChangeBlocked(on, { ...same, realm: "other" }), true);
    assert.equal(providerChangeBlocked(on, { ...same, clientSecret: "a new one" }), true);
    // not in force (off, or the provider unfinished): the provider is the person's to change
    assert.equal(providerChangeBlocked(SSO, { enabled: false }), false);
    assert.equal(providerChangeBlocked({ ...on, enabled: false }, { enabled: true, issuerUrl: "https://x.test/r", clientId: "y" }), false);
  });

  it("asks whether somebody can still sign in eight people at a time, and stops at the first group that has one", async () => {
    const asked: string[] = [];
    const has = (set: string[]) => async (e: string) => { asked.push(e); return set.includes(e); };
    assert.equal(await someoneCanStillSignIn(["A@x.test", "b@x.test", "c@x.test"], has(["b@x.test"])), true);
    assert.deepEqual(asked, ["a@x.test", "b@x.test", "c@x.test"], "lower-cased");
    asked.length = 0;
    assert.equal(await someoneCanStillSignIn(["a@x.test"], has([])), false);
    assert.equal(await someoneCanStillSignIn([], has(["a@x.test"])), false);
    // a long roster is asked in groups of eight, and not at all past the group that has someone
    const long = Array.from({ length: 40 }, (_, i) => `p${i}@x.test`);
    let count = 0;
    assert.equal(await someoneCanStillSignIn(long, async (e) => { count++; return e === "p3@x.test"; }), true);
    assert.equal(count, 8, "one group of eight");
    count = 0;
    assert.equal(await someoneCanStillSignIn(long, async () => { count++; return false; }), false);
    assert.equal(count, 40, "all of them when nobody can");
  });

  it("does not read a lookup that failed as 'no': somebody who counts wins, and when nobody does the failure is the answer", async () => {
    const boom = new Error("the engine does not answer");
    const ask = (counts: string[], broken: string[]) => async (e: string) => { if (broken.includes(e)) throw boom; return counts.includes(e); };
    // somebody in the same group counts: whoever could not be asked does not matter
    assert.equal(await someoneCanStillSignIn(["a@x.test", "b@x.test"], ask(["b@x.test"], ["a@x.test"])), true);
    // nobody counts and somebody could not be asked: that is not "nobody"
    await assert.rejects(someoneCanStillSignIn(["a@x.test", "b@x.test"], ask([], ["a@x.test"])), (e) => e === boom);
    // a failure in an early group does not stop the asking: a later group has somebody
    const long = Array.from({ length: 20 }, (_, i) => `p${i}@x.test`);
    assert.equal(await someoneCanStillSignIn(long, ask(["p15@x.test"], ["p1@x.test"])), true);
    await assert.rejects(someoneCanStillSignIn(long, ask([], ["p15@x.test"])), (e) => e === boom);
    // a rejection that carries nothing is still a failure
    await assert.rejects(someoneCanStillSignIn(["a@x.test"], () => Promise.reject(undefined)));
  });

  it("names its refusals, and says each as the server does", () => {
    assert.equal(ruleFault(MESSAGES.notViaSso), "not_via_sso");
    assert.equal(ruleFault(MESSAGES.providerLocked), "provider_locked");
    assert.equal(ruleFault("something else"), "");
    assert.equal(ruleFault(undefined), "");
    for (const [name, english] of Object.entries(RULE_FAULTS)) assert.equal(ruleFault(english), name);
    assert.equal(new Set(Object.values(RULE_FAULTS)).size, Object.keys(RULE_FAULTS).length, "no two refusals say the same");
    assert.equal(MESSAGES.unknownUser, "unknown_user", "the sign-in page's own key for it");
    assert.deepEqual([...Object.values(RULE_ACTIONS.requireSso), ...Object.values(RULE_ACTIONS.autoCreate)], [
      "sso_require_enable", "sso_require_disable", "sso_autocreate_enable", "sso_autocreate_disable",
    ]);
  });
});

describe("what names the rules outside them", () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf8").replace(/\r\n/g, "\n");
  const actions: string[] = [...Object.values(RULE_ACTIONS.requireSso), ...Object.values(RULE_ACTIONS.autoCreate)];

  it("has a line in the Audit log's words, in English and in Thai, for each action the switches write", () => {
    for (const action of actions) {
      const w = DICT["al.a_" + action];
      assert.ok(w && w.en.trim() && /[฀-๿]/.test(w.th), action);
    }
  });

  it("lists each of them in the Audit log's filter and gives each a badge", () => {
    const src = read("components", "AuditLog.tsx");
    for (const action of actions) assert.ok(src.split(`"${action}"`).length - 1 >= 2, action + " is in the filter and in a badge's list");
  });

  it("is told to the sign-in page by a reason, at both steps of a password sign-in", () => {
    const hook = read("components", "login", "useSignIn.ts");
    assert.equal(hook.split('j.reason === "sso_required"').length - 1, 2, "the password step and the code step");
    assert.match(read("app", "api", "auth", "login", "route.ts"), /reason: "sso_required"/);
    assert.match(read("app", "api", "auth", "mfa", "verify-login", "route.ts"), /reason: "sso_required"/);
  });

  it("is asked of every way a password session can begin, before the password is tried", () => {
    const login = read("app", "api", "auth", "login", "route.ts");
    assert.ok(login.indexOf("ssoRequiredFor(String(email))") < login.indexOf("strapiLogin(email, password)"), "Strapi's sign-in comes after the question");
    assert.ok(login.indexOf("ssoRequiredFor(String(email))") < login.indexOf("wordpressLogin(email, password)"));
    assert.match(login, /ssoRequiredFor\(wpEmail\)/, "a WordPress account's e-mail is asked once WordPress has given it");
    assert.match(read("app", "api", "auth", "mfa", "verify-login", "route.ts"), /passwordSignInRequiresSso\(String\(staged\.email/);
  });

  it("draws Add, Remove and Save only for those the server says may use them, and says why to the rest, in both languages", () => {
    const users = read("components", "UsersTable.tsx");
    assert.ok(users.includes('"/api/cms/auth/access?tenant="'), "the Users screen asks the server who may");
    assert.match(users, /setAccess\(\{ tenant: pageTenant, people, why \}\)/, "the answer is kept with the workspace it was asked for");
    assert.match(users, /const here = access && access\.tenant === pageTenant \? access : null;/, "so a workspace picked after it never goes by it");
    assert.match(users, /\.then\(\(j\) => answer\(j && typeof j\.people === "boolean" \? j\.people : true, j && j\.why === "sign-in" \? "sign-in" : undefined\)\)/, "the answer is what the screen goes by (and where it cannot be had, the server decides at each click)");
    assert.match(users, /\.catch\(\(\) => answer\(true\)\)/);
    assert.match(users, /const answer = \(people: boolean, why\?: string\) => \{ if \(current\) setAccess/, "an answer for a workspace no longer picked is dropped");
    assert.match(users, /const offer = offerOf\(here \? here\.people : null\)/);
    assert.equal((users.match(/\{offer\.shown && \(/g) || []).length, 2, "Add, and each row's Remove, are drawn only where the answer is not no");
    assert.match(users, /data-testid="add-user-btn"[^\n]*disabled=\{[^}]*!offer\.usable/, "and cannot be pressed before it is known");
    assert.match(users, /data-testid="remove-user-btn"[\s\S]{0,300}disabled=\{[^}]*!offer\.usable/);
    assert.match(users, /data-testid="user-role"[^\n]*disabled=\{[^}]*!offer\.usable/, "a person's role, where webx-control keeps it, is the same");
    assert.match(users, /\{!offer\.shown && <div className="notice" data-testid="users-admin-only"[^\n]*t\(here && here\.why === "sign-in" \? "u\.signInControl" : "u\.adminOnly"\)/, "and a line says why: the role, or the way they signed in where webx-control keeps the people");
    const sso = read("components", "SsoSettings.tsx");
    assert.match(sso, /setMayChange\(j \? j\.mayChange !== false : true\)/, "the answer is what the screen goes by (and where it cannot be had, the server decides at the click)");
    assert.match(sso, /\{!control && offer\.shown && \(\s*<button className="btn btn--p" onClick=\{save\} disabled=\{[^}]*!offer\.usable\}>/, "Save is left out for the rest, and cannot be pressed before it is known");
    assert.ok(!/\bhidden=\{/.test(sso), "no `hidden` attribute stands in for leaving it out: .btn's display wins over it");
    assert.equal((sso.match(/readOnly=\{Boolean\(control\) \|\| !offer\.usable\}/g) || []).length, 3, "the issuer, the client and its secret are read-only to the rest");
    assert.match(sso, /type="checkbox" checked=\{enabled\} disabled=\{!offer\.usable\}/);
    assert.match(sso, /\{!control && !offer\.shown && <p [^\n]*data-testid="sso-admin-only"[^\n]*t\("sso\.adminOnly"\)/, "and a line says why");
    assert.match(sso, /let current = true;[\s\S]*setLoading\(true\); setMayChange\(null\);/, "what was said of the workspace before is forgotten when another is picked");
    assert.match(sso, /\.then\(\(j\) => \{\s*if \(!current\) return;/, "and an answer for one no longer picked is dropped");
    assert.match(sso, /\.catch\(\(\) => \{ if \(current\) setMayChange\(true\); \}\)[\s\S]*\.finally\(\(\) => \{ if \(current\) setLoading\(false\); \}\);\s*return \(\) => \{ current = false; \};/);
    for (const key of ["u.adminOnly", "u.signInControl", "sso.adminOnly"]) {
      const w = DICT[key];
      assert.ok(w && w.en.trim() && /[\u0E00-\u0E7F]/.test(w.th), key + " has its English and its Thai");
    }
  });

  it("draws the Roles screen's buttons only for those the server says may change a role, lets the rest read, and says why, in both languages", () => {
    const roles = read("components", "CustomRoles.tsx");
    assert.ok(roles.includes('"/api/cms/auth/access?tenant="'), "the Roles screen asks the server who may");
    assert.match(roles, /const answer = \(roles: boolean, why\?: string\) => \{ if \(current\) setAccess\(\{ tenant, roles, why \}\); \};/, "the answer is kept with the workspace it was asked for, and one for a workspace no longer picked is dropped");
    assert.match(roles, /const here = access && access\.tenant === tenant \? access : null;/, "so a workspace picked after it never goes by it");
    assert.match(roles, /\.then\(\(j\) => answer\(j && typeof j\.roles === "boolean" \? j\.roles : true, j && j\.why === "sign-in" \? "sign-in" : undefined\)\)/, "and where it cannot be had, the server decides at each click");
    assert.match(roles, /const offer = offerOf\(here \? here\.roles : null\);\s*const ro = !offer\.usable;/);
    assert.match(roles, /\{editingKey === null && offer\.shown && \(\s*<div className="vh-act"><button className="btn btn--p" onClick=\{startCreate\} disabled=\{[^}]*!offer\.usable\}>/, "New is drawn only where the answer is not no, and cannot be pressed before it is known");
    assert.match(roles, /\{offer\.shown \? \(\s*<>\s*<button className="btn btn--g" onClick=\{\(\) => startEdit\(r\)\} disabled=\{!offer\.usable\}>[\s\S]{0,160}onClick=\{\(\) => remove\(r\.roleKey\)\} disabled=\{!offer\.usable\}>/, "Edit and Delete likewise");
    assert.match(roles, /\) : \(\s*<button className="btn btn--g" onClick=\{\(\) => startEdit\(r\)\}>\{t\("cr\.view"\)\}<\/button>/, "and the rest open a role to read it");
    assert.match(roles, /\{!offer\.shown && <div className="notice" data-testid="roles-admin-only"[^\n]*t\(here && here\.why === "sign-in" \? "cr\.signInControl" : "cr\.adminOnly"\)/, "with a line that says why");
    // while reading nothing in the form can be changed, and there is no Save
    assert.match(roles, /type="text" value=\{name\} readOnly=\{ro\}/);
    assert.match(roles, /value=\{agentLevel\} disabled=\{ro\}/);
    assert.match(roles, /checked=\{Boolean\(p\[a\.key\]\)\} disabled=\{ro\}/);
    assert.match(roles, /checked=\{Boolean\(p\.embedCode\)\} disabled=\{ro\}/);
    assert.match(roles, /checked=\{\(p\.hidden \|\| \[\]\)\.includes\(f\)\} disabled=\{ro\}/);
    assert.match(roles, /disabled=\{ro \|\| \(p\.hidden \|\| \[\]\)\.includes\(f\)\}/);
    assert.equal((roles.match(/<input type="checkbox"/g) || []).length, 4, "the four kinds of box are all pinned above");
    assert.match(roles, /\{!ro && \(\s*<button type="button" className="btn btn--p" onClick=\{save\}/, "and there is no Save");
    assert.match(roles, /\{t\(ro \? "cr\.back" : "e\.cancel"\)\}/);
    for (const key of ["cr.adminOnly", "cr.signInControl", "cr.view", "cr.back"]) {
      const w = DICT[key];
      assert.ok(w && w.en.trim() && /[\u0E00-\u0E7F]/.test(w.th), key + " has its English and its Thai");
    }
  });

  it("is not part of what the generic routes may write: the workspace's sign-in stays in `sso`", () => {
    assert.match(read("lib", "cms", "governance.ts"), /const TENANT_GOVERNED_FIELDS = \[[^\]]*"sso"/);
  });
});

// ---- the enforcement, on a Strapi faked with memory ---------------------------------------------------------------------------------
const STRAPI = "http://strapi.rules.test";
const STUDIO = "http://studio.rules.test";
const realFetch = globalThis.fetch;

type Account = { id: number; email: string; password: string; isActive: boolean; roles: { id: number; name: string }[] };
const ROLES = [{ id: 1, name: "Super Admin" }, { id: 2, name: "Editor" }, { id: 3, name: "Author" }];
let roles = ROLES;
let tenants: any[] = [];
let accounts: Account[] = [];
let credentials: any[] = [];
let audit: any[] = [];
/** every e-mail Strapi's own sign-in was asked about: a refused password never gets that far */
let logins: string[] = [];
let nextId = 500;
/** the registry cannot be read: the tenant list answers with an error */
let registryDown = false;
/** how many times the engine was asked who a token belongs to (the renewal asks only where some workspace requires single sign-on) */
let meCalls = 0;
/** the engine does not answer who a token belongs to (a hung connection, not an error) */
let meHangs = false;
/** the engine cannot be reached at all (a connection that is refused or reset), as it is while it restarts */
let engineUnreachable = false;
/** called with how many times the workspace list has been read since it was set: for a test that changes a record between two reads */
let tenantListHook: ((n: number) => void) | null = null;
let tenantListReads = 0;
/** the order each read of the list asked for (the `sort` it sent, null for none): an engine that is asked for none answers in the order
 * it keeps its rows in, which is the order of `tenants` here, and one that is asked for the number's order answers in that */
let tenantListSorts: (string | null)[] = [];
/** called with how many times the list has been read: a promise it returns holds that read's answer back (the answer is the one the engine
 * had when the read arrived, and whether it is an error is decided then too), for a test of reads that overlap */
let tenantListGate: ((n: number) => Promise<void> | undefined) | null = null;
/** how many times a workspace's record was written; and how many of the next writes the engine answers and keeps no trace of, because
 * another process wrote the whole record over them */
let tenantPuts = 0;
let dropTenantWrites = 0;
/** how many of the next writes of a workspace's record the engine answers with an error */
let failTenantPuts = 0;
/** the engine makes the next account only once this has been released: a test holds an Add there to let something else happen */
let userCreateGate: Promise<void> | null = null;
let userCreateReached: (() => void) | null = null;
/** how many workspace records were made; how many more workspaces than it lists the engine says it holds */
let tenantPosts = 0;
let tenantTotalExtra = 0;
/** the engine's list of accounts does not answer */
let usersDown = false;
/** the engine's list of single sign-on records does not answer */
let credentialsDown = false;
/** the scheduled releases the engine holds, and the publish calls it was sent */
let releases: any[] = [];
let published: string[] = [];
let customRoles: any[] = [];
/** What the engine answers when Studio asks where it places a person (strapi-cms's /api/internal/custom-role-permissions): "whole" is
 * an engine that maps people from every workspace it holds; "first500" one that reads the first 500 and no more, so it places nobody on
 * a roster after them; the rest are an engine that is down, one that places everyone in another workspace, and one that turns the
 * shared secret away. `placementAsked` is who it was asked about. */
let engineMap: "whole" | "first500" | "down" | "elsewhere" | "no_secret" = "whole";
let placementAsked: string[] = [];
/** the engine refuses to activate the accounts it makes (as it does a password its rules do not take), after it has made them */
let activationRefused = false;
/** what Studio's engine proxy (app/api/strapi) sent on to the engine: the routes the screens use there, with the query and the credential */
let proxied: { method: string; path: string; search: string; auth: string }[] = [];

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  // WordPress has nothing behind it here: it answers that it is not there, as it does when it is down
  if (url.startsWith("http://localhost:8081/wp-json")) return new Response(JSON.stringify({ code: "no_wordpress" }), { status: 503, headers: { "content-type": "application/json" } });
  if (!url.startsWith(STRAPI)) return realFetch(input, init);
  if (engineUnreachable) throw new TypeError("fetch failed");
  const method = init?.method ?? "GET";
  const u = new URL(url);
  const auth = new Headers(init?.headers as any).get("authorization") || "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const view = (a: Account) => ({ id: a.id, email: a.email, isActive: a.isActive, roles: a.roles });
  const list = (rows: any[]) => json({ results: rows, pagination: { total: rows.length, pageCount: 1 } });

  // the routes Studio's engine proxy forwards (app/api/strapi): recorded as they arrive, and answered with an empty list
  if (u.pathname.startsWith("/api/console/") || u.pathname.startsWith("/api/analytics/") || u.pathname === "/upload"
    || /^\/content-manager\/collection-types\/api::(block-type|icon)\./.test(u.pathname) || u.pathname.startsWith("/uploads/")) {
    proxied.push({ method, path: u.pathname, search: u.search, auth });
    return json({ data: [] });
  }

  if (u.pathname === "/admin/login" && method === "POST") {
    logins.push(body.email);
    const a = accounts.find((x) => x.email === body.email && x.isActive && x.password === body.password);
    return a ? json({ data: { token: "tok-" + a.email, user: view(a) } }) : json({ error: { message: "Invalid credentials" } }, 400);
  }
  if (u.pathname === "/admin/users/me") {
    meCalls++;
    if (meHangs) return new Promise<Response>(() => {});
    const a = accounts.find((x) => "Bearer tok-" + x.email === auth);
    return a ? json({ data: view(a) }) : json({ error: "no" }, 401);
  }
  if (u.pathname === "/admin/access-token" && method === "POST") {
    // a refresh token is "r<n>:<e-mail>": spent, and replaced by the next number
    const m = /strapi_admin_refresh=([^;]+)/.exec(new Headers(init?.headers as any).get("cookie") || "");
    const t = m ? /^r(\d+):(.+)$/.exec(decodeURIComponent(m[1])) : null;
    const a = t ? accounts.find((x) => x.email === t[2]) : undefined;
    if (!a || !t) return json({ error: "no" }, 401);
    return new Response(JSON.stringify({ data: { token: "tok-" + a.email } }), {
      status: 200, headers: { "content-type": "application/json", "set-cookie": "strapi_admin_refresh=" + encodeURIComponent(`r${Number(t[1]) + 1}:${a.email}`) + "; Path=/" },
    });
  }
  if (u.pathname === "/admin/roles") return json({ data: roles });
  if (u.pathname === "/api/internal/custom-role-permissions") {
    const asked = (u.searchParams.get("email") || "").toLowerCase();
    placementAsked.push(asked);
    if (engineMap === "down") return json({ error: "down" }, 500);
    if (engineMap === "no_secret" || new Headers(init?.headers as any).get("x-internal-secret") !== "internal") return json({ error: "unauthorized" }, 401);
    // the newest roster, by the engine's own number, that lists the address, among the workspaces this engine reads: not in the order of
    // this array, which is not the order Studio reads the list in either unless it asks for the engine's (it does, and a test says so)
    const read = [...tenants].sort((a, b) => a.id - b.id).slice(0, engineMap === "first500" ? 500 : undefined);
    const mine = read.filter((t) => (t.adminEmails || []).some((e: string) => String(e).toLowerCase() === asked)).pop();
    return json({ tenantKey: engineMap === "elsewhere" ? "globex" : (mine?.key ?? null), hasCustomRole: false });
  }
  if (u.pathname === "/admin/users" && method === "GET") {
    if (usersDown) return json({ error: { message: "down" } }, 500);
    const q = (u.searchParams.get("_q") || "").toLowerCase();
    return json({ data: { results: accounts.filter((a) => !q || a.email.includes(q)).map(view) } });
  }
  if (u.pathname === "/admin/users" && method === "POST") {
    const gate = userCreateGate;
    if (gate) { userCreateGate = null; userCreateReached?.(); await gate; }
    if (accounts.some((a) => a.email === body.email)) return json({ error: { message: "Email already taken" } }, 400);
    const a: Account = { id: nextId++, email: body.email, password: "", isActive: false, roles: roles.filter((r) => body.roles.includes(r.id)) };
    accounts.push(a);
    return json({ data: view(a) });
  }
  const one = /^\/admin\/users\/(\d+)$/.exec(u.pathname);
  if (one) {
    const i = accounts.findIndex((a) => a.id === Number(one[1]));
    if (i < 0) return json({ error: "not found" }, 404);
    if (method === "DELETE") { accounts.splice(i, 1); return json({ data: {} }); }
    if (method === "PUT") {
      // the engine's rules for a password, applied when it is set: 8 characters, 72 bytes, a lowercase, an uppercase, a digit
      const p = body.password;
      if (activationRefused && body.isActive === true) return json({ error: { message: "refused" } }, 400);
      if (p !== undefined && !(typeof p === "string" && p.length >= 8 && Buffer.byteLength(p) <= 72 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p))) {
        return json({ error: { message: "password must contain at least one lowercase character, one uppercase character and one number" } }, 400);
      }
      if (body.password !== undefined) accounts[i].password = body.password;
      if (body.isActive !== undefined) accounts[i].isActive = body.isActive;
      return json({ data: view(accounts[i]) });
    }
  }
  if (/\/actions\/publish$/.test(u.pathname)) { published.push(decodeURIComponent(u.pathname)); return json({ data: {} }); }
  const cm = /^\/content-manager\/collection-types\/([^/]+)(?:\/([^/]+))?$/.exec(u.pathname);
  if (cm) {
    const uid = decodeURIComponent(cm[1]);
    const id = cm[2] ? decodeURIComponent(cm[2]) : undefined;
    if (uid === "api::custom-role.custom-role") {
      const at = () => customRoles.findIndex((r) => r.documentId === id || String(r.id) === id);
      if (method === "POST") { const row = { id: nextId++, documentId: "cr-" + nextId, ...body }; customRoles.push(row); return json({ data: row }); }
      if (method === "PUT" && id) { const i = at(); if (i < 0) return json({ error: "not found" }, 404); Object.assign(customRoles[i], body); return json({ data: customRoles[i] }); }
      if (method === "DELETE" && id) { const i = at(); if (i >= 0) customRoles.splice(i, 1); return json({ data: {} }); }
      return list(customRoles);
    }
    if (uid === "api::tenant.tenant") {
      if (method === "POST") {
        tenantPosts++;
        if (tenants.some((t) => t.key === body.key)) return json({ error: { message: "This attribute must be unique" } }, 400);
        const row = { id: nextId++, documentId: "t-" + body.key, ...body };
        tenants.push(row);
        return json({ data: row });
      }
      if (method === "DELETE" && id) {
        const i = tenants.findIndex((x) => x.documentId === id || String(x.id) === id);
        if (i >= 0) tenants.splice(i, 1);
        return json({ data: {} });
      }
      if (method === "PUT" && id) {
        const t = tenants.find((x) => x.documentId === id || String(x.id) === id);
        if (!t) return json({ error: "not found" }, 404);
        tenantPuts++;
        if (failTenantPuts > 0) { failTenantPuts--; return json({ error: { message: "The engine could not write it" } }, 500); }
        if (dropTenantWrites > 0) { dropTenantWrites--; return json({ data: t }); }
        Object.assign(t, body);
        return json({ data: t });
      }
      tenantListReads++;
      tenantListSorts.push(u.searchParams.get("sort"));
      if (tenantListHook) tenantListHook(tenantListReads);
      const gate = tenantListGate ? tenantListGate(tenantListReads) : undefined;
      // a page at a time, as the engine answers, with its own count of what it holds; in the order it was asked for (the workspaces' number,
      // oldest first), and with no order asked for, in the order it keeps its rows in
      const size = Number(u.searchParams.get("pageSize")) || tenants.length || 1;
      const page = Number(u.searchParams.get("page")) || 1;
      const rows = u.searchParams.get("sort") === "id:asc" ? [...tenants].sort((a, b) => a.id - b.id) : tenants;
      const answer = registryDown
        ? json({ error: { message: "Strapi is down" } }, 500)
        : json({ results: rows.slice((page - 1) * size, page * size), pagination: { total: tenants.length + tenantTotalExtra, pageCount: Math.max(1, Math.ceil(tenants.length / size)) } });
      if (gate) await gate;
      return answer;
    }
    if (uid === "api::sso-credential.sso-credential") {
      if (method === "POST") {
        const row = { id: nextId++, documentId: "cred-" + nextId, ...body };
        credentials.push(row);
        return json({ data: row });
      }
      if (method === "DELETE" && id) {
        const i = credentials.findIndex((c) => c.documentId === id || String(c.id) === id);
        if (i >= 0) credentials.splice(i, 1);
        return json({ data: {} });
      }
      if (method === "PUT" && id) {
        const row = credentials.find((c) => c.documentId === id || String(c.id) === id);
        if (!row) return json({ error: "not found" }, 404);
        Object.assign(row, body);
        return json({ data: row });
      }
      if (credentialsDown) return json({ error: { message: "list failed" } }, 500);
      const email = u.searchParams.get("filters[adminEmail][$eq]");
      return list(credentials.filter((c) => !email || c.adminEmail === email));
    }
    if (uid === "api::release.release") {
      if (method === "PUT" && id) {
        const r = releases.find((x) => x.documentId === id || String(x.id) === id);
        if (!r) return json({ error: "not found" }, 404);
        Object.assign(r, body);
        return json({ data: r });
      }
      return list(releases);
    }
    if (uid === "api::audit-log.audit-log") {
      if (method === "POST") { audit.push(body); return json({ data: body }); }
      return list(audit);
    }
  }
  return list([]);
}

// ---- a browser's cookie jar, and a request as Next would run it -------------------------------------------------------------------------
class Jar {
  kept = new Map<string, { value: string; path: string }>();
  apply(setCookies: string[]) {
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";").map((s) => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq), value = decodeURIComponent(pair.slice(eq + 1));
      const a = Object.fromEntries(attrs.map((x) => { const i = x.indexOf("="); return i < 0 ? [x.toLowerCase(), "true"] : [x.slice(0, i).toLowerCase(), x.slice(i + 1)]; }));
      if (a["max-age"] === "0" || a["expires"]?.startsWith("Thu, 01 Jan 1970")) { this.kept.delete(name); continue; }
      this.kept.set(name, { value, path: a.path || "/" });
    }
  }
  header(): string { return [...this.kept].map(([n, c]) => `${n}=${c.value}`).join("; "); }
  get(name: string) { return this.kept.get(name); }
}
/** a browser signed in by password as `email` (the fake Strapi's token for them) */
const sessionOf = (email: string) => { const j = new Jar(); j.kept.set("webx_session", { value: "tok-" + email, path: "/" }); return j; };

let lib: any;
/** Runs `fn` as Next runs a request from a browser with this jar: `cookies()` in it reads the jar, and what it sets is returned in `changed`. */
async function inRequest<T>(jar: Jar, fn: (req: any) => Promise<T>, o: { method?: string; path?: string; body?: unknown; changed?: { set: string[] } } = {}): Promise<T> {
  const path = o.path ?? "/api/test";
  const headers: Record<string, string> = { cookie: jar.header(), host: "studio.rules.test", "user-agent": "sign-on-rules-test" };
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const req = new lib.NextRequest(STUDIO + path, { method: o.method ?? "GET", headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
  const mutable = lib.Mutable.wrap(req.cookies, (serialized: string[]) => { if (o.changed) o.changed.set = serialized; });
  return lib.work.run({ route: path, page: path }, () =>
    lib.unit.run({ type: "request", phase: "action", cookies: req.cookies, userspaceMutableCookies: mutable, mutableCookies: mutable, headers: req.headers }, () => fn(req)));
}
async function call(jar: Jar, method: string, path: string, handler: (req: any) => Promise<Response>, body?: unknown) {
  const changed = { set: [] as string[] };
  const res: Response = await inRequest(jar, handler, { method, path, body, changed });
  jar.apply([...changed.set, ...res.headers.getSetCookie()]);
  const parsed = await res.clone().json().catch(() => null);
  return { status: res.status, json: parsed };
}

const passwordSignIn = (email: string, password: string) =>
  call(new Jar(), "POST", "/api/auth/login", lib.login.POST, { email, password });
const rulesOf = (jar: Jar, tenant: string) => call(jar, "GET", `/api/cms/sso/rules?tenant=${tenant}`, lib.rules.GET);
const setRules = (jar: Jar, tenant: string, body: unknown) => call(jar, "PUT", `/api/cms/sso/rules?tenant=${tenant}`, lib.rules.PUT, body);
const setProvider = (jar: Jar, tenant: string, body: unknown) => call(jar, "PUT", `/api/cms/sso?tenant=${tenant}`, lib.sso.PUT, body);
const removeMember = (jar: Jar, tenant: string, email: string) =>
  call(jar, "DELETE", `/api/cms/auth/users/9?tenant=${tenant}&email=${encodeURIComponent(email)}`, (req) => lib.user.DELETE(req, { params: Promise.resolve({ id: "9" }) }));
const addMember = (jar: Jar, tenant: string, body: unknown) => call(jar, "POST", `/api/cms/auth/users?tenant=${tenant}`, lib.users.POST, body);
/** what the Users screen asks before it draws Add and Remove, and what the provider screen is told about Save */
const accessOf = (jar: Jar, tenant: string) => call(jar, "GET", `/api/cms/auth/access?tenant=${tenant}`, lib.access.GET);
const providerOf = (jar: Jar, tenant: string) => call(jar, "GET", `/api/cms/sso?tenant=${tenant}`, lib.sso.GET);
/** what a screen sends through Studio's engine proxy */
const viaProxy = (jar: Jar, method: "GET" | "PUT" | "POST", route: string, query = "", body?: unknown) =>
  call(jar, method, "/api/strapi/" + route + query, (req) => lib.proxy[method](req, { params: Promise.resolve({ path: route.split("/") }) }), body);
/** the routes of the proxy a screen of a workspace uses, and what each is sent as */
const PROXY_ROUTES = [
  ["PUT", "api/console/branding", "", { brand: { primaryColor: "#000000" } }],
  ["GET", "api/console/context", "", undefined],
  ["GET", "content-manager/collection-types/api::block-type.block-type", "", undefined],
  ["GET", "content-manager/collection-types/api::icon.icon", "", undefined],
  ["GET", "api/analytics/summary", "?tenant=globex", undefined],
  ["GET", "api/analytics/report", "?tenant=globex&month=2026-11", undefined],
] as const;
const rolesOf = (jar: Jar, tenant: string) => call(jar, "GET", `/api/cms/roles?tenant=${tenant}`, lib.roles.GET);
const saveRole = (jar: Jar, tenant: string, body: unknown) => call(jar, "POST", `/api/cms/roles?tenant=${tenant}`, lib.roles.POST, body);
const changeRole = (jar: Jar, tenant: string, key: string, body: unknown) =>
  call(jar, "PUT", `/api/cms/roles/${key}?tenant=${tenant}`, (req) => lib.roleKey.PUT(req, { params: Promise.resolve({ key }) }), body);
const deleteRole = (jar: Jar, tenant: string, key: string) =>
  call(jar, "DELETE", `/api/cms/roles/${key}?tenant=${tenant}`, (req) => lib.roleKey.DELETE(req, { params: Promise.resolve({ key }) }));
const tenantRow = (key: string) => tenants.find((t) => t.key === key);
const actionsOf = (action: string) => audit.filter((a) => a.action === action);
const accountOf = (email: string) => accounts.find((a) => a.email === email);

const HOUR = 3_600_000;
/** what `ssoLogin` writes on a person's own record: per workspace, the fingerprint of the provider settings their latest completed
 * sign-in through its provider used, and when (just now, by default) */
const proofFor = (workspace: string, sso: object = SSO, at: number = Date.now()) => ({ [workspace]: { fp: lib.gov.providerFingerprint(sso), at: new Date(at).toISOString() } });
/** the fingerprint of the provider settings a person's record says their sign-in through `workspace`'s provider used */
const fpOf = (row: any, workspace: string): string | undefined => row?.provedWith?.[workspace]?.fp;
/** the fingerprint of the settings acme's provider has in the fixtures */
const fingerprintNow = () => lib.gov.providerFingerprint(SSO);

/** Every workspace here is a made-up company; every password a made-up one. */

function reset() {
  const { encrypt } = lib.crypto;
  roles = ROLES;
  registryDown = false;
  meCalls = 0;
  meHangs = false;
  engineUnreachable = false;
  tenantListHook = null;
  tenantListGate = null;
  tenantListReads = 0;
  tenantListSorts = [];
  tenantPuts = 0;
  dropTenantWrites = 0;
  failTenantPuts = 0;
  userCreateGate = null;
  userCreateReached = null;
  tenantPosts = 0;
  tenantTotalExtra = 0;
  engineMap = "whole";
  placementAsked = [];
  activationRefused = false;
  proxied = [];
  forgetRefusals();
  usersDown = false;
  credentialsDown = false;
  releases = [];
  published = [];
  logins = [];
  audit = [];
  nextId = 500;
  tenants = [
    // single sign-on is on and nobody ever touched the rules: what every workspace with single sign-on is until its rules are chosen
    { id: 1, documentId: "t-acme", key: "acme", name: "ACME", engine: "strapi", plan: "pro", adminEmails: ["lea@acme.test", "ann@acme.test", "cat@acme.test", "ava@acme.test"],
      customRoleAssignments: { "cat@acme.test": "reviewer" }, sso: { ...SSO } },
    // no single sign-on at all
    { id: 2, documentId: "t-globex", key: "globex", name: "GLOBEX", engine: "strapi", plan: "pro", adminEmails: ["nan@globex.test"] },
    // single sign-on on, and required
    { id: 3, documentId: "t-hooli", key: "hooli", name: "HOOLI", engine: "strapi", plan: "pro", adminEmails: ["gil@hooli.test", "pam@hooli.test"], sso: { ...SSO, requireSso: true } },
    // a WordPress workspace: no single sign-on is possible there
    { id: 4, documentId: "t-initech", key: "initech", name: "INITECH", engine: "wordpress", plan: "pro", adminEmails: ["bob@initech.test"] },
  ];
  const ed = ROLES[1], au = ROLES[2], su = ROLES[0];
  accounts = [
    { id: 1, email: "scheduler@webx.test", password: "scheduler-password", isActive: true, roles: [su] },
    { id: 2, email: "ops@webx.test", password: "ops-password", isActive: true, roles: [su] }, // an operator: on no roster
    { id: 41, email: "lea@acme.test", password: "machine-lea", isActive: true, roles: [ed] }, // got in through acme's single sign-on
    { id: 42, email: "ann@acme.test", password: "ann-password", isActive: true, roles: [ed] }, // a password account
    { id: 43, email: "cat@acme.test", password: "cat-password", isActive: true, roles: [ed] }, // an Editor with a custom role
    { id: 44, email: "ava@acme.test", password: "ava-password", isActive: true, roles: [au] }, // an Author
    { id: 45, email: "nan@globex.test", password: "nan-password", isActive: true, roles: [ed] },
    { id: 46, email: "gil@hooli.test", password: "machine-gil", isActive: true, roles: [ed] },
    { id: 47, email: "pam@hooli.test", password: "pam-password", isActive: true, roles: [ed] },
    { id: 48, email: "kim@elsewhere.test", password: "machine-kim", isActive: true, roles: [ed] }, // an account another workspace's sign-in made
  ];
  credentials = [
    { id: 1, documentId: "c-lea", adminEmail: "lea@acme.test", tenantKey: "acme", passwordEnc: encrypt("machine-lea"), strapiUserId: "41", provedWith: proofFor("acme") },
    { id: 2, documentId: "c-gil", adminEmail: "gil@hooli.test", tenantKey: "hooli", passwordEnc: encrypt("machine-gil"), strapiUserId: "46", provedWith: proofFor("hooli") },
    { id: 3, documentId: "c-kim", adminEmail: "kim@elsewhere.test", tenantKey: "elsewhere", passwordEnc: encrypt("machine-kim"), strapiUserId: "48" },
  ];
  // acme's Editor cat is held back by a custom role; globex has one of its own
  customRoles = [
    { id: 7, documentId: "cr-reviewer", tenantKey: "acme", roleKey: "reviewer", name: "Reviewer", permissions: {} },
    { id: 8, documentId: "cr-writer", tenantKey: "globex", roleKey: "writer", name: "Writer", permissions: {} },
  ];
  lib.gov.invalidateTenantCache();
  lib.gov.invalidateCustomRoleCache();
}

describe("the sign-on rules where they are enforced", () => {
  before(async () => {
    Object.assign(process.env, {
      STRAPI_URL: STRAPI, STRAPI_SCHEDULER_EMAIL: "scheduler@webx.test", STRAPI_SCHEDULER_PASSWORD: "scheduler-password", STRAPI_INTERNAL_SECRET: "internal",
      WEBX_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    });
    for (const k of ["WEBX_CONTROL_IDENTITY", "WEBX_CONTROL_URL", "WEBX_CONTROL_SERVICE_TOKEN", "WEBX_CONTROL_AUTH_TOKEN", "WEBX_LEGACY_SIGN_IN"]) delete process.env[k];
    globalThis.fetch = fakeFetch as typeof fetch;
    const work = await import("next/dist/server/app-render/work-async-storage.external");
    const unit = await import("next/dist/server/app-render/work-unit-async-storage.external");
    lib = {
      gov: await import("../lib/cms/governance"),
      crypto: await import("../lib/crypto"),
      login: await import("../app/api/auth/login/route"),
      verify: await import("../app/api/auth/mfa/verify-login/route"),
      refresh: await import("../app/api/auth/refresh/route"),
      rules: await import("../app/api/cms/sso/rules/route"),
      sso: await import("../app/api/cms/sso/route"),
      user: await import("../app/api/cms/auth/users/[id]/route"),
      users: await import("../app/api/cms/auth/users/route"),
      access: await import("../app/api/cms/auth/access/route"),
      proxy: await import("../app/api/strapi/[...path]/route"),
      roles: await import("../app/api/cms/roles/route"),
      roleKey: await import("../app/api/cms/roles/[key]/route"),
      config: await import("../lib/config"),
      pending: await import("../lib/mfaPending"),
      NextRequest: (await import("next/server")).NextRequest,
      Mutable: (await import("next/dist/server/web/spec-extension/adapters/request-cookies" as any)).MutableRequestCookiesAdapter,
      work: work.workAsyncStorage as any,
      unit: unit.workUnitAsyncStorage as any,
    };
    // the provider's secret as the engine stores it: one that decrypts, as it must for single sign-on to be able to run
    SSO.clientSecretEnc = lib.crypto.encrypt("idp-secret");
  });
  after(() => { globalThis.fetch = realFetch; });
  beforeEach(() => reset());

  // First on purpose, and it has to stay first: a process that has just started has read no workspace list, and this is the one test
  // that needs it so (each test file runs in a process of its own, and nothing before this reads the list).
  describe("a process that has not read the workspace list yet", () => {
    it("lets nobody in by password until it has, and decides as soon as it has", async () => {
      registryDown = true;
      const r = await passwordSignIn("pam@hooli.test", "pam-password");
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.ok(!logins.includes("pam@hooli.test"), "Strapi was not asked");
      registryDown = false;
      lib.gov.invalidateTenantCache();
      const decided = await passwordSignIn("pam@hooli.test", "pam-password");
      assert.equal(decided.status, 403);
      assert.equal(decided.json.reason, "sso_required");
    });
  });

  describe("a workspace that never touched the switches: no rule is applied", () => {
    it("lets its members sign in with a password, and asks Strapi for the sign-in", async () => {
      const r = await passwordSignIn("ann@acme.test", "ann-password");
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(logins.includes("ann@acme.test"), "Strapi's own sign-in was asked");
      const wrong = await passwordSignIn("ann@acme.test", "not it");
      assert.equal(wrong.status, 401, "a wrong password is the old answer");
    });

    it("does the same for a workspace with no single sign-on, and for someone on no roster", async () => {
      assert.equal((await passwordSignIn("nan@globex.test", "nan-password")).status, 200);
      assert.equal((await passwordSignIn("ops@webx.test", "ops-password")).status, 200);
    });

    it("makes someone its provider vouches for an Editor and puts them on the roster", async () => {
      const made = await lib.gov.ssoLogin("acme", "New.Person@acme.test");
      assert.ok(made.token);
      const account = accountOf("new.person@acme.test");
      assert.deepEqual(account?.roles.map((x) => x.name), ["Editor"]);
      assert.ok(tenantRow("acme").adminEmails.includes("new.person@acme.test"));
      assert.equal(credentials.filter((c) => c.adminEmail === "new.person@acme.test").length, 1);
      assert.equal(actionsOf("sso_jit_provision").length, 1);
    });

    it("signs a member in by single sign-on, with no account made and nothing added", async () => {
      const before = accounts.length;
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      assert.equal(accounts.length, before);
      assert.deepEqual(tenantRow("acme").adminEmails, ["lea@acme.test", "ann@acme.test", "cat@acme.test", "ava@acme.test"]);
    });

    it("saves provider changes, and keeps the rules out of them", async () => {
      const lea = sessionOf("lea@acme.test");
      const r = await setProvider(lea, "acme", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: "webx-two" });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(tenantRow("acme").sso.clientId, "webx-two");
      assert.ok(!("requireSso" in tenantRow("acme").sso) && !("autoCreate" in tenantRow("acme").sso), "saving a provider chooses nothing");
      assert.equal(actionsOf("sso_config_update").length, 1);
      assert.equal(actionsOf("sso_require_disable").length, 0);
    });
  });

  describe("Require single sign-on: on", () => {
    it("refuses a password with a clear message and a reason, and never asks Strapi for a session", async () => {
      const r = await passwordSignIn("pam@hooli.test", "pam-password");
      assert.equal(r.status, 403);
      assert.equal(r.json.reason, "sso_required");
      assert.equal(r.json.error, MESSAGES.passwordRefused);
      assert.equal(r.json.error, "This workspace requires single sign-on. Sign in with your organisation's account.");
      assert.equal(r.json.tenant, "hooli");
      assert.ok(!logins.includes("pam@hooli.test"), "decided before the password is tried");
    });

    it("answers the same for a wrong password and for the machine's one, so a password learns nothing", async () => {
      const right = await passwordSignIn("pam@hooli.test", "pam-password");
      const wrong = await passwordSignIn("pam@hooli.test", "guess");
      const machine = await passwordSignIn("gil@hooli.test", "machine-gil");
      for (const r of [right, wrong, machine]) { assert.equal(r.status, 403); assert.equal(r.json.reason, "sso_required"); }
      assert.ok(!logins.includes("pam@hooli.test") && !logins.includes("gil@hooli.test"));
    });

    it("does not refuse the way the e-mail is written, nor leave a session cookie", async () => {
      const jar = new Jar();
      for (const written of ["PAM@Hooli.test", "  pam@hooli.test", "pam@hooli.test \t"]) {
        const r = await call(jar, "POST", "/api/auth/login", lib.login.POST, { email: written, password: "pam-password" });
        assert.equal(r.status, 403, JSON.stringify(written));
        assert.equal(r.json.reason, "sso_required", JSON.stringify(written));
      }
      assert.equal(jar.kept.size, 0, "no cookie of any kind");
      assert.ok(!logins.includes("pam@hooli.test"), "the engine was never asked");
    });

    it("still lets single sign-on in, for a member and for someone new", async () => {
      assert.ok((await lib.gov.ssoLogin("hooli", "gil@hooli.test")).token);
      assert.ok((await lib.gov.ssoLogin("hooli", "newbie@hooli.test")).token, "making people is the other switch");
    });

    it("never refuses someone on no roster: an operator keeps the way in that needs no provider", async () => {
      assert.equal((await passwordSignIn("ops@webx.test", "ops-password")).status, 200);
    });

    it("leaves the other workspaces alone", async () => {
      assert.equal((await passwordSignIn("ann@acme.test", "ann-password")).status, 200);
      assert.equal((await passwordSignIn("nan@globex.test", "nan-password")).status, 200);
    });

    it("holds only while single sign-on is on and finished: switch the provider off by hand and passwords work again", async () => {
      tenantRow("hooli").sso = { ...tenantRow("hooli").sso, enabled: false };
      lib.gov.invalidateTenantCache();
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200, "the first way out");
      tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: "" };
      lib.gov.invalidateTenantCache();
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200, "an unfinished provider is no requirement");
    });

    it("sleeps where single sign-on cannot run: a secret that no longer decrypts leaves the passwords working", async () => {
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 403, "while the secret reads, it holds");
      for (const lost of ["not-a-secret", "a.b", "AAAA.AAAA.AAAA"]) {
        tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: lost };
        lib.gov.invalidateTenantCache();
        assert.equal(await lib.gov.passwordSignInRequiresSso("pam@hooli.test"), null, lost);
        assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200, lost + ": nobody is locked out by a provider that cannot run");
      }
    });

    it("holds for a requirement written as the plain value true and nothing else", async () => {
      for (const odd of ["true", 1, "yes", null]) {
        tenantRow("hooli").sso = { ...SSO, requireSso: odd };
        lib.gov.invalidateTenantCache();
        assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200, JSON.stringify(odd));
      }
    });

    it("is not asked of a workspace whose engine has no single sign-on, so it cannot lock one out", async () => {
      tenantRow("initech").sso = { ...SSO, requireSso: true };
      lib.gov.invalidateTenantCache();
      assert.equal(await lib.gov.passwordSignInRequiresSso("bob@initech.test"), null);
    });

    it("signs people in by password on an install with no workspace yet", async () => {
      tenants = [];
      lib.gov.invalidateTenantCache();
      const r = await passwordSignIn("ops@webx.test", "ops-password");
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(logins.includes("ops@webx.test"));
      assert.equal(await lib.gov.passwordSignInRequiresSso("pam@hooli.test"), null, "a list that was read and is empty has nobody on a roster");
    });

    it("keeps to what it last read when the workspace list cannot be read for a while", async () => {
      assert.equal(await lib.gov.passwordSignInRequiresSso("pam@hooli.test"), "hooli");
      registryDown = true;
      lib.gov.invalidateTenantCache();
      const refused = await passwordSignIn("pam@hooli.test", "pam-password");
      assert.equal(refused.status, 403, "still refused: the requirement does not lapse with the outage");
      assert.equal(refused.json.reason, "sso_required");
      assert.equal((await passwordSignIn("nan@globex.test", "nan-password")).status, 200, "and the others are let in as before");
    });

    /** a browser signed in as `email`, with the refresh token Strapi gave it */
    const sessionWithRefresh = (email: string) => {
      const jar = sessionOf(email);
      jar.kept.set(lib.config.REFRESH_COOKIE, { value: `r1:${email}`, path: "/" });
      return jar;
    };

    it("does not renew a session a password opened, so it ends with the access token it has", async () => {
      const jar = sessionWithRefresh("pam@hooli.test");
      const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "sso_required");
      assert.equal(jar.get(lib.config.REFRESH_COOKIE)?.value, "r1:pam@hooli.test", "no new refresh token was kept");
    });

    it("renews a session single sign-on opened, an operator's, and one in a workspace that does not require it", async () => {
      for (const who of ["gil@hooli.test", "ops@webx.test", "ann@acme.test", "nan@globex.test"]) {
        const jar = sessionWithRefresh(who);
        const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
        assert.equal(r.status, 200, who);
        assert.equal(jar.get(lib.config.REFRESH_COOKIE)?.value, `r2:${who}`, who + " got the next refresh token");
      }
    });

    it("asks the engine who the session is only where some workspace requires single sign-on, so the default path has no extra call", async () => {
      tenantRow("hooli").sso = { ...tenantRow("hooli").sso, requireSso: false };
      lib.gov.invalidateTenantCache();
      for (const who of ["pam@hooli.test", "ann@acme.test", "nan@globex.test"]) {
        meCalls = 0;
        assert.equal((await call(sessionWithRefresh(who), "POST", "/api/auth/refresh", lib.refresh.POST)).status, 200, who);
        assert.equal(meCalls, 0, `nothing is required anywhere: the engine is not asked about ${who}`);
      }
      tenantRow("hooli").sso = { ...tenantRow("hooli").sso, requireSso: true };
      lib.gov.invalidateTenantCache();
      meCalls = 0;
      assert.equal((await call(sessionWithRefresh("ann@acme.test"), "POST", "/api/auth/refresh", lib.refresh.POST)).status, 200);
      assert.equal(meCalls, 1, "one workspace requires it: the session is looked at");
    });

    it("renews when it cannot be decided: a blip signs nobody out", async () => {
      const jar = sessionWithRefresh("pam@hooli.test");
      tenants = [];
      lib.gov.invalidateTenantCache();
      const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
      assert.equal(r.status, 200);
      assert.equal(jar.get(lib.config.REFRESH_COOKIE)?.value, "r2:pam@hooli.test");
    });

    it("renews a session of someone who signs in through the provider when the records of that cannot be asked", async () => {
      assert.equal((await rulesOf(sessionOf("gil@hooli.test"), "hooli")).status, 200, "the workspace list is read, and held for half a minute");
      const state = (globalThis as any).__webxScheduler; // the scheduler's token, held once per process
      const held = { ...state.strapi };
      state.strapi = { at: 0, token: null, refresh: null };
      accountOf("scheduler@webx.test")!.password = "changed"; // its sign-in fails: no credential to ask the records with
      try {
        const jar = sessionWithRefresh("gil@hooli.test");
        const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
        assert.equal(r.status, 200, "not being able to ask is not an answer of 'no record'");
        assert.equal(jar.get(lib.config.REFRESH_COOKIE)?.value, "r2:gil@hooli.test");
      } finally {
        state.strapi = held;
        accountOf("scheduler@webx.test")!.password = "scheduler-password";
      }
    });

    it("renews when the engine does not answer who the session is: it waits four seconds, not for ever", async () => {
      meHangs = true;
      const started = Date.now();
      const jar = sessionWithRefresh("pam@hooli.test");
      const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
      const took = Date.now() - started;
      assert.equal(r.status, 200, "a blip signs nobody out");
      assert.equal(jar.get(lib.config.REFRESH_COOKIE)?.value, "r2:pam@hooli.test");
      assert.ok(took >= 3_500 && took < 9_000, `waited ${took} ms`);
    });

    it("does not renew a session whose account was made again with a password, though a record of the old account is left", async () => {
      accountOf("gil@hooli.test")!.id = 99; // the record names 46
      const jar = sessionWithRefresh("gil@hooli.test");
      const r = await call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "sso_required");
    });

    it("does not count a workspace whose secret cannot be read as one that requires it: renewals go on without a question", async () => {
      assert.equal(await inRequest(new Jar(), () => lib.gov.someWorkspaceRequiresSso()), true);
      tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: "not-a-secret" };
      lib.gov.invalidateTenantCache();
      assert.equal(await inRequest(new Jar(), () => lib.gov.someWorkspaceRequiresSso()), false);
      meCalls = 0;
      assert.equal((await call(sessionWithRefresh("pam@hooli.test"), "POST", "/api/auth/refresh", lib.refresh.POST)).status, 200);
      assert.equal(meCalls, 0, "the engine is not asked who the session is");
    });

    it("renews again once the requirement is turned off", async () => {
      assert.equal((await setRules(sessionOf("gil@hooli.test"), "hooli", { requireSso: false })).status, 200);
      assert.equal((await call(sessionWithRefresh("pam@hooli.test"), "POST", "/api/auth/refresh", lib.refresh.POST)).status, 200);
    });

    it("takes back the second step of a password sign-in begun before it was turned on", async () => {
      const jar = new Jar();
      // the password step's cookie as the password step makes it (lib/mfaPending.ts: sealed)
      jar.kept.set(lib.config.MFA_PENDING_COOKIE, { value: lib.pending.sealMfaPending({ token: "tok-pam@hooli.test", refresh: null, email: "pam@hooli.test" }), path: "/" });
      const r = await call(jar, "POST", "/api/auth/mfa/verify-login", lib.verify.POST, { code: "123456" });
      assert.equal(r.status, 403);
      assert.equal(r.json.reason, "sso_required");
      assert.equal(jar.get(lib.config.SESSION_COOKIE), undefined, "no session was made");
      assert.equal(jar.get(lib.config.MFA_PENDING_COOKIE), undefined, "and what was kept for it is gone");
    });
  });

  describe("Create accounts at first sign-in", () => {
    it("on: the first sign-in makes the member with the lowest role, and puts them on the roster", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: true };
      lib.gov.invalidateTenantCache();
      assert.ok((await lib.gov.ssoLogin("acme", "fresh@acme.test")).token);
      assert.deepEqual(accountOf("fresh@acme.test")?.roles.map((x) => x.name), ["Author"]);
      assert.ok(tenantRow("acme").adminEmails.includes("fresh@acme.test"));
      assert.equal(fpOf(credentials.find((c) => c.adminEmail === "fresh@acme.test"), "acme"), fingerprintNow());
    });

    it("never chosen: the first sign-in makes an Editor whose record already says the provider worked, so they can turn the requirement on at once", async () => {
      assert.deepEqual(tenantRow("acme").sso, { ...SSO }, "acme chose nothing");
      assert.ok((await lib.gov.ssoLogin("acme", "newadmin@acme.test")).token);
      assert.deepEqual(accountOf("newadmin@acme.test")?.roles.map((x) => x.name), ["Editor"]);
      const row = credentials.find((c) => c.adminEmail === "newadmin@acme.test");
      assert.equal(row?.tenantKey, "acme");
      assert.equal(fpOf(row, "acme"), fingerprintNow(), "the proof is written right after the record is made, by the same sign-in");
      const them = sessionOf("newadmin@acme.test");
      assert.deepEqual((await rulesOf(them, "acme")).json.mayRequire, { ok: true });
    });

    it("on: makes no second account for a person who already has one and whom the workspace lists", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: true };
      tenantRow("acme").adminEmails.push("kim@elsewhere.test"); // an operator listed her: her account is the one another workspace's sign-in made
      lib.gov.invalidateTenantCache();
      const before = accounts.length;
      assert.ok((await lib.gov.ssoLogin("acme", "kim@elsewhere.test")).token);
      assert.equal(accounts.length, before);
      assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === "kim@elsewhere.test").length, 1);
    });

    it("on, but the engine has no Author role: no account is made, and nobody is let in with a higher one", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: true };
      lib.gov.invalidateTenantCache();
      roles = ROLES.filter((r) => r.name !== "Author");
      const before = { accounts: accounts.length, credentials: credentials.length };
      await assert.rejects(lib.gov.ssoLogin("acme", "fresh@acme.test"), (e: any) => e.status === 500);
      assert.deepEqual({ accounts: accounts.length, credentials: credentials.length }, before);
      assert.ok(!tenantRow("acme").adminEmails.includes("fresh@acme.test"));
    });

    it("never chosen, but the engine has no Editor role: no account is made, and nobody is given the engine's first role instead", async () => {
      assert.deepEqual(tenantRow("acme").sso, { ...SSO }, "acme chose nothing");
      roles = ROLES.filter((r) => r.name !== "Editor"); // the first role left is the engine's Super Admin
      const before = { accounts: accounts.length, credentials: credentials.length };
      await assert.rejects(lib.gov.ssoLogin("acme", "noeditor@acme.test"), (e: any) => e.status === 500);
      assert.deepEqual({ accounts: accounts.length, credentials: credentials.length }, before);
      assert.ok(!tenantRow("acme").adminEmails.includes("noeditor@acme.test"));
    });

    it("public sign-up on an engine with no Editor role: no workspace and no account are made, and nobody is given the engine's first role", async () => {
      roles = ROLES.filter((r) => r.name !== "Editor");
      const before = { accounts: accounts.length, tenants: tenants.length };
      await assert.rejects(
        lib.gov.selfServeSignup({ orgName: "Umbrella Co", key: "umbrella", firstname: "Una", lastname: "Lee", email: "una@umbrella.test", password: "Long-enough-pass1" }),
        (e: any) => e.status === 500,
      );
      assert.deepEqual({ accounts: accounts.length, tenants: tenants.length }, before);
    });

    it("off: someone the workspace does not know is refused, and no account, credential or roster entry is made", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: false };
      lib.gov.invalidateTenantCache();
      const before = { accounts: accounts.length, credentials: credentials.length, roster: [...tenantRow("acme").adminEmails] };
      await assert.rejects(lib.gov.ssoLogin("acme", "stranger@acme.test"), (e: any) => e.message === "unknown_user" && e.status === 403);
      assert.deepEqual({ accounts: accounts.length, credentials: credentials.length, roster: tenantRow("acme").adminEmails }, before);
      assert.equal(actionsOf("sso_jit_provision").length, 0);
    });

    it("off: refuses a person another workspace's sign-in made, as they are not this workspace's member", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: false };
      lib.gov.invalidateTenantCache();
      await assert.rejects(lib.gov.ssoLogin("acme", "kim@elsewhere.test"), (e: any) => e.message === "unknown_user");
      assert.ok(!tenantRow("acme").adminEmails.includes("kim@elsewhere.test"));
    });

    it("off: still lets its members in", async () => {
      tenantRow("acme").sso = { ...SSO, autoCreate: false };
      lib.gov.invalidateTenantCache();
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
    });

    it("says no for the sign-in page by the key it already has words for", async () => {
      const { SSO_ERRORS } = await import("../components/login/messages");
      assert.ok(SSO_ERRORS[MESSAGES.unknownUser], "the page has words for what the refusal is called");
      assert.ok(SSO_ERRORS.sso_required, "and for the one a password is refused with");
      assert.equal(SSO_ERRORS.sso_required, MESSAGES.passwordRefused, "the page and the server say it alike");
    });
  });

  describe("setting them", () => {
    it("shows an administrator that nothing is required, the old way of making people, and that turning it on is theirs to do", async () => {
      const v = await rulesOf(sessionOf("lea@acme.test"), "acme");
      assert.equal(v.status, 200, JSON.stringify(v.json));
      assert.deepEqual(v.json, {
        requireSso: false, requireSsoInForce: false, autoCreate: true, autoCreateAsBefore: true, ssoEnabled: true, mayChange: true, mayRequire: { ok: true },
        peopleWithoutSso: 3,
      });
    });

    it("tells a person who has a password why it cannot be turned on yet", async () => {
      const v = await rulesOf(sessionOf("ann@acme.test"), "acme");
      assert.equal(v.json.mayChange, true);
      assert.deepEqual(v.json.mayRequire, { ok: false, reason: "not_via_sso" });
    });

    it("tells a workspace with no provider to set one first", async () => {
      const v = await rulesOf(sessionOf("nan@globex.test"), "globex");
      assert.deepEqual(v.json.mayRequire, { ok: false, reason: "sso_off" });
      assert.equal(v.json.autoCreate, false);
      assert.equal(v.json.autoCreateAsBefore, false);
    });

    it("tells an administrator how many people have a password only before they turn the requirement on, and nobody else", async () => {
      const r = await rulesOf(sessionOf("lea@acme.test"), "acme");
      assert.equal(r.json.peopleWithoutSso, 3, "ann, cat and ava have no single sign-on account; lea has one");
      assert.equal((await rulesOf(sessionOf("ava@acme.test"), "acme")).json.peopleWithoutSso, undefined, "not asked of someone who may not turn it on");
      // a roster too big to ask about person by person is left uncounted, and nothing is asked
      const roster = tenantRow("acme").adminEmails;
      for (let i = 0; i < 300; i++) roster.push(`staff${i}@acme.test`);
      lib.gov.invalidateTenantCache();
      let asked = 0;
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => { if (String(input).includes("sso-credential")) asked++; return orig(input, init); }) as typeof fetch;
      try {
        const big = await rulesOf(sessionOf("lea@acme.test"), "acme");
        assert.equal(big.status, 200);
        assert.equal(big.json.peopleWithoutSso, undefined, "more than 300 people: no number");
        assert.equal(big.json.mayChange, true, "the rest of the view is the same");
        assert.ok(asked < 5, "the people are not asked about one by one: " + asked);
      } finally { globalThis.fetch = orig; }
      assert.equal((await rulesOf(sessionOf("gil@hooli.test"), "hooli")).json.peopleWithoutSso, undefined, "nor once it is on");
      assert.equal((await rulesOf(sessionOf("nan@globex.test"), "globex")).json.peopleWithoutSso, undefined, "nor where there is no single sign-on to require");
    });

    it("lets neither a custom role nor an Author change them, and says so", async () => {
      for (const who of ["cat@acme.test", "ava@acme.test"]) {
        const jar = sessionOf(who);
        const v = await rulesOf(jar, "acme");
        assert.deepEqual([v.json.mayChange, v.json.mayRequire], [false, { ok: false, reason: "not_admin" }], who);
        const r = await setRules(jar, "acme", { autoCreate: false });
        assert.equal(r.status, 403, who);
        assert.equal(r.json.error, MESSAGES.notAdmin);
      }
      assert.ok(!("autoCreate" in tenantRow("acme").sso));
      assert.equal(audit.length, 0);
    });

    it("keeps one workspace's administrator out of another's", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await rulesOf(lea, "hooli")).status, 403);
      assert.equal((await setRules(lea, "hooli", { requireSso: false })).status, 403);
      assert.equal(tenantRow("hooli").sso.requireSso, true);
    });

    it("answers nobody who is signed out, and no workspace that does not exist", async () => {
      assert.equal((await rulesOf(new Jar(), "acme")).status, 401);
      assert.equal((await rulesOf(sessionOf("ops@webx.test"), "nowhere")).status, 404);
    });

    it("turns Require on for an administrator who got in through single sign-on, and audits it once", async () => {
      const lea = sessionOf("lea@acme.test");
      const r = await setRules(lea, "acme", { requireSso: true });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.requireSso, true);
      assert.equal(r.json.requireSsoInForce, true);
      assert.equal(tenantRow("acme").sso.requireSso, true);
      assert.deepEqual({ ...tenantRow("acme").sso, requireSso: undefined }, { ...SSO, requireSso: undefined }, "the provider is as it was");
      assert.equal(actionsOf("sso_require_enable").length, 1);
      assert.deepEqual([actionsOf("sso_require_enable")[0].adminEmail, actionsOf("sso_require_enable")[0].tenantKey], ["lea@acme.test", "acme"]);
      // and it is in force, for everyone else
      assert.equal((await passwordSignIn("ann@acme.test", "ann-password")).status, 403);
      // the person who turned it on still gets in
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      // saving the same value again changes nothing and writes nothing
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
      assert.equal(actionsOf("sso_require_enable").length, 1);
    });

    it("will not turn Require on until the person has signed in with the provider's settings as they are now", async () => {
      const lea = sessionOf("lea@acme.test");
      // the settings were saved and lea has not signed in since: a typo in them would look exactly like this
      credentials[0].provedWith = undefined;
      const view = (await rulesOf(lea, "acme")).json;
      assert.deepEqual(view.mayRequire, { ok: false, reason: "provider_untested" });
      const refused = await setRules(lea, "acme", { requireSso: true });
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error, MESSAGES.providerUntested);
      assert.equal(tenantRow("acme").sso.requireSso, undefined);
      assert.equal(actionsOf("sso_require_enable").length, 0);
      // a sign-in completes with them: that is written on her own record, under acme, and the workspace's record is left alone
      const before = JSON.stringify(tenantRow("acme"));
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      assert.equal(fpOf(credentials[0], "acme"), fingerprintNow());
      assert.equal(JSON.stringify(tenantRow("acme")), before, "a sign-in writes nothing to the workspace's record");
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: true });
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
    });

    it("takes the proof back when the provider is changed: the person signs in once more, and the same values keep it", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal(fpOf(credentials[0], "acme"), fingerprintNow(), "lea has signed in with acme's provider");
      // the same values: nothing has changed
      assert.equal((await setProvider(lea, "acme", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId })).status, 200);
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: true });
      // a different client, a different issuer and a different secret are each a different provider
      for (const change of [
        { clientId: "webx-two" },
        { issuerUrl: "https://idp2.example.test/realms/acme" },
        { clientSecret: "another secret" },
      ]) {
        assert.equal((await setProvider(lea, "acme", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId, ...change })).status, 200);
        assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: false, reason: "provider_untested" }, JSON.stringify(change));
        assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 409);
        // one sign-in with the settings as they are, and it can be turned on
        assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
        assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: true }, JSON.stringify(change));
      }
    });

    it("counts a person's own sign-in only: somebody else signing in proves nothing for them", async () => {
      // acme moves to another provider; dee, another administrator, has a record made by acme's sign-in from before
      tenantRow("acme").adminEmails.push("dee@acme.test");
      accounts.push({ id: 49, email: "dee@acme.test", password: "machine-dee", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 8, documentId: "c-dee", adminEmail: "dee@acme.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-dee"), strapiUserId: "49", provedWith: proofFor("acme", { ...SSO, clientId: "webx-one" }) });
      tenantRow("acme").sso = { ...SSO, clientId: "webx-two" };
      lib.gov.invalidateTenantCache();
      // lea signs in with the new settings; dee has not
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      assert.deepEqual((await rulesOf(sessionOf("lea@acme.test"), "acme")).json.mayRequire, { ok: true });
      const dee = sessionOf("dee@acme.test");
      assert.deepEqual((await rulesOf(dee, "acme")).json.mayRequire, { ok: false, reason: "provider_untested" });
      assert.equal((await setRules(dee, "acme", { requireSso: true })).status, 409, "lea's sign-in is no proof that dee can get in");
      assert.equal(tenantRow("acme").sso.requireSso, undefined);
      assert.ok((await lib.gov.ssoLogin("acme", "dee@acme.test")).token);
      assert.equal((await setRules(dee, "acme", { requireSso: true })).status, 200);
    });

    it("wants the sign-in to be recent: a day, and not a moment more", async () => {
      const lea = sessionOf("lea@acme.test");
      credentials[0].provedWith = proofFor("acme", SSO, Date.now() - 23 * HOUR);
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: true });
      credentials[0].provedWith = proofFor("acme", SSO, Date.now() - 25 * HOUR);
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: false, reason: "provider_untested" });
      const r = await setRules(lea, "acme", { requireSso: true });
      assert.equal(r.status, 409);
      assert.equal(r.json.error, MESSAGES.providerUntested);
      // the provider may have stopped working at its end with nothing here changed (a secret that ran out): one sign-in shows it works now
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
    });

    it("counts a sign-in through this workspace's provider only: one through another workspace's says nothing here", async () => {
      const lea = sessionOf("lea@acme.test");
      credentials[0].provedWith = proofFor("globex"); // the same settings, but the provider of globex's
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: false, reason: "provider_untested" });
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 409);
      credentials[0].provedWith = { ...proofFor("globex"), ...proofFor("acme") };
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
    });

    it("lets someone whose record another workspace made turn it on here once they have signed in through this workspace's provider", async () => {
      // kim: an Editor, her engine account made by "elsewhere"'s single sign-on, where she has signed in through its provider;
      // acme lists her as one of its administrators
      const row = credentials.find((c) => c.adminEmail === "kim@elsewhere.test");
      row.provedWith = proofFor("elsewhere", { ...SSO, clientId: "elsewhere-client" });
      tenantRow("acme").adminEmails.push("kim@elsewhere.test");
      lib.gov.invalidateTenantCache();
      const kim = sessionOf("kim@elsewhere.test");
      assert.deepEqual((await rulesOf(kim, "acme")).json.mayRequire, { ok: false, reason: "provider_untested" }, "she has a single sign-on account, and has not signed in here");
      const refused = await setRules(kim, "acme", { requireSso: true });
      assert.deepEqual([refused.status, refused.json.error], [409, MESSAGES.providerUntested]);
      assert.ok((await lib.gov.ssoLogin("acme", "kim@elsewhere.test")).token);
      assert.equal(row.tenantKey, "elsewhere", "the record is still the one elsewhere made");
      assert.equal(fpOf(row, "acme"), fingerprintNow());
      assert.ok(fpOf(row, "elsewhere"), "and what it says about elsewhere's provider is kept");
      assert.equal((await setRules(kim, "acme", { requireSso: true })).status, 200);
      assert.equal(tenantRow("acme").sso.requireSso, true);
    });

    it("does not take a record left from an account that was deleted and made again for the person's own", async () => {
      // lea's engine account was deleted in the engine's own admin and made again: it has another number than the record names
      accountOf("lea@acme.test")!.id = 77;
      const lea = sessionOf("lea@acme.test");
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: false, reason: "not_via_sso" });
      const r = await setRules(lea, "acme", { requireSso: true });
      assert.equal(r.status, 403);
      assert.equal(r.json.error, MESSAGES.notViaSso);
      assert.equal(tenantRow("acme").sso.requireSso, undefined);
    });

    it("says the records cannot be read, and not that the person has not signed in, when the engine cannot list them", async () => {
      const lea = sessionOf("lea@acme.test");
      credentialsDown = true;
      const r = await setRules(lea, "acme", { requireSso: true });
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(r.json.error, MESSAGES.recordsUnreadable);
      assert.equal(tenantRow("acme").sso.requireSso, undefined, "nothing was written");
      assert.equal(actionsOf("sso_require_enable").length, 0);
      credentialsDown = false;
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200, "and it was only the outage");
    });

    it("does not hold a record that names no account against the person: only one that names another account is not theirs", async () => {
      delete credentials[0].strapiUserId; // a record made before records named their account
      const lea = sessionOf("lea@acme.test");
      assert.deepEqual((await rulesOf(lea, "acme")).json.mayRequire, { ok: true });
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
    });

    it("records the settings the sign-in was made with, so a provider changed meanwhile is not covered", async () => {
      const was = fingerprintNow();
      credentials[0].provedWith = undefined;
      // the callback began with the settings of `was`; an administrator saved other ones before it finished
      tenantRow("acme").sso = { ...SSO, clientId: "webx-two" };
      lib.gov.invalidateTenantCache();
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test", was)).token, "the person is signed in all the same");
      assert.equal(fpOf(credentials[0], "acme"), was, "their record says what their sign-in used");
      assert.deepEqual((await rulesOf(sessionOf("lea@acme.test"), "acme")).json.mayRequire, { ok: false, reason: "provider_untested" });
      // a sign-in made with the settings as they are proves them; and the runtime configuration names its settings the same way
      const cfg = await lib.gov.resolveSsoRuntimeConfig("acme");
      assert.equal(cfg.fingerprint, lib.gov.providerFingerprint(tenantRow("acme").sso));
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test", cfg.fingerprint)).token);
      assert.equal(fpOf(credentials[0], "acme"), cfg.fingerprint);
      assert.deepEqual((await rulesOf(sessionOf("lea@acme.test"), "acme")).json.mayRequire, { ok: true });
    });

    it("writes nothing when a person signs in with settings their record already names within the hour, and the time again after it", async () => {
      const writesDuring = async (fn: () => Promise<unknown>) => {
        const writes: string[] = [];
        const orig = globalThis.fetch;
        globalThis.fetch = (async (input: any, init?: any) => { if ((init?.method ?? "GET") !== "GET") writes.push(String(input)); return orig(input, init); }) as typeof fetch;
        try { await fn(); } finally { globalThis.fetch = orig; }
        return writes.filter((w) => !w.includes("/admin/login"));
      };
      const signIn = async () => { assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token); };
      assert.deepEqual(await writesDuring(signIn), [], "no record was written");
      credentials[0].provedWith = proofFor("acme", SSO, Date.now() - 2 * HOUR);
      const writes = await writesDuring(signIn);
      assert.equal(writes.length, 1, writes.join(", "));
      assert.ok(writes[0].includes("sso-credential"));
      assert.ok(Date.now() - Date.parse(credentials[0].provedWith.acme.at) < 60_000, "the time is now");
      assert.equal(fpOf(credentials[0], "acme"), fingerprintNow());
    });

    it("lets a sign-in through when the proof cannot be written", async () => {
      credentials[0].provedWith = undefined;
      const orig = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        if ((init?.method ?? "GET") === "PUT" && String(input).includes("sso-credential")) return new Response("{}", { status: 500 });
        return orig(input, init);
      }) as typeof fetch;
      try { assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token, "nobody is refused for it"); } finally { globalThis.fetch = orig; }
      assert.equal(credentials[0].provedWith, undefined);
    });

    it("will not turn Require on for a password account, which could not sign in afterwards", async () => {
      const r = await setRules(sessionOf("ann@acme.test"), "acme", { requireSso: true });
      assert.equal(r.status, 403);
      assert.equal(r.json.error, MESSAGES.notViaSso);
      assert.ok(!tenantRow("acme").sso.requireSso);
      assert.equal(audit.length, 0);
      assert.equal((await passwordSignIn("ann@acme.test", "ann-password")).status, 200, "and nobody is locked out by the attempt");
    });

    it("will not turn Require on for an operator, who is on no roster, but lets one turn it off", async () => {
      const ops = sessionOf("ops@webx.test");
      assert.equal((await setRules(ops, "acme", { requireSso: true })).json.error, MESSAGES.notViaSso);
      const off = await setRules(ops, "hooli", { requireSso: false });
      assert.equal(off.status, 200, JSON.stringify(off.json));
      assert.equal(tenantRow("hooli").sso.requireSso, false);
      assert.equal(actionsOf("sso_require_disable").length, 1);
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200, "the second way out");
    });

    it("will not turn Require on before the provider is on and finished", async () => {
      tenantRow("acme").sso = { ...SSO, enabled: false };
      lib.gov.invalidateTenantCache();
      const r = await setRules(sessionOf("lea@acme.test"), "acme", { requireSso: true });
      assert.equal(r.status, 409);
      assert.equal(r.json.error, MESSAGES.ssoOff);
    });

    it("will not turn Require on for a workspace on another engine", async () => {
      tenantRow("initech").sso = { ...SSO };
      lib.gov.invalidateTenantCache();
      credentials.push({ id: 9, documentId: "c-bob", adminEmail: "bob@initech.test", tenantKey: "initech", passwordEnc: "x", strapiUserId: "1" });
      accounts.push({ id: 49, email: "bob@initech.test", password: "x", isActive: true, roles: [ROLES[1]] });
      const r = await setRules(sessionOf("bob@initech.test"), "initech", { requireSso: true });
      assert.equal(r.status, 400);
      assert.equal(r.json.error, MESSAGES.engine);
    });

    it("lets any administrator turn Require off, whoever turned it on, and audits it", async () => {
      const r = await setRules(sessionOf("pam@hooli.test"), "hooli", { requireSso: false });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.requireSso, false);
      assert.equal(actionsOf("sso_require_disable").length, 1);
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200);
    });

    it("lets Require be turned off even when the provider is broken", async () => {
      tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: "" };
      lib.gov.invalidateTenantCache();
      const v = await rulesOf(sessionOf("pam@hooli.test"), "hooli");
      assert.equal(v.json.requireSso, true);
      assert.equal(v.json.requireSsoInForce, false, "saved, and not in force: single sign-on is unfinished");
      assert.equal((await setRules(sessionOf("pam@hooli.test"), "hooli", { requireSso: false })).status, 200);
    });

    it("turns Create accounts on and off, makes the first choice count, and audits each change once", async () => {
      const lea = sessionOf("lea@acme.test");
      const on = await setRules(lea, "acme", { autoCreate: true });
      assert.equal(on.status, 200, JSON.stringify(on.json));
      assert.deepEqual([on.json.autoCreate, on.json.autoCreateAsBefore], [true, false], "chosen: no longer 'as before'");
      assert.equal(tenantRow("acme").sso.autoCreate, true);
      assert.deepEqual(actionsOf("sso_autocreate_enable").length, 1);
      await setRules(lea, "acme", { autoCreate: true });
      assert.equal(actionsOf("sso_autocreate_enable").length, 1, "the same value again writes nothing");
      const off = await setRules(lea, "acme", { autoCreate: false });
      assert.deepEqual([off.json.autoCreate, off.json.autoCreateAsBefore], [false, false]);
      assert.equal(tenantRow("acme").sso.autoCreate, false);
      assert.equal(actionsOf("sso_autocreate_disable").length, 1);
      await assert.rejects(lib.gov.ssoLogin("acme", "stranger@acme.test"), (e: any) => e.message === "unknown_user");
    });

    it("changes both at once with one audit row each, and leaves what is not named alone", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await setRules(lea, "acme", { requireSso: true, autoCreate: false })).status, 200);
      assert.deepEqual(audit.map((a) => a.action).sort(), ["sso_autocreate_disable", "sso_require_enable"]);
      assert.equal((await setRules(lea, "acme", { autoCreate: true })).json.requireSso, true, "Require was not named, so it stays");
    });

    it("refuses what is not a true or false, and a change that names nothing", async () => {
      const lea = sessionOf("lea@acme.test");
      for (const bad of [{ requireSso: "yes" }, { autoCreate: 1 }, { requireSso: null }, { autoCreate: "false" }]) {
        const r = await setRules(lea, "acme", bad);
        assert.equal(r.status, 400, JSON.stringify(bad));
      }
      const none = await setRules(lea, "acme", {});
      assert.equal(none.status, 400);
      assert.equal(none.json.error, "Nothing to change");
      assert.deepEqual(tenantRow("acme").sso, { ...SSO });
      assert.equal(audit.length, 0);
    });

    it("cannot be set through the generic content routes, which leave the workspace's sign-in to its own screen", async () => {
      const lea = sessionOf("lea@acme.test");
      await assert.rejects(
        inRequest(lea, () => lib.gov.governed.update("api::tenant.tenant", "t-acme", { sso: { ...SSO, requireSso: true, autoCreate: false } })),
        (e: any) => e.status === 403 && /single sign-on/.test(e.message),
      );
      assert.deepEqual(tenantRow("acme").sso, { ...SSO }, "nothing was written");
    });
  });

  describe("the records that say who signs in with what", () => {
    it("are left out of the generic content routes, read and write, for an Editor and for an operator", async () => {
      const refused = (e: any) => e.status === 403;
      for (const who of ["lea@acme.test", "ops@webx.test"]) {
        for (const uid of ["api::sso-credential.sso-credential", "api::mfa-enrollment.mfa-enrollment"]) {
          const s = sessionOf(who), at = `${who} ${uid}`;
          await assert.rejects(inRequest(s, () => lib.gov.governed.list(uid, {})), refused, at + " list");
          await assert.rejects(inRequest(s, () => lib.gov.governed.get(uid, "c-lea")), refused, at + " get");
          await assert.rejects(inRequest(s, () => lib.gov.governed.create(uid, { adminEmail: "ann@acme.test", tenantKey: "acme" })), refused, at + " create");
          await assert.rejects(inRequest(s, () => lib.gov.governed.update(uid, "c-lea", { tenantKey: "acme" })), refused, at + " update");
          await assert.rejects(inRequest(s, () => lib.gov.governed.remove(uid, "c-lea")), refused, at + " remove");
          await assert.rejects(inRequest(s, () => lib.gov.governed.publish(uid, "c-lea")), refused, at + " publish");
          await assert.rejects(inRequest(s, () => lib.gov.governed.unpublish(uid, "c-lea")), refused, at + " unpublish");
        }
      }
      assert.deepEqual(credentials.map((c) => c.documentId), ["c-lea", "c-gil", "c-kim"], "nothing was written");
    });

    it("are not published by a scheduled release that names them either", async () => {
      releases.push({
        id: 5, documentId: "rel-1", state: "scheduled", scheduledAt: new Date(Date.now() - 60_000).toISOString(), tenantKey: "acme",
        items: [{ contentType: "api::sso-credential.sso-credential", documentRef: "c-lea" }, { contentType: "api::mfa-enrollment.mfa-enrollment", documentRef: "m-lea" }],
      });
      const r = await inRequest(new Jar(), () => lib.gov.processDueReleases());
      assert.deepEqual(r, { processed: 0, failed: 1 });
      assert.deepEqual(published, [], "the engine was asked to publish nothing");
      assert.equal(releases[0].state, "failed");
      assert.match(releases[0].note, /sso-credential\.sso-credential\/c-lea: This content type must be managed through its own screen/);
      assert.match(releases[0].note, /mfa-enrollment\.mfa-enrollment\/m-lea: This content type must be managed through its own screen/);
    });
  });

  describe("who may add and remove people and change the provider", () => {
    const newPerson = { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 2 };
    const MINE = { enabled: true, issuerUrl: "https://mine.example.test/realms/x", clientId: "mine" };
    /** refused for who the person is, which is not the other reasons for a 403 (a plan's seats, a role the workspace may not give) */
    const forWho = (r: { status: number; json: any }) => r.status === 403 && /^Only a workspace administrator can /.test(String(r.json?.error));
    /** an Author and an Editor with a custom role try all three: refused, and nothing in the roster, the provider or the engine changed */
    async function refusedAndNothingWritten(workspace: string, who: string[], victim: string) {
      const row = () => tenantRow(workspace);
      const before = JSON.stringify([row().adminEmails, row().sso, row().customRoleAssignments ?? null, accounts.map((a) => [a.id, a.email, a.isActive, a.roles.map((r) => r.id)]), credentials.length]);
      const audited = audit.length;
      for (const email of who) {
        const s = sessionOf(email);
        const add = await addMember(s, workspace, { ...newPerson, email: "zed@" + workspace + ".test" });
        assert.equal(add.status, 403, email + " add: " + JSON.stringify(add.json));
        assert.equal(add.json.error, "Only a workspace administrator can add people.");
        const remove = await removeMember(s, workspace, victim);
        assert.equal(remove.status, 403, email + " remove: " + JSON.stringify(remove.json));
        assert.equal(remove.json.error, "Only a workspace administrator can remove people.");
        const provide = await setProvider(s, workspace, MINE);
        assert.equal(provide.status, 403, email + " provider: " + JSON.stringify(provide.json));
        assert.equal(provide.json.error, "Only a workspace administrator can change the provider.");
      }
      assert.equal(JSON.stringify([row().adminEmails, row().sso, row().customRoleAssignments ?? null, accounts.map((a) => [a.id, a.email, a.isActive, a.roles.map((r) => r.id)]), credentials.length]), before, "nothing was written");
      assert.equal(audit.length, audited, "nothing was audited either: nothing was done");
    }

    it("is for administrators in a workspace that never chose either switch: an Author and a custom-role member are refused", async () => {
      const sso = tenantRow("acme").sso;
      assert.ok(!("requireSso" in sso) && !("autoCreate" in sso), "acme has chosen nothing");
      await refusedAndNothingWritten("acme", ["ava@acme.test", "cat@acme.test"], "ann@acme.test"); // an Author, and an Editor with a custom role
    });

    it("is for administrators in a workspace with no single sign-on at all", async () => {
      tenantRow("globex").adminEmails.push("gus@globex.test");
      accounts.push({ id: 60, email: "gus@globex.test", password: "gus-password", isActive: true, roles: [ROLES[2]] });
      lib.gov.invalidateTenantCache();
      assert.equal(tenantRow("globex").sso, undefined);
      await refusedAndNothingWritten("globex", ["gus@globex.test"], "nan@globex.test");
      assert.equal((await addMember(sessionOf("nan@globex.test"), "globex", { ...newPerson, email: "zed@globex.test" })).status, 200, "its Editor adds");
    });

    it("lets a member with Strapi's Editor role and no custom role, and an operator, do all three, in a workspace that never chose either", async () => {
      assert.equal((await addMember(sessionOf("ann@acme.test"), "acme", newPerson)).status, 200);
      assert.ok(tenantRow("acme").adminEmails.includes("zed@acme.test"));
      assert.equal((await removeMember(sessionOf("lea@acme.test"), "acme", "zed@acme.test")).status, 200);
      assert.ok(!tenantRow("acme").adminEmails.includes("zed@acme.test"));
      assert.equal((await setProvider(sessionOf("ann@acme.test"), "acme", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId })).status, 200);
      assert.equal((await addMember(sessionOf("ops@webx.test"), "acme", { ...newPerson, email: "yan@acme.test" })).status, 200, "an operator adds");
      assert.equal((await removeMember(sessionOf("ops@webx.test"), "acme", "yan@acme.test")).status, 200, "and removes");
      assert.equal((await setProvider(sessionOf("ops@webx.test"), "acme", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: "webx-two" })).status, 200, "and sets the provider");
      assert.equal(actionsOf("create_user").length, 2);
      assert.equal(actionsOf("remove_user").length, 2);
    });

    it("is the same whatever the workspace has chosen, on or off, or nothing", async () => {
      for (const chosen of [{}, { autoCreate: true }, { autoCreate: false }, { requireSso: false }, { requireSso: true }]) {
        reset();
        tenantRow("acme").sso = { ...SSO, ...chosen };
        lib.gov.invalidateTenantCache();
        const ava = sessionOf("ava@acme.test");
        assert.equal((await addMember(ava, "acme", newPerson)).status, 403, JSON.stringify(chosen) + " add");
        assert.equal((await removeMember(ava, "acme", "ann@acme.test")).status, 403, JSON.stringify(chosen) + " remove");
        assert.equal((await setProvider(ava, "acme", MINE)).status, 403, JSON.stringify(chosen) + " provider");
        const admin = await removeMember(sessionOf("lea@acme.test"), "acme", "ann@acme.test");
        assert.ok(!forWho(admin), JSON.stringify(chosen) + ": an administrator is not refused for who they are: " + JSON.stringify(admin.json));
        assert.equal(admin.status, 200, JSON.stringify(chosen) + ": and is let through: " + JSON.stringify(admin.json));
      }
    });

    it("holds for the requirement too, and stays once it has been turned off", async () => {
      // hooli requires single sign-on; eve is an Author its provider made
      tenantRow("hooli").adminEmails.push("eve@hooli.test");
      accounts.push({ id: 50, email: "eve@hooli.test", password: "machine-eve", isActive: true, roles: [ROLES[2]] });
      credentials.push({ id: 9, documentId: "c-eve", adminEmail: "eve@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "50" });
      lib.gov.invalidateTenantCache();
      const eve = () => sessionOf("eve@hooli.test");
      assert.equal((await addMember(eve(), "hooli", { ...newPerson, email: "zed@hooli.test" })).status, 403);
      assert.equal((await setRules(sessionOf("gil@hooli.test"), "hooli", { requireSso: false })).status, 200);
      assert.equal(tenantRow("hooli").sso.requireSso, false);
      assert.equal((await addMember(eve(), "hooli", { ...newPerson, email: "zed@hooli.test" })).status, 403, "turned off, it is the same");
      assert.equal((await removeMember(eve(), "hooli", "pam@hooli.test")).status, 403);
      assert.equal((await addMember(sessionOf("pam@hooli.test"), "hooli", { ...newPerson, email: "zed@hooli.test" })).status, 200, "an administrator adds as before");
    });

    it("refuses for who the person is, and not for a choice the workspace made", async () => {
      for (const [email, workspace] of [["ava@acme.test", "acme"], ["cat@acme.test", "acme"]] as const) {
        const s = sessionOf(email);
        for (const r of [await addMember(s, workspace, newPerson), await removeMember(s, workspace, "ann@acme.test"), await setProvider(s, workspace, MINE)]) {
          assert.equal(r.status, 403);
          assert.ok(!/chosen|choose|switch|sign in/i.test(r.json.error), "the refusal is about who, and not about a choice the workspace made: " + r.json.error);
        }
      }
    });

    describe("what the screens are told, so no button is offered that would answer 403", () => {
      const CASES: [string, boolean][] = [["lea@acme.test", true], ["ann@acme.test", true], ["ava@acme.test", false], ["cat@acme.test", false], ["ops@webx.test", true]];

      it("is yes for an administrator and an operator and no for the rest, for adding and removing people and for changing roles", async () => {
        for (const [email, may] of CASES) {
          const a = await accessOf(sessionOf(email), "acme");
          assert.equal(a.status, 200, email);
          assert.deepEqual(a.json, { people: may, roles: may }, email);
        }
      });

      it("agrees with what adding and removing do: each person the screen says no to is refused, and each it says yes to is not", async () => {
        let n = 0;
        for (const [email, workspace] of [...CASES.map(([e]) => [e, "acme"] as const), ["nan@globex.test", "globex"] as const, ["gil@hooli.test", "hooli"] as const]) {
          const said = (await accessOf(sessionOf(email), workspace)).json.people;
          const add = await addMember(sessionOf(email), workspace, { ...newPerson, email: `zed${n++}@${workspace}.test` });
          const remove = await removeMember(sessionOf(email), workspace, "nobody@" + workspace + ".test"); // not on the roster: refused for who, or found missing
          assert.equal(forWho(add), !said, email + " add: " + JSON.stringify(add.json));
          assert.equal(forWho(remove), !said, email + " remove: " + JSON.stringify(remove.json));
        }
      });

      it("is the provider screen's too: Save is for those a save lets through", async () => {
        for (const [email, may] of CASES) {
          const p = await providerOf(sessionOf(email), "acme");
          assert.equal(p.status, 200, email);
          assert.equal(p.json.mayChange, may, email);
          assert.equal(p.json.enabled, true);
          assert.equal(p.json.hasSecret, true);
          assert.ok(!("clientSecretEnc" in p.json) && !("clientSecret" in p.json), "the secret is still never sent");
        }
      });

      it("answers no to a refusal and yes to a check that passes, and says nothing at all when the check could not be made", async () => {
        const { CmsError } = await import("../lib/cms/types");
        assert.equal(await lib.gov.lets(() => {}), true);
        assert.equal(await lib.gov.lets(async () => {}), true);
        assert.equal(await lib.gov.lets(() => { throw new CmsError("no", 403); }), false);
        assert.equal(await lib.gov.lets(async () => { throw new CmsError("no", 403); }), false);
        await assert.rejects(lib.gov.lets(() => { throw new CmsError("down", 503); }), /down/, "a webx-control that cannot be asked is not a no");
        await assert.rejects(lib.gov.lets(async () => { throw new CmsError("gone", 404); }), /gone/);
        await assert.rejects(lib.gov.lets(() => { throw new Error("broken"); }), /broken/);
      });

      it("keeps one workspace's people from asking about another's, a workspace that is not there, and a signed-out caller", async () => {
        assert.equal((await accessOf(sessionOf("lea@acme.test"), "globex")).status, 403);
        assert.equal((await accessOf(sessionOf("ops@webx.test"), "nowhere")).status, 404);
        assert.equal((await accessOf(new Jar(), "acme")).status, 401);
        assert.equal((await providerOf(sessionOf("lea@acme.test"), "globex")).status, 403);
      });
    });
  });

  describe("who may change a custom role", () => {
    const NEW_ROLE = { name: "Writers", permissions: {} };
    const WIDER = { name: "Reviewer", permissions: { "api::page.page": { view: true, create: true, update: true, delete: true, publish: true } } };
    const NEW_PERSON = { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 2 };
    const MINE = { enabled: true, issuerUrl: "https://mine.example.test/realms/x", clientId: "mine" };
    const state = () => JSON.stringify([customRoles, tenantRow("acme").customRoleAssignments ?? null]);
    /** refused for who the person is, which is not any other refusal */
    const forWho = (r: { status: number; json: any }) => r.status === 403 && r.json?.error === "Only a workspace administrator can change roles.";

    it("is for administrators: an Author and a member held back by a custom role are refused for making, changing and deleting, and nothing is written or audited", async () => {
      for (const email of ["ava@acme.test", "cat@acme.test"]) {
        const s = sessionOf(email);
        const before = state(), audited = audit.length;
        for (const r of [await saveRole(s, "acme", NEW_ROLE), await changeRole(s, "acme", "reviewer", WIDER), await deleteRole(s, "acme", "reviewer")]) {
          assert.ok(forWho(r), email + ": " + r.status + " " + JSON.stringify(r.json));
        }
        assert.equal(state(), before, email + ": nothing was written");
        assert.equal(audit.length, audited, email + ": nothing was audited either");
      }
    });

    it("refuses before it looks at anything: a role that is not there and a name that is not given are refused the same way", async () => {
      const ava = sessionOf("ava@acme.test"), lea = sessionOf("lea@acme.test");
      assert.ok(forWho(await deleteRole(ava, "acme", "no-such-role")), "delete");
      assert.ok(forWho(await changeRole(ava, "acme", "no-such-role", NEW_ROLE)), "change");
      assert.ok(forWho(await saveRole(ava, "acme", { name: "" })), "make");
      assert.equal((await deleteRole(lea, "acme", "no-such-role")).status, 404, "an administrator is told it is not there");
      assert.equal((await saveRole(lea, "acme", { name: "" })).status, 400, "and what is wrong with the name");
    });

    it("lets a member with the Editor role and no custom role, and an operator, make, change and delete one, and deleting it takes it off those who held it", async () => {
      const made = await saveRole(sessionOf("lea@acme.test"), "acme", NEW_ROLE);
      assert.equal(made.status, 200, JSON.stringify(made.json));
      const row = customRoles.find((r) => r.tenantKey === "acme" && r.name === "Writers");
      assert.ok(row, "it is made");
      assert.equal((await changeRole(sessionOf("ann@acme.test"), "acme", row.roleKey, { name: "Writers", permissions: { "api::page.page": { view: true } } })).status, 200);
      assert.deepEqual(customRoles.find((r) => r.roleKey === row.roleKey).permissions, { "api::page.page": { view: true } });
      assert.equal((await deleteRole(sessionOf("ops@webx.test"), "acme", "reviewer")).status, 200, "an operator deletes");
      assert.ok(!customRoles.some((r) => r.tenantKey === "acme" && r.roleKey === "reviewer"));
      assert.deepEqual(tenantRow("acme").customRoleAssignments, {}, "and cat no longer holds it");
      assert.deepEqual([actionsOf("custom_role_create").length, actionsOf("custom_role_update").length, actionsOf("custom_role_delete").length], [1, 1, 1]);
    });

    it("shuts the way round the check for an administrator: a member held back by a role cannot lift it, nor can an Author lift somebody else's", async () => {
      const cat = sessionOf("cat@acme.test"), ava = sessionOf("ava@acme.test");
      assert.equal((await addMember(cat, "acme", NEW_PERSON)).status, 403, "held back, refused to add");
      assert.ok(forWho(await deleteRole(cat, "acme", "reviewer")), "and refused to delete the role that holds them");
      assert.ok(forWho(await deleteRole(ava, "acme", "reviewer")), "an Author is refused to delete it for them");
      assert.deepEqual(tenantRow("acme").customRoleAssignments, { "cat@acme.test": "reviewer" }, "so they are held still");
      assert.equal((await addMember(cat, "acme", NEW_PERSON)).status, 403, "and still not an administrator: add");
      assert.equal((await removeMember(cat, "acme", "ann@acme.test")).status, 403, "remove");
      assert.equal((await setProvider(cat, "acme", MINE)).status, 403, "and the provider");
      assert.ok(!accountOf("zed@acme.test"), "nobody was made");
    });

    it("is still for every member to read: the roles of their own workspace, and of no other", async () => {
      for (const email of ["ava@acme.test", "cat@acme.test", "ann@acme.test"]) {
        const r = await rolesOf(sessionOf(email), "acme");
        assert.equal(r.status, 200, email);
        assert.deepEqual(r.json.map((x: any) => x.roleKey), ["reviewer"], email);
      }
      assert.equal((await rolesOf(sessionOf("ava@acme.test"), "globex")).status, 403);
    });

    it("keeps one workspace's administrator out of another's roles", async () => {
      const nan = sessionOf("nan@globex.test");
      for (const r of [await saveRole(nan, "acme", NEW_ROLE), await changeRole(nan, "acme", "reviewer", WIDER), await deleteRole(nan, "acme", "reviewer")]) {
        assert.equal(r.status, 403, JSON.stringify(r.json));
      }
      assert.ok(customRoles.some((r) => r.tenantKey === "acme" && r.roleKey === "reviewer"), "acme's role is still there");
    });

    it("refuses to assign one when it is not an administrator that asks, whoever calls it", async () => {
      await assert.rejects(inRequest(sessionOf("ava@acme.test"), () => lib.gov.assignCustomRole("acme", "ann@acme.test", "reviewer")), /Only a workspace administrator can change roles\./);
      await assert.rejects(inRequest(sessionOf("cat@acme.test"), () => lib.gov.assignCustomRole("acme", "cat@acme.test", null)), /Only a workspace administrator can change roles\./);
      assert.deepEqual(tenantRow("acme").customRoleAssignments, { "cat@acme.test": "reviewer" }, "nothing was written");
      await inRequest(sessionOf("lea@acme.test"), () => lib.gov.assignCustomRole("acme", "ann@acme.test", "reviewer"));
      assert.equal(tenantRow("acme").customRoleAssignments["ann@acme.test"], "reviewer", "an administrator does");
    });

    it("is what the Roles screen is told, and agrees with what making and deleting a role do", async () => {
      const CASES: [string, boolean][] = [["lea@acme.test", true], ["ann@acme.test", true], ["ava@acme.test", false], ["cat@acme.test", false], ["ops@webx.test", true]];
      let n = 0;
      for (const [email, may] of CASES) {
        const a = await accessOf(sessionOf(email), "acme");
        assert.equal(a.json.roles, may, email);
        const made = await saveRole(sessionOf(email), "acme", { name: "Probe " + n++, permissions: {} });
        const gone = await deleteRole(sessionOf(email), "acme", "no-such-role"); // an administrator finds nothing there
        assert.equal(forWho(made), !may, email + " make: " + JSON.stringify(made.json));
        assert.equal(forWho(gone), !may, email + " delete: " + JSON.stringify(gone.json));
      }
    });
  });

  describe("an account that exists is not taken by another workspace's provider", () => {
    // Anyone may sign up for a workspace of their own, which they administer, and point its single sign-on at a provider they run: it
    // vouches for whatever address they like. What such a provider may make of an address is the question.
    const OUTSIDER = { orgName: "Mallory Co", key: "mallory", firstname: "Mal", lastname: "Lory", email: "mal@mallory.test", password: "Long-enough-pass1" };
    const THEIRS = { enabled: true, issuerUrl: "https://idp.mallory.test/realms/mine", clientId: "mine", clientSecret: "s3cret" };
    async function outsiderWithOwnProvider() {
      await lib.gov.selfServeSignup(OUTSIDER);
      const set = await setProvider(sessionOf(OUTSIDER.email), "mallory", THEIRS);
      assert.equal(set.status, 200, JSON.stringify(set.json));
    }
    const unknownUser = (e: any) => e.message === "unknown_user" && e.status === 403;
    const MODES: [string, object][] = [["never chosen", {}], ["on", { autoCreate: true }], ["off", { autoCreate: false }]];
    const useRules = (workspace: string, rules: object) => { tenantRow(workspace).sso = { ...SSO, ...rules }; lib.gov.invalidateTenantCache(); };
    const snapshot = () => JSON.stringify({ accounts: accounts.map((a) => [a.id, a.email, a.password]), credentials, tenants: tenants.map((t) => [t.key, t.adminEmails]) });

    it("an outsider's workspace, with a provider of their own, does not sign in as someone whose account another workspace's sign-in made", async () => {
      await outsiderWithOwnProvider();
      const before = snapshot();
      await assert.rejects(lib.gov.ssoLogin("mallory", "kim@elsewhere.test"), unknownUser);
      assert.equal(snapshot(), before, "nothing was made, changed or put on a roster");
      assert.ok(!logins.includes("kim@elsewhere.test"), "and the engine was never asked for kim's session, so none left it");
    });

    it("nor as an operator whose address has a single sign-on record, whose session is the engine's own Super Admin", async () => {
      credentials.push({ id: 9, documentId: "c-ops", adminEmail: "ops@webx.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("ops-password"), strapiUserId: "2" });
      await outsiderWithOwnProvider();
      const before = snapshot();
      await assert.rejects(lib.gov.ssoLogin("mallory", "ops@webx.test"), unknownUser);
      assert.equal(snapshot(), before);
      assert.ok(!logins.includes("ops@webx.test"));
    });

    for (const [name, rules] of MODES) {
      it(`${name}: refuses a person whose account exists and whom the workspace does not list, however the address is written, and makes nothing`, async () => {
        useRules("acme", rules);
        const before = snapshot();
        for (const address of ["kim@elsewhere.test", "Kim@Elsewhere.test"]) {
          await assert.rejects(lib.gov.ssoLogin("acme", address), unknownUser, address);
        }
        assert.equal(snapshot(), before);
        assert.ok(!logins.includes("kim@elsewhere.test"));
        assert.equal(actionsOf("sso_jit_provision").length, 0);
      });

      it(`${name}: lets in a person whose account exists and whom the workspace lists, whichever workspace's sign-in made it`, async () => {
        useRules("acme", rules);
        tenantRow("acme").adminEmails.push("kim@elsewhere.test"); // an operator listed her
        lib.gov.invalidateTenantCache();
        const before = accounts.length;
        assert.equal((await lib.gov.ssoLogin("acme", "kim@elsewhere.test")).token, "tok-kim@elsewhere.test");
        assert.equal(accounts.length, before, "no second account");
        assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === "kim@elsewhere.test").length, 1, "and no second roster entry");
        assert.equal((await lib.gov.ssoLogin("acme", "lea@acme.test")).token, "tok-lea@acme.test", "a member whose account this workspace made, as ever");
      });

      it(`${name}: does not take over the password account of a person the workspace lists, and does not answer them as it answers a stranger`, async () => {
        useRules("acme", rules);
        const before = snapshot();
        // ann is listed, has a password account and no single sign-on record: the engine refuses a second account for her address; she is
        // not told "there is no account for you here", which is what a stranger who holds an address is told
        await assert.rejects(lib.gov.ssoLogin("acme", "ann@acme.test"), (e: any) => e.status === 400 && e.message !== "unknown_user");
        assert.equal(snapshot(), before, "nothing was made, changed or listed");
        assert.ok(!logins.includes("ann@acme.test"), "and no session left");
      });
    }

    it("a person on the rosters of two workspaces signs in through the one they land in, and is told so at the other", async () => {
      for (const workspace of ["acme", "hooli"]) tenantRow(workspace).adminEmails.push("kim@elsewhere.test");
      lib.gov.invalidateTenantCache();
      // a session names no workspace: the registry resolves the person to the last roster that lists them
      assert.equal((await lib.gov.resolveEffectiveTenant("kim@elsewhere.test"))?.key, "hooli");
      assert.equal((await lib.gov.ssoLogin("hooli", "kim@elsewhere.test")).token, "tok-kim@elsewhere.test");
      // so acme's provider, which would sign them in to hooli, is not asked to
      const before = JSON.stringify([accounts, credentials, tenants.map((t) => t.adminEmails)]);
      await assert.rejects(lib.gov.ssoLogin("acme", "kim@elsewhere.test"), (e: any) => e.status === 403 && e.message === "other_workspace");
      assert.equal(JSON.stringify([accounts, credentials, tenants.map((t) => t.adminEmails)]), before, "and nothing is made or written");
      const { SSO_ERRORS } = await import("../components/login/messages");
      assert.ok(SSO_ERRORS.other_workspace, "the page has words for it");
      assert.doesNotMatch(SSO_ERRORS.other_workspace, /acme|hooli|globex|initech/i, "and they name no workspace");
    });

    it("a person two workspaces list is refused at the one they do not land in whichever way their sign-in would have gone: new, or with an account", async () => {
      for (const workspace of ["acme", "globex"]) tenantRow(workspace).adminEmails.push("newbie@elsewhere.test"); // listed by an operator, no account yet
      lib.gov.invalidateTenantCache();
      await assert.rejects(lib.gov.ssoLogin("acme", "newbie@elsewhere.test"), (e: any) => e.status === 403 && e.message === "other_workspace");
      assert.ok(!accountOf("newbie@elsewhere.test"), "no account is made by the workspace they do not land in");
    });

    for (const [name, rules] of MODES) {
      it(`${name}: someone the workspace listed before they had an account gets one at their first sign-in, with the role the choice gives`, async () => {
        useRules("acme", rules);
        tenantRow("acme").adminEmails.push("ivy@acme.test");
        lib.gov.invalidateTenantCache();
        assert.equal((await lib.gov.ssoLogin("acme", "ivy@acme.test")).token, "tok-ivy@acme.test");
        assert.deepEqual(accountOf("ivy@acme.test")?.roles.map((r) => r.name), [name === "never chosen" ? "Editor" : "Author"]);
        assert.equal(credentials.find((c) => c.adminEmail === "ivy@acme.test")?.tenantKey, "acme");
        assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === "ivy@acme.test").length, 1);
      });
    }

    for (const [name, rules] of MODES.slice(0, 2)) {
      it(`${name}: someone the engine has never heard of is made an account and put on the roster`, async () => {
        useRules("acme", rules);
        assert.equal((await lib.gov.ssoLogin("acme", "new@acme.test")).token, "tok-new@acme.test");
        assert.ok(tenantRow("acme").adminEmails.includes("new@acme.test"));
        assert.deepEqual(accountOf("new@acme.test")?.roles.map((r) => r.name), [name === "never chosen" ? "Editor" : "Author"]);
      });
    }

    describe("an account no roster lists, whichever workspace's sign-in made it", () => {
      // no account is anybody's by the name of the workspace that made it: a name can be taken again once the workspace is gone, and an
      // operator may have listed the person elsewhere since. A first sign-in that stopped after the account was made and before the
      // roster was written is an operator's to finish
      const ned = () => {
        accounts.push({ id: 61, email: "ned@acme.test", password: "machine-ned", isActive: true, roles: [ROLES[1]] });
        credentials.push({ id: 61, documentId: "c-ned", adminEmail: "ned@acme.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-ned"), strapiUserId: "61" });
      };

      for (const [name, rules] of MODES) {
        it(`${name}: is refused by the workspace whose sign-in made it, until its roster lists the person`, async () => {
          useRules("acme", rules);
          ned();
          const before = snapshot();
          await assert.rejects(lib.gov.ssoLogin("acme", "ned@acme.test"), unknownUser);
          assert.equal(snapshot(), before);
          assert.ok(!logins.includes("ned@acme.test"));
          tenantRow("acme").adminEmails.push("ned@acme.test"); // an operator lists them
          lib.gov.invalidateTenantCache();
          assert.equal((await lib.gov.ssoLogin("acme", "ned@acme.test")).token, "tok-ned@acme.test");
          assert.equal(accounts.filter((a) => a.email === "ned@acme.test").length, 1);
        });
      }

      it("is not another workspace's to take: the same account, through a workspace that did not make it, is refused", async () => {
        ned();
        await outsiderWithOwnProvider();
        const before = snapshot();
        await assert.rejects(lib.gov.ssoLogin("mallory", "ned@acme.test"), unknownUser);
        assert.equal(snapshot(), before);
        assert.ok(!logins.includes("ned@acme.test"));
      });

      it("is not taken by whoever registers the name of the workspace that made it, once that one is gone", async () => {
        // kim's account was made by "elsewhere", which is no workspace: the records of a workspace that is removed stay, and its key is free
        await lib.gov.selfServeSignup({ ...OUTSIDER, key: "elsewhere" });
        assert.equal((await setProvider(sessionOf(OUTSIDER.email), "elsewhere", THEIRS)).status, 200);
        const before = snapshot();
        await assert.rejects(lib.gov.ssoLogin("elsewhere", "kim@elsewhere.test"), unknownUser);
        assert.equal(snapshot(), before);
        assert.ok(!logins.includes("kim@elsewhere.test"));
      });

      it("is not taken back by the workspace that made it once an operator has listed the person in another", async () => {
        ned();
        tenantRow("globex").adminEmails.push("ned@acme.test");
        lib.gov.invalidateTenantCache();
        const before = snapshot();
        await assert.rejects(lib.gov.ssoLogin("acme", "ned@acme.test"), unknownUser);
        assert.equal(snapshot(), before);
        assert.ok(!tenantRow("acme").adminEmails.includes("ned@acme.test"));
      });
    });

    it("is decided by the plan: an address that exists, or that another workspace lists, is joined to a roster by nobody's provider", () => {
      const plan = (rules: object, who: { onRoster: boolean; hasAccount: boolean; listedElsewhere?: boolean }) => planSsoSignIn({ ...SSO, ...rules } as any, who);
      for (const [, rules] of MODES) {
        assert.deepEqual(plan(rules, { onRoster: false, hasAccount: true }), { ok: false }, "an account that exists, not listed here");
        assert.deepEqual(plan(rules, { onRoster: false, hasAccount: false, listedElsewhere: true }), { ok: false }, "an address another workspace lists");
        assert.equal((plan(rules, { onRoster: true, hasAccount: true }) as any).joinRoster, false, "listed here, with an account: nothing to join");
        assert.equal((plan(rules, { onRoster: true, hasAccount: true }) as any).createAccount, false);
        assert.equal((plan(rules, { onRoster: true, hasAccount: false }) as any).createAccount, true, "listed here, no account yet: one is made");
        assert.equal((plan(rules, { onRoster: true, hasAccount: false, listedElsewhere: true }) as any).createAccount, true, "listed here and elsewhere: this workspace's person");
      }
      assert.deepEqual(plan({}, { onRoster: false, hasAccount: false }), { ok: true, createAccount: true, role: "editor", joinRoster: true });
      assert.deepEqual(plan({ autoCreate: true }, { onRoster: false, hasAccount: false }), { ok: true, createAccount: true, role: "lowest", joinRoster: true });
      assert.deepEqual(plan({ autoCreate: false }, { onRoster: false, hasAccount: false }), { ok: false });
    });
  });

  describe("an address a workspace lists is not claimed by someone else", () => {
    // a member of a workspace whose people webx-control keeps is listed on the roster Strapi holds whether or not they have an engine
    // account (a viewer has none): that address is theirs, and the first to ask for an account for it must not be a stranger
    const LISTED = "viewer@globex.test";
    const listed = () => { tenantRow("globex").adminEmails.push(LISTED); lib.gov.invalidateTenantCache(); };
    const SIGN_UP = { orgName: "Mallory Co", key: "mallory", firstname: "Mal", lastname: "Lory", email: "mal@mallory.test", password: "Long-enough-pass1" };

    it("public sign-up with an address another workspace lists makes no workspace and no account", async () => {
      listed();
      const before = { accounts: accounts.length, tenants: tenants.length };
      for (const email of [LISTED, "Viewer@Globex.test"]) {
        await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email }), (e: any) => e.status === 409 && /already belongs to a workspace/.test(e.message), email);
      }
      assert.deepEqual({ accounts: accounts.length, tenants: tenants.length }, before);
      assert.ok(!accountOf(LISTED), "nobody holds the address's engine account but the person it belongs to");
      assert.ok(!tenantRow("mallory"));
      assert.equal(tenantPosts, 0, "no record was made, so none was taken back");
    });

    it("public sign-up still makes a workspace and an account for an address nobody lists", async () => {
      listed();
      const login = await lib.gov.selfServeSignup(SIGN_UP);
      assert.equal(login.token, "tok-mal@mallory.test");
      assert.deepEqual(tenantRow("mallory").adminEmails, ["mal@mallory.test"]);
      assert.deepEqual(accountOf("mal@mallory.test")?.roles.map((r) => r.name), ["Editor"]);
    });

    it("adding a person with an address another workspace lists is for an operator, and nothing is made", async () => {
      listed();
      const lea = sessionOf("lea@acme.test");
      const before = snapshot2();
      const r = await addMember(lea, "acme", { email: LISTED, firstname: "Vi", lastname: "Ewer", roleId: 3 });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/);
      assert.equal(snapshot2(), before);
      assert.ok(!tenantRow("acme").adminEmails.includes(LISTED));
      // an address nobody lists is added
      const ok = await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 3 });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.ok(tenantRow("acme").adminEmails.includes("zed@acme.test"));
    });

    it("compares addresses without regard to case: a roster's spelling and a sign-up's meet", async () => {
      tenantRow("globex").adminEmails.push("Viewer@Globex.test");
      lib.gov.invalidateTenantCache();
      const before = { accounts: accounts.length, tenants: tenants.length };
      await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email: "viewer@globex.test" }), (e: any) => e.status === 409);
      await assert.rejects(lib.gov.ssoLogin("acme", "viewer@globex.test"), (e: any) => e.message === "unknown_user");
      assert.equal((await addMember(sessionOf("lea@acme.test"), "acme", { email: "VIEWER@globex.test", firstname: "Vi", lastname: "Ewer", roleId: 3 })).status, 409);
      assert.deepEqual({ accounts: accounts.length, tenants: tenants.length }, before);
    });

    it("reads the registry afresh when someone signs up: a roster that changed a moment ago still counts", async () => {
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // the 30-second copy of the registry is warm
      tenantRow("globex").adminEmails.push(LISTED); // listed since, and nobody told the copy
      await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email: LISTED }), (e: any) => e.status === 409);
      assert.ok(!accountOf(LISTED));
    });

    it("makes no account on a guess: while the workspace list cannot be read, sign-up waits, and goes through once it can", async () => {
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // read once, so there is a copy to fall back on
      registryDown = true;
      const before = { accounts: accounts.length, tenants: tenants.length };
      await assert.rejects(lib.gov.selfServeSignup(SIGN_UP), (e: any) => e.status === 503 && /temporarily unavailable/.test(e.message));
      assert.deepEqual({ accounts: accounts.length, tenants: tenants.length }, before, "nothing was made");
      registryDown = false;
      assert.equal((await lib.gov.selfServeSignup(SIGN_UP)).token, "tok-mal@mallory.test");
    });

    it("single sign-on reads the registry afresh too: an address another workspace listed a moment ago is refused", async () => {
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // the 30-second copy of the registry is warm
      tenantRow("globex").adminEmails.push(LISTED); // listed since, and nobody told the copy
      const before = snapshot2();
      await assert.rejects(lib.gov.ssoLogin("acme", LISTED), (e: any) => e.message === "unknown_user" && e.status === 403);
      assert.equal(snapshot2(), before);
      assert.ok(!accountOf(LISTED));
    });

    it("single sign-on makes no account on a guess: while the workspace list cannot be read a new person waits, and a member is not stopped", async () => {
      tenantRow("acme").adminEmails.push("ida@acme.test"); // listed here, no account yet
      lib.gov.invalidateTenantCache();
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // read once, so there is a copy to fall back on
      registryDown = true;
      const before = snapshot2();
      await assert.rejects(lib.gov.ssoLogin("acme", "new@elsewhere.test"), (e: any) => e.message === "sso_unavailable" && e.status === 503);
      assert.equal(snapshot2(), before, "nothing was made");
      assert.equal((await lib.gov.ssoLogin("acme", "ida@acme.test")).token, "tok-ida@acme.test", "someone the workspace lists is not asked about the others");
      registryDown = false;
      assert.equal((await lib.gov.ssoLogin("acme", "new@elsewhere.test")).token, "tok-new@elsewhere.test");
    });

    it("adding a person waits while the workspace list cannot be read, and goes through once it can", async () => {
      const lea = sessionOf("lea@acme.test");
      lib.gov.invalidateTenantCache();
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // read once, so the copy there is to fall back on is this test's own
      registryDown = true;
      const before = snapshot2();
      const r = await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 3 });
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(snapshot2(), before, "nothing was made");
      registryDown = false;
      assert.equal((await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 3 })).status, 200);
    });

    it("joins a new person to the roster as it is now: whoever was removed or added in the last half minute stays so", async () => {
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // the 30-second copy is warm, with acme's roster as it was
      const roster = tenantRow("acme").adminEmails;
      roster.splice(roster.indexOf("ann@acme.test"), 1); // removed since, somewhere this process does not see
      roster.push("ida@acme.test"); // and someone listed since
      assert.equal((await lib.gov.ssoLogin("acme", "new@elsewhere.test")).token, "tok-new@elsewhere.test");
      const after = tenantRow("acme").adminEmails;
      assert.ok(!after.includes("ann@acme.test"), "the removal was not written back");
      assert.ok(after.includes("ida@acme.test"), "nor was the listing lost");
      assert.equal(after.filter((e: string) => e === "new@elsewhere.test").length, 1);
      // and a person listed here since, whom the copy does not show yet, is not listed twice
      await lib.gov.resolveEffectiveTenant("lea@acme.test");
      tenantRow("acme").adminEmails.push("late@elsewhere.test");
      assert.equal((await lib.gov.ssoLogin("acme", "late@elsewhere.test")).token, "tok-late@elsewhere.test");
      assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === "late@elsewhere.test").length, 1);
    });

    it("lists people who sign in for the first time at the same moment, each once, with one write apiece", async () => {
      // an organisation's first morning with single sign-on: nobody may drop another from the roster
      const crowd = ["c1", "c2", "c3", "c4", "c5", "c6"].map((n) => `${n}@elsewhere.test`);
      const before = [...tenantRow("acme").adminEmails];
      const signed = await Promise.all(crowd.map((e) => lib.gov.ssoLogin("acme", e)));
      assert.deepEqual(signed.map((s: any) => s.token), crowd.map((e) => "tok-" + e));
      const after = tenantRow("acme").adminEmails;
      for (const e of crowd) assert.equal(after.filter((x: string) => x === e).length, 1, e);
      for (const e of before) assert.ok(after.includes(e), `${e} stays listed`);
      assert.equal(tenantPuts, crowd.length, "one write for each, none wasted on a roster another's write had changed");
    });

    it("writes a person again when another process's write took their place, and gives up after three writes", async () => {
      dropTenantWrites = 1; // the first write is lost: another process wrote the list as it had read it
      assert.equal((await lib.gov.ssoLogin("acme", "new@elsewhere.test")).token, "tok-new@elsewhere.test");
      assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === "new@elsewhere.test").length, 1);
      assert.equal(tenantPuts, 2, "read back, found missing, written again");
      tenantPuts = 0;
      dropTenantWrites = 99; // and now none is kept
      await assert.rejects(lib.gov.ssoLogin("acme", "two@elsewhere.test"), (e: any) => e.status === 503 && e.message === "sso_unavailable");
      assert.equal(tenantPuts, 3, "three writes, not more");
      assert.ok(!tenantRow("acme").adminEmails.includes("two@elsewhere.test"));
      // their account stands, and the next sign-in is refused until an operator lists them (nobody is let in on a roster that is not there)
      dropTenantWrites = 0;
      await assert.rejects(lib.gov.ssoLogin("acme", "two@elsewhere.test"), (e: any) => e.status === 403 && e.message === "unknown_user");
      tenantRow("acme").adminEmails.push("two@elsewhere.test");
      lib.gov.invalidateTenantCache();
      assert.equal((await lib.gov.ssoLogin("acme", "two@elsewhere.test")).token, "tok-two@elsewhere.test");
    });

    it("writes nothing from a roster it could not read: the person is left for an operator to list", async () => {
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // the 30-second copy is warm
      const before = JSON.stringify(tenants.map((t) => [t.key, t.adminEmails]));
      tenantListReads = 0;
      // the first read is the question of who else lists them, the second is the roster's own, read for the write
      tenantListHook = (n) => { if (n === 2) registryDown = true; };
      await assert.rejects(lib.gov.ssoLogin("acme", "new@elsewhere.test"), (e: any) => e.status === 503 && e.message === "sso_unavailable");
      registryDown = false;
      tenantListHook = null;
      assert.equal(JSON.stringify(tenants.map((t) => [t.key, t.adminEmails])), before, "no roster was written from the copy it had");
      assert.equal(tenantPuts, 0);
    });

    it("does not let in a person whose roster entry has stray spaces: an entry with spaces around it is another address", async () => {
      accounts.push({ id: 72, email: "dee@acme.test", password: "machine-dee", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 72, documentId: "c-dee", adminEmail: "dee@acme.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-dee"), strapiUserId: "72" });
      tenantRow("acme").adminEmails.push("dee@acme.test "); // typed so by whoever listed them
      lib.gov.invalidateTenantCache();
      const before = snapshot2();
      await assert.rejects(lib.gov.ssoLogin("acme", "dee@acme.test"), (e: any) => e.status === 403 && e.message === "unknown_user");
      assert.equal(snapshot2(), before, "and nothing is written for it: whoever listed them puts the entry right");
      assert.equal(tenantPuts, 0);
    });

    it("does not let in an address because a roster holds it with a no-break space after it: that is another address", async () => {
      // the engine takes "kim@elsewhere.test" plus a no-break space for a new person's address, and JavaScript's trim() strips it
      tenantRow("acme").adminEmails.push("kim@elsewhere.test\u00A0"); // however it got there: the engine's own console, for one
      lib.gov.invalidateTenantCache();
      const before = snapshot2();
      await assert.rejects(lib.gov.ssoLogin("acme", "kim@elsewhere.test"), (e: any) => e.status === 403 && e.message === "unknown_user");
      assert.equal(snapshot2(), before);
    });

    it("makes no account for an address with a no-break space after it, and lists nobody: the person it spells already has an account", async () => {
      const before = snapshot2();
      for (const spaced of ["kim@elsewhere.test\u00A0", "kim@elsewhere.test\u3000", "\uFEFFkim@elsewhere.test", " Kim@Elsewhere.test "]) {
        const r = await addMember(sessionOf("nan@globex.test"), "globex", { email: spaced, firstname: "Ki", lastname: "Mm", roleId: 3 });
        assert.equal(r.status, 409, JSON.stringify(r.json));
        assert.equal(snapshot2(), before, "no account was made and no roster written for " + JSON.stringify(spaced));
      }
    });

    it("makes the account and the roster entry of an address as everything else reads it: without spaces around it, in lower case", async () => {
      const r = await addMember(sessionOf("nan@globex.test"), "globex", { email: "  New.Person@Globex.test ", firstname: "New", lastname: "Person", roleId: 3 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(accountOf("new.person@globex.test"), "the account is the address as it is read");
      assert.deepEqual(tenantRow("globex").adminEmails, ["nan@globex.test", "new.person@globex.test"]);
    });

    it("lists the person Added and the person who signs in meanwhile, both: an Add takes its turn on the roster like a first sign-in", async () => {
      tenantRow("globex").sso = { ...SSO };
      lib.gov.invalidateTenantCache();
      let reached!: () => void;
      const atEngine = new Promise<void>((resolve) => { reached = resolve; });
      let release!: () => void;
      userCreateGate = new Promise<void>((resolve) => { release = resolve; });
      userCreateReached = reached;
      const adding = addMember(sessionOf("nan@globex.test"), "globex", { email: "ann.new@globex.test", firstname: "An", lastname: "Ne", roleId: 3 });
      await atEngine; // the Add has asked the engine for the account and is waiting for it
      assert.equal((await lib.gov.ssoLogin("globex", "first@elsewhere.test")).token, "tok-first@elsewhere.test"); // somebody signs in for the first time
      release();
      assert.equal((await adding).status, 200);
      assert.deepEqual(tenantRow("globex").adminEmails.slice().sort(), ["ann.new@globex.test", "first@elsewhere.test", "nan@globex.test"]);
    });

    it("adds a person to the roster as it is now, not as the copy the request began with: somebody listed meanwhile stays", async () => {
      await lib.gov.resolveEffectiveTenant("nan@globex.test"); // the 30-second copy is warm
      tenantRow("globex").adminEmails.push("ext@globex.test"); // listed since, by another process
      const r = await addMember(sessionOf("nan@globex.test"), "globex", { email: "new@globex.test", firstname: "Ne", lastname: "W", roleId: 3 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(tenantRow("globex").adminEmails.slice().sort(), ["ext@globex.test", "nan@globex.test", "new@globex.test"]);
    });

    it("removes a person from the roster as it is now: somebody listed meanwhile stays", async () => {
      tenantRow("globex").adminEmails.push("gone@globex.test");
      accounts.push({ id: 75, email: "gone@globex.test", password: "gone-password", isActive: true, roles: [ROLES[1]] });
      lib.gov.invalidateTenantCache();
      await lib.gov.resolveEffectiveTenant("nan@globex.test"); // the 30-second copy is warm
      tenantRow("globex").adminEmails.push("ext@globex.test"); // listed since, by another process
      const r = await removeMember(sessionOf("nan@globex.test"), "globex", "gone@globex.test");
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(tenantRow("globex").adminEmails, ["nan@globex.test", "ext@globex.test"]);
    });

    it("goes on with the next person when one write fails: a turn that throws does not stop the ones behind it", async () => {
      failTenantPuts = 1;
      const settled = await Promise.allSettled([lib.gov.ssoLogin("acme", "p1@elsewhere.test"), lib.gov.ssoLogin("acme", "p2@elsewhere.test")]);
      assert.deepEqual(settled.map((s) => s.status).sort(), ["fulfilled", "rejected"]);
      const kept = (settled.find((s) => s.status === "fulfilled") as PromiseFulfilledResult<{ token: string }>).value.token.replace("tok-", "");
      assert.equal(tenantRow("acme").adminEmails.filter((e: string) => e === kept).length, 1, "the one whose write went through is listed");
      assert.equal(tenantPuts, 2, "one write failed, one was kept");
    });

    it("reads a roster entry in capitals as the person it lists: a member whose entry is typed Zed@Acme.test signs in", async () => {
      accounts.push({ id: 76, email: "zed@acme.test", password: "machine-zed", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 76, documentId: "c-zed", adminEmail: "zed@acme.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-zed"), strapiUserId: "76" });
      tenantRow("acme").adminEmails.push("Zed@Acme.test");
      lib.gov.invalidateTenantCache();
      assert.equal((await lib.gov.ssoLogin("acme", "zed@acme.test")).token, "tok-zed@acme.test");
      assert.equal(tenantPuts, 0, "listed already: nothing is written");
    });

    it("refuses a person who has an account without asking the list, so it says the same while the list cannot be read", async () => {
      accounts.push({ id: 73, email: "gil@acme.test", password: "machine-gil", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 73, documentId: "c-gil", adminEmail: "gil@acme.test", tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-gil"), strapiUserId: "73" });
      await lib.gov.resolveEffectiveTenant("lea@acme.test");
      registryDown = true;
      try {
        await assert.rejects(lib.gov.ssoLogin("acme", "gil@acme.test"), (e: any) => e.status === 403 && e.message === "unknown_user");
      } finally {
        registryDown = false;
      }
    });

    it("reads a roster entry with stray spaces as the address it is", async () => {
      tenantRow("globex").adminEmails.push(" viewer@globex.test ");
      lib.gov.invalidateTenantCache();
      await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email: "viewer@globex.test" }), (e: any) => e.status === 409);
      await assert.rejects(lib.gov.ssoLogin("acme", "viewer@globex.test"), (e: any) => e.message === "unknown_user");
    });

    it("an operator adds a person another workspace lists: the account is made and both rosters list them", async () => {
      listed();
      const r = await addMember(sessionOf("ops@webx.test"), "acme", { email: LISTED, firstname: "Vi", lastname: "Ewer", roleId: 3 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(accountOf(LISTED));
      assert.deepEqual([tenantRow("acme"), tenantRow("globex")].map((t) => t.adminEmails.includes(LISTED)), [true, true]);
    });

    it("lets a workspace add a person it lists already, who is listed by another as well, and makes their account", async () => {
      listed(); // globex lists them (an operator did)
      tenantRow("acme").adminEmails.push(LISTED); // and so does acme
      lib.gov.invalidateTenantCache();
      const r = await addMember(sessionOf("nan@globex.test"), "globex", { email: "Viewer@Globex.test", firstname: "Vi", lastname: "Ewer", roleId: 3 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.ok(accounts.some((a) => a.email.toLowerCase() === LISTED));
      assert.equal(tenantRow("globex").adminEmails.filter((e: string) => e.toLowerCase() === LISTED).length, 1);
    });

    it("takes the address an Add is given without its stray spaces: one this workspace lists already is its own", async () => {
      listed(); // globex lists them
      tenantRow("acme").adminEmails.push(LISTED); // and so does acme
      lib.gov.invalidateTenantCache();
      const r = await addMember(sessionOf("nan@globex.test"), "globex", { email: "  " + LISTED + " ", firstname: "Vi", lastname: "Ewer", roleId: 3 });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    });

    /** the scheduler's WordPress credential, held once per process (lib/serviceCredentials.ts): what an Add to a WordPress workspace asks the
     * engine's roles with. WordPress itself is not there (the fake answers 503), and its roles are its own names */
    const withWordpressCredential = async (run: () => Promise<void>) => {
      const state = (globalThis as any).__webxScheduler;
      const held = state.wp;
      state.wp = "wp-service-token";
      try { await run(); } finally { state.wp = held; }
    };

    it("asks the roster question of a workspace on any engine: an address another workspace lists is not Added to a WordPress workspace either", async () => {
      listed();
      accounts.push({ id: 49, email: "bob@initech.test", password: "x", isActive: true, roles: [ROLES[1]] });
      const bob = sessionOf("bob@initech.test");
      await withWordpressCredential(async () => {
        const r = await addMember(bob, "initech", { email: LISTED, firstname: "Vi", lastname: "Ewer", roleId: "editor" });
        assert.equal(r.status, 409, JSON.stringify(r.json));
        assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/);
        assert.ok(!tenantRow("initech").adminEmails.includes(LISTED));
        // an address nobody lists goes on to the engine, which is the WordPress one's to refuse (the stand-in has none behind it)
        const other = await addMember(bob, "initech", { email: "nobody@initech.test", firstname: "No", lastname: "Body", roleId: "editor" });
        assert.notEqual(other.status, 409, JSON.stringify(other.json));
        assert.ok(!tenantRow("initech").adminEmails.includes("nobody@initech.test"), "and it is on no roster, as no account was made");
      });
    });

    it("counts the rosters of a workspace on any engine: a WordPress one and a Rust one list people too", async () => {
      tenants.push({ id: 9, documentId: "t-rusty", key: "rusty", name: "RUSTY", engine: "rust", plan: "pro", adminEmails: ["rae@rusty.test"] });
      lib.gov.invalidateTenantCache();
      for (const address of ["bob@initech.test", "rae@rusty.test"]) { // initech is the WordPress workspace
        await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email: address }), (e: any) => e.status === 409, address);
        await assert.rejects(lib.gov.ssoLogin("acme", address), (e: any) => e.message === "unknown_user", address);
        const r = await addMember(sessionOf("lea@acme.test"), "acme", { email: address, firstname: "Xa", lastname: "Yb", roleId: 3 });
        assert.equal(r.status, 409, address);
      }
      assert.equal(tenantPosts, 0);
    });

    const refusedAs = async (p: Promise<unknown>): Promise<{ status: number; message: string }> =>
      p.then(() => { throw new Error("was not refused"); }, (e: any) => ({ status: e.status, message: e.message }));

    it("tells an address that has an account nobody lists as it tells one a roster lists: the same status and the same words, in a sign-up", async () => {
      listed();
      const listedAnswer = await refusedAs(lib.gov.selfServeSignup({ ...SIGN_UP, email: LISTED }));
      const holderAnswer = await refusedAs(lib.gov.selfServeSignup({ ...SIGN_UP, email: "kim@elsewhere.test" })); // an account, on no roster
      assert.deepEqual(holderAnswer, listedAnswer);
      assert.equal(holderAnswer.status, 409);
      assert.equal(tenantPosts, 0, "neither made a workspace record, so none was taken back");
      assert.ok(!tenantRow("mallory"));
    });

    it("waits (503) while the engine's accounts cannot be asked about, and makes nothing", async () => {
      usersDown = true;
      try {
        const answer = await refusedAs(lib.gov.selfServeSignup(SIGN_UP));
        assert.equal(answer.status, 503);
      } finally {
        usersDown = false;
      }
      assert.equal(tenantPosts, 0);
      assert.ok(!accountOf("mal@mallory.test"));
    });

    it("refuses a password the engine would refuse before anything is made: no workspace record, no account, nothing to take back", async () => {
      const before = snapshot2();
      // too short; no uppercase; no lowercase; no digit; 78 bytes (28 characters); not a password at all
      const weak = ["short1A", "alllowercase1", "ALLUPPERCASE1", "NoDigitsHere", "Aa1" + "\u0e01".repeat(25), undefined as any];
      for (const password of weak) {
        const answer = await refusedAs(lib.gov.selfServeSignup({ ...SIGN_UP, password }));
        assert.equal(answer.status, 400, String(password));
        assert.match(answer.message, /^Password must/, String(password));
      }
      assert.equal(tenantPosts, 0, "no record was made, so none was taken back");
      assert.equal(snapshot2(), before);
      assert.ok(!tenantRow("mallory"));
      // one that meets the rule is let through, a long one with multi-byte characters under the byte limit too
      assert.equal((await lib.gov.selfServeSignup({ ...SIGN_UP, password: "Aa1" + "x".repeat(60) })).token, "tok-mal@mallory.test");
    });

    it("takes back the account the engine made and then would not activate: the address is not held by one nobody can sign in to", async () => {
      activationRefused = true;
      const before = snapshot2();
      const answer = await refusedAs(lib.gov.selfServeSignup(SIGN_UP));
      assert.equal(answer.status, 400);
      assert.equal(accountOf("mal@mallory.test"), undefined, "no inactive account is left holding the address");
      assert.ok(!tenantRow("mallory"), "and no workspace record");
      assert.equal(snapshot2(), before);
      activationRefused = false;
      // so the person can sign up when the engine takes it, as nothing holds their address
      assert.equal((await lib.gov.selfServeSignup(SIGN_UP)).token, "tok-mal@mallory.test");
    });

    it("does the same for an Add, and asks a password the request brings as the engine does, before the address", async () => {
      listed();
      const lea = sessionOf("lea@acme.test");
      const before = snapshot2();
      // the engine refuses to activate: the account it made is taken back, and nobody was listed
      activationRefused = true;
      const refused = await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 3 });
      assert.equal(refused.status, 400, JSON.stringify(refused.json));
      assert.equal(accountOf("zed@acme.test"), undefined);
      assert.equal(snapshot2(), before);
      activationRefused = false;
      // a weak password: the same answer for an address a roster lists, one that has an account, and one nobody holds
      for (const email of [LISTED, "kim@elsewhere.test", "zed@acme.test"]) {
        const r = await addMember(lea, "acme", { email, firstname: "Xa", lastname: "Yb", roleId: 3, password: "weakpass" });
        assert.equal(r.status, 400, `${email}: ${JSON.stringify(r.json)}`);
        assert.match(String(r.json?.error), /^Password must/, email);
      }
      assert.equal(snapshot2(), before);
      const ok = await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 3, password: "Strong-pass-1" });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(accountOf("zed@acme.test")?.password, "Strong-pass-1");
    });

    it("tells an address that has an account nobody lists as it tells one a roster lists, in an Add: and one this workspace lists is no other workspace's", async () => {
      listed();
      const lea = sessionOf("lea@acme.test");
      const listedAnswer = await addMember(lea, "acme", { email: LISTED, firstname: "Vi", lastname: "Ewer", roleId: 3 });
      const holderAnswer = await addMember(lea, "acme", { email: "kim@elsewhere.test", firstname: "Ki", lastname: "Mm", roleId: 3 });
      assert.equal(holderAnswer.status, 409, JSON.stringify(holderAnswer.json));
      assert.deepEqual([holderAnswer.status, holderAnswer.json?.error], [listedAnswer.status, listedAnswer.json?.error]);
      const own = await addMember(lea, "acme", { email: "ann@acme.test", firstname: "An", lastname: "N", roleId: 3 }); // listed here already, and has an account
      assert.notEqual(own.status, 409, JSON.stringify(own.json));
    });

    it("tells them alike at every step of an Add, not only at the last: a role the engine has not, a plan with no seat left, then the address", async () => {
      listed();
      const lea = sessionOf("lea@acme.test");
      const held = [LISTED, "kim@elsewhere.test"]; // one a roster lists, one an account no roster lists
      const asked = async (roleId: unknown) => {
        const answers: [number, unknown][] = [];
        for (const email of held) { const r = await addMember(lea, "acme", { email, firstname: "Xa", lastname: "Yb", roleId }); answers.push([r.status, r.json?.error]); }
        return answers;
      };
      const before = snapshot2();
      const noRole = await asked(999);
      assert.deepEqual(noRole[0], noRole[1], "a role the engine has not: the same answer for both");
      assert.equal(noRole[0][0], 400, JSON.stringify(noRole));
      tenantRow("acme").adminEmails.push("fil@acme.test"); // five of the five a pro plan has
      lib.gov.invalidateTenantCache();
      const full = await asked(3);
      assert.deepEqual(full[0], full[1], "no seat left: the same answer for both");
      assert.equal(full[0][0], 403, JSON.stringify(full));
      tenantRow("acme").adminEmails.pop();
      lib.gov.invalidateTenantCache();
      const whole = await asked(3);
      assert.deepEqual(whole[0], whole[1], "a request that is right in everything else: the same words for both");
      assert.equal(whole[0][0], 409, JSON.stringify(whole));
      assert.equal(snapshot2(), before, "and nothing was made");
    });

    it("asks of a workspace on any engine whether the engine has an account for the address that no roster lists: a WordPress one too", async () => {
      accounts.push({ id: 49, email: "bob@initech.test", password: "x", isActive: true, roles: [ROLES[1]] });
      const bob = sessionOf("bob@initech.test");
      const before = snapshot2();
      await withWordpressCredential(async () => {
        for (const email of ["kim@elsewhere.test", "ops@webx.test", "scheduler@webx.test"]) { // an account another workspace made, an operator's, the scheduler's
          const r = await addMember(bob, "initech", { email, firstname: "Xa", lastname: "Yb", roleId: "editor" });
          assert.equal(r.status, 409, `${email}: ${JSON.stringify(r.json)}`);
          assert.match(String(r.json?.error), /already a member of another workspace: an operator adds them/, email);
        }
        assert.equal(snapshot2(), before, "nobody was listed, and so nobody's account was taken to this workspace");
        assert.ok(!tenantRow("initech").adminEmails.includes("ops@webx.test"));
        // an operator who lists a person on a second roster is the one who adds them: the question is not put to one (what the WordPress
        // engine does with the request is another matter, and the stand-in has none behind it)
        const byOperator = await addMember(sessionOf("ops@webx.test"), "initech", { email: "kim@elsewhere.test", firstname: "Ki", lastname: "Mm", roleId: "editor" });
        assert.notEqual(byOperator.status, 409, JSON.stringify(byOperator.json));
      });
    });

    it("tells an address that has an account nobody lists as it tells one a roster lists, in the provider's sign-in", async () => {
      listed();
      const listedAnswer = await refusedAs(lib.gov.ssoLogin("acme", LISTED));
      const before = snapshot2();
      const holderAnswer = await refusedAs(lib.gov.ssoLogin("acme", "ops@webx.test")); // an operator's account: no roster, no single sign-on record
      assert.deepEqual(holderAnswer, listedAnswer);
      assert.deepEqual(holderAnswer, { status: 403, message: "unknown_user" });
      assert.equal(snapshot2(), before);
    });

    it("counts the sign-ins refused to one address and stops answering it at the number the password sign-in is held to", async () => {
      const from = "198.51.100.7";
      for (let i = 0; i < 10; i++) {
        assert.deepEqual(await refusedAs(lib.gov.ssoLogin("acme", "kim@elsewhere.test", undefined, from)), { status: 403, message: "unknown_user" });
      }
      // the next is turned away before anything is asked, a person the workspace lists included
      assert.deepEqual(await refusedAs(lib.gov.ssoLogin("acme", "lea@acme.test", undefined, from)), { status: 429, message: "sso_unavailable" });
      // another address is not held to it, and a caller that names none is not counted
      assert.equal((await lib.gov.ssoLogin("acme", "lea@acme.test", undefined, "198.51.100.8")).token, "tok-lea@acme.test");
      assert.equal((await lib.gov.ssoLogin("acme", "lea@acme.test")).token, "tok-lea@acme.test");
      // what is not a refusal of an address is not counted: a person who gets in, a provider that is off
      forgetRefusals();
      for (let i = 0; i < 12; i++) assert.equal((await lib.gov.ssoLogin("acme", "lea@acme.test", undefined, from)).token, "tok-lea@acme.test");
    });

    it("holds callbacks that arrive at the same moment to the count too: the place is taken before anything is asked", async () => {
      const from = "198.51.100.9";
      const answers = await Promise.all(Array.from({ length: 25 }, () => refusedAs(lib.gov.ssoLogin("acme", "kim@elsewhere.test", undefined, from))));
      assert.equal(answers.filter((a) => a.status === 403 && a.message === "unknown_user").length, 10, "ten were asked, and refused");
      assert.equal(answers.filter((a) => a.status === 429 && a.message === "sso_unavailable").length, 15, "the other fifteen were turned away before anything was asked");
      assert.deepEqual(await refusedAs(lib.gov.ssoLogin("acme", "lea@acme.test", undefined, from)), { status: 429, message: "sso_unavailable" }, "and the address stays held");
    });

    it("gives the place back when the sign-in was not a refusal of the address: people who get in, and a workspace list that cannot be read", async () => {
      const from = "198.51.100.10";
      // eight at once, three times over, all let in: each batch has its places back for the next (twenty-four are more than the ten there are)
      for (let batch = 0; batch < 3; batch++) {
        const ok = await Promise.all(Array.from({ length: 8 }, () => lib.gov.ssoLogin("acme", "lea@acme.test", undefined, from)));
        assert.ok(ok.every((r) => r.token === "tok-lea@acme.test"), "batch " + batch);
      }
      // the workspace list cannot be read: that is no refusal of the address, and is not counted against it
      registryDown = true;
      lib.gov.invalidateTenantCache();
      for (let i = 0; i < 12; i++) assert.equal((await refusedAs(lib.gov.ssoLogin("acme", "new@elsewhere.test", undefined, from))).status, 503);
      registryDown = false;
      lib.gov.invalidateTenantCache();
      // and the ten refusals the address is allowed are all still its own
      const later: number[] = [];
      for (let i = 0; i < 12; i++) later.push((await refusedAs(lib.gov.ssoLogin("acme", "kim@elsewhere.test", undefined, from))).status);
      assert.deepEqual(later, [...Array(10).fill(403), 429, 429]);
    });

    it("keeps the place of a refusal for the window, and returns a place given back once only", async () => {
      const refusals = await import("../lib/refusedSignIns");
      const from = "198.51.100.11";
      const t0 = 5_000_000;
      const taken = Array.from({ length: 10 }, (_, i) => refusals.reserveRefusal(from, t0 + i));
      assert.ok(taken.every(Boolean));
      assert.equal(refusals.reserveRefusal(from, t0 + 20), null, "ten places, ten taken");
      taken[0]!.giveBack();
      taken[0]!.giveBack(); // twice is once
      assert.ok(refusals.reserveRefusal(from, t0 + 30), "one place is free again");
      assert.equal(refusals.reserveRefusal(from, t0 + 40), null, "and only one");
      assert.ok(refusals.reserveRefusal(from, t0 + 10 * 60 * 1000 + 5), "a place a refusal took is free ten minutes on");
    });

    it("forgets a refusal after ten minutes", async () => {
      const refusals = await import("../lib/refusedSignIns");
      const t0 = 1_000_000;
      for (let i = 0; i < 10; i++) refusals.noteRefusal("203.0.113.1", t0 + i * 1000);
      assert.equal(refusals.tooManyRefusals("203.0.113.1", t0 + 20_000), true);
      assert.equal(refusals.tooManyRefusals("203.0.113.2", t0 + 20_000), false, "another address");
      assert.equal(refusals.tooManyRefusals("203.0.113.1", t0 + 10 * 60 * 1000 + 1500), false, "the oldest have gone, nine are left");
      assert.equal(refusals.tooManyRefusals("203.0.113.1", t0 + 11 * 60 * 1000), false);
    });

    it("has the callback give the sign-in the address the request came from, so the refusals are counted", () => {
      const route = fs.readFileSync(path.join(__dirname, "../app/api/auth/sso/callback/route.ts"), "utf8");
      assert.match(route, /ssoLogin\(pending\.tenantKey, result\.email, cfg\.fingerprint, clientAddress\(req\.headers\.get\("x-forwarded-for"\), trustedProxies\(process\.env\.WEBX_TRUSTED_PROXIES\)\)\)/);
    });

    it("reads the whole registry a page at a time: an address a workspace past the first page lists is that workspace's", async () => {
      for (let i = 0; i < 1100; i++) tenants.push({ id: 1000 + i, documentId: "t-fill" + i, key: "fill" + i, name: "F" + i, engine: "strapi", plan: "free", adminEmails: ["p" + i + "@filler.test"] });
      tenants.push({ id: 3000, documentId: "t-late", key: "late", name: "LATE", engine: "strapi", plan: "free", adminEmails: ["late@late.test"] });
      lib.gov.invalidateTenantCache();
      tenantListReads = 0;
      await assert.rejects(lib.gov.selfServeSignup({ ...SIGN_UP, email: "late@late.test" }), (e: any) => e.status === 409);
      assert.equal(tenantPosts, 0);
      assert.ok(tenantListReads >= 3, "three pages of five hundred hold 1105 workspaces, and each was read: " + tenantListReads);
      assert.equal((await lib.gov.resolveEffectiveTenant("late@late.test"))?.key, "late");
      await assert.rejects(lib.gov.ssoLogin("acme", "late@late.test"), (e: any) => e.message === "unknown_user");
    });

    it("asks for the workspace list oldest first, by the engine's own number, on every page", async () => {
      for (let i = 0; i < 1100; i++) tenants.push({ id: 1000 + i, documentId: "t-fill" + i, key: "fill" + i, name: "F" + i, engine: "strapi", plan: "free", adminEmails: ["p" + i + "@filler.test"] });
      lib.gov.invalidateTenantCache();
      tenantListSorts = [];
      assert.equal(await lib.gov.rosterTenantKeyOf("p7@filler.test"), "fill7");
      assert.deepEqual(tenantListSorts, ["id:asc", "id:asc", "id:asc"], "each of the three pages of the list was asked for in that order");
    });

    it("is the newest workspace's that a person two workspaces list lands in, whatever order the engine keeps its rows in", async () => {
      // acme (number 1) and hooli (number 3) both list them. The engine keeps hooli's row ahead of acme's, as a database does once acme's
      // record is the one written last: read in the order it keeps them in, the last of the two would be acme, the older
      const TWO = "two@acme-and-hooli.test";
      tenantRow("acme").adminEmails.push(TWO);
      tenantRow("hooli").adminEmails.push(TWO);
      tenants.unshift(...tenants.splice(tenants.findIndex((t) => t.key === "hooli"), 1));
      assert.deepEqual(tenants.slice(0, 2).map((t) => t.key), ["hooli", "acme"]);
      lib.gov.invalidateTenantCache();
      assert.equal(await lib.gov.rosterTenantKeyOf(TWO), "hooli", "the newest of the two by the engine's number");
      assert.equal((await lib.gov.resolveEffectiveTenant(TWO))?.key, "hooli");
    });

    it("neither reads a workspace twice nor leaves one out when a record is written between two pages of the list", async () => {
      for (let i = 0; i < 1100; i++) tenants.push({ id: 1000 + i, documentId: "t-fill" + i, key: "fill" + i, name: "F" + i, engine: "strapi", plan: "free", adminEmails: ["p" + i + "@filler.test"] });
      lib.gov.invalidateTenantCache();
      tenantListReads = 0;
      // an engine that is asked for no order keeps its rows in the order they were written in, and a record that is written goes to the end of
      // that: the first workspace's is written after the first page has been read, which moves every later row up by one. Read in that
      // order, the second page begins one row late, and the third ends with the record that moved: the pages still add up to the count
      tenantListHook = (n) => { if (n === 2) tenants.push(...tenants.splice(0, 1)); };
      const left: string[] = [];
      for (let i = 0; i < 1100; i++) if ((await lib.gov.rosterTenantKeyOf("p" + i + "@filler.test")) !== "fill" + i) left.push("fill" + i);
      assert.deepEqual(left, [], "every workspace was read, whichever page its record fell on");
      assert.equal(await lib.gov.rosterTenantKeyOf("lea@acme.test"), "acme");
      assert.equal(tenantListReads, 3, "one read of three pages");
    });

    it("answers from its own read of the workspace list, never from one another request's that landed meanwhile", async () => {
      // a read that began before a roster changed lands in the copy everybody shares, after this question dropped it; then this question's own
      // read fails. It must not take that older copy for the answer (it says nobody lists the address, which somebody listed since)
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // warm
      lib.gov.invalidateTenantCache();
      const base = tenantListReads;
      let releaseOther!: () => void, releaseOwn!: () => void;
      const other = new Promise<void>((r) => (releaseOther = r)), own = new Promise<void>((r) => (releaseOwn = r));
      tenantListGate = (n) => (n === base + 1 ? other : n === base + 3 ? own : undefined);
      const until = async (cond: () => boolean) => { for (let i = 0; i < 600 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(cond(), "the read arrived"); };
      const another = lib.gov.resolveEffectiveTenant("lea@acme.test"); // another request's read: held back, with the roster as it was
      await until(() => tenantListReads === base + 1);
      listed(); // globex lists the address since
      registryDown = true;
      const before = snapshot2();
      const asking = refusedAs(lib.gov.selfServeSignup({ ...SIGN_UP, email: LISTED })); // reads (fails), then asks the question: its read is held back, and fails
      await until(() => tenantListReads === base + 3);
      releaseOther(); // the other request's older read lands first
      await another;
      releaseOwn();
      const answer = await asking;
      assert.equal(answer.status, 503, JSON.stringify(answer));
      assert.equal(tenantPosts, 0, "no workspace was made on a copy that did not know");
      assert.equal(snapshot2(), before, "and no account");
    });

    it("leaves in the shared copy what a read that began later put there: a read that lands after it does not take its place", async () => {
      // the question's own read began first and is held back; the address is not listed any more when a newer read goes by and lands; then the
      // question's read lands with the roster as it was. It answers for itself (it was listed when it read), and the copy everybody else
      // reads stays the newer one
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // warm
      listed(); // globex lists the address: the roster as the question's read will see it
      const base = tenantListReads;
      let releaseOwn!: () => void;
      const own = new Promise<void>((r) => (releaseOwn = r));
      tenantListGate = (n) => (n === base + 2 ? own : undefined); // base + 1 is the sign-up's own look for its workspace; base + 2 the question
      const until = async (cond: () => boolean) => { for (let i = 0; i < 600 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(cond(), "the read arrived"); };
      const asking = refusedAs(lib.gov.selfServeSignup({ ...SIGN_UP, email: LISTED }));
      await until(() => tenantListReads === base + 2);
      tenantRow("globex").adminEmails = tenantRow("globex").adminEmails.filter((e: string) => e !== LISTED); // not listed any more
      lib.gov.invalidateTenantCache();
      assert.equal(await lib.gov.rosterTenantKeyOf(LISTED), null, "a newer read: nobody lists the address");
      releaseOwn();
      assert.equal((await asking).status, 409, "the question answered from its own read, in which the address was listed");
      assert.equal(await lib.gov.rosterTenantKeyOf(LISTED), null, "and the older read did not take the shared copy's place");
      assert.equal(tenantPosts, 0);
    });

    it("leaves in the shared copy what a read that began later put there, for the read every request makes too (not only a question's own)", async () => {
      // a request's read of the list began first and is held back with the roster as it was; the address is listed since, a newer read goes by
      // and lands; then the older read lands. Every request reads the list this way (resolveEffectiveTenant), and the older one must not take
      // the shared copy back to the roster before the change, for as long as the copy lives
      await lib.gov.resolveEffectiveTenant("lea@acme.test"); // warm
      lib.gov.invalidateTenantCache();
      const base = tenantListReads;
      let releaseOld!: () => void;
      const old = new Promise<void>((r) => (releaseOld = r));
      tenantListGate = (n) => (n === base + 1 ? old : undefined);
      const until = async (cond: () => boolean) => { for (let i = 0; i < 600 && !cond(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(cond(), "the read arrived"); };
      const lagging = lib.gov.resolveEffectiveTenant("lea@acme.test"); // its read of the list is held back, with the roster as it is now
      await until(() => tenantListReads === base + 1);
      await new Promise((r) => setTimeout(r, 15)); // the newer read begins at a later moment
      listed(); // globex lists the address since
      lib.gov.invalidateTenantCache();
      assert.equal(await lib.gov.rosterTenantKeyOf(LISTED), "globex", "a newer read: globex lists the address");
      releaseOld();
      assert.equal((await lagging)?.key, "acme");
      assert.equal(await lib.gov.rosterTenantKeyOf(LISTED), "globex", "and the older read did not take the shared copy's place");
    });

    it("waits (503) while the engine says it holds more workspaces than it lists, and makes nothing", async () => {
      tenantTotalExtra = 5;
      lib.gov.invalidateTenantCache();
      const answer = await refusedAs(lib.gov.selfServeSignup(SIGN_UP));
      assert.equal(answer.status, 503);
      assert.equal(tenantPosts, 0);
      assert.ok(!accountOf("mal@mallory.test"));
    });

    it("refuses to answer from a process that has never read the workspace list, while it cannot be read", async () => {
      // a process that has just started: the module is loaded afresh, so it holds no copy of the registry at all
      const cold: any = await import("../lib/cms/governance?cold=" + Date.now() as any);
      registryDown = true;
      try {
        assert.equal((await refusedAs(cold.selfServeSignup({ ...SIGN_UP, email: "someone@elsewhere.test" }))).status, 503);
      } finally {
        registryDown = false;
      }
      assert.equal(tenantPosts, 0);
      assert.ok(!accountOf("someone@elsewhere.test"));
    });

    function snapshot2() { return JSON.stringify({ accounts: accounts.map((a) => [a.id, a.email, a.password]), credentials: credentials.length, tenants: tenants.map((t) => [t.key, t.adminEmails]) }); }

    it("single sign-on makes no account for an address another workspace lists, and puts it on no roster", async () => {
      listed();
      for (const [, rules] of [["never chosen", {}], ["on", { autoCreate: true }]] as const) {
        tenantRow("acme").sso = { ...SSO, ...rules };
        lib.gov.invalidateTenantCache();
        const before = snapshot2();
        await assert.rejects(lib.gov.ssoLogin("acme", LISTED), (e: any) => e.message === "unknown_user" && e.status === 403);
        assert.equal(snapshot2(), before);
      }
      assert.ok(!accountOf(LISTED));
    });

    it("compares addresses without regard to case, as a roster keeps them", async () => {
      tenantRow("globex").adminEmails.push("Viewer@Globex.test");
      lib.gov.invalidateTenantCache();
      const before = snapshot2();
      for (const address of ["viewer@globex.test", "VIEWER@Globex.test", " viewer@globex.test "]) {
        await assert.rejects(lib.gov.ssoLogin("acme", address), (e: any) => e.message === "unknown_user" && e.status === 403, address);
      }
      assert.equal(snapshot2(), before);
    });

    it("single sign-on makes the account of an address this workspace lists, the other workspace listing it too, where they land", async () => {
      listed(); // globex lists them
      tenantRow("hooli").adminEmails.push(LISTED); // an operator listed them here as well, later in the registry: the workspace they land in
      lib.gov.invalidateTenantCache();
      assert.equal((await lib.gov.resolveEffectiveTenant(LISTED))?.key, "hooli");
      assert.equal((await lib.gov.ssoLogin("hooli", LISTED)).token, "tok-" + LISTED);
      assert.ok(accountOf(LISTED));
    });
  });

  // Studio reads every workspace, so a person on a roster after the 500th is placed by Studio, and the engine is asked where it places them
  // before their own session is sent: an engine that cannot place them (one that reads fewer workspaces) leaves the person in no workspace,
  // and they are told so.
  describe("a person on the roster of a workspace past the first 500 (the engine's own map)", () => {
    const EDITOR = { id: 2, name: "Editor" };
    /** 520 workspaces nobody is on, then LATE, which lists zoe */
    function pastTheFirst500() {
      for (let i = 0; i < 520; i++) tenants.push({ id: 1000 + i, documentId: "t-fill" + i, key: "fill" + i, name: "F" + i, engine: "strapi", plan: "free", adminEmails: [] });
      tenants.push({ id: 3000, documentId: "t-late", key: "late", name: "LATE", engine: "strapi", plan: "free", adminEmails: ["zoe@late.test"] });
      accounts.push({ id: 90, email: "zoe@late.test", password: "zoe-password", isActive: true, roles: [EDITOR] });
      lib.gov.invalidateTenantCache();
    }
    const asZoe = () => accessOf(sessionOf("zoe@late.test"), "late");

    it("goes on where the engine places them in that workspace too, and the engine is asked", async () => {
      pastTheFirst500();
      const r = await asZoe();
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual([...new Set(placementAsked)], ["zoe@late.test"]);
    });

    it("is told they belong to no workspace by an engine that read the first 500 only: Studio does not open it either", async () => {
      pastTheFirst500();
      engineMap = "first500";
      const r = await asZoe();
      assert.equal(r.status, 403);
      assert.match(r.json.error, /belongs to no workspace/);
      // not that screen only: nothing they ask of Studio goes through, and nothing is decided for them in a workspace
      assert.equal((await rolesOf(sessionOf("zoe@late.test"), "late")).status, 403);
      await assert.rejects(lib.gov.resolveEffectiveTenant("zoe@late.test"), (e: any) => e.status === 403 && /belongs to no workspace/.test(e.message));
    });

    it("is not let through on a guess: an engine that is down or turns the secret away is 503, one that places them elsewhere 403", async () => {
      pastTheFirst500();
      for (const [map, status] of [["down", 503], ["no_secret", 503], ["elsewhere", 403]] as const) {
        engineMap = map;
        lib.gov.invalidateTenantCache();
        assert.equal((await asZoe()).status, status, map);
      }
    });

    it("asks nothing for anyone whose workspace is among the first 500, nor for an operator", async () => {
      pastTheFirst500();
      assert.equal((await accessOf(sessionOf("lea@acme.test"), "acme")).status, 200);
      assert.equal((await accessOf(sessionOf("ops@webx.test"), "acme")).status, 200);
      assert.deepEqual(placementAsked, []);
    });

    it("keeps the engine's answer for a short while, and asks again once the list has been read afresh (an engine that was brought up to date)", async () => {
      pastTheFirst500();
      assert.equal((await asZoe()).status, 200);
      assert.equal((await asZoe()).status, 200);
      assert.equal(placementAsked.length, 1, "asked once for the two requests");
      engineMap = "first500";
      assert.equal((await asZoe()).status, 200, "what it said is still held");
      lib.gov.invalidateTenantCache();
      assert.equal((await asZoe()).status, 403, "and not once the list is read again");
      assert.equal(placementAsked.length, 2);
    });
  });

  // A provider vouches for an address on behalf of one workspace; the account behind it is the person's in every workspace that lists them,
  // and Studio places them in the last roster that does. The session the provider's callback leaves carries its workspace, sealed with the
  // token (lib/providerSession.ts), and is held to it: refused once the person is placed elsewhere, and not renewed.
  describe("a session a workspace's provider opened acts in that workspace only", () => {
    const DUAL = "dual@dual.test";
    /** an account acme's provider made (its machine password), which acme lists and hooli, the newer, lists too: hooli is where they land */
    function dualPerson() {
      accounts.push({ id: 91, email: DUAL, password: "machine-dual", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 9, documentId: "c-dual", adminEmail: DUAL, tenantKey: "acme", passwordEnc: lib.crypto.encrypt("machine-dual"), strapiUserId: "91" });
      tenantRow("acme").adminEmails.push(DUAL);
      tenantRow("hooli").adminEmails.push(DUAL);
      lib.gov.invalidateTenantCache();
    }
    /** the cookies the provider's callback leaves for `email`, signed in through `workspace`'s provider (the module the route seals with) */
    async function providerSessionOf(email: string, workspace: string): Promise<Jar> {
      const ps = await import("../lib/providerSession");
      const j = new Jar();
      j.kept.set(lib.config.SESSION_COOKIE, { value: ps.sealProviderToken("access", "tok-" + email, workspace, 1800), path: "/" });
      j.kept.set(lib.config.REFRESH_COOKIE, { value: ps.sealProviderToken("renewal", `r1:${email}`, workspace, 86400), path: "/" });
      j.kept.set(lib.config.ENGINE_COOKIE, { value: "strapi", path: "/" });
      return j;
    }
    /** a browser signed in by password (or by a provider before sessions were sealed): the engine's token as it is, and its refresh token */
    const sessionWithRefreshOf = (email: string) => {
      const jar = sessionOf(email);
      jar.kept.set(lib.config.REFRESH_COOKIE, { value: `r1:${email}`, path: "/" });
      return jar;
    };
    const renew = (jar: Jar) => call(jar, "POST", "/api/auth/refresh", lib.refresh.POST);
    const stillSignedIn = (jar: Jar) => Boolean(jar.get(lib.config.SESSION_COOKIE) || jar.get(lib.config.REFRESH_COOKIE));

    it("works where its workspace is where the person is placed, and is renewed there with the same workspace", async () => {
      dualPerson();
      const jar = await providerSessionOf(DUAL, "hooli");
      assert.equal((await accessOf(jar, "hooli")).status, 200);
      const r = await renew(jar);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const ps = await import("../lib/providerSession");
      assert.deepEqual(ps.openProviderToken("access", jar.get(lib.config.SESSION_COOKIE)!.value), { token: "tok-" + DUAL, workspace: "hooli" }, "still sealed, still hooli's");
      assert.deepEqual(ps.openProviderToken("renewal", jar.get(lib.config.REFRESH_COOKIE)!.value), { token: `r2:${DUAL}`, workspace: "hooli" }, "and the refresh token was rotated");
      assert.equal((await accessOf(jar, "hooli")).status, 200);
    });

    it("ends where the person's workspace removed them and another workspace keeps them: refused, and not renewed", async () => {
      dualPerson();
      const jar = await providerSessionOf(DUAL, "hooli");
      assert.equal((await accessOf(jar, "hooli")).status, 200);
      // hooli's administrator takes them off: the account stays, acme lists it too
      assert.equal((await removeMember(sessionOf("gil@hooli.test"), "hooli", DUAL)).status, 200);
      assert.ok(accountOf(DUAL), "acme still lists them");
      lib.gov.invalidateTenantCache();
      // the session hooli's provider opened is still in the browser, and the person is acme's now: it does not act there
      for (const [what, answer] of [["access", await accessOf(jar, "acme")], ["roles", await rolesOf(jar, "acme")], ["hooli", await accessOf(jar, "hooli")]] as const) {
        assert.equal(answer.status, 401, what + " " + JSON.stringify(answer.json));
        assert.match(answer.json.error, /another workspace/, what);
      }
      // and not through the engine proxy either, where what the screens send goes with the person's own engine token: the engine scopes
      // that to acme, the workspace the person is placed in, which hooli's provider never opened a session for
      for (const [method, route, search, body] of PROXY_ROUTES) {
        const answer = await viaProxy(jar, method, route, search, body);
        assert.equal(answer.status, 401, `${method} ${route} ${JSON.stringify(answer.json)}`);
        assert.match(answer.json.error, /another workspace/, `${method} ${route}`);
      }
      assert.equal(proxied.length, 0, "nothing was sent to the engine for it");
      // and it is not renewed: the answer says why, and the cookies are gone
      const r = await renew(jar);
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "workspace_changed");
      assert.equal(stillSignedIn(jar), false, "the cookies were taken off");
    });

    it("ends where a newer workspace lists the person, though nobody removed them", async () => {
      dualPerson();
      const jar = await providerSessionOf(DUAL, "hooli");
      assert.equal((await accessOf(jar, "hooli")).status, 200);
      tenants.push({ id: 9000, documentId: "t-umbra", key: "umbra", name: "UMBRA", engine: "strapi", plan: "pro", adminEmails: [DUAL] });
      lib.gov.invalidateTenantCache();
      assert.equal((await lib.gov.resolveEffectiveTenant(DUAL))?.key, "umbra", "the person is umbra's now");
      assert.equal((await accessOf(jar, "umbra")).status, 401);
      assert.equal((await accessOf(jar, "hooli")).status, 401);
      const r = await renew(jar);
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "workspace_changed");
      assert.equal(stillSignedIn(jar), false);
    });

    it("ends where the person is on no roster any more: the account is gone, or it stays and belongs to no workspace", async () => {
      const solo = "solo@hooli.test";
      accounts.push({ id: 92, email: solo, password: "machine-solo", isActive: true, roles: [ROLES[1]] });
      tenantRow("hooli").adminEmails.push(solo);
      lib.gov.invalidateTenantCache();
      // hooli's administrator removes them and nobody else lists them: the engine's account goes with them, and so does the session
      const removed = await providerSessionOf(solo, "hooli");
      assert.equal((await accessOf(removed, "hooli")).status, 200);
      assert.equal((await removeMember(sessionOf("gil@hooli.test"), "hooli", solo)).status, 200);
      assert.equal(accountOf(solo), undefined, "the account went with the person");
      assert.equal((await accessOf(removed, "hooli")).status, 401);
      // the address taken off by hand (the engine's own admin): the account stays, and is refused as an account on no roster is
      accounts.push({ id: 93, email: solo, password: "machine-solo", isActive: true, roles: [ROLES[1]] });
      tenantRow("hooli").adminEmails.push(solo);
      lib.gov.invalidateTenantCache();
      const jar = await providerSessionOf(solo, "hooli");
      assert.equal((await accessOf(jar, "hooli")).status, 200);
      tenantRow("hooli").adminEmails = tenantRow("hooli").adminEmails.filter((e: string) => e !== solo);
      lib.gov.invalidateTenantCache();
      assert.equal((await accessOf(jar, "hooli")).status, 403, "belongs to no workspace, as before");
      const r = await renew(jar);
      assert.equal(r.status, 401);
      assert.equal(r.json.reason, "workspace_changed");
      assert.equal(stillSignedIn(jar), false);
    });

    it("deletes the engine account of someone no roster lists any more only on a read of the list made for that question: where it cannot be read, the account stays", async () => {
      const gil = sessionOf("gil@hooli.test");
      for (const [id, email] of [[92, "solo@hooli.test"], [93, "duo@hooli.test"]] as const) {
        accounts.push({ id, email, password: "machine-" + id, isActive: true, roles: [ROLES[1]] });
        tenantRow("hooli").adminEmails.push(email);
      }
      lib.gov.invalidateTenantCache();
      // a removal as it goes when all is well, and how many times it reads the list: the last read is the one that asks who lists the address
      const base = tenantListReads;
      assert.equal((await removeMember(gil, "hooli", "solo@hooli.test")).status, 200);
      const reads = tenantListReads - base;
      assert.equal(accountOf("solo@hooli.test"), undefined, "nobody lists them: the account went with them");
      // the same, but another workspace lists the person after hooli's roster was written and read back, and the list cannot be read when the
      // question is asked: the copy this process holds was read before, and says nobody lists them
      lib.gov.invalidateTenantCache();
      const start = tenantListReads;
      tenantListHook = (n) => { if (n === start + reads) { tenantRow("globex").adminEmails.push("duo@hooli.test"); registryDown = true; } };
      const removed = await removeMember(gil, "hooli", "duo@hooli.test");
      registryDown = false;
      tenantListHook = null;
      assert.equal(removed.status, 200, JSON.stringify(removed.json));
      assert.ok(!tenantRow("hooli").adminEmails.includes("duo@hooli.test"), "they are off hooli's roster");
      assert.ok(accountOf("duo@hooli.test"), "globex lists them: their account was not deleted on a copy that did not know");
    });

    it("does not touch an operator's session, who is on no roster, nor a session no provider opened", async () => {
      dualPerson();
      const ops = await providerSessionOf("ops@webx.test", "acme");
      assert.equal((await accessOf(ops, "acme")).status, 200);
      assert.equal((await renew(ops)).status, 200, "an operator acts on no workspace: nothing to end");
      // a password's session, and one a provider opened before sessions were sealed, carry no workspace and are held to none
      const password = sessionWithRefreshOf(DUAL);
      assert.equal((await accessOf(password, "hooli")).status, 200);
      const renewed = await renew(password);
      assert.equal(renewed.status, 200);
      const ps = await import("../lib/providerSession");
      assert.equal(ps.isSealedSession(password.get(lib.config.SESSION_COOKIE)!.value), false, "a password's session is not sealed by the renewal");
      assert.equal(password.get(lib.config.SESSION_COOKIE)!.value, "tok-" + DUAL);
    });

    it("sends the person to sign in again once the session is another workspace's, and the frame asks it", async () => {
      dualPerson();
      const isForAnother = (jar: Jar, email: string) => inRequest(jar, () => lib.gov.sessionIsForAnotherWorkspace(email));
      assert.equal(await isForAnother(await providerSessionOf(DUAL, "hooli"), DUAL), false, "hooli's session, and the person lands in hooli");
      assert.equal(await isForAnother(await providerSessionOf(DUAL, "acme"), DUAL), true, "acme's session, and the person lands in hooli");
      assert.equal(await isForAnother(sessionOf(DUAL), DUAL), false, "a password's session names no workspace");
      assert.equal(await isForAnother(await providerSessionOf("ops@webx.test", "acme"), "ops@webx.test"), false, "an operator is on no roster: nobody to send away");
      // the frame that draws every page asks, and sends the person to the sign-in
      const layout = fs.readFileSync(path.join(__dirname, "../app/(app)/layout.tsx"), "utf8");
      assert.match(layout, /sessionIsForAnotherWorkspace\(String\(me\.email\)\)[^\n]*redirect\("\/login"\)/, "the frame sends them to sign in");
    });

    it("is no session once it is changed or sealed for something else, and the browser cannot take the workspace off it", async () => {
      dualPerson();
      const ps = await import("../lib/providerSession");
      const good = (await providerSessionOf(DUAL, "hooli")).get(lib.config.SESSION_COOKIE)!.value;
      // a character changed, the renewal's seal in the session's place, the person's own token in the place of a seal
      const swapped = good.slice(0, 20) + (good[20] === "A" ? "B" : "A") + good.slice(21);
      const renewalSeal = ps.sealProviderToken("renewal", "tok-" + DUAL, "hooli", 1800);
      for (const [what, value] of [["changed", swapped], ["another purpose", renewalSeal], ["cut short", good.slice(0, -2)]] as const) {
        const j = new Jar();
        j.kept.set(lib.config.SESSION_COOKIE, { value, path: "/" });
        assert.equal((await accessOf(j, "hooli")).status, 401, what);
        assert.equal(await inRequest(j, () => import("../lib/engineAuth").then((m) => m.engineAuth("strapi"))), null, what + ": no credential for the engine");
      }
      // the workspace is in what is sealed: there is nothing for the browser to strip
      assert.ok(!good.includes("hooli") && !Buffer.from(good.slice(2), "base64url").toString("latin1").includes("hooli"));
    });

    it("has the callback seal the session with the workspace whose provider opened it", () => {
      const route = fs.readFileSync(path.join(__dirname, "../app/api/auth/sso/callback/route.ts"), "utf8");
      assert.match(route, /jar\.set\(SESSION_COOKIE, sealProviderToken\("access", login\.token, pending\.tenantKey, SESSION_TTL\)/);
      assert.match(route, /jar\.set\(REFRESH_COOKIE, sealProviderToken\("renewal", login\.refresh, pending\.tenantKey, REFRESH_TTL\)/);
      assert.ok(!/jar\.set\(SESSION_COOKIE, login\.token/.test(route) && !/jar\.set\(REFRESH_COOKIE, login\.refresh/.test(route), "no token goes into a cookie as it is");
    });
  });

  // The engine proxy (app/api/strapi) forwards a few routes with the person's own engine token. The engine narrows that token to the one
  // workspace it places the person in, so who the person is, and where they are placed, is decided before anything is sent, as every
  // governed route decides it.
  describe("the engine proxy is held to who the person is and where they are placed", () => {
    const sentTo = () => proxied.map((c) => c.method + " " + c.path + c.search);
    const tenantOf = (call: { search: string }) => new URLSearchParams(call.search).get("tenant");

    it("forwards a placed person's call with their own token, and names their workspace on what decides by one, whatever the request names", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await viaProxy(lea, "GET", "api/analytics/summary", "?tenant=globex&other=1")).status, 200);
      assert.equal((await viaProxy(lea, "GET", "api/analytics/report", "?month=2026-11&tenant=globex")).status, 200);
      assert.equal((await viaProxy(lea, "PUT", "api/console/branding", "?tenant=globex", { brand: { primaryColor: "#000000" } })).status, 200);
      assert.equal((await viaProxy(lea, "GET", "api/console/context", "?tenant=globex")).status, 200);
      assert.equal(proxied.length, 4);
      for (const c of proxied) {
        assert.equal(tenantOf(c), "acme", `${c.path}: their own workspace, not the one the request named`);
        assert.equal(c.auth, "Bearer tok-lea@acme.test", "with their own token");
      }
      assert.equal(proxied[0].search, "?tenant=acme", "and what the summary takes of the rest, which is nothing: the query is built, not passed on");
      // what the engine narrows by the account alone is sent as it comes
      proxied = [];
      assert.equal((await viaProxy(lea, "GET", "content-manager/collection-types/api::block-type.block-type", "?pageSize=100")).status, 200);
      assert.deepEqual(sentTo(), ["GET /content-manager/collection-types/api::block-type.block-type?pageSize=100"]);
    });

    it("names the person's workspace where the request names none, on the dashboard and its report: the engine would take its default workspace's, or its Host's", async () => {
      // acme is the oldest workspace, so the default one: a person of globex who names nothing is globex's all the same
      const nan = sessionOf("nan@globex.test");
      assert.equal((await viaProxy(nan, "GET", "api/analytics/summary", "")).status, 200);
      assert.equal((await viaProxy(nan, "GET", "api/analytics/report", "?month=2026-11")).status, 200);
      assert.deepEqual(proxied.map(tenantOf), ["globex", "globex"], "globex's, though nothing named it");
      assert.equal(proxied[1].search, "?tenant=globex&month=2026-11", "and the month the report takes");
    });

    it("builds the query the same for however it writes another workspace, and refuses one of more parameters than a screen sends", async () => {
      const lea = sessionOf("lea@acme.test");
      const padding = Array.from({ length: 998 }, (_, i) => `p${i}=`).join("&");
      // a list, an object, a second ?tenant= and the key in capitals: none of them is passed on, and the workspace is the person's
      for (const query of ["?tenant[]=globex", "?tenant[0]=globex&tenant[1]=hooli", "?tenant[k]=globex", "?tenant=globex&tenant=hooli", "?Tenant=globex&TENANT=hooli"]) {
        proxied = [];
        assert.equal((await viaProxy(lea, "GET", "api/analytics/summary", query)).status, 200, query);
        assert.deepEqual(sentTo(), ["GET /api/analytics/summary?tenant=acme"], query);
      }
      // a query of more than 50 parameters is refused before anything is asked or sent
      proxied = [];
      const asked = meCalls;
      for (const route of ["api/analytics/summary", "api/analytics/report", "api/console/context", "api/search", "api/ai/answer"]) {
        const answer = await viaProxy(lea, "GET", route, "?" + padding);
        assert.equal(answer.status, 400, route);
      }
      assert.equal(proxied.length, 0);
      assert.equal(meCalls, asked, "the engine was not asked who they are either");
    });

    it("has no upload route: nobody's file goes through the proxy, an operator's and a placed person's alike", async () => {
      for (const who of ["ops@webx.test", "lea@acme.test", "kim@elsewhere.test"]) {
        for (const method of ["POST", "PUT"] as const) {
          for (const query of ["", "?id=7"]) {
            const answer = await viaProxy(sessionOf(who), method, "upload", query, "x");
            assert.equal(answer.status, 403, `${who} ${method} upload${query}`);
            assert.match(answer.json.error, /Not allowed through this proxy/);
          }
        }
      }
      assert.equal(proxied.length, 0, "nothing was sent to the engine's upload plugin");
    });

    it("names the workspace the person lands in when two list them: the newest, as the engine places them", async () => {
      const dual = "dual@dual.test";
      accounts.push({ id: 91, email: dual, password: "dual-password", isActive: true, roles: [ROLES[1]] });
      tenantRow("acme").adminEmails.push(dual);
      tenantRow("hooli").adminEmails.push(dual);
      lib.gov.invalidateTenantCache();
      assert.equal((await viaProxy(sessionOf(dual), "GET", "api/analytics/summary", "?tenant=acme")).status, 200);
      assert.equal(tenantOf(proxied[0]), "hooli");
    });

    it("leaves an operator's query as it is: an operator names the workspace", async () => {
      const ops = sessionOf("ops@webx.test");
      assert.equal((await viaProxy(ops, "GET", "api/analytics/summary", "?tenant=globex")).status, 200);
      assert.equal((await viaProxy(ops, "PUT", "api/console/branding", "?tenant=acme", { contact: { phone: "1" } })).status, 200);
      assert.deepEqual(proxied.map(tenantOf), ["globex", "acme"]);
    });

    it("sends nothing on for a person no roster lists, whatever they ask", async () => {
      // kim has an account (another workspace's sign-in made it) and no roster lists them
      for (const [method, route, search, body] of PROXY_ROUTES) {
        const answer = await viaProxy(sessionOf("kim@elsewhere.test"), method, route, search, body);
        assert.equal(answer.status, 403, `${method} ${route} ${JSON.stringify(answer.json)}`);
        assert.match(answer.json.error, /belongs to no workspace/);
      }
      assert.equal(proxied.length, 0);
    });

    it("lets an Editor change the branding and an Author not, in the engine's words and in Studio's", async () => {
      assert.equal((await viaProxy(sessionOf("ava@acme.test"), "PUT", "api/console/branding", "", { brand: { primaryColor: "#000000" } })).status, 403);
      assert.equal(proxied.length, 0, "an Author's change went nowhere");
      assert.equal((await viaProxy(sessionOf("ava@acme.test"), "GET", "api/console/context")).status, 200, "what an Author may read, they read");
      assert.equal((await viaProxy(sessionOf("lea@acme.test"), "PUT", "api/console/branding", "", { brand: { primaryColor: "#000000" } })).status, 200);
      assert.equal(proxied.filter((c) => c.method === "PUT").length, 1);
    });

    it("answers 401 to a request with no session, and sends no credential for the engine's public files", async () => {
      assert.equal((await viaProxy(new Jar(), "GET", "api/console/context")).status, 401);
      assert.equal(proxied.length, 0);
      const before = meCalls;
      assert.equal((await viaProxy(sessionOf("kim@elsewhere.test"), "GET", "uploads/a.png")).status, 200, "a file the engine serves to anyone");
      assert.deepEqual(sentTo(), ["GET /uploads/a.png"]);
      assert.equal(meCalls, before, "nobody is asked who is asking for a public file");
    });

    it("says 502 when the engine cannot be reached, and 401 only for a refusal: a restarting engine does not sign anyone out", async () => {
      engineUnreachable = true;
      const down = await viaProxy(sessionOf("lea@acme.test"), "GET", "api/analytics/summary");
      assert.equal(down.status, 502, JSON.stringify(down.json));
      assert.match(down.json.error, /unreachable/i);
      assert.equal(proxied.length, 0, "nothing was sent on");
      engineUnreachable = false;
      // a real refusal: the engine knows no one by that session
      assert.equal((await viaProxy(sessionOf("nobody@elsewhere.test"), "GET", "api/analytics/summary")).status, 401);
      // and the engine back, the same person goes through
      assert.equal((await viaProxy(sessionOf("lea@acme.test"), "GET", "api/analytics/summary")).status, 200);
    });

    it("is not given a person's session the engine cannot place where Studio does: refused, as the governed routes refuse it", async () => {
      // 520 workspaces nobody is on, then LATE, which lists zoe: past the first 500, so an engine that reads only the first 500 cannot
      // place them
      for (let i = 0; i < 520; i++) tenants.push({ id: 1000 + i, documentId: "t-fill" + i, key: "fill" + i, name: "F" + i, engine: "strapi", plan: "free", adminEmails: [] });
      tenants.push({ id: 3000, documentId: "t-late", key: "late", name: "LATE", engine: "strapi", plan: "free", adminEmails: ["zoe@late.test"] });
      accounts.push({ id: 90, email: "zoe@late.test", password: "zoe-password", isActive: true, roles: [ROLES[1]] });
      lib.gov.invalidateTenantCache();
      engineMap = "first500";
      for (const [method, route, search, body] of PROXY_ROUTES) {
        const answer = await viaProxy(sessionOf("zoe@late.test"), method, route, search, body);
        assert.equal(answer.status, 403, `${method} ${route}`);
      }
      assert.equal(proxied.length, 0, "the engine that cannot place them scopes nothing: nothing was sent");
      engineMap = "whole";
      lib.gov.invalidateTenantCache();
      assert.equal((await viaProxy(sessionOf("zoe@late.test"), "GET", "content-manager/collection-types/api::block-type.block-type")).status, 200);
      assert.equal(proxied.length, 1, "where the engine places them in the same workspace, it is sent");
    });

    it("no route sends the person's own engine credential on before it has decided who the person is and where they are placed", () => {
      const root = path.join(__dirname, "..");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory()) { if (e.name !== "node_modules" && !e.name.startsWith(".")) walk(path.join(dir, e.name)); }
          else if (e.name === "route.ts") files.push(path.relative(root, path.join(dir, e.name)).split(path.sep).join("/"));
        }
      };
      walk(path.join(root, "app"));
      assert.ok(files.length > 40, "the whole app was read: " + files.length);
      // the routes that take the engine credential from engineAuth(), and what each asks about the person before it uses it
      const decides = /\b(requireUser|resolveRequestTenantKey|resolveEffectiveTenant|governed\.[a-z]+\s*(<[^>]*>)?)\s*\(/;
      // a route that takes it only to know that somebody is signed in, and sends it nowhere
      const sendsNothing = new Set(["app/api/ai/generate/route.ts"]);
      const problems: string[] = [];
      for (const f of files) {
        const src = fs.readFileSync(path.join(root, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
        if (!/\b(engineAuth|controlEngineAuth)\s*\(/.test(src)) continue;
        if (sendsNothing.has(f)) { assert.ok(!/engineAuthHeaders|auth\.credential/.test(src), f + " sends the credential after all"); continue; }
        if (!decides.test(src)) problems.push(f);
      }
      assert.deepEqual(problems, [], "these take the person's engine credential and never decide who the person is or where they are placed");
    });
  });

  describe("nobody is locked out", () => {
    it("does not change or switch off the provider while it is required, but lets the same values be saved", async () => {
      const gil = sessionOf("gil@hooli.test");
      const off = await setProvider(gil, "hooli", { enabled: false });
      assert.equal(off.status, 409);
      assert.equal(off.json.error, MESSAGES.providerLocked);
      assert.equal((await setProvider(gil, "hooli", { enabled: true, issuerUrl: "https://typo.example.test/realms/x", clientId: SSO.clientId })).status, 409);
      assert.equal((await setProvider(gil, "hooli", { enabled: true, clientSecret: "a new one" })).status, 409);
      assert.deepEqual(tenantRow("hooli").sso, { ...SSO, requireSso: true }, "nothing was written");
      const same = await setProvider(gil, "hooli", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId });
      assert.equal(same.status, 200, JSON.stringify(same.json));
      assert.equal(tenantRow("hooli").sso.requireSso, true, "and saving it did not turn the requirement off");
    });

    it("reads the record as it is before it saves, so what was changed elsewhere in the last half minute is not undone", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await rulesOf(lea, "acme")).json.requireSso, false, "this process has read acme, with nothing required");
      // then the requirement is turned on somewhere this process does not see (another instance, or by hand in the engine)
      tenantRow("acme").sso = { ...SSO, requireSso: true };
      const held = await setProvider(lea, "acme", { enabled: false });
      assert.equal(held.status, 409, "the provider is held, though the copy this process had said nothing was required");
      assert.equal(tenantRow("acme").sso.requireSso, true);
      // and a rules save writes back what is there, not the older copy
      tenantRow("acme").sso = { ...SSO, issuerUrl: "https://other.example.test/realms/acme", requireSso: false };
      assert.equal((await setRules(lea, "acme", { autoCreate: false })).status, 200);
      assert.equal(tenantRow("acme").sso.issuerUrl, "https://other.example.test/realms/acme", "the provider as it was changed");
      assert.equal(tenantRow("acme").sso.autoCreate, false);
    });

    it("decides whether the provider is held on the record as it is when it writes: a requirement turned on while the checks ran counts", async () => {
      const lea = sessionOf("lea@acme.test");
      const input = { enabled: true, issuerUrl: SSO.issuerUrl, clientId: "webx-two" };
      assert.equal((await rulesOf(lea, "acme")).json.requireSso, false, "acme required nothing when this process read it");
      // how often a save reads the workspace list from a cold start: the last of those reads is the one right before it writes
      lib.gov.invalidateTenantCache();
      tenantListReads = 0;
      assert.equal((await setProvider(lea, "acme", input)).status, 200);
      const last = tenantListReads;
      assert.ok(last >= 2, "it reads the list at its start and again before it writes: " + last);
      // the same kind of save, with another instance turning the requirement on just before its last read: only the check made on that
      // last read can stop it (the first read still says nothing is required)
      lib.gov.invalidateTenantCache();
      tenantListReads = 0;
      let fired = false;
      tenantListHook = (n) => { if (n === last) { tenantRow("acme").sso = { ...SSO, clientId: "webx-two", requireSso: true }; fired = true; } };
      const r = await setProvider(lea, "acme", { ...input, clientId: "webx-three" });
      assert.ok(fired, "the record was changed before the last read");
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.deepEqual(tenantRow("acme").sso, { ...SSO, clientId: "webx-two", requireSso: true }, "nothing was written");
    });

    it("lets the provider be changed once the requirement is turned off", async () => {
      const gil = sessionOf("gil@hooli.test");
      assert.equal((await setRules(gil, "hooli", { requireSso: false })).status, 200);
      assert.equal((await setProvider(gil, "hooli", { enabled: false })).status, 200);
    });

    it("sleeps as a whole where the provider's secret cannot be read: shown as not in force, people added, the provider put right", async () => {
      tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: "not-a-secret" };
      lib.gov.invalidateTenantCache();
      const gil = sessionOf("gil@hooli.test");
      const view = (await rulesOf(gil, "hooli")).json;
      assert.deepEqual([view.requireSso, view.requireSsoInForce], [true, false], "saved on, and not in force");
      const added = await addMember(gil, "hooli", { email: "zed@hooli.test", firstname: "Zed", lastname: "Hooli", roleId: 2 });
      assert.equal(added.status, 200, "passwords work, so a person added with one can sign in: " + JSON.stringify(added.json));
      // the repair is not refused as a change of a provider that is required
      const fixed = await setProvider(gil, "hooli", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId, clientSecret: "idp-secret" });
      assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
      assert.equal(tenantRow("hooli").sso.requireSso, false, "what was saved on does not come back by itself");
      assert.equal(actionsOf("sso_require_disable").length, 1);
    });

    it("does not hold the last person back while the provider cannot run: passwords work, so there is nothing for the guard to keep", async () => {
      // gil's own sign-in used the settings as they are now (a secret that cannot be read): with a provider that ran, he would count
      tenantRow("hooli").sso = { ...SSO, requireSso: true, clientSecretEnc: "not-a-secret" };
      credentials[1].provedWith = proofFor("hooli", tenantRow("hooli").sso);
      lib.gov.invalidateTenantCache();
      const gone = await removeMember(sessionOf("gil@hooli.test"), "hooli", "gil@hooli.test");
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
      assert.deepEqual(tenantRow("hooli").adminEmails, ["pam@hooli.test"]);
    });

    it("drops a requirement saved while the provider was off, so it cannot come back with nobody able to sign in", async () => {
      // somebody switched the provider off by hand, in the tenant record: the requirement sleeps (passwords work)
      tenantRow("hooli").sso = { ...SSO, enabled: false, requireSso: true };
      lib.gov.invalidateTenantCache();
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200);
      // then an administrator switches the provider back on
      const r = await setProvider(sessionOf("pam@hooli.test"), "hooli", { enabled: true, issuerUrl: SSO.issuerUrl, clientId: SSO.clientId });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(tenantRow("hooli").sso.requireSso, false, "it did not wake up by itself");
      assert.equal(actionsOf("sso_require_disable").length, 1);
      assert.equal((await passwordSignIn("pam@hooli.test", "pam-password")).status, 200);
    });

    it("does not add a person with a password while it is required: they could not sign in", async () => {
      const gil = sessionOf("gil@hooli.test");
      const before = accounts.length;
      const r = await addMember(gil, "hooli", { email: "zed@hooli.test", firstname: "Zed", lastname: "Hooli", roleId: 2 });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.error, MESSAGES.addWhileRequired);
      assert.equal(accounts.length, before, "no account was made");
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test", "pam@hooli.test"], "and nobody was put on the roster");
      assert.equal(actionsOf("create_user").length, 0);
      assert.ok(!accountOf("zed@hooli.test"));
    });

    it("adds people while nothing is required, while the requirement is saved but not in force, and once it is turned off", async () => {
      const lea = sessionOf("lea@acme.test");
      const plain = await addMember(lea, "acme", { email: "zed@acme.test", firstname: "Zed", lastname: "Acme", roleId: 2 });
      assert.equal(plain.status, 200, JSON.stringify(plain.json));
      assert.ok(accountOf("zed@acme.test"));
      assert.ok(tenantRow("acme").adminEmails.includes("zed@acme.test"));
      // the provider switched off by hand, in the record: the requirement sleeps, and people are added
      tenantRow("hooli").sso = { ...SSO, enabled: false, requireSso: true };
      lib.gov.invalidateTenantCache();
      const sleeping = await addMember(sessionOf("pam@hooli.test"), "hooli", { email: "yan@hooli.test", firstname: "Yan", lastname: "Hooli", roleId: 2 });
      assert.equal(sleeping.status, 200, JSON.stringify(sleeping.json));
      // and when it is switched back on and required, then turned off, adding works again
      tenantRow("hooli").sso = { ...SSO, requireSso: true };
      lib.gov.invalidateTenantCache();
      const gil = sessionOf("gil@hooli.test");
      assert.equal((await addMember(gil, "hooli", { email: "xia@hooli.test", firstname: "Xia", lastname: "Hooli", roleId: 2 })).status, 409);
      assert.equal((await setRules(gil, "hooli", { requireSso: false })).status, 200);
      assert.equal((await addMember(gil, "hooli", { email: "xia@hooli.test", firstname: "Xia", lastname: "Hooli", roleId: 2 })).status, 200);
    });

    it("does not remove the last person who can sign in with single sign-on while it is required", async () => {
      const pam = sessionOf("pam@hooli.test");
      const r = await removeMember(pam, "hooli", "gil@hooli.test");
      assert.equal(r.status, 409);
      assert.equal(r.json.error, MESSAGES.lastSsoMember);
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test", "pam@hooli.test"]);
    });

    it("removes someone else, and removes anyone once another has a single sign-on account", async () => {
      const gil = sessionOf("gil@hooli.test");
      const pamGone = await removeMember(gil, "hooli", "pam@hooli.test");
      assert.equal(pamGone.status, 200, JSON.stringify(pamGone.json));
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test"]);
      // a second administrator with a single sign-on account makes the first one removable
      tenantRow("hooli").adminEmails.push("dee@hooli.test");
      accounts.push({ id: 49, email: "dee@hooli.test", password: "machine-dee", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 8, documentId: "c-dee", adminEmail: "dee@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "49", provedWith: proofFor("hooli") });
      lib.gov.invalidateTenantCache();
      const gone = await removeMember(sessionOf("gil@hooli.test"), "hooli", "gil@hooli.test");
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
    });

    it("counts only administrators as the people it must leave: an Author the provider made can sign in and change nothing", async () => {
      // gil, the one administrator with a single sign-on account, and eve: an Author the provider made (lowest role), signed in
      tenantRow("hooli").adminEmails.push("eve@hooli.test");
      accounts.push({ id: 50, email: "eve@hooli.test", password: "machine-eve", isActive: true, roles: [ROLES[2]] });
      credentials.push({ id: 9, documentId: "c-eve", adminEmail: "eve@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "50", provedWith: proofFor("hooli") });
      lib.gov.invalidateTenantCache();
      const blocked = await removeMember(sessionOf("pam@hooli.test"), "hooli", "gil@hooli.test");
      assert.equal(blocked.status, 409, "eve can sign in, but cannot turn the requirement off or change the provider");
      assert.equal(blocked.json.error, MESSAGES.lastSsoMember);
      // an Editor with a custom role is no administrator either
      tenantRow("hooli").adminEmails.push("fay@hooli.test");
      tenantRow("hooli").customRoleAssignments = { "fay@hooli.test": "reviewer" };
      accounts.push({ id: 51, email: "fay@hooli.test", password: "machine-fay", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 10, documentId: "c-fay", adminEmail: "fay@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "51", provedWith: proofFor("hooli") });
      lib.gov.invalidateTenantCache();
      assert.equal((await removeMember(sessionOf("pam@hooli.test"), "hooli", "gil@hooli.test")).status, 409);
      // a second administrator is what makes it removable
      tenantRow("hooli").adminEmails.push("dee@hooli.test");
      accounts.push({ id: 49, email: "dee@hooli.test", password: "machine-dee", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 8, documentId: "c-dee", adminEmail: "dee@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "49", provedWith: proofFor("hooli") });
      lib.gov.invalidateTenantCache();
      const gone = await removeMember(sessionOf("pam@hooli.test"), "hooli", "gil@hooli.test");
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
    });

    it("forgets a person's single sign-on record with their account, and keeps both while another workspace lists them", async () => {
      const lea = sessionOf("lea@acme.test");
      // dee: made by acme's single sign-on, on its roster only
      tenantRow("acme").adminEmails.push("dee@acme.test");
      accounts.push({ id: 49, email: "dee@acme.test", password: "machine-dee", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 8, documentId: "c-dee", adminEmail: "dee@acme.test", tenantKey: "acme", passwordEnc: "x", strapiUserId: "49" });
      // eve: on two rosters
      tenantRow("acme").adminEmails.push("eve@acme.test");
      tenantRow("globex").adminEmails.push("eve@acme.test");
      accounts.push({ id: 50, email: "eve@acme.test", password: "machine-eve", isActive: true, roles: [ROLES[1]] });
      credentials.push({ id: 9, documentId: "c-eve", adminEmail: "eve@acme.test", tenantKey: "acme", passwordEnc: "x", strapiUserId: "50" });
      lib.gov.invalidateTenantCache();
      assert.equal((await removeMember(lea, "acme", "dee@acme.test")).status, 200);
      assert.ok(!accountOf("dee@acme.test"), "the account is gone");
      assert.ok(!credentials.some((c) => c.adminEmail === "dee@acme.test"), "and so is the record that said it was a single sign-on account");
      assert.equal((await removeMember(lea, "acme", "eve@acme.test")).status, 200);
      assert.ok(accountOf("eve@acme.test"), "globex still lists her: her account stays");
      assert.ok(credentials.some((c) => c.adminEmail === "eve@acme.test"), "and so does the record");
      assert.ok(credentials.some((c) => c.adminEmail === "lea@acme.test"), "nobody else's was touched");
    });

    /** hooli requires it, and gil is its one administrator who can sign in; `extra` is somebody else on its roster who may or may not count */
    const hooliWith = (email: string, account: Partial<Account> & { id: number }, record: object | null) => {
      tenantRow("hooli").adminEmails.push(email);
      accounts.push({ email, password: "machine", isActive: true, roles: [ROLES[1]], ...account });
      if (record) credentials.push({ id: 80 + account.id, documentId: "c-" + email, adminEmail: email, tenantKey: "hooli", passwordEnc: "x", strapiUserId: String(account.id), ...record });
      lib.gov.invalidateTenantCache();
    };
    const removeGil = () => removeMember(sessionOf("pam@hooli.test"), "hooli", "gil@hooli.test");

    it("does not count someone whose account is switched off, and counts them again when it is switched on", async () => {
      // the provider no longer lists dee: their account was switched off, and they stay on the roster
      hooliWith("dee@hooli.test", { id: 49, isActive: false }, { provedWith: proofFor("hooli") });
      const blocked = await removeGil();
      assert.equal(blocked.status, 409, "dee cannot sign in with hooli's provider");
      assert.equal(blocked.json.error, MESSAGES.lastSsoMember);
      accountOf("dee@hooli.test")!.isActive = true;
      const gone = await removeGil();
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
    });

    it("counts someone another workspace made the record of only once they have signed in through this workspace's provider", async () => {
      // kim: her record was made by "elsewhere"; hooli lists her as an administrator
      const kim = credentials.find((c) => c.adminEmail === "kim@elsewhere.test");
      kim.provedWith = proofFor("elsewhere");
      tenantRow("hooli").adminEmails.push("kim@elsewhere.test");
      lib.gov.invalidateTenantCache();
      assert.equal((await removeGil()).status, 409, "hooli's provider has not been seen to let her in");
      assert.ok((await lib.gov.ssoLogin("hooli", "kim@elsewhere.test")).token);
      const gone = await removeGil();
      assert.equal(gone.status, 200, JSON.stringify(gone.json));
    });

    it("does not count a proof for settings the provider no longer has, a record of an account that was made again, or one whose account is gone", async () => {
      hooliWith("dee@hooli.test", { id: 49 }, { provedWith: proofFor("hooli", { ...SSO, clientId: "an-older-client" }) }); // the provider changed after dee signed in
      hooliWith("zed@hooli.test", { id: 52 }, { provedWith: proofFor("hooli"), strapiUserId: "9" }); // the record names another account than zed's
      tenantRow("hooli").adminEmails.push("ghost@hooli.test"); // an account deleted in the engine's own admin; the record stayed
      credentials.push({ id: 90, documentId: "c-ghost", adminEmail: "ghost@hooli.test", tenantKey: "hooli", passwordEnc: "x", strapiUserId: "60", provedWith: proofFor("hooli") });
      lib.gov.invalidateTenantCache();
      const blocked = await removeGil();
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.error, MESSAGES.lastSsoMember);
      // and the one who does count makes the first removable
      hooliWith("fay@hooli.test", { id: 51 }, { provedWith: proofFor("hooli") });
      assert.equal((await removeGil()).status, 200);
    });

    it("keeps counting someone whose sign-in was long ago: nobody stops counting because a day went by", async () => {
      credentials[1].provedWith = proofFor("hooli", SSO, Date.now() - 400 * 24 * HOUR); // gil, a year and more ago
      const blocked = await removeGil();
      assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
      assert.equal(blocked.json.error, MESSAGES.lastSsoMember);
      // and the same old proof does not let him turn the requirement on again: that one asks for a recent sign-in
      assert.deepEqual((await rulesOf(sessionOf("gil@hooli.test"), "hooli")).json.mayRequire, { ok: false, reason: "provider_untested" });
    });

    it("asks about the person who is leaving first: taking off somebody who does not count is never refused, whoever else is left", async () => {
      // gil's own sign-in no longer shows the provider works (it was changed since), so nobody counts; pam only has a password
      credentials[1].provedWith = proofFor("hooli", { ...SSO, clientId: "an-older-client" });
      const gil = sessionOf("gil@hooli.test");
      const pamGone = await removeMember(gil, "hooli", "pam@hooli.test");
      assert.equal(pamGone.status, 200, JSON.stringify(pamGone.json));
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test"]);
    });

    it("says that the records cannot be read, rather than that this is the last person, when they cannot", async () => {
      const pam = sessionOf("pam@hooli.test");
      assert.equal((await rulesOf(pam, "hooli")).status, 200, "the workspace list is read, and held for half a minute");
      const state = (globalThis as any).__webxScheduler; // the scheduler's token, held once per process
      const held = { ...state.strapi };
      state.strapi = { at: 0, token: null, refresh: null };
      accountOf("scheduler@webx.test")!.password = "changed"; // its sign-in fails: no credential to read the records with
      try {
        const r = await removeMember(pam, "hooli", "gil@hooli.test");
        assert.equal(r.status, 503, JSON.stringify(r.json));
        assert.equal(r.json.error, MESSAGES.recordsUnreadable);
      } finally {
        state.strapi = held;
        accountOf("scheduler@webx.test")!.password = "scheduler-password";
      }
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test", "pam@hooli.test"], "nobody was removed");
    });

    it("says the same when the engine's list of records does not answer", async () => {
      const pam = sessionOf("pam@hooli.test");
      assert.equal((await rulesOf(pam, "hooli")).status, 200);
      credentialsDown = true;
      const r = await removeMember(pam, "hooli", "gil@hooli.test");
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(r.json.error, MESSAGES.recordsUnreadable);
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test", "pam@hooli.test"]);
    });

    it("says the same when the engine's list of accounts does not answer", async () => {
      const pam = sessionOf("pam@hooli.test");
      assert.equal((await rulesOf(pam, "hooli")).status, 200);
      usersDown = true;
      const r = await removeMember(pam, "hooli", "gil@hooli.test");
      assert.equal(r.status, 503, JSON.stringify(r.json));
      assert.equal(r.json.error, MESSAGES.recordsUnreadable);
      assert.deepEqual(tenantRow("hooli").adminEmails, ["gil@hooli.test", "pam@hooli.test"]);
    });

    it("removes anyone while nothing is required", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await removeMember(lea, "acme", "ann@acme.test")).status, 200);
      assert.equal((await removeMember(lea, "acme", "lea@acme.test")).status, 200, "nothing here stops a workspace's last person but what always did");
    });

    it("keeps the person who turned it on able to sign in, and everybody else out, until it is turned off", async () => {
      const lea = sessionOf("lea@acme.test");
      assert.equal((await setRules(lea, "acme", { requireSso: true })).status, 200);
      assert.equal((await passwordSignIn("lea@acme.test", "machine-lea")).status, 403, "their password is a machine's: they use the provider");
      assert.ok((await lib.gov.ssoLogin("acme", "lea@acme.test")).token);
      assert.equal((await setRules(lea, "acme", { requireSso: false })).status, 200);
      assert.equal((await passwordSignIn("ann@acme.test", "ann-password")).status, 200);
    });
  });
});
