// Administrators only, in every workspace: what a workspace pays for (the plan, cancelling and resuming, the payment method, the invoices),
// how its agent is set, whether it requires a second factor, and whose jobs and schedules a person sees and controls. The same notion of "administrator" as adding people,
// removing them and the provider (lib/cms/signOnRules.ts mayChangeSignOnRules, which governance.ts asks for each): a person with no custom
// role and at least the engine's Editor role, an operator, and, where webx-control keeps the people, whoever webx-control says manages the
// workspace (D22). Until 15 Dec 2026 any member of a workspace that signs in the old way could change its plan and its agent, and saw every
// job and schedule in it.
//
// Called as made-up people of made-up workspaces, as the route handlers themselves are called, in this process, against an engine faked by
// tables of rows (tests/helpers/fake-engine.ts), a control plane faked beside it and Stripe's client with its calls replaced by ones that
// are written down: nothing here reaches a network or a key.
//   acme    signs in the old way: ann (an administrator: Editor), abe and bea (Authors), cat (an Editor under a custom role), ops (an
//           operator who is on the roster), root (an operator on no roster)
//   globex  signs in the old way: nan (Editor), gus (an Author)
//   initech webx-control keeps its people ("both"): ida signs in with the engine's own sign-in (an Editor), and so does opsi (an operator
//           who is on the roster); iris (admin), ike (editor), ian (author) and ivo (a super admin) have sessions webx-control made
//   hooli   webx-control cannot be asked what mode it is in: hank
//   umbrella signs in the old way and is made only of Authors: uma
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
// the helper first: it gives Next's stores the AsyncLocalStorage they need as they load, which `next/server` would otherwise load without
import { ACCOUNTS, CONTROL, STRAPI, STUDIO, asJob, asMember, controlMember, governance, installFakeControl, installFakeEngine, onFetch, removeFakeControl, removeFakeEngine, resetWorld, seen, world } from "./helpers/fake-engine";
import { NextRequest } from "next/server";
import { DICT } from "../lib/i18n";

// lib/config.ts reads these when it first loads (installFakeEngine imports it), so they are set before
process.env.STRIPE_SECRET_KEY = "sk_test_admin_only";
process.env.STRIPE_PRICE_ID_PRO = "price_admin_only";

const TENANT = "api::tenant.tenant", JOB = "api::agent-job.agent-job", SCHEDULE = "api::agent-schedule.agent-schedule", AUDIT = "api::audit-log.audit-log";
const AUTHOR = ACCOUNTS.abe.roles, EDITOR = ACCOUNTS.ann.roles, SUPER = ACCOUNTS.root.roles;
ACCOUNTS.bea = { id: 43, email: "bea@acme.test", isActive: true, roles: AUTHOR };
ACCOUNTS.cat = { id: 44, email: "cat@acme.test", isActive: true, roles: EDITOR };
ACCOUNTS.ops = { id: 46, email: "ops@acme.test", isActive: true, roles: SUPER };
ACCOUNTS.gus = { id: 48, email: "gus@globex.test", isActive: true, roles: AUTHOR };
ACCOUNTS.ida = { id: 50, email: "ida@initech.test", isActive: true, roles: EDITOR };
ACCOUNTS.hank = { id: 51, email: "hank@hooli.test", isActive: true, roles: EDITOR };
ACCOUNTS.opsi = { id: 52, email: "ops@initech.test", isActive: true, roles: SUPER };
ACCOUNTS.uma = { id: 53, email: "uma@umbrella.test", isActive: true, roles: AUTHOR };

// ---- Stripe, with its calls written down ---------------------------------------------------------------------------------------------
type StripeCall = { fn: string; args: any[] };
const stripeCalls: StripeCall[] = [];
const stripeDid = (fn: string) => stripeCalls.filter((c) => c.fn === fn);
// ---- the engine's internal endpoint that a job's owner, or an administrator, controls it through -------------------------------------
const controlled: { documentId: string; action: string }[] = [];

let R: Record<string, any>;
before(async () => {
  await installFakeEngine();
  const s = (await import("../lib/stripe")).stripe() as any;
  const note = (fn: string, answer: (args: any[]) => unknown) => async (...args: any[]) => { stripeCalls.push({ fn, args }); return answer(args); };
  s.subscriptions.update = note("subscriptions.update", (a) => ({ cancel_at_period_end: Boolean(a[1]?.cancel_at_period_end) }));
  s.subscriptions.retrieve = note("subscriptions.retrieve", () => ({ cancel_at_period_end: false, current_period_end: 1893456000 }));
  s.checkout.sessions.create = note("checkout.sessions.create", () => ({ url: "https://checkout.test/session" }));
  s.paymentMethods.attach = note("paymentMethods.attach", () => ({}));
  s.customers.update = note("customers.update", () => ({}));
  s.setupIntents.create = note("setupIntents.create", () => ({ client_secret: "seti_secret_test" }));
  s.invoices.list = note("invoices.list", () => ({ data: [{ id: "in_1", amount_paid: 7900, currency: "usd", status: "paid", created: 1893456000, invoice_pdf: "https://pdf.test/in_1" }] }));
  R = {
    cancel: await import("../app/api/billing/cancel/route"),
    checkout: await import("../app/api/billing/checkout/route"),
    payment: await import("../app/api/billing/payment-method/route"),
    intent: await import("../app/api/billing/setup-intent/route"),
    invoices: await import("../app/api/billing/invoices/route"),
    subscription: await import("../app/api/billing/subscription/route"),
    policy: await import("../app/api/agent/policy/route"),
    status: await import("../app/api/agent/status/route"),
    security: await import("../app/api/cms/security/route"),
    jobs: await import("../app/api/agent/jobs/route"),
    summary: await import("../app/api/agent/jobs/summary/route"),
    job: await import("../app/api/agent/jobs/[id]/route"),
    events: await import("../app/api/agent/jobs/[id]/events/route"),
    act: await import("../app/api/agent/jobs/[id]/[action]/route"),
    schedules: await import("../app/api/agent/schedules/route"),
    schedule: await import("../app/api/agent/schedules/[id]/route"),
    run: await import("../app/api/agent/schedules/[id]/run/route"),
  };
});
after(removeFakeEngine);

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const workspaceSettings = (tenantKey: string) => ({
  data: { tenantKey, mode: "both", issuer: null, clientId: null, hasClientSecret: false, allowJit: false, jitRole: null, requireVerifiedEmail: false, mfaRequired: false, mfaRequiredAt: null, acceptIdpMfa: false },
});
const job = (documentId: string, owner: string, tenantKey: string, extra: Record<string, unknown> = {}) => ({
  documentId, tenantKey, ownerEmail: owner, runState: "running", title: "Job " + documentId, createdAt: "2026-12-1" + (documentId.length % 9) + "T10:00:00.000Z",
  events: [{ seq: 1, kind: "progress" }, { seq: 2, kind: "progress" }], leaseToken: "secret-lease", checkpoint: { note: "kept" }, ...extra,
});
const schedule = (documentId: string, owner: string, tenantKey: string) => ({
  documentId, tenantKey, ownerEmail: owner, name: "Schedule " + documentId, template: "audit_all", params: {}, lang: "en", recurrence: { kind: "daily", at: "09:00" },
  enabled: true, runSeq: 0, consecutiveFailures: 0, createdAt: "2026-12-10T10:00:00.000Z", nextRunAt: "2026-12-16T09:00:00.000Z", policySnapshot: { level: "draft" },
});

