// The plan-limits switch (WEBX_PLAN_LIMITS, lib/plans.ts). Off: no limit anywhere, no plan names, no Plans & Billing screen, and billing
// and the Stripe webhook answer as they do with no Stripe key. On: today's numbers and today's behaviour. Auto: on where there is a
// Stripe key. And the guards that keep it so: the variable and the table of limits are read in one place, a screen of the browser
// never reads the server's environment, and nothing but the places named below compares a workspace's plan with a plan's name.
//
// The environment this file runs in is "on" (tests/setup/register.mjs); the cases of the switch pass their own environment.
import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import * as ts from "typescript";

import {
  PLAN_LIMITS, UNLIMITED_JOB_CAP, agentJobCap, agentUsagePercent, finiteOrUndefined, limitsFor, planIncludesAssistant, planLimit,
  planLimitsMode, planLimitsOn, planLimitsProblems, seatLimitExceeded, tokenBudgetExceeded, type PlanLimits,
} from "../lib/plans";
import communityDefault from "../components/community/planLimitsDefault";
import { NAV, navFor } from "../lib/nav";
import { assertSafeToStart } from "../lib/startupChecks";
import { estimateWords, overBudget } from "../components/agent/jobs/estimate";
import { allSources, ancestor, clientBundle, inEnterprise, isClientFile, named, planNameComparisons, SERVER_SIDE_PLAN_FUNCTIONS, where } from "./helpers/source-scan";

// next/headers (which the Stripe route reaches through governance.ts) needs AsyncLocalStorage as a global when it loads
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

const ROOT = path.resolve(__dirname, "..");
const PLANS: (string | undefined)[] = ["free", "pro", "enterprise", "unheard-of", "", undefined];

// What every plan allowed before the switch existed. A change to a number here is a change of what a plan includes or costs, which
// is not this file's to make: it fails, and the person who means it changes it in lib/plans.ts and here, together.
const TODAY: Record<string, PlanLimits> = {
  free: { items: 50, seats: 1, agentRuns: 0, agentConcurrentJobs: 0, agentQueuedJobs: 0, agentSchedules: 0, agentJobTokenBudget: 0, agentJobMaxMinutes: 0, agentMonthlyJobTokens: 0 },
  pro: { items: 10_000, seats: 5, agentRuns: 300, agentConcurrentJobs: 2, agentQueuedJobs: 20, agentSchedules: 5, agentJobTokenBudget: 500_000, agentJobMaxMinutes: 60, agentMonthlyJobTokens: 2_000_000 },
  enterprise: { items: Infinity, seats: Infinity, agentRuns: Infinity, agentConcurrentJobs: 8, agentQueuedJobs: 200, agentSchedules: 50, agentJobTokenBudget: 2_000_000, agentJobMaxMinutes: 240, agentMonthlyJobTokens: Infinity },
};

afterEach(() => { process.env.WEBX_PLAN_LIMITS = "on"; });

