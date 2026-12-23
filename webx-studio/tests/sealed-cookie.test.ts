// Sealed values (lib/sealedCookie.ts) and the pending sign-in made of them (lib/mfaPending.ts), as modules: what seals, what opens, and
// every way a value can fail to. The routes that use them are in mfa-pending-cookie.test.ts. Time and the secret are passed in, so no
// test waits for the clock or depends on the environment it runs in. Every name is made up here.
import { describe, it, before, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

const SECRET = "internal-secret-for-sealed-tests";
const T0 = Date.UTC(2026, 11, 15, 9, 0, 0);
const P = "webx-studio/test-purpose/1";
const HELD = Symbol.for("webx.studio.sealedCookie");
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

let sealed: typeof import("../lib/sealedCookie");
let pending: typeof import("../lib/mfaPending");
let config: typeof import("../lib/config");

/** ids spent so far, as the module holds them (to look at its size, and to start each test empty) */
const held = () => (globalThis as any)[HELD];

before(async () => {
  process.env.STRAPI_INTERNAL_SECRET = SECRET;
  delete process.env.WEBX_MFA_PENDING_TTL;
  config = await import("../lib/config");
  sealed = await import("../lib/sealedCookie");
  pending = await import("../lib/mfaPending");
});
beforeEach(() => { delete (globalThis as any)[HELD]; });
afterEach(() => { mock.restoreAll(); });

describe("a sealed value", () => {
  it("opens to what was sealed, with its id and the moment it stops being good", () => {
    const data = { token: "tok-lea", list: [1, "two", null], nested: { ä: "สวัสดี" } };
    const s = sealed.seal(P, data, 300, { now: T0, secret: SECRET });
    const o = sealed.open(P, s.value, { now: T0 + 1000, secret: SECRET });
    assert.deepEqual(o, { id: s.id, expiresAt: T0 + 300_000, data });
    assert.equal(s.expiresAt, T0 + 300_000);
  });

  it("is text a cookie can hold, and shows nothing of what it holds", () => {
    const data = { token: "tok-lea@acme.test", refresh: "r1:lea@acme.test", email: "lea@acme.test" };
    const { value } = sealed.seal(P, data, 300, { now: T0, secret: SECRET });
    assert.match(value, /^1\.[A-Za-z0-9_-]+$/);
    assert.ok(value.length < 4000);
    for (const text of [value, Buffer.from(value.slice(2), "base64url").toString("latin1"), Buffer.from(value.slice(2), "base64url").toString("hex")]) {
      for (const secret of ["tok-lea", "lea@acme", "r1:", "acme.test", "token", "email"]) assert.ok(!text.includes(secret), secret);
    }
  });

  it("is different each time, for the same data: a new IV and a new id", () => {
    const a = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: SECRET });
    const b = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: SECRET });
    assert.notEqual(a.value, b.value);
    assert.notEqual(a.id, b.id);
    assert.equal(Buffer.from(a.id, "base64url").length, 16);
  });

  it("is refused when any one character of it was changed, whichever it is", () => {
    const { value } = sealed.seal(P, { token: "tok-lea", email: "lea@acme.test" }, 300, { now: T0, secret: SECRET });
    for (let i = 0; i < value.length; i++) {
      for (const c of ["A", "B", "-", "_", "0", "=", " ", "."]) {
        if (value[i] === c) continue;
        assert.equal(sealed.open(P, value.slice(0, i) + c + value.slice(i + 1), { now: T0 + 1, secret: SECRET }), null, `character ${i} of ${value.length} became ${JSON.stringify(c)}`);
      }
    }
    // the last character holds bits that are not part of the value: all 64 spellings of it, one of which is the real one
    const last = value.length - 1;
    for (const c of ALPHABET) {
      if (c === value[last]) continue;
      assert.equal(sealed.open(P, value.slice(0, last) + c, { now: T0 + 1, secret: SECRET }), null, `last character became ${c}`);
    }
    assert.ok(sealed.open(P, value, { now: T0 + 1, secret: SECRET }), "and the real one still opens");
  });

  it("is refused when it is cut short, or has anything after it", () => {
    const { value } = sealed.seal(P, { token: "tok-lea" }, 300, { now: T0, secret: SECRET });
    for (let n = 0; n < value.length; n++) assert.equal(sealed.open(P, value.slice(0, n), { now: T0 + 1, secret: SECRET }), null, `cut to ${n}`);
    for (const c of [...ALPHABET, "=", "==", ".", " ", "\n", "%41", "AA"]) assert.equal(sealed.open(P, value + c, { now: T0 + 1, secret: SECRET }), null, `with ${JSON.stringify(c)} after`);
    assert.equal(sealed.open(P, " " + value, { now: T0 + 1, secret: SECRET }), null);
    assert.equal(sealed.open(P, value.replace(/^1\./, "2."), { now: T0 + 1, secret: SECRET }), null, "another version");
    assert.equal(sealed.open(P, value.slice(2), { now: T0 + 1, secret: SECRET }), null, "without the version");
  });

  it("is refused when it is not a string at all, or not one this server wrote", () => {
    const opts = { now: T0, secret: SECRET };
    for (const v of [undefined, null, 0, 1, true, {}, [], ["1.AAAA"], () => "1.AAAA", "", "1.", "1.A", "1.AAAA", "null", "{}", "tok-lea", JSON.stringify({ token: "tok-lea", refresh: null, email: "lea@acme.test" }), "A".repeat(9000), "1." + "A".repeat(9000)]) {
      assert.equal(sealed.open(P, v as any, opts), null, JSON.stringify(v)?.slice(0, 40) ?? String(v));
    }
  });

  it("is for its purpose only, though the key is the same one", () => {
    const { value } = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: SECRET });
    assert.ok(sealed.open(P, value, { now: T0, secret: SECRET }));
    for (const other of [P + "x", P.slice(0, -1), "", "webx-studio/other/1", P.toUpperCase()]) assert.equal(sealed.open(other, value, { now: T0, secret: SECRET }), null, JSON.stringify(other));
  });

  it("is of the secret it was sealed under: another secret, a changed one, none at all", () => {
    const { value } = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: SECRET });
    for (const other of [SECRET + "x", SECRET.slice(0, -1), SECRET.toUpperCase(), "another-secret-of-the-same-length--", " " + SECRET]) {
      assert.equal(sealed.open(P, value, { now: T0, secret: other }), null, JSON.stringify(other));
    }
    assert.equal(sealed.open(P, value, { now: T0, secret: "" }), null, "no secret is the process's own, not the empty one");
    assert.ok(sealed.open(P, value, { now: T0, secret: SECRET }));
  });

  it("takes its key from STRAPI_INTERNAL_SECRET when no secret is passed", () => {
    assert.equal(config.STRAPI_INTERNAL_SECRET, SECRET);
    const { value } = sealed.seal(P, { n: 1 }, 300, { now: T0 });
    assert.ok(sealed.open(P, value, { now: T0, secret: SECRET }));
    assert.ok(sealed.open(P, value, { now: T0 }));
    assert.equal(sealed.open(P, value, { now: T0, secret: "something-else" }), null);
  });

  it("is good until its moment, and not at it, nor after", () => {
    const { value } = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: SECRET });
    assert.ok(sealed.open(P, value, { now: T0, secret: SECRET }));
    assert.ok(sealed.open(P, value, { now: T0 + 299_999, secret: SECRET }));
    for (const late of [300_000, 300_001, 3_600_000, 10 * 365 * 86_400_000]) assert.equal(sealed.open(P, value, { now: T0 + late, secret: SECRET }), null, "after " + late);
  });

  it("needs a purpose and a lifetime to be made", () => {
    assert.throws(() => sealed.seal("", {}, 300, { secret: SECRET }));
    for (const ttl of [0, -1, NaN, Infinity]) assert.throws(() => sealed.seal(P, {}, ttl, { secret: SECRET }), String(ttl));
  });
});