beforeEach(() => {
  resetWorld();
  stripeCalls.length = 0;
  controlled.length = 0;
  const [acme, globex] = world.tenants;
  Object.assign(acme, {
    adminEmails: ["ann@acme.test", "abe@acme.test", "bea@acme.test", "cat@acme.test", "ops@acme.test"], customRoleAssignments: { "cat@acme.test": "reviewer" },
    plan: "pro", stripeCustomerId: "cus_acme", stripeSubscriptionId: "sub_acme", features: { agent: { level: "read", background: true, schedules: true } },
  });
  Object.assign(globex, { adminEmails: ["nan@globex.test", "gus@globex.test"], plan: "pro", stripeCustomerId: "cus_globex", stripeSubscriptionId: "sub_globex", features: { agent: { level: "read", background: true, schedules: true } } });
  world.tenants.push(
    { id: 3, documentId: "t-initech", key: "initech", name: "INITECH Agency", engine: "strapi", plan: "pro", adminEmails: ["ida@initech.test", "ops@initech.test"], stripeCustomerId: "cus_initech", stripeSubscriptionId: "sub_initech", features: { agent: { level: "read", background: true, schedules: true } } },
    { id: 4, documentId: "t-hooli", key: "hooli", name: "HOOLI Agency", engine: "strapi", plan: "pro", adminEmails: ["hank@hooli.test"], stripeCustomerId: "cus_hooli", stripeSubscriptionId: "sub_hooli", features: { agent: { level: "read", background: true, schedules: true } } },
  );
  world.tenants.push({ id: 5, documentId: "t-umbrella", key: "umbrella", name: "UMBRELLA Agency", engine: "strapi", plan: "pro", adminEmails: ["uma@umbrella.test"], stripeCustomerId: "cus_umbrella", stripeSubscriptionId: "sub_umbrella", features: { agent: { level: "read", background: true, schedules: true } } });
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  world.tables[JOB] = [
    job("job-abe", "abe@acme.test", "acme"),
    job("job-bea", "bea@acme.test", "acme", { runState: "paused", stateReason: "needs_input" }),
    job("job-cat", "cat@acme.test", "acme", { runState: "failed", finishedAt: recent }),
    job("job-ann", "ann@acme.test", "acme"),
    job("job-nan", "nan@globex.test", "globex"),
    job("job-gus", "gus@globex.test", "globex"),
    job("job-ida", "ida@initech.test", "initech"),
    job("job-iris", "iris@initech.test", "initech"),
    job("job-ike", "ike@initech.test", "initech"),
    job("job-ian", "ian@initech.test", "initech"),
    job("job-hank", "hank@hooli.test", "hooli"),
    job("job-hal", "hal@hooli.test", "hooli"),
    job("job-uma", "uma@umbrella.test", "umbrella"),
  ];
  world.tables[SCHEDULE] = [
    schedule("sch-abe", "abe@acme.test", "acme"), schedule("sch-bea", "bea@acme.test", "acme"), schedule("sch-ann", "ann@acme.test", "acme"),
    schedule("sch-nan", "nan@globex.test", "globex"),
  ];
  world.tables[AUDIT] = [];
  onFetch(STRAPI + "/api/internal/agent-jobs/control", (_url, init) => {
    const body = JSON.parse(String(init?.body));
    controlled.push({ documentId: body.documentId, action: body.action });
    return json({ ok: true, job: { documentId: body.documentId, runState: "cancelled", stateReason: null } });
  });
  onFetch(CONTROL + "/internal/tenants/initech/settings", () => json(workspaceSettings("initech")));
  onFetch(CONTROL + "/internal/tenants/hooli/settings", () => json({ error: { message: "webx-control is down" } }, 500));
  installFakeControl();
  controlMember("iris", { email: "iris@initech.test", tenantKey: "initech", role: "admin" });
  controlMember("ike", { email: "ike@initech.test", tenantKey: "initech", role: "editor" });
  controlMember("ian", { email: "ian@initech.test", tenantKey: "initech", role: "author" });
  controlMember("ivo", { email: "ivo@webx.test", tenantKey: "initech", role: "admin", superAdmin: true });
});
afterEach(removeFakeControl);

// ---- calling the real route handlers -------------------------------------------------------------------------------------------------
type Answer = { status: number; json: any };
async function run(who: string, make: () => Promise<Response>): Promise<Answer> {
  const res = await asMember(who, make);
  return { status: res.status, json: await res.json().catch(() => null) };
}
const request = (method: string, p: string, body?: unknown) => new NextRequest(STUDIO + p, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) });

const billing = {
  cancel: (who: string, resume = false) => run(who, () => R.cancel.POST(request("POST", "/api/billing/cancel", { resume }))),
  checkout: (who: string) => run(who, () => R.checkout.POST(request("POST", "/api/billing/checkout", { plan: "pro" }))),
  payment: (who: string) => run(who, () => R.payment.POST(request("POST", "/api/billing/payment-method", { paymentMethodId: "pm_test_1" }))),
  intent: (who: string) => run(who, () => R.intent.POST(request("POST", "/api/billing/setup-intent"))),
  invoices: (who: string) => run(who, () => R.invoices.GET(request("GET", "/api/billing/invoices"))),
  subscription: (who: string) => run(who, () => R.subscription.GET(request("GET", "/api/billing/subscription"))),
};
const agent = {
  get: (who: string, tenant = "acme") => run(who, () => R.policy.GET(request("GET", `/api/agent/policy?tenant=${tenant}`))),
  put: (who: string, body: unknown, tenant = "acme") => run(who, () => R.policy.PUT(request("PUT", `/api/agent/policy?tenant=${tenant}`, body))),
  status: (who: string) => run(who, () => R.status.GET()),
};
const jobs = {
  list: (who: string) => run(who, () => R.jobs.GET()),
  summary: (who: string) => run(who, () => R.summary.GET()),
  get: (who: string, id: string) => run(who, () => R.job.GET(request("GET", `/api/agent/jobs/${id}`), params({ id }))),
  events: (who: string, id: string) => run(who, () => R.events.GET(request("GET", `/api/agent/jobs/${id}/events?after=0`), params({ id }))),
  act: (who: string, id: string, action: string) => run(who, () => R.act.POST(request("POST", `/api/agent/jobs/${id}/${action}`, {}), params({ id, action }))),
};
const schedules = {
  list: (who: string) => run(who, () => R.schedules.GET()),
  put: (who: string, id: string, body: unknown) => run(who, () => R.schedule.PUT(request("PUT", `/api/agent/schedules/${id}`, body), params({ id }))),
  del: (who: string, id: string) => run(who, () => R.schedule.DELETE(request("DELETE", `/api/agent/schedules/${id}`), params({ id }))),
  run: (who: string, id: string) => run(who, () => R.run.POST(request("POST", `/api/agent/schedules/${id}/run`), params({ id }))),
};
const idsOf = (a: Answer): string[] => (Array.isArray(a.json) ? a.json : []).map((r: any) => r.documentId).sort();
const audited = (action: string) => (world.tables[AUDIT] ?? []).filter((r) => r.action === action);
const tenantWrites = () => seen.filter((c) => c.method !== "GET" && c.path.includes("collection-types/" + TENANT));
const row = (uid: string, id: string) => (world.tables[uid] ?? []).find((r) => r.documentId === id);

/** Those who may change what a workspace pays for and how its agent is set, and those who may not, in each workspace. */
const ACME_MAY = ["ann", "ops"];
const ACME_MAY_NOT = ["abe", "bea", "cat"];
const NOT_ADMIN = /Only a workspace administrator can /;