describe("what WEBX_PLAN_LIMITS says", () => {
  it("reads on, off and auto however they are written, and the usual yes and no", () => {
    for (const w of ["on", "ON", " On ", "1", "true", "TRUE", "yes"]) assert.equal(planLimitsMode({ WEBX_PLAN_LIMITS: w }, "off"), "on", JSON.stringify(w));
    for (const w of ["off", "OFF", " Off ", "0", "false", "False", "no"]) assert.equal(planLimitsMode({ WEBX_PLAN_LIMITS: w }, "on"), "off", JSON.stringify(w));
    for (const w of ["auto", "AUTO", " auto "]) assert.equal(planLimitsMode({ WEBX_PLAN_LIMITS: w }, "on"), "auto", JSON.stringify(w));
  });

  it("is the build's own default when it is unset or blank", () => {
    for (const fallback of ["on", "off", "auto"] as const) {
      for (const env of [{}, { WEBX_PLAN_LIMITS: undefined }, { WEBX_PLAN_LIMITS: "" }, { WEBX_PLAN_LIMITS: "   " }]) assert.equal(planLimitsMode(env, fallback), fallback);
    }
  });

  it("takes the build's default from the edition: the full build's where that folder is there, Community's where it is not", () => {
    assert.equal(communityDefault, "auto");
    const enterprise = path.join(ROOT, "components", "enterprise", "planLimitsDefault.ts");
    assert.equal(planLimitsMode({}), fs.existsSync(enterprise) ? "on" : "auto");
  });

  it("is on exactly where the build default is on, and for auto exactly where there is a Stripe key", () => {
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "on" }), true);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "off", STRIPE_SECRET_KEY: "sk_test_x" }), false);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "auto" }), false);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "auto", STRIPE_SECRET_KEY: "" }), false);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "auto", STRIPE_SECRET_KEY: "sk_test_x" }), true);
    // a build whose default is "on" needs neither the setting nor a key: this is what keeps a deployment of it as it was
    assert.equal(planLimitsOn({}, "on"), true);
    assert.equal(planLimitsOn({ STRIPE_SECRET_KEY: "" }, "on"), true);
    // the Community default: no limits without a key, limits with one, and a setting beats the default either way
    assert.equal(planLimitsOn({}, communityDefault), false);
    assert.equal(planLimitsOn({ STRIPE_SECRET_KEY: "sk_test_x" }, communityDefault), true);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "on" }, communityDefault), true);
    assert.equal(planLimitsOn({ WEBX_PLAN_LIMITS: "off", STRIPE_SECRET_KEY: "sk_test_x" }, communityDefault), false);
  });

  it("is read from the process environment when none is given", () => {
    process.env.WEBX_PLAN_LIMITS = "off";
    assert.equal(planLimitsOn(), false);
    assert.equal(planLimit("free").seats, Infinity);
    process.env.WEBX_PLAN_LIMITS = "on";
    assert.equal(planLimitsOn(), true);
    assert.equal(planLimit("free").seats, 1);
  });

  it("refuses to be read in a browser, which has no environment to read, and says where the answer comes from", () => {
    (globalThis as any).window = {};
    try {
      assert.throws(() => planLimitsOn({}), /useTenant\(\)\.planLimits/);
      assert.throws(() => planLimit("pro"), /useTenant\(\)\.planLimits/);
      assert.equal(limitsFor("pro", true).seats, 5, "the limits themselves are for the browser to read, once the layout has said which apply");
    } finally {
      delete (globalThis as any).window;
    }
  });

  it("does not understand any other word, and Studio will not start on one", () => {
    for (const w of ["enabled", "of", "2", "disabled", "onn", "limited"]) {
      assert.match(planLimitsProblems({ WEBX_PLAN_LIMITS: w }).join(), /WEBX_PLAN_LIMITS must be on, off or auto/, w);
      assert.throws(() => assertSafeToStart({ WEBX_PLAN_LIMITS: w }), /will not start.*WEBX_PLAN_LIMITS/s, w);
      assert.throws(() => assertSafeToStart({ NODE_ENV: "production", WEBX_PLAN_LIMITS: w }), /will not start.*WEBX_PLAN_LIMITS/s, w);
    }
    for (const w of [undefined, "", "  ", "on", "off", "auto", "TRUE", "no"]) {
      assert.deepEqual(planLimitsProblems({ WEBX_PLAN_LIMITS: w }), [], String(w));
      assert.doesNotThrow(() => assertSafeToStart({ WEBX_PLAN_LIMITS: w }), String(w));
    }
  });
});

