// C4 step 11: with WEBX_LEGACY_SIGN_IN=off the engines' own sign-in is retired. The password sign-in answers 410 before it asks
// any engine; the switch is read each time, and off by default.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
let asked = 0;
globalThis.fetch = (async () => { asked++; return new Response("{}", { status: 500 }); }) as typeof fetch;
after(() => { globalThis.fetch = realFetch; delete process.env.WEBX_LEGACY_SIGN_IN; });

describe("the engines' own sign-in, retired (C4 step 11)", () => {
  it("off by default; on only when the operator says off", async () => {
    const { legacySignInOff } = await import("../lib/legacySignIn");
    assert.equal(legacySignInOff({}), false);
    assert.equal(legacySignInOff({ WEBX_LEGACY_SIGN_IN: "on" }), false);
    assert.equal(legacySignInOff({ WEBX_LEGACY_SIGN_IN: "off" }), true);
  });

  it("the password sign-in answers 410, and no engine is asked", async () => {
    process.env.WEBX_LEGACY_SIGN_IN = "off";
    const login = await import("../app/api/auth/login/route");
    const r = await login.POST(new Request("http://studio.test/api/auth/login", { method: "POST", body: JSON.stringify({ email: "ann@acme.local", password: "pw" }) }));
    assert.equal(r.status, 410);
    assert.equal((await r.json()).reason, "legacy_retired");
    assert.equal(asked, 0, "no engine and no webx-control was asked");
  });
});