// ---- billing ---------------------------------------------------------------------------------------------------------------------------
describe("billing: what a workspace pays for is its administrators'", () => {
  it("refuses every action that changes it to a member who is not one, says so in one sentence, and asks Stripe nothing", async () => {
    for (const who of ACME_MAY_NOT) {
      const refusals: [string, Answer, RegExp][] = [
        ["cancel", await billing.cancel(who), /cancel or resume the subscription/],
        ["resume", await billing.cancel(who, true), /cancel or resume the subscription/],
        ["checkout", await billing.checkout(who), /change the plan/],
        ["payment method", await billing.payment(who), /change the payment method/],
        ["setup intent", await billing.intent(who), /change the payment method/],
      ];
      for (const [name, a, what] of refusals) {
        assert.equal(a.status, 403, `${who} ${name}: ${JSON.stringify(a.json)}`);
        assert.match(a.json.error, NOT_ADMIN, `${who} ${name}`);
        assert.match(a.json.error, what, `${who} ${name}`);
      }
    }
    assert.deepEqual(stripeCalls, [], "no call reached Stripe");
  });

  it("refuses the invoices too: what the workspace paid is not a member's to read", async () => {
    for (const who of ACME_MAY_NOT) {
      const a = await billing.invoices(who);
      assert.equal(a.status, 403, who);
      assert.match(a.json.error, /Only a workspace administrator can see the invoices\./);
      assert.equal(a.json.invoices, undefined, "no invoice leaves with the refusal");
    }
    assert.deepEqual(stripeCalls, []);
  });

  it("lets an administrator, and an operator on the roster, do each of them, for their own workspace's customer and subscription only", async () => {
    for (const who of ACME_MAY) {
      stripeCalls.length = 0;
      assert.deepEqual((await billing.cancel(who)).json, { ok: true, cancelAtPeriodEnd: true }, who);
      assert.deepEqual((await billing.cancel(who, true)).json, { ok: true, cancelAtPeriodEnd: false }, who);
      const checkout = await billing.checkout(who);
      assert.equal(checkout.status, 200, `${who}: ${JSON.stringify(checkout.json)}`);
      assert.equal(checkout.json.url, "https://checkout.test/session");
      assert.equal((await billing.payment(who)).status, 200, who);
      assert.equal((await billing.intent(who)).json.clientSecret, "seti_secret_test", who);
      const invoices = await billing.invoices(who);
      assert.equal(invoices.status, 200, who);
      assert.equal(invoices.json.invoices.length, 1);
      assert.equal(invoices.json.invoices[0].pdfUrl, "https://pdf.test/in_1");
      assert.deepEqual(stripeDid("subscriptions.update").map((c) => [c.args[0], c.args[1]]), [["sub_acme", { cancel_at_period_end: true }], ["sub_acme", { cancel_at_period_end: false }]], who);
      assert.equal(stripeDid("checkout.sessions.create")[0].args[0].customer, "cus_acme", who);
      assert.deepEqual(stripeDid("checkout.sessions.create")[0].args[0].metadata, { tenantKey: "acme" }, who);
      assert.deepEqual(stripeDid("paymentMethods.attach")[0].args, ["pm_test_1", { customer: "cus_acme" }], who);
      assert.equal(stripeDid("setupIntents.create")[0].args[0].customer, "cus_acme", who);
      assert.equal(stripeDid("invoices.list")[0].args[0].customer, "cus_acme", who);
    }
    // another workspace's administrator reaches their own customer and nobody else's: the routes take no workspace from the caller
    stripeCalls.length = 0;
    assert.equal((await billing.cancel("nan")).status, 200);
    assert.equal(stripeDid("subscriptions.update")[0].args[0], "sub_globex");
  });

  it("does not turn an operator on no roster away at the door: they get what they always got, and no workspace's customer is touched", async () => {
    const cancel = await billing.cancel("root");
    assert.equal(cancel.status, 400, "past the administrators' check, to what it said before: no subscription of theirs to cancel");
    assert.match(cancel.json.error, /No active subscription/);
    assert.equal((await billing.payment("root")).status, 400);
    assert.equal((await billing.intent("root")).status, 400);
    assert.equal((await billing.checkout("root")).status, 403, "and checkout still says there is no workspace to bill");
    assert.match((await billing.checkout("root")).json.error, /No workspace to bill/);
    assert.deepEqual((await billing.invoices("root")).json, { invoices: [] });
    assert.deepEqual(stripeCalls, []);
  });

  it("keeps the renewal date every member's to read, and tells each whether they may change it, by the checks the actions make", async () => {
    const may: Record<string, boolean> = { ann: true, ops: true, abe: false, bea: false, cat: false };
    for (const [who, expected] of Object.entries(may)) {
      const s = await billing.subscription(who);
      assert.equal(s.status, 200, who);
      assert.deepEqual(s.json, { subscription: { cancelAtPeriodEnd: false, currentPeriodEnd: "2030-01-01T00:00:00.000Z" }, mayChange: expected }, who);
    }
    assert.ok(stripeDid("subscriptions.retrieve").every((c) => c.args[0] === "sub_acme"));
    // the operator on no roster has no workspace, and may
    assert.deepEqual((await billing.subscription("root")).json, { subscription: null, mayChange: true });
    // and what a screen is told is what the action then answers: never an offer that could only be refused, never a refusal not offered
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT]) {
      const offered = (await billing.subscription(who)).json.mayChange;
      assert.equal(offered, (await billing.cancel(who)).status !== 403, who);
      assert.equal(offered, (await billing.invoices(who)).status !== 403, who);
    }
  });

  it("answers as before while billing is not configured, whoever asks: the check comes after the switch, not before it", async () => {
    const was = process.env.WEBX_PLAN_LIMITS;
    process.env.WEBX_PLAN_LIMITS = "off";
    try {
      for (const call of [billing.cancel, billing.checkout, billing.payment, billing.intent, billing.invoices, billing.subscription] as ((who: string) => Promise<Answer>)[]) {
        const member = await call("abe"), admin = await call("ann");
        assert.deepEqual(member, admin, `${call.name}: the same answer for a member and an administrator`);
        assert.ok([200, 503].includes(admin.status), String(admin.status));
      }
      assert.deepEqual((await billing.subscription("abe")).json, { subscription: null }, "and no word of who may");
      assert.equal((await billing.cancel("abe")).status, 503);
    } finally {
      if (was === undefined) delete process.env.WEBX_PLAN_LIMITS; else process.env.WEBX_PLAN_LIMITS = was;
    }
    assert.deepEqual(stripeCalls, []);
  });

  it("is never a background job's, though the person who started it is an administrator: the check itself refuses a job", async () => {
    const ann = { email: "ann@acme.test", isSuperAdmin: false, roles: ["Editor"] } as any;
    await assert.rejects(
      asJob("ann", "acme", () => governance().assertBillingAdministrator(ann, world.tenants[0] as any, "cancel or resume the subscription")),
      /Background jobs cannot cancel or resume the subscription\./,
    );
    await asMember("ann", () => governance().assertBillingAdministrator(ann, world.tenants[0] as any, "cancel or resume the subscription"));
  });

  it("answers nobody who is signed out", async () => {
    for (const call of [billing.cancel, billing.checkout, billing.payment, billing.intent, billing.invoices, billing.subscription] as ((who: string) => Promise<Answer>)[]) {
      assert.equal((await call("nobody")).status, 401, call.name);
    }
    assert.deepEqual(stripeCalls, []);
  });

  describe("in a workspace whose people webx-control keeps", () => {
    it("is for the session webx-control made of an administrator, or of a super admin, and no one else's", async () => {
      for (const who of ["iris", "ivo"]) {
        stripeCalls.length = 0;
        assert.equal((await billing.cancel(who)).status, 200, who);
        assert.equal(stripeDid("subscriptions.update")[0].args[0], "sub_initech", who);
        assert.equal((await billing.invoices(who)).status, 200, who);
      }
      stripeCalls.length = 0;
      for (const who of ["ike", "ian"]) {
        for (const a of [await billing.cancel(who), await billing.checkout(who), await billing.payment(who), await billing.intent(who), await billing.invoices(who)]) {
          assert.equal(a.status, 403, `${who}: ${JSON.stringify(a.json)}`);
          assert.match(a.json.error, /Only an administrator of this workspace can /);
        }
      }
      assert.deepEqual(stripeCalls, []);
    });

    it("is never an engine sign-in's, whatever role it has there, an operator's on this roster included: the person is told to sign in with their organisation's account", async () => {
      for (const who of ["ida", "opsi"]) {
        for (const a of [await billing.cancel(who), await billing.checkout(who), await billing.payment(who), await billing.intent(who), await billing.invoices(who)]) {
          assert.equal(a.status, 403, `${who}: ${JSON.stringify(a.json)}`);
          assert.match(a.json.error, /sign in with your organisation's account to /);
        }
      }
      assert.deepEqual(stripeCalls, []);
    });

    it("tells each what they may, and why not: the role, or the way they signed in", async () => {
      assert.equal((await billing.subscription("iris")).json.mayChange, true);
      assert.equal((await billing.subscription("ivo")).json.mayChange, true);
      assert.deepEqual((await billing.subscription("ike")).json.mayChange, false);
      assert.equal((await billing.subscription("ike")).json.why, undefined, "a role that is too low is not a way of signing in");
      assert.equal((await billing.subscription("ian")).json.mayChange, false);
      const engine = await billing.subscription("ida");
      assert.equal(engine.json.mayChange, false);
      assert.equal(engine.json.why, "sign-in");
      const operator = await billing.subscription("opsi");
      assert.equal(operator.json.mayChange, false, "an operator on this roster who signed in with the engine's own password: the same");
      assert.equal(operator.json.why, "sign-in");
      assert.equal((await billing.subscription("ann")).json.why, undefined, "and a workspace that signs in the old way has no such word");
    });
  });

  describe("when webx-control cannot be asked what the workspace's mode is", () => {
    it("still gives the renewal date, with no word of who may (the screen then offers, and the server decides at the click), and changes nothing", async () => {
      const s = await billing.subscription("hank");
      assert.equal(s.status, 200);
      assert.equal(s.json.mayChange, undefined);
      assert.equal(s.json.subscription.currentPeriodEnd, "2030-01-01T00:00:00.000Z");
      for (const a of [await billing.cancel("hank"), await billing.checkout("hank"), await billing.payment("hank"), await billing.intent("hank"), await billing.invoices("hank")]) {
        assert.equal(a.status, 503, JSON.stringify(a.json));
      }
      assert.deepEqual(stripeDid("subscriptions.update"), []);
      assert.deepEqual(stripeDid("checkout.sessions.create"), []);
    });
  });
});