describe("with the plan limits off", () => {
  it("leaves no limit anywhere, for any plan: every number the table holds is unlimited", () => {
    const fields = Object.keys(PLAN_LIMITS.free) as (keyof PlanLimits)[];
    assert.ok(fields.length >= 9, "the table's fields were found");
    for (const plan of PLANS) for (const f of fields) assert.equal(limitsFor(plan, false)[f], Infinity, `${plan}.${f}`);
    for (const plan of PLANS) assert.deepEqual({ ...planLimit(plan, false) }, { ...limitsFor(plan, false) });
  });

  it("never blocks a seat or a token budget, and has no usage to show", () => {
    for (const plan of PLANS) {
      assert.equal(seatLimitExceeded(plan, 1_000_000, false), false, String(plan));
      assert.equal(tokenBudgetExceeded(plan, Number.MAX_SAFE_INTEGER, false), false, String(plan));
      assert.equal(agentUsagePercent(plan, 1_000_000_000, false), 0, String(plan));
    }
  });

  it("keeps nothing back from a workspace that the free plan, or no plan, kept back: the assistant and its jobs", () => {
    for (const plan of PLANS) assert.equal(planIncludesAssistant(plan, false), true, String(plan));
  });

  it("tells the job runners a number every time: Infinity would be written as null, which they read as zero jobs", () => {
    assert.equal(JSON.stringify({ n: Infinity }), '{"n":null}');
    for (const plan of PLANS) {
      const cap = agentJobCap(plan, false);
      assert.equal(cap, UNLIMITED_JOB_CAP, String(plan));
      assert.equal(JSON.parse(JSON.stringify({ cap })).cap, UNLIMITED_JOB_CAP, String(plan));
    }
    assert.ok(UNLIMITED_JOB_CAP > Math.max(...Object.values(TODAY).map((l) => l.agentConcurrentJobs)), "more than any plan allows at once");
  });

  it("leaves a job's own budget out where the plan sets none, rather than writing Infinity as null", () => {
    assert.equal(finiteOrUndefined(limitsFor("free", false).agentJobTokenBudget), undefined);
    assert.equal(finiteOrUndefined(limitsFor("pro", false).agentJobMaxMinutes), undefined);
    assert.equal(finiteOrUndefined(Infinity), undefined);
    assert.equal(finiteOrUndefined(500_000), 500_000);
    assert.equal(finiteOrUndefined(0), 0, "a finite number, even zero, stays what it was");
  });

  it("offers no Plans & Billing screen, and every other screen, in the order they have", () => {
    const off = navFor(false).map((n) => n.id);
    assert.equal(off.includes("billing"), false);
    assert.deepEqual(off, NAV.map((n) => n.id).filter((id) => id !== "billing"));
  });

  it("says what a job is expected to use, with no budget to compare it with", () => {
    const free = { estimatedTokens: 12_000, tokenBudget: null };
    assert.equal(overBudget(free), false);
    assert.equal(estimateWords(free), "aj.estimateFree");
    assert.equal(estimateWords({ estimatedTokens: null, tokenBudget: null }), "aj.estimateFree");
  });
});

describe("with the plan limits on", () => {
  it("holds the numbers each plan has always had", () => {
    assert.deepEqual(Object.keys(PLAN_LIMITS).sort(), ["enterprise", "free", "pro"]);
    for (const [plan, limits] of Object.entries(TODAY)) {
      assert.deepEqual({ ...limitsFor(plan, true) }, limits, plan);
      assert.deepEqual({ ...planLimit(plan, true) }, limits, plan);
      assert.deepEqual({ ...planLimit(plan) }, limits, plan + " (the environment says on)");
      assert.deepEqual({ ...PLAN_LIMITS[plan] }, limits, plan + " (the table itself)");
    }
    for (const plan of ["unheard-of", "", undefined]) assert.deepEqual({ ...limitsFor(plan, true) }, TODAY.free, String(plan) + " is the free plan");
  });

  it("limits seats and tokens where it always did", () => {
    assert.equal(seatLimitExceeded("free", 1, true), true);
    assert.equal(seatLimitExceeded("pro", 4, true), false);
    assert.equal(seatLimitExceeded("pro", 5, true), true);
    assert.equal(seatLimitExceeded("enterprise", 1_000_000, true), false);
    assert.equal(tokenBudgetExceeded("pro", 1_999_999, true), false);
    assert.equal(tokenBudgetExceeded("pro", 2_000_000, true), true);
    assert.equal(tokenBudgetExceeded("enterprise", Number.MAX_SAFE_INTEGER, true), false);
    assert.equal(agentUsagePercent("pro", 1_000_000, true), 50);
  });

  it("keeps the assistant from the free plan and from a workspace with no plan, and from nobody else", () => {
    for (const plan of ["free", "", undefined]) assert.equal(planIncludesAssistant(plan, true), false, String(plan));
    for (const plan of ["pro", "enterprise", "Workspace"]) assert.equal(planIncludesAssistant(plan, true), true, plan);
  });

  it("tells the job runners the caps each plan has always had", () => {
    assert.deepEqual(["free", "pro", "enterprise", "unheard-of", undefined].map((p) => agentJobCap(p, true)), [0, 2, 8, 0, 0]);
  });

  it("offers every screen, Plans & Billing among them", () => {
    assert.deepEqual(navFor(true), NAV);
    assert.ok(NAV.some((n) => n.id === "billing"));
  });

  it("compares an estimate with the plan's job budget as before", () => {
    assert.equal(overBudget({ estimatedTokens: 500_001, tokenBudget: 500_000 }), true);
    assert.equal(overBudget({ estimatedTokens: 500_000, tokenBudget: 500_000 }), false);
    assert.equal(overBudget({ estimatedTokens: null, tokenBudget: 500_000 }), false);
    assert.equal(estimateWords({ estimatedTokens: 500_001, tokenBudget: 500_000 }), "aj.estimateOver");
    assert.equal(estimateWords({ estimatedTokens: 1, tokenBudget: 500_000 }), "aj.estimate");
  });
});

