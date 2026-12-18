// The session a workspace's single sign-on provider opened (lib/providerSession.ts), as a module: what it seals, what it opens, and the ways
// a value can fail to. Where it is enforced (a request in another workspace, the renewal) is in sign-on-rules.test.ts. Time and the secret
// are passed in. Every name is made up here.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

const SECRET = "internal-secret-for-provider-session-tests";
const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);

let ps: typeof import("../lib/providerSession");
let sealed: typeof import("../lib/sealedCookie");
let pending: typeof import("../lib/mfaPending");

before(async () => {
  process.env.STRAPI_INTERNAL_SECRET = SECRET;
  ps = await import("../lib/providerSession");
  sealed = await import("../lib/sealedCookie");
  pending = await import("../lib/mfaPending");
});

const o = (now = T0) => ({ now, secret: SECRET });

describe("a provider's session, sealed with the workspace whose provider opened it", () => {
  it("opens to the engine's token and that workspace, for the session and for its renewal", () => {
    const access = ps.sealProviderToken("access", "tok-lea@acme.test", "acme", 1800, o());
    const renewal = ps.sealProviderToken("renewal", "r1:lea@acme.test", "acme", 86400, o());
    assert.deepEqual(ps.openProviderToken("access", access, o(T0 + 1000)), { token: "tok-lea@acme.test", workspace: "acme" });
    assert.deepEqual(ps.openProviderToken("renewal", renewal, o(T0 + 1000)), { token: "r1:lea@acme.test", workspace: "acme" });
  });

  it("shows a browser neither the token nor the workspace, and is no token the engine would take", () => {
    const value = ps.sealProviderToken("access", "tok-lea@acme.test", "acme", 1800, o());
    assert.match(value, /^1\.[A-Za-z0-9_-]+$/);
    assert.ok(value.length < 4000, "a cookie holds it");
    for (const text of [value, Buffer.from(value.slice(2), "base64url").toString("latin1"), Buffer.from(value.slice(2), "base64url").toString("hex")]) {
      for (const secret of ["tok-lea", "acme", "workspace", "token"]) assert.ok(!text.includes(secret), secret);
    }
    assert.ok(ps.isSealedSession(value));
    for (const plain of ["tok-lea@acme.test", "eyJhbGciOiJIUzI1NiJ9.e30.abc", "dXNlcjphcHA=", "", undefined, null]) assert.equal(ps.isSealedSession(plain), false, String(plain));
  });

  it("is not opened for the other purpose: a session is no renewal, and a renewal no session", () => {
    const access = ps.sealProviderToken("access", "t", "acme", 1800, o());
    const renewal = ps.sealProviderToken("renewal", "r", "acme", 1800, o());
    assert.equal(ps.openProviderToken("renewal", access, o(T0 + 1)), null);
    assert.equal(ps.openProviderToken("access", renewal, o(T0 + 1)), null);
  });

  it("is not what a password step waiting for a second factor is, nor opened as one", () => {
    const access = ps.sealProviderToken("access", "t", "acme", 1800, o());
    assert.equal(pending.openMfaPending(access, o(T0 + 1)), null);
    const wait = pending.sealMfaPending({ token: "t", refresh: "r", email: "lea@acme.test" }, o());
    assert.equal(ps.openProviderToken("access", wait, o(T0 + 1)), null);
    assert.equal(ps.openProviderToken("renewal", wait, o(T0 + 1)), null);
  });

  it("is not opened once it is past its time, nor under another secret, nor changed in any character", () => {
    const value = ps.sealProviderToken("access", "tok", "acme", 60, o());
    assert.ok(ps.openProviderToken("access", value, o(T0 + 59_000)));
    assert.equal(ps.openProviderToken("access", value, o(T0 + 60_000)), null);
    assert.equal(ps.openProviderToken("access", value, { now: T0 + 1, secret: "another secret altogether" }), null);
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (let i = 2; i < value.length; i += 7) {
      const swapped = ALPHABET[(ALPHABET.indexOf(value[i]) + 1) % ALPHABET.length];
      assert.equal(ps.openProviderToken("access", value.slice(0, i) + swapped + value.slice(i + 1), o(T0 + 1)), null, "character " + i);
    }
    assert.equal(ps.openProviderToken("access", value.slice(0, -1), o(T0 + 1)), null);
    assert.equal(ps.openProviderToken("access", "tok", o(T0 + 1)), null, "a plain token is not one");
  });

  it("has a workspace and a token, or is not made", () => {
    assert.throws(() => ps.sealProviderToken("access", "", "acme", 60, o()));
    assert.throws(() => ps.sealProviderToken("access", "tok", "", 60, o()));
    // and a value sealed for this purpose by something else, with other data, is no session
    const odd = sealed.seal("webx-studio/provider-session/access/1", { token: "tok" }, 60, o()).value;
    assert.equal(ps.openProviderToken("access", odd, o(T0 + 1)), null);
    const odd2 = sealed.seal("webx-studio/provider-session/access/1", { token: "tok", workspace: 7 }, 60, o()).value;
    assert.equal(ps.openProviderToken("access", odd2, o(T0 + 1)), null);
  });
});