// ---- the agent's settings --------------------------------------------------------------------------------------------------------------
describe("the agent's settings are its workspace administrators'", () => {
  const NEXT = { level: "draft_submit", background: true, schedules: false, local: false, model: "m-test" };

  it("are readable by every member of the workspace, who is told whether they may change them", async () => {
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT]) {
      const a = await agent.get(who);
      assert.equal(a.status, 200, `${who}: ${JSON.stringify(a.json)}`);
      assert.equal(a.json.level, "read", who);
      assert.equal(a.json.background, true, who);
      assert.equal(a.json.mayChange, ACME_MAY.includes(who), who);
      assert.equal(a.json.why, undefined, who);
    }
    assert.equal((await agent.get("root")).json.mayChange, true, "an operator may");
  });

  it("refuses a change by a member who is not an administrator, and writes nothing: no setting, no audit row, no call to the workspace's row", async () => {
    for (const who of ACME_MAY_NOT) {
      const a = await agent.put(who, NEXT);
      assert.equal(a.status, 403, `${who}: ${JSON.stringify(a.json)}`);
      assert.match(a.json.error, /Only a workspace administrator can change the agent's settings\./, who);
    }
    assert.deepEqual(world.tenants[0].features, { agent: { level: "read", background: true, schedules: true } });
    assert.deepEqual(audited("agent_policy_update"), []);
    assert.deepEqual(tenantWrites(), []);
  });

  it("lets an administrator and an operator change them, audits it, and still refuses what is not a level", async () => {
    for (const who of [...ACME_MAY, "root"]) {
      world.tenants[0].features = { agent: { level: "read", background: true, schedules: true } };
      governance().invalidateTenantCache();
      const a = await agent.put(who, NEXT);
      assert.equal(a.status, 200, `${who}: ${JSON.stringify(a.json)}`);
      assert.deepEqual(world.tenants[0].features.agent, { level: "draft_submit", model: "m-test", local: false, background: true, schedules: false }, who);
    }
    assert.equal(audited("agent_policy_update").length, 3);
    assert.deepEqual(audited("agent_policy_update").map((r) => r.adminEmail).sort(), ["ann@acme.test", "ops@acme.test", "root@webx.test"]);
    const bad = await agent.put("ann", { level: "everything" });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /Invalid autonomy level/);
  });

  it("tells a member what they may by the very checks a change makes", async () => {
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT, "root"]) {
      const offered = (await agent.get(who)).json.mayChange;
      assert.equal(offered, (await agent.put(who, { level: "read", background: true, schedules: true })).status !== 403, who);
    }
  });

  it("keeps one workspace's administrator out of another's, for the read as for the change", async () => {
    assert.equal((await agent.put("nan", NEXT)).status, 403, "acme's settings are not globex's administrator's");
    assert.equal((await agent.get("nan")).status, 403);
    assert.equal((await agent.put("ann", NEXT, "globex")).status, 403);
    assert.deepEqual(tenantWrites(), []);
  });

  it("is never a background job's, whoever started it", async () => {
    await assert.rejects(asJob("ann", "acme", () => governance().saveAgentPolicy("acme", { level: "draft_submit" })), /^CmsError: Background jobs cannot |Background jobs cannot /);
    assert.deepEqual(tenantWrites(), []);
  });

  it("is told to the panel, with the settings the panel itself needs, which every member keeps", async () => {
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT]) {
      const s = await agent.status(who);
      assert.equal(s.status, 200, who);
      assert.equal(s.json.admin, ACME_MAY.includes(who), who);
      assert.equal(s.json.level, "read", who);
      assert.equal(s.json.background, true, `${who}: the Jobs tab and the indicator still know background jobs are on`);
    }
    assert.equal((await agent.status("root")).json.admin, true);
  });

  describe("in a workspace whose people webx-control keeps", () => {
    it("is changed by the session webx-control made of an administrator or of a super admin, and by no one else", async () => {
      for (const who of ["iris", "ivo"]) assert.equal((await agent.put(who, NEXT, "initech")).status, 200, who);
      for (const who of ["ike", "ian"]) {
        const a = await agent.put(who, NEXT, "initech");
        assert.equal(a.status, 403, who);
        assert.match(a.json.error, /Only an administrator of this workspace can change the agent's settings/);
      }
      const engine = await agent.put("ida", NEXT, "initech");
      assert.equal(engine.status, 403, "an engine sign-in, even an Editor's");
      assert.match(engine.json.error, /sign in with your organisation's account to change the agent's settings/);
      const operator = await agent.put("opsi", NEXT, "initech");
      assert.equal(operator.status, 403, "and an operator on this roster who signed in with the engine's own password");
      assert.match(operator.json.error, /sign in with your organisation's account to change the agent's settings/);
      assert.equal(audited("agent_policy_update").length, 2);
    });

    it("tells each what they may, and why not", async () => {
      assert.equal((await agent.get("iris", "initech")).json.mayChange, true);
      assert.equal((await agent.get("ivo", "initech")).json.mayChange, true);
      const ike = (await agent.get("ike", "initech")).json;
      assert.equal(ike.mayChange, false);
      assert.equal(ike.why, undefined);
      assert.equal((await agent.get("ian", "initech")).json.mayChange, false);
      const ida = (await agent.get("ida", "initech")).json;
      assert.equal(ida.mayChange, false);
      assert.equal(ida.why, "sign-in");
      assert.equal(ida.level, "read", "and they read the settings all the same");
      assert.equal((await agent.status("iris")).json.admin, true);
      assert.equal((await agent.status("ike")).json.admin, false);
      assert.equal((await agent.status("ida")).json.admin, false, "an engine sign-in is nobody's administrator where webx-control keeps the people");
      const opsi = (await agent.get("opsi", "initech")).json;
      assert.equal(opsi.mayChange, false);
      assert.equal(opsi.why, "sign-in");
      assert.equal((await agent.status("opsi")).json.admin, false, "an operator's too, where they are on the roster");
    });
  });

  describe("when webx-control cannot be asked what the workspace's mode is", () => {
    it("still reads, with no word of who may, and changes nothing", async () => {
      const g = await agent.get("hank", "hooli");
      assert.equal(g.status, 200);
      assert.equal(g.json.level, "read");
      assert.equal(g.json.mayChange, undefined);
      const p = await agent.put("hank", NEXT, "hooli");
      assert.equal(p.status, 503, JSON.stringify(p.json));
      assert.deepEqual(world.tenants[3].features, { agent: { level: "read", background: true, schedules: true } });
      assert.deepEqual(audited("agent_policy_update"), []);
    });

    it("takes nobody for an administrator meanwhile, the way the jobs have always been read: no link to the settings, and a person's own jobs", async () => {
      assert.equal((await agent.status("hank")).json.admin, false);
      assert.deepEqual(idsOf(await jobs.list("hank")), ["job-hank"]);
    });
  });
});