// ---- billing and the Stripe webhook ------------------------------------------------------------------------------------------

describe("billing and the Stripe webhook", () => {
  type Lib = { stripe: typeof import("../lib/stripe"); route: typeof import("../app/api/webhooks/stripe/route"); NextRequest: typeof import("next/server").NextRequest; Stripe: typeof import("stripe").default };
  let lib: Lib;
  const realFetch = globalThis.fetch;
  let calls: string[] = [];
  const KEY = "sk_test_plan_limits", SECRET = "whsec_plan_limits";
  const PAYLOAD = JSON.stringify({ id: "evt_plan_limits_1", object: "event", type: "customer.subscription.deleted", data: { object: { id: "sub_1", customer: "cus_1", metadata: { tenantKey: "acme" } } } });

  before(async () => {
    // lib/config.ts reads these when it first loads, so they are set before the route is imported
    process.env.STRIPE_SECRET_KEY = KEY;
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    process.env.STRAPI_URL = "http://strapi.plan-limits.test";
    process.env.STRAPI_INTERNAL_SECRET = "internal-secret-for-tests";
    lib = {
      stripe: await import("../lib/stripe"),
      route: await import("../app/api/webhooks/stripe/route"),
      NextRequest: (await import("next/server")).NextRequest,
      Stripe: (await import("stripe")).default,
    };
    // anything the code under test sends to an engine lands here, and nothing is answered
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  });
  after(() => { globalThis.fetch = realFetch; });

  function request(signature: string | null) {
    return new lib.NextRequest("http://studio.test/api/webhooks/stripe", { method: "POST", headers: signature ? { "stripe-signature": signature } : {}, body: PAYLOAD });
  }

  it("counts as configured only with a Stripe key and the plan limits on", () => {
    process.env.WEBX_PLAN_LIMITS = "off";
    assert.equal(lib.stripe.billingConfigured(), false);
    process.env.WEBX_PLAN_LIMITS = "on";
    assert.equal(lib.stripe.billingConfigured(), true);
    process.env.WEBX_PLAN_LIMITS = "auto";
    assert.equal(lib.stripe.billingConfigured(), true);
    process.env.STRIPE_SECRET_KEY = "";
    try {
      assert.equal(lib.stripe.billingConfigured(), false, "auto, and no key");
    } finally {
      process.env.STRIPE_SECRET_KEY = KEY;
    }
  });

  it("answers the webhook as it does with no Stripe key, even to an event signed correctly, and touches nothing", async () => {
    process.env.WEBX_PLAN_LIMITS = "off";
    calls = [];
    const signed = request(new lib.Stripe(KEY).webhooks.generateTestHeaderString({ payload: PAYLOAD, secret: SECRET }));
    const res = await lib.route.POST(signed);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "Billing is not configured" });
    assert.equal(signed.bodyUsed, false, "the body was never read");
    assert.deepEqual(calls, [], "nothing was read from a workspace or written to one");
    // the same without a signature: the gate is first, so a stranger learns nothing more than that billing is off
    const bare = request(null);
    assert.equal((await lib.route.POST(bare)).status, 503);
    assert.equal(bare.bodyUsed, false);
  });

  it("is the route it was with the switch on: a request with no signature or a wrong one is refused as before", async () => {
    process.env.WEBX_PLAN_LIMITS = "on";
    calls = [];
    const none = await lib.route.POST(request(null));
    assert.equal(none.status, 400);
    assert.deepEqual(await none.json(), { error: "missing signature" });
    const log = console.error;
    console.error = () => {};
    try {
      const wrong = await lib.route.POST(request("t=1,v1=00"));
      assert.equal(wrong.status, 400);
      assert.deepEqual(await wrong.json(), { error: "signature verification failed" });
    } finally {
      console.error = log;
    }
    assert.deepEqual(calls, []);
  });
});

// ---- the guards: what keeps it so ---------------------------------------------------------------------------------------------

// Every source file of Studio but the Enterprise edition's: the Community copy has no folder named `enterprise`, and the Enterprise
// edition's own test holds the same guards for the files in it.
const sources = allSources().filter((s) => !inEnterprise(s.file));

