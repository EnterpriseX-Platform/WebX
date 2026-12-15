// Billing with the plan limits on and no Stripe key: not configured, as it was before WEBX_PLAN_LIMITS existed. billingConfigured()
// (lib/stripe.ts) asks for the key as well as for the switch, and this is the half that tests/plan-limits-switch.test.ts cannot reach:
// lib/config.ts fixes STRIPE_SECRET_KEY when it first loads, and that file loads it with a key. A file of its own runs in a process of
// its own, where the key was never set. The environment is "on" (tests/setup/register.mjs).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// next/headers (which the Stripe route reaches through governance.ts) needs AsyncLocalStorage as a global when it loads
if (typeof (globalThis as any).AsyncLocalStorage !== "function") (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;

describe("billing with the plan limits on and no Stripe key", () => {
  type Lib = { stripe: typeof import("../lib/stripe"); route: typeof import("../app/api/webhooks/stripe/route"); NextRequest: typeof import("next/server").NextRequest };
  let lib: Lib;
  const realFetch = globalThis.fetch;
  let calls: string[] = [];

  before(async () => {
    // lib/config.ts reads these when it first loads: no Stripe key, whatever the shell that runs the tests exports, and a webhook
    // secret, so that only the missing key can make the webhook refuse
    delete process.env.STRIPE_SECRET_KEY;
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_plan_limits_no_key";
    process.env.STRAPI_URL = "http://strapi.plan-limits.test";
    process.env.STRAPI_INTERNAL_SECRET = "internal-secret-for-tests";
    process.env.WEBX_PLAN_LIMITS = "on";
    lib = {
      stripe: await import("../lib/stripe"),
      route: await import("../app/api/webhooks/stripe/route"),
      NextRequest: (await import("next/server")).NextRequest,
    };
    // anything the code under test sends to an engine lands here, and nothing is answered
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  });
  after(() => { globalThis.fetch = realFetch; });

  it("is not configured: the limits being on does not make billing work without a key", () => {
    for (const on of ["on", "1", "true"]) {
      process.env.WEBX_PLAN_LIMITS = on;
      assert.equal(lib.stripe.billingConfigured(), false, on);
    }
    process.env.WEBX_PLAN_LIMITS = "on";
  });

  it("answers the webhook as before, with the limits on: billing is not configured, the body is not read and nothing is touched", async () => {
    process.env.WEBX_PLAN_LIMITS = "on";
    calls = [];
    const req = new lib.NextRequest("http://studio.test/api/webhooks/stripe", { method: "POST", headers: { "stripe-signature": "t=1,v1=00" }, body: "{}" });
    const res = await lib.route.POST(req);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "Billing is not configured" });
    assert.equal(req.bodyUsed, false, "the body was never read");
    assert.deepEqual(calls, []);
  });
});