// ---- the second-factor requirement -------------------------------------------------------------------------------------------------------
const security = {
  get: (who: string) => run(who, () => R.security.GET()),
  put: (who: string, mfaRequired: boolean) => run(who, () => R.security.PUT(request("PUT", "/api/cms/security", { mfaRequired }))),
};
const securityOf = (key: string) => (world.tenants.find((t: any) => t.key === key) as any)?.features?.security;
const MFA_REFUSAL = /Only a workspace administrator can change whether the workspace requires a second factor\./;

describe("the second-factor requirement is a workspace administrator's", () => {
  it("is refused to a member who is not one, in one sentence, and nothing is saved or audited", async () => {
    for (const who of ACME_MAY_NOT) {
      for (const want of [true, false]) {
        const a = await security.put(who, want);
        assert.equal(a.status, 403, `${who}: ${JSON.stringify(a.json)}`);
        assert.match(a.json.error, MFA_REFUSAL, who);
      }
    }
    assert.deepEqual(tenantWrites(), []);
    assert.deepEqual(audited("security_mfa_require_enable"), []);
    assert.deepEqual(audited("security_mfa_require_disable"), []);
    assert.equal(securityOf("acme"), undefined);
  });

  it("keeps what an administrator required: a member who is not one cannot switch it off", async () => {
    const required = { mfaRequired: true, mfaRequiredAt: "2026-12-01T00:00:00.000Z" };
    Object.assign(world.tenants[0], { features: { ...(world.tenants[0] as any).features, security: required } });
    for (const who of ACME_MAY_NOT) assert.equal((await security.put(who, false)).status, 403, who);
    assert.deepEqual(securityOf("acme"), required);
    assert.deepEqual(tenantWrites(), []);
  });

  it("lets an administrator and an operator on the roster turn it on and off, counts the grace period from when it was first required, and audits each save", async () => {
    for (const who of ACME_MAY) {
      const on = await security.put(who, true);
      assert.equal(on.status, 200, `${who}: ${JSON.stringify(on.json)}`);
      const first = securityOf("acme");
      assert.equal(first.mfaRequired, true, who);
      assert.ok(Date.parse(first.mfaRequiredAt) > 0, who);
      assert.equal((await security.put(who, true)).status, 200);
      assert.equal(securityOf("acme").mfaRequiredAt, first.mfaRequiredAt, `${who}: saving it again while it is on does not start the period again`);
      assert.equal((await security.put(who, false)).status, 200);
      assert.deepEqual(securityOf("acme"), { mfaRequired: false }, who);
    }
    assert.equal(audited("security_mfa_require_enable").length, 4);
    assert.equal(audited("security_mfa_require_disable").length, 2);
  });

  it("tells each person whether they may, by the checks a save makes, so the card is drawn for no one else; every member still reads where it stands", async () => {
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT]) {
      const seen = await security.get(who);
      assert.equal(seen.status, 200, who);
      assert.equal(seen.json.isAdmin, ACME_MAY.includes(who), who);
      assert.equal(seen.json.mfaRequired, false, who);
      assert.equal((await security.put(who, false)).status === 200, seen.json.isAdmin, `${who}: what the read said is what a save did`);
    }
  });

  it("keeps a workspace's administrator to their own workspace: the route takes no workspace from the caller", async () => {
    assert.equal((await security.put("nan", true)).status, 200);
    assert.equal(securityOf("globex").mfaRequired, true);
    assert.equal(securityOf("acme"), undefined);
    assert.equal((await security.get("gus")).json.isAdmin, false, "and globex's Author is no more one than acme's");
  });

  it("is never a background job's, whoever started it", async () => {
    await assert.rejects(asJob("ann", "acme", () => governance().saveMfaRequirement(true)), /Background jobs cannot change security settings/);
    assert.deepEqual(tenantWrites(), []);
  });

  describe("in a workspace whose people webx-control keeps (left as it was)", () => {
    it("is webx-control's word on the session; an engine sign-in's never, an operator's on the roster included", async () => {
      for (const who of ["iris", "ivo"]) assert.equal((await security.get(who)).json.isAdmin, true, who);
      for (const who of ["ike", "ian", "ida", "opsi"]) {
        const seen = await security.get(who);
        assert.equal(seen.json.isAdmin, false, who);
        assert.equal(seen.json.managedBy, "control", who);
        const a = await security.put(who, true);
        assert.equal(a.status, 403, `${who}: ${JSON.stringify(a.json)}`);
      }
      assert.deepEqual(tenantWrites(), []);
    });
  });
});