describe("where the switch and the table of limits are read", () => {
  it("was given the whole app to read (these guards are not vacuous)", () => {
    assert.ok(sources.length > 200, `only ${sources.length} files scanned`);
    assert.ok(sources.some((s) => s.file === "lib/plans.ts") && sources.some((s) => s.file === "app/(app)/layout.tsx"));
    assert.ok(!sources.some((s) => s.file.startsWith("tests/")), "tests set the environment and are not read");
  });

  it("reads WEBX_PLAN_LIMITS in lib/plans.ts and nowhere else", () => {
    const bad = sources.filter((s) => s.file !== "lib/plans.ts").flatMap((s) => named(s.sf, new Set(["WEBX_PLAN_LIMITS"])).map((n) => where(s.sf, n)));
    assert.deepEqual(bad, [], "ask planLimitsOn() (the server) or useTenant().planLimits (the browser) instead of reading the variable");
    assert.ok(named(sources.find((s) => s.file === "lib/plans.ts")!.sf, new Set(["WEBX_PLAN_LIMITS"])).length >= 2, "plans.ts reads it");
  });

  it("reads PLAN_LIMITS in one function, limitsFor, and nowhere else", () => {
    const bad: string[] = [];
    let readers = 0;
    for (const s of sources) {
      for (const n of named(s.sf, new Set(["PLAN_LIMITS"]))) {
        const declaration = ts.isVariableDeclaration(n.parent) && n.parent.name === n;
        const inLimitsFor = ancestor(n, (a) => ts.isFunctionDeclaration(a) && a.name?.text === "limitsFor") !== undefined;
        if (s.file === "lib/plans.ts" && declaration) continue;
        if (s.file === "lib/plans.ts" && inLimitsFor) { readers++; continue; }
        bad.push(where(s.sf, n));
      }
    }
    assert.deepEqual(bad, [], "PLAN_LIMITS is read by limitsFor() in lib/plans.ts only: every other file asks planLimit(plan) or limitsFor(plan, planLimits)");
    assert.ok(readers >= 1, "limitsFor reads the table");
  });

  it("keeps the browser away from the functions that read the server's environment", () => {
    // a screen that starts "use client" and every file it imports, however far down: a helper is in the browser if a screen imports it
    const bundle = clientBundle(sources);
    const clients = bundle.filter((x) => isClientFile(x.sf)).length;
    assert.ok(clients > 50, `only ${clients} client files found`);
    assert.ok(bundle.length > clients + 20 && bundle.some((s) => s.file === "lib/plans.ts"), "the bundle reaches the helpers the screens import, lib/plans.ts among them");
    const bad = bundle.filter((s) => s.file !== "lib/plans.ts").flatMap((s) => named(s.sf, SERVER_SIDE_PLAN_FUNCTIONS).map((n) => where(s.sf, n)));
    assert.deepEqual(bad, [], "a client component asks limitsFor(plan, useTenant().planLimits): the browser has no environment to read");
  });

  it("names a plan in a comparison in the places below only: nothing else may behave by a plan that no longer applies", () => {
    const allowed: Record<string, string> = {
      "lib/plans.ts": "planIncludesAssistant: the free plan has no assistant, and with the limits off no plan does",
      "app/api/billing/checkout/route.ts": "the one plan that is bought is Pro; the route answers 503 before this with the limits off",
      "components/Billing.tsx": "the Plans & Billing page itself, which is not served with the limits off",
    };
    const bad = sources.filter((s) => !allowed[s.file]).flatMap(planNameComparisons);
    assert.deepEqual(bad, [], "a feature that depends on a plan goes through lib/plans.ts (planLimit, planIncludesAssistant), which knows the switch; if this is one of the few that does not, add it to the list above, with the reason");
  });

  it("offers the screens through navFor(planLimits) and never through NAV itself, so no menu shows Plans & Billing with the limits off", () => {
    const bad = sources.filter((s) => s.file !== "lib/nav.ts").flatMap((s) => named(s.sf, new Set(["NAV"])).map((n) => where(s.sf, n)));
    assert.deepEqual(bad, [], "use navFor(useTenant().planLimits)");
    for (const file of ["components/Shell.tsx", "components/CommandPalette.tsx"]) {
      const s = sources.find((x) => x.file === file)!;
      assert.ok(named(s.sf, new Set(["navFor"])).length >= 2, file + " asks navFor");
    }
  });
});

