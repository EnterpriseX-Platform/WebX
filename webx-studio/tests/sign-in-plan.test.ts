// lib/signInPlan.ts: the plan of the workspace a sign-in link names, for the sign-in page's look. What matters here is what it keeps
// back: a stranger is told the plan only of a workspace that already has a sign-in of its own, which /api/auth/sso/status already
// describes to them, and nothing about a key that names nothing.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { planBehindSignIn, type SignInPlanSources } from "../lib/signInPlan";

function sources(over: Partial<SignInPlanSources> = {}, calls: string[] = []): SignInPlanSources {
  return {
    control: async (k) => { calls.push("control:" + k); return null; },
    sso: async (k) => { calls.push("sso:" + k); return { enabled: false }; },
    plans: async (keys) => { calls.push("plans:" + keys.join(",")); return { aurora: "enterprise", acme: "pro" }; },
    ...over,
  };
}

describe("the plan a sign-in link's workspace is on", () => {
  it("is told for a workspace that signs in through webx-control", async () => {
    const from = sources({ control: async () => ({ mode: "control" }) });
    assert.equal(await planBehindSignIn("aurora", from), "enterprise");
    assert.equal(await planBehindSignIn("acme", sources({ control: async () => ({ mode: "both" }) })), "pro");
  });

  it("is told for a workspace with a single sign-on of its own", async () => {
    assert.equal(await planBehindSignIn("aurora", sources({ sso: async () => ({ enabled: true }) })), "enterprise");
  });

  it("is not told for a workspace with only a password sign-in, and the registry is not even asked", async () => {
    const calls: string[] = [];
    assert.equal(await planBehindSignIn("aurora", sources({}, calls)), undefined);
    assert.ok(!calls.some((c) => c.startsWith("plans:")), calls.join(" "));
  });

  it("is not told for a workspace that webx-control keeps on the old sign-in", async () => {
    assert.equal(await planBehindSignIn("aurora", sources({ control: async () => ({ mode: "legacy" }) })), undefined);
  });

  it("is not told for a key that names nothing, which a stranger cannot tell from a workspace with only a password", async () => {
    const named = sources({ sso: async () => ({ enabled: false }) });
    const none = sources({ sso: async () => ({ enabled: false }), plans: async () => ({}) });
    assert.equal(await planBehindSignIn("aurora", named), await planBehindSignIn("no-such-workspace", none));
  });

  it("is not told when the registry has no plan for a workspace", async () => {
    const from = sources({ sso: async () => ({ enabled: true }), plans: async () => ({}) });
    assert.equal(await planBehindSignIn("aurora", from), undefined);
    assert.equal(await planBehindSignIn("aurora", sources({ sso: async () => ({ enabled: true }), plans: async () => ({ aurora: "" }) })), undefined);
  });

  it("asks nothing for a blank key or one no workspace could have", async () => {
    const calls: string[] = [];
    assert.equal(await planBehindSignIn("   ", sources({}, calls)), undefined);
    assert.equal(await planBehindSignIn("x".repeat(129), sources({}, calls)), undefined);
    assert.deepEqual(calls, []);
  });

  it("tells nothing when a source cannot answer, rather than failing the sign-in page", async () => {
    const down = async () => { throw new Error("down"); };
    assert.equal(await planBehindSignIn("aurora", sources({ control: down, sso: down })), undefined);
    assert.equal(await planBehindSignIn("aurora", sources({ sso: async () => ({ enabled: true }), plans: down })), undefined);
  });
});