// ---- other people's jobs and schedules -------------------------------------------------------------------------------------------------
describe("jobs and schedules: each member has their own, an administrator everyone's in the workspace", () => {
  it("lists a member's own jobs and no one else's, an Editor under a custom role included, and an administrator's and operator's all of the workspace", async () => {
    assert.deepEqual(idsOf(await jobs.list("abe")), ["job-abe"]);
    assert.deepEqual(idsOf(await jobs.list("bea")), ["job-bea"]);
    assert.deepEqual(idsOf(await jobs.list("cat")), ["job-cat"], "a custom role is no administrator");
    for (const who of ACME_MAY) assert.deepEqual(idsOf(await jobs.list(who)), ["job-abe", "job-ann", "job-bea", "job-cat"], who);
    assert.deepEqual(idsOf(await jobs.list("root")), [], "an operator on no workspace has none to list");
    assert.deepEqual(idsOf(await jobs.list("nan")), ["job-gus", "job-nan"], "another workspace's administrator sees theirs");
    assert.deepEqual(idsOf(await jobs.list("gus")), ["job-gus"]);
  });

  it("shows a background job's own session its owner's jobs and schedules and no one else's, though the owner is an administrator", async () => {
    const ids = (rows: any[]) => rows.map((r) => r.documentId).sort();
    assert.deepEqual(ids(await asJob("ann", "acme", () => governance().listAgentJobs())), ["job-ann"]);
    assert.deepEqual(ids(await asJob("ann", "acme", () => governance().listAgentSchedules())), ["sch-ann"]);
    assert.ok(ids(await asMember("ann", () => governance().listAgentJobs())).length > 1, "while the person's own session sees them all");
  });

  it("lets a webx-control viewer who owns a job keep it: they list it, open it and control it, and no one else's", async () => {
    controlMember("ivy", { email: "ivy@initech.test", tenantKey: "initech", role: "viewer" });
    world.tables[JOB].push(job("job-ivy", "ivy@initech.test", "initech"));
    assert.deepEqual(idsOf(await jobs.list("ivy")), ["job-ivy"]);
    assert.equal((await jobs.get("ivy", "job-ivy")).status, 200);
    assert.equal((await jobs.get("ivy", "job-ian")).status, 404);
    assert.equal((await jobs.act("ivy", "job-ivy", "cancel")).status, 200);
    assert.equal((await jobs.act("ivy", "job-ian", "cancel")).status, 404);
    assert.deepEqual(controlled, [{ documentId: "job-ivy", action: "cancel" }]);
  });

  it("gives a member's jobs to them to see and open, and to no member who is not an administrator", async () => {
    for (const [who, own, others] of [["abe", "job-abe", ["job-bea", "job-ann", "job-cat"]], ["bea", "job-bea", ["job-abe", "job-ann"]], ["cat", "job-cat", ["job-abe", "job-ann"]]] as const) {
      assert.equal((await jobs.get(who, own)).status, 200, `${who} opens their own`);
      assert.equal((await jobs.events(who, own)).status, 200, `${who} follows their own`);
      for (const other of others) {
        const g = await jobs.get(who, other), e = await jobs.events(who, other);
        assert.equal(g.status, 404, `${who} ${other}: ${JSON.stringify(g.json)}`);
        assert.equal(e.status, 404, `${who} ${other} events`);
        assert.match(g.json.error, /Unknown job/, "as if it were not there");
        assert.equal(e.json.events, undefined);
      }
    }
  });

  it("lets an administrator and an operator open and follow anyone's job in their own workspace, and no other workspace's", async () => {
    for (const who of ACME_MAY) {
      for (const id of ["job-abe", "job-bea", "job-cat"]) {
        const g = await jobs.get(who, id);
        assert.equal(g.status, 200, `${who} ${id}`);
        assert.equal(g.json.leaseToken, undefined, "and the lease and the checkpoint stay out of what the browser is given");
        assert.equal(g.json.checkpoint, undefined);
        assert.equal((await jobs.events(who, id)).json.events.length, 2);
      }
      for (const id of ["job-nan", "job-gus", "job-ida"]) assert.equal((await jobs.get(who, id)).status, 404, `${who} ${id}: another workspace's`);
    }
    assert.equal((await jobs.get("nan", "job-abe")).status, 404);
  });

  it("counts for the indicator what each may see", async () => {
    assert.deepEqual((await jobs.summary("abe")).json, { active: 1, waiting: 0, failed: 0 });
    assert.deepEqual((await jobs.summary("bea")).json, { active: 0, waiting: 1, failed: 0 });
    assert.deepEqual((await jobs.summary("cat")).json, { active: 0, waiting: 0, failed: 1 });
    for (const who of ACME_MAY) assert.deepEqual((await jobs.summary(who)).json, { active: 2, waiting: 1, failed: 1 }, who);
  });

  it("lets a member control their own job and no one else's, and an administrator anyone's in the workspace", async () => {
    assert.equal((await jobs.act("abe", "job-abe", "cancel")).status, 200);
    assert.deepEqual(controlled, [{ documentId: "job-abe", action: "cancel" }]);
    controlled.length = 0;
    for (const who of ACME_MAY_NOT.filter((w) => w !== "bea")) assert.equal((await jobs.act(who, "job-bea", "cancel")).status, 404, who);
    assert.equal((await jobs.act("abe", "job-ann", "pause")).status, 404);
    await assert.rejects(asMember("abe", () => governance().controlAgentJob("job-bea", "answer", "yes")), /Unknown job/, "nor answer a question another asked");
    assert.deepEqual(controlled, [], "nothing reached the engine");
    for (const who of ACME_MAY) {
      assert.equal((await jobs.act(who, "job-bea", "cancel")).status, 200, who);
      assert.equal((await jobs.act(who, "job-nan", "cancel")).status, 404, `${who}: another workspace's`);
    }
    assert.deepEqual(controlled, [{ documentId: "job-bea", action: "cancel" }, { documentId: "job-bea", action: "cancel" }]);
    assert.equal((await asMember("ann", () => governance().controlAgentJob("job-cat", "answer", "yes"))).runState, "cancelled", "the fake endpoint's answer, for an administrator's answer to a colleague's question");
  });

  it("lists a member's own schedules and no one else's, and an administrator's and operator's all of the workspace", async () => {
    assert.deepEqual(idsOf(await schedules.list("abe")), ["sch-abe"]);
    assert.deepEqual(idsOf(await schedules.list("bea")), ["sch-bea"]);
    assert.deepEqual(idsOf(await schedules.list("cat")), []);
    for (const who of ACME_MAY) assert.deepEqual(idsOf(await schedules.list(who)), ["sch-abe", "sch-ann", "sch-bea"], who);
    assert.deepEqual(idsOf(await schedules.list("root")), []);
    assert.deepEqual(idsOf(await schedules.list("nan")), ["sch-nan"]);
    assert.equal((await schedules.list("ann")).json[0].policySnapshot, undefined, "a schedule's saved policy stays out of what the browser is given");
  });

  it("lets a member turn off, change, delete and run their own schedule and no one else's; an administrator turns off and deletes anyone's, and changes or runs none but their own", async () => {
    // a member below administrator: someone else's schedule is not there for them
    assert.equal((await schedules.put("abe", "sch-bea", { enabled: false })).status, 404);
    assert.equal((await schedules.del("abe", "sch-bea")).status, 404);
    assert.equal((await schedules.run("abe", "sch-bea")).status, 404);
    assert.equal((await schedules.put("abe", "sch-ann", { name: "mine now" })).status, 404);
    assert.equal(row(SCHEDULE, "sch-bea")?.enabled, true);
    assert.ok(row(SCHEDULE, "sch-bea"), "still there");
    // their own is theirs
    assert.equal((await schedules.put("abe", "sch-abe", { enabled: false })).status, 200);
    assert.equal(row(SCHEDULE, "sch-abe")?.enabled, false);
    assert.equal((await schedules.del("abe", "sch-abe")).status, 200);
    assert.equal(row(SCHEDULE, "sch-abe"), undefined);
    // an administrator turns another's off and deletes it, as before, and no other workspace's
    const off = await schedules.put("ann", "sch-bea", { enabled: false });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(row(SCHEDULE, "sch-bea")?.enabled, false);
    assert.equal(audited("agent_schedule_disable").length, 2, "abe's own, and ann's of bea's");
    assert.equal((await schedules.put("ann", "sch-nan", { enabled: false })).status, 404);
    assert.equal((await schedules.del("ann", "sch-nan")).status, 404);
    assert.ok(row(SCHEDULE, "sch-nan")?.enabled);
    assert.equal((await schedules.del("ann", "sch-bea")).status, 200);
    assert.equal(row(SCHEDULE, "sch-bea"), undefined);
    // what authorizes a schedule as its owner stays the owner's: the administrator is refused, by name, not shown a 404
    world.tables[SCHEDULE].push(schedule("sch-bea-2", "bea@acme.test", "acme"));
    const change = await schedules.put("ann", "sch-bea-2", { name: "renamed" });
    assert.equal(change.status, 403);
    assert.match(change.json.error, /Only the person who created this schedule can change it/);
    const now = await schedules.run("ann", "sch-bea-2");
    assert.equal(now.status, 403);
    assert.match(now.json.error, /Only the person who created this schedule can run it/);
    assert.equal(row(SCHEDULE, "sch-bea-2")?.name, "Schedule sch-bea-2");
  });

  describe("in a workspace whose people webx-control keeps", () => {
    it("answers with webx-control's word: its administrator and a super admin see everything, every other session only its own, and an engine sign-in is one of those", async () => {
      for (const who of ["iris", "ivo"]) assert.deepEqual(idsOf(await jobs.list(who)), ["job-ian", "job-ida", "job-ike", "job-iris"].sort(), who);
      assert.deepEqual(idsOf(await jobs.list("ike")), ["job-ike"]);
      assert.deepEqual(idsOf(await jobs.list("ian")), ["job-ian"]);
      assert.deepEqual(idsOf(await jobs.list("ida")), ["job-ida"], "an Editor on the engine, signed in with the engine's own sign-in: not an administrator of this workspace");
      assert.equal((await jobs.get("ike", "job-ian")).status, 404);
      assert.equal((await jobs.get("ida", "job-iris")).status, 404);
      assert.deepEqual(idsOf(await jobs.list("opsi")), [], "an operator on this roster who signed in with the engine's own password is no administrator here: their own, and they have none");
      assert.equal((await jobs.get("opsi", "job-iris")).status, 404);
      assert.deepEqual((await jobs.summary("opsi")).json, { active: 0, waiting: 0, failed: 0 });
      assert.equal((await jobs.act("ike", "job-ian", "cancel")).status, 404);
      assert.equal((await jobs.act("iris", "job-ian", "cancel")).status, 200);
      assert.deepEqual(controlled, [{ documentId: "job-ian", action: "cancel" }]);
      assert.deepEqual((await jobs.summary("ike")).json, { active: 1, waiting: 0, failed: 0 });
    });
  });
});