describe("billing routes", () => {
  const routes = sources.filter((s) => /^app\/api\/(billing\/[^/]+|webhooks\/stripe)\/route\.ts$/.test(s.file));

  it("are found: six under billing, and the webhook", () => {
    assert.deepEqual(routes.map((r) => r.file).sort(), [
      "app/api/billing/cancel/route.ts", "app/api/billing/checkout/route.ts", "app/api/billing/invoices/route.ts",
      "app/api/billing/payment-method/route.ts", "app/api/billing/setup-intent/route.ts", "app/api/billing/subscription/route.ts",
      "app/api/webhooks/stripe/route.ts",
    ]);
  });

  it("ask billingConfigured() before they reach Stripe or a workspace, and never read the key themselves", () => {
    const reaches = new Set(["stripe", "resolveEffectiveTenant", "resolveAndApply", "applyStripeWebhookUpdate", "claimStripeEvent", "markStripeEventResolved"]);
    for (const r of routes) {
      const handlers = r.sf.statements.filter((st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && /^(GET|POST|PUT|PATCH|DELETE)$/.test(st.name?.text ?? ""));
      assert.ok(handlers.length >= 1, r.file + " has a handler");
      for (const h of handlers) {
        const calls: { name: string; at: number }[] = [];
        (function visit(n: ts.Node) {
          if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === "billingConfigured" || reaches.has(n.expression.text))) {
            calls.push({ name: n.expression.text, at: n.getStart(r.sf) });
          }
          ts.forEachChild(n, visit);
        })(h);
        const gate = calls.find((c) => c.name === "billingConfigured");
        assert.ok(gate, `${r.file} ${h.name?.text} does not ask billingConfigured()`);
        const early = calls.filter((c) => c.name !== "billingConfigured" && c.at < gate!.at).map((c) => c.name);
        assert.deepEqual(early, [], `${r.file} ${h.name?.text} reaches ${early.join(", ")} before it asks billingConfigured()`);
        assert.ok(calls.some((c) => c.name !== "billingConfigured"), `${r.file} ${h.name?.text}: the guard looks at something`);
      }
      assert.deepEqual(named(r.sf, new Set(["STRIPE_SECRET_KEY"])).map((n) => where(r.sf, n)), [], r.file + " reads the key itself, past the switch");
    }
  });
});

describe("what the layout and the pages pass on", () => {
  const source = (file: string) => sources.find((s) => s.file === file)!;
  const exportsDynamic = (sf: ts.SourceFile) => sf.statements.some((st) => ts.isVariableStatement(st)
    && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === "dynamic" && d.initializer && ts.isStringLiteral(d.initializer) && d.initializer.text === "force-dynamic"));

  it("tells every TenantProvider whether the plan limits apply", () => {
    const sf = source("app/(app)/layout.tsx").sf;
    const found: { has: boolean; text: string }[] = [];
    (function visit(n: ts.Node) {
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        if (n.tagName.getText(sf) === "TenantProvider") {
          const attr = n.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === "planLimits");
          found.push({ has: Boolean(attr), text: attr?.initializer?.getText(sf) ?? "" });
        }
      }
      ts.forEachChild(n, visit);
    })(sf);
    assert.equal(found.length, 2, "the layout mounts the provider for a webx-control session and for an engine session");
    for (const f of found) assert.equal(f.text, "{planLimitsOn()}");
  });

  it("serves no Plans & Billing page with the limits off, and says so for each request rather than once at build time", () => {
    const sf = source("app/(app)/billing/page.tsx").sf;
    assert.ok(exportsDynamic(sf), "export const dynamic = \"force-dynamic\"");
    let guarded = false;
    (function visit(n: ts.Node) {
      if (ts.isIfStatement(n) && /!\s*planLimitsOn\(\)/.test(n.expression.getText(sf)) && /notFound\(\)/.test(n.thenStatement.getText(sf))) guarded = true;
      ts.forEachChild(n, visit);
    })(sf);
    assert.ok(guarded, "if (!planLimitsOn()) notFound()");
  });

  it("says nothing of a plan on the sign-up page with the limits off, for each request", () => {
    const sf = source("app/signup/page.tsx").sf;
    assert.ok(exportsDynamic(sf));
    assert.match(sf.getText(), /<Signup showPlan=\{planLimitsOn\(\)\}\s*\/>/);
  });
});