describe("a process with no secret to seal under", () => {
  it("makes one up for itself: values open in it, and in no other process, and under no configured secret", () => {
    const { value } = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: "" });
    assert.ok(sealed.open(P, value, { now: T0, secret: "" }));
    assert.equal(sealed.open(P, value, { now: T0, secret: SECRET }), null);
    // a restart: what the process made up is gone, and a new one is made
    delete (globalThis as any)[HELD];
    assert.equal(sealed.open(P, value, { now: T0, secret: "" }), null);
    const again = sealed.seal(P, { n: 1 }, 300, { now: T0, secret: "" });
    assert.ok(sealed.open(P, again.value, { now: T0, secret: "" }));
  });

  it("says so once, in production", () => {
    const warn = mock.method(console, "warn", () => {});
    const env = process.env as Record<string, string | undefined>;
    const before = env.NODE_ENV;
    try {
      env.NODE_ENV = "production";
      for (let i = 0; i < 3; i++) sealed.seal(P, {}, 300, { secret: "" });
      assert.equal(warn.mock.callCount(), 1);
      assert.match(String(warn.mock.calls[0].arguments[0]), /STRAPI_INTERNAL_SECRET/);
      // and not at all where a secret is set
      delete (globalThis as any)[HELD];
      sealed.seal(P, {}, 300, { secret: SECRET });
      assert.equal(warn.mock.callCount(), 1);
    } finally {
      if (before === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = before;
    }
  });

  it("says once, in production, that a secret is short, and says nothing of a long one or outside production", () => {
    const warn = mock.method(console, "warn", () => {});
    const env = process.env as Record<string, string | undefined>;
    const before = env.NODE_ENV;
    try {
      env.NODE_ENV = "development";
      sealed.seal(P, {}, 300, { secret: "tobemodified" });
      assert.equal(warn.mock.callCount(), 0, "not outside production");
      env.NODE_ENV = "production";
      sealed.seal(P, {}, 300, { secret: "x".repeat(16) });
      sealed.seal(P, {}, 300, { secret: SECRET });
      assert.equal(warn.mock.callCount(), 0, "sixteen characters and more are not short");
      for (let i = 0; i < 3; i++) sealed.seal(P, {}, 300, { secret: "tobemodified" });
      assert.equal(warn.mock.callCount(), 1, "once, not on every value");
      assert.match(String(warn.mock.calls[0].arguments[0]), /STRAPI_INTERNAL_SECRET is only 12 characters/);
      assert.doesNotMatch(String(warn.mock.calls[0].arguments[0]), /tobemodified/, "the secret is not repeated in the log");
    } finally {
      if (before === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = before;
    }
  });
});