// ---- a workspace with no administrator ---------------------------------------------------------------------------------------------------
describe("a workspace made only of Authors", () => {
  it("has no administrator: its people keep their own work and change none of what is the administrators' (an operator makes one by adding an Editor)", async () => {
    for (const a of [await billing.cancel("uma"), await billing.checkout("uma"), await billing.payment("uma"), await billing.intent("uma"), await billing.invoices("uma")]) {
      assert.equal(a.status, 403, JSON.stringify(a.json));
    }
    assert.deepEqual(stripeCalls, []);
    assert.equal((await agent.put("uma", { level: "draft_submit" }, "umbrella")).status, 403);
    assert.equal((await security.put("uma", true)).status, 403);
    assert.equal((await security.get("uma")).json.isAdmin, false);
    assert.deepEqual(tenantWrites(), []);
    // what is theirs is theirs
    assert.deepEqual(idsOf(await jobs.list("uma")), ["job-uma"]);
    assert.equal((await jobs.act("uma", "job-uma", "cancel")).status, 200);
    assert.equal((await billing.subscription("uma")).json.mayChange, false);
  });
});

// ---- one definition of an administrator -------------------------------------------------------------------------------------------------
describe("one definition of an administrator, asked everywhere", () => {
  it("gives the same answer to adding people, billing, the agent's settings and other people's jobs, for each kind of person in a workspace that signs in the old way", async () => {
    const source = governance();
    for (const who of [...ACME_MAY, ...ACME_MAY_NOT]) {
      const access = await asMember(who, () => source.governed.auth.access("acme"));
      const people = access.people;
      assert.equal(people, ACME_MAY.includes(who), `${who}: adding people`);
      assert.equal(access.roles, people, `${who}: changing a custom role`);
      assert.equal((await security.get(who)).json.isAdmin, people, `${who}: the second-factor requirement`);
      assert.equal((await billing.subscription(who)).json.mayChange, people, `${who}: billing`);
      assert.equal((await agent.get(who)).json.mayChange, people, `${who}: the agent's settings`);
      assert.equal((await agent.status(who)).json.admin, people, `${who}: the panel`);
      assert.equal((await jobs.list(who)).json.length > 1, people, `${who}: everyone's jobs`);
    }
  });

  it("gives the same answer in a workspace webx-control keeps, for each kind of session", async () => {
    const source = governance();
    for (const who of ["iris", "ivo", "ike", "ian", "ida", "opsi"]) {
      const access = await asMember(who, () => source.governed.auth.access("initech"));
      const people = access.people;
      assert.equal(access.roles, people, `${who}: changing a custom role`);
      assert.equal((await security.get(who)).json.isAdmin, people, `${who}: the second-factor requirement`);
      assert.equal((await billing.subscription(who)).json.mayChange, people, `${who}: billing`);
      assert.equal((await agent.get(who, "initech")).json.mayChange, people, `${who}: the agent's settings`);
      assert.equal((await agent.status(who)).json.admin, people, `${who}: the panel`);
      assert.equal((await jobs.list(who)).json.length > 1, people, `${who}: everyone's jobs`);
    }
  });
});

// ---- the screens and the routes, as written ---------------------------------------------------------------------------------------------
const STUDIO_DIR = path.resolve(__dirname, "..");
const read = (...p: string[]) => fs.readFileSync(path.join(STUDIO_DIR, ...p), "utf8");

describe("the screens leave out what a person may not do", () => {
  it("draws the Billing screen's buttons and panels only for those the server says may use them, and says why to the rest", () => {
    const src = read("components", "Billing.tsx");
    assert.match(src, /const offer = offerOf\(mayChange\);/);
    assert.match(src, /accessOf = \(sub: SubAnswer\) => \{[^}]*setMayChange\(sub\.mayChange \?\? true\)/, "the answer comes with the subscription, and where it cannot be had the server decides at the click");
    assert.match(src, /s\.mayChange === false \? \[\] : fetch\("\/api\/billing\/invoices"\)/, "the invoices are not even asked for by anyone it says no to");
    assert.match(src, /\{offer\.shown && \(subInfo\.cancelAtPeriodEnd \? \(\s*<button className="btn btn--g" disabled=\{cancelBusy \|\| !offer\.usable\}/, "Cancel and Resume");
    assert.match(src, /offer\.shown && <button className="btn btn--p"[^\n]*disabled=\{busy === p\.id \|\| !offer\.usable\}/, "Upgrade (and Contact sales, which is the same button)");
    assert.equal((src.match(/planId === "pro" && offer\.shown && \(/g) || []).length, 2, "the payment method's panel and the invoices' panel are left out as a whole");
    assert.match(src, /onClick=\{openPaymentMethodForm\} disabled=\{pmBusy \|\| !offer\.usable\}/);
    assert.match(src, /\{!offer\.shown && <div className="notice" data-testid="billing-admin-only"[^\n]*t\(why === "sign-in" \? "b\.signInControl" : "b\.adminOnly"\)/, "and a line says why: the role, or the way they signed in");
    assert.ok(!/\bhidden=\{/.test(src) && !/<\w[^>]*\shidden[\s/>]/.test(src), "no `hidden` attribute stands in for leaving it out: .btn's display wins over it");
    assert.match(src, /setErr\(""\); setMsg\(null\); setMayChange\(null\);/, "what was said before is forgotten when it is asked again");
  });

  it("draws the agent settings' form read-only, and its Save only for those the server says may, with the line that says why", () => {
    const src = read("components", "agent", "AgentSettings.tsx");
    assert.match(src, /const offer = offerOf\(mayChange\);/);
    assert.match(src, /setMayChange\(s\.mayChange !== false\); setWhy\(s\.why\);/, "and where the answer is missing, Save is offered and the server decides");
    assert.match(src, /\{offer\.shown && \(\s*<div style=\{\{ display: "flex", justifyContent: "flex-end" \}\}>\s*<button className="btn btn--p" onClick=\{save\} disabled=\{saving \|\| !offer\.usable\} data-testid="agent-settings-save">/, "Save is left out for the rest");
    assert.equal((src.match(/disabled=\{[^}]*!offer\.usable\}/g) || []).length, 6, "the five levels' radio buttons share one line; the two switches, the local model, the model's name and Save are the rest");
    assert.match(src, /\{!offer\.shown && <div className="notice" data-testid="agent-settings-admin-only"[^\n]*t\(why === "sign-in" \? "as\.signInControl" : "as\.adminOnly"\)/);
    assert.ok(!/\bhidden=\{/.test(src));
  });

  it("draws the second-factor requirement's card, and so its switch, only for those the server says may change it", () => {
    const community = read("components", "MfaRequirement.tsx");
    assert.match(community, /const \{ t, s, busy, err, toggle, deadline \} = useMfaRequirement\(\);\s*if \(!s \|\| !s\.isAdmin\) return null;[\s\S]*data-testid="mfa-requirement-toggle"/, "the switch is inside the card, and the card is left out for everyone else");
    assert.ok(!/\bhidden=\{/.test(community) && !/<\w[^>]*\shidden[\s/>]/.test(community));
    assert.match(read("components", "security", "useMfaRequirement.ts"), /fetch\("\/api\/cms\/security"\)/, "the answer is the route's, the one a save is checked by");
    // the Enterprise edition's own page, where the edition has it (the Community copy has no `enterprise` folder, and passes without)
    const enterprise = path.join(STUDIO_DIR, "components", "enterprise", "SecurityPage.tsx");
    if (fs.existsSync(enterprise)) {
      const src = fs.readFileSync(enterprise, "utf8");
      assert.match(src, /const R = useMfaRequirement\(\);[\s\S]*?if \(!s \|\| !s\.isAdmin\) return null;[\s\S]*?data-testid="mfa-requirement-toggle"/);
      assert.ok(!/\bhidden=\{/.test(src));
    }
  });

  it("leaves out the links to the settings and to the plans for those who may not change what they open", () => {
    const workspace = read("components", "agent", "AgentWorkspace.tsx");
    assert.match(workspace, /const admin = policy\?\.admin !== false;\s*const openSettings = admin \? \(\) => setTab\("settings"\) : undefined;/);
    assert.match(workspace, /policy\.reason === "plan" && admin && <a /);
    assert.match(workspace, /policy\.reason === "not_granted" && openSettings && <button /);
    for (const view of ["StartJob", "JobsView", "SchedulesView"]) assert.match(workspace, new RegExp(`<${view}[^>]* onOpenSettings=\\{openSettings\\}`), view);
    assert.ok(!/onOpenSettings=\{\(\) =>/.test(workspace), "no view is handed a button that is always there");
    assert.match(read("components", "agent", "AgentPanel.tsx"), /policy!\.reason === "plan" && policy!\.admin !== false && <a /);
    // and the views that are handed no way to the settings draw no button for it
    assert.match(read("components", "agent", "jobs", "JobsView.tsx"), /\{onOpenSettings && <button /);
    assert.match(read("components", "agent", "jobs", "SchedulesView.tsx"), /\{onOpenSettings && <button /);
    // the Enterprise edition's own start page, where the edition has it (the Community copy has no `enterprise` folder, and passes without)
    const enterpriseStart = path.join(STUDIO_DIR, "components", "enterprise", "StartJobPage.tsx");
    if (fs.existsSync(enterpriseStart)) assert.match(fs.readFileSync(enterpriseStart, "utf8"), /\{onOpenSettings && <div className="ex-end"><button /);
  });

  it("has each new line in both languages", () => {
    for (const key of ["b.adminOnly", "b.signInControl", "as.adminOnly", "as.signInControl"]) {
      const w = (DICT as any)[key];
      assert.ok(w && w.en.trim() && /[฀-๿]/.test(w.th), key + " has its English and its Thai");
    }
  });
});

describe("the routes, as written", () => {
  const billingRoutes = ["cancel", "checkout", "invoices", "payment-method", "setup-intent"];

  it("ask the administrators' check, after the switch and the workspace and before Stripe, in each billing route but the subscription's", () => {
    for (const name of billingRoutes) {
      const src = read("app", "api", "billing", name, "route.ts");
      const gate = src.indexOf("billingConfigured()"), eff = src.indexOf("resolveEffectiveTenant(user.email)"), check = src.indexOf("assertBillingAdministrator(user, eff, "), stripe = src.search(/\bstripe\(\)/);
      assert.ok(gate > 0 && eff > gate && check > eff && stripe > check, `${name}: configured, then the workspace, then the administrators' check, then Stripe`);
    }
  });

  it("let every member read the subscription, and send with it what that member may", () => {
    const src = read("app", "api", "billing", "subscription", "route.ts");
    assert.ok(!src.includes("assertBillingAdministrator"));
    assert.equal((src.match(/\.\.\.access/g) || []).length, 3, "the three answers that name the workspace's subscription (or none) say who may");
    assert.match(src, /if \(!billingConfigured\(\)\) return NextResponse\.json\(\{ subscription: null \}\);/, "and the answer with billing off is as it was");
  });

  it("make the second-factor requirement's save, and the answer to who may, with the one check, and leave webx-control's own to webx-control", () => {
    const gov = read("lib", "cms", "governance.ts");
    assert.match(gov, /export async function saveMfaRequirement[\s\S]*?await assertControlManager\([^)]*\);\s*assertNotActing\("change security settings"\);[\s\S]*?if \(await switchedMode\(eff\.key\)\) \{\s*const cs = await managerOf\(eff\.key, [^)]*\);[\s\S]*?return;\s*\}\s*(?:\/\/[^\n]*\s*)*assertAdministrator\(caller, eff, MFA_REQUIREMENT_WHAT\);\s*const target = await resolveTenantByKey/);
    assert.match(gov, /export async function getSecuritySettings[\s\S]*?isAdmin: caller\.manages === true, ssoEnabled: false, managedBy: "control"[\s\S]*?const isAdmin = await lets\(async \(\) => \{\s*await assertControlManager\(MFA_REQUIREMENT_WHAT\);\s*assertAdministrator\(caller, eff, MFA_REQUIREMENT_WHAT\);\s*\}\);/);
    assert.ok(!/isAdmin = !\(eff\.customRoleAssignments/.test(gov) && !/if \(\(eff\.customRoleAssignments \|\| \{\}\)\[\(caller\.email/.test(gov), "no check of a custom role alone stands in for it");
  });

  it("make every change of the agent's settings, and the answer to who may, with the one check", () => {
    const gov = read("lib", "cms", "governance.ts");
    assert.match(gov, /export async function saveAgentPolicy[\s\S]*?await assertWorkspaceAdministrator\(caller, eff, tenantKey, "change the agent's settings"\);[\s\S]*?resolveTenantByKey/);
    assert.match(gov, /export async function getAgentPolicy[\s\S]*?\.\.\.\(await administratorAccessIfKnown\(caller, eff, tenantKey, "change the agent's settings"\)\)/);
    assert.match(gov, /const isWorkspaceAdmin = \(eff: Tenant, user: CurrentUser\) => !actingSession\(\) && mayChangeSignOnRules\(user, eff\);/, "and who sees every job and schedule is the same rule, and never a background job");
    assert.ok(!/user\.manages \?\? !\(eff\.customRoleAssignments/.test(gov), "there is no second one");
  });
});