describe("used once", () => {
  it("is spent by the first call and by no other", () => {
    assert.equal(sealed.isSpent(P, "id-1"), false);
    assert.equal(sealed.spend(P, "id-1", T0 + 1000, { now: T0 }), true);
    assert.equal(sealed.isSpent(P, "id-1"), true);
    assert.equal(sealed.spend(P, "id-1", T0 + 1000, { now: T0 }), false);
    assert.equal(sealed.spend(P, "id-1", T0 + 1000, { now: T0 + 1 }), false);
  });

  it("is of the id and of the purpose: another id, or the same id under another purpose, is another thing", () => {
    assert.equal(sealed.spend(P, "id-1", T0 + 1000, { now: T0 }), true);
    assert.equal(sealed.isSpent(P, "id-2"), false);
    assert.equal(sealed.spend(P, "id-2", T0 + 1000, { now: T0 }), true);
    assert.equal(sealed.isSpent("webx-studio/other/1", "id-1"), false);
    assert.equal(sealed.spend("webx-studio/other/1", "id-1", T0 + 1000, { now: T0 }), true);
    assert.equal(sealed.spend(P, "id-1", T0 + 1000, { now: T0 }), false);
  });

  it("is forgotten once the value would not open any more, so the list does not grow without end", () => {
    sealed.spend(P, "old", T0 + 1000, { now: T0 });
    sealed.spend(P, "new", T0 + 5000, { now: T0 + 1500 });
    assert.equal(sealed.isSpent(P, "old"), false, "its moment is past: open() refuses the value on its own");
    assert.equal(sealed.isSpent(P, "new"), true);
    assert.equal(held().spent.size, 1);
  });

  it("holds a bounded number, the oldest going first", () => {
    for (let i = 0; i <= 10_000; i++) sealed.spend(P, "id-" + i, T0 + 3_600_000, { now: T0 });
    assert.equal(held().spent.size, 10_000);
    assert.equal(sealed.isSpent(P, "id-0"), false, "the oldest was let go");
    assert.equal(sealed.isSpent(P, "id-1"), true);
    assert.equal(sealed.isSpent(P, "id-10000"), true);
  });
});

describe("a pending sign-in", () => {
  const state = { token: "tok-lea@acme.test", refresh: "r1:lea@acme.test", email: "lea@acme.test" };
  const LABEL = "webx-studio/mfa-pending/1";

  it("opens to the token, the refresh token and the e-mail it was made with, and to nothing else", () => {
    const v = pending.sealMfaPending(state, { now: T0 });
    const o = pending.openMfaPending(v, { now: T0 + 1000 })!;
    assert.deepEqual({ token: o.token, refresh: o.refresh, email: o.email }, state);
    assert.deepEqual(Object.keys(o).sort(), ["email", "expiresAt", "id", "refresh", "token"]);
    assert.equal(pending.openMfaPending(pending.sealMfaPending({ ...state, refresh: null }, { now: T0 }), { now: T0 })!.refresh, null);
  });

  it("is good for as long as MFA_PENDING_TTL says, by the server's own clock", () => {
    assert.equal(config.MFA_PENDING_TTL, 300);
    const v = pending.sealMfaPending(state, { now: T0 });
    assert.ok(pending.openMfaPending(v, { now: T0 + 299_999 }));
    assert.equal(pending.openMfaPending(v, { now: T0 + 300_000 }), null);
  });

  it("is not made of a token, or an e-mail, that is not there", () => {
    for (const bad of [{ ...state, token: "" }, { ...state, email: "" }, { ...state, refresh: undefined }, { ...state, refresh: 7 }, { ...state, token: 5 }, { ...state, email: null }, {}, null, undefined, "tok-lea@acme.test"]) {
      assert.throws(() => pending.sealMfaPending(bad as any), JSON.stringify(bad));
    }
  });

  it("is used up by spendMfaPending, once, and then opens no more", () => {
    const v = pending.sealMfaPending(state, { now: T0 });
    const o = pending.openMfaPending(v, { now: T0 })!;
    assert.equal(pending.spendMfaPending(o, { now: T0 }), true);
    assert.equal(pending.spendMfaPending(o, { now: T0 }), false);
    assert.equal(pending.openMfaPending(v, { now: T0 }), null);
  });

  it("opening it does not use it up", () => {
    const v = pending.sealMfaPending(state, { now: T0 });
    for (let i = 0; i < 5; i++) assert.ok(pending.openMfaPending(v, { now: T0 + i }));
  });

  it("is not a value of another purpose, whatever it holds", () => {
    const other = sealed.seal("webx-studio/other/1", state, 300, { now: T0 }).value;
    assert.equal(pending.openMfaPending(other, { now: T0 }), null);
    assert.ok(pending.openMfaPending(sealed.seal(LABEL, state, 300, { now: T0 }).value, { now: T0 }), "the label is part of the cookie's format");
  });

  it("is not a value of its own purpose that holds something else", () => {
    for (const data of [{ token: 5, refresh: null, email: "e" }, { token: "t", refresh: 7, email: "e" }, { token: "t", refresh: null }, { token: "t", refresh: null, email: "" }, { token: "", refresh: null, email: "e" },
      { token: "t", email: "e" }, "a string", null, 7, [], [state], { token: { a: 1 }, refresh: null, email: "e" }]) {
      assert.equal(pending.openMfaPending(sealed.seal(LABEL, data, 300, { now: T0 }).value, { now: T0 }), null, JSON.stringify(data));
    }
  });

  it("is not a value that holds the engine's token and e-mail as JSON", () => {
    assert.equal(pending.openMfaPending(JSON.stringify(state), { now: T0 }), null);
    assert.equal(pending.openMfaPending(encodeURIComponent(JSON.stringify(state)), { now: T0 }), null);
  });
});
