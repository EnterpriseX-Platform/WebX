// The middleware and a session made by webx-control (C4 step 6): a page whose access token has run out goes through
// /auth/resume to be refreshed, an API call does not (its route answers), and refreshing, switching and logging out do not
// count against the 10 sign-ins per 10 minutes. A file of its own: the limiter reads its cap when the module loads.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

const HOST = "studio.example.org";
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
// the middleware reads only the expiry, unchecked, so the signature here is any text
const token = (exp: number) => `${b64({ alg: "EdDSA", kid: "k" })}.${b64({ sid: "S1", exp })}.c2ln`;
const secs = () => Math.floor(Date.now() / 1000);

describe("the middleware with a webx-control session", () => {
  let middleware: (req: any) => Response;
  let NextRequest: new (url: string, init?: any) => any;

  before(async () => {
    process.env.WEBX_AUTH_RATE_MAX = "2";
    process.env.WEBX_API_RATE_MAX = "100000";
    ({ NextRequest } = await import("next/server"));
    ({ middleware } = await import("../middleware"));
  });

  const page = (path: string, cookie: string) => middleware(new NextRequest(`https://${HOST}${path}`, { headers: { host: HOST, cookie } }));
  const post = (path: string, cookie = "") =>
    middleware(new NextRequest(`https://${HOST}${path}`, { method: "POST", headers: { host: HOST, cookie, "sec-fetch-site": "same-origin", origin: `https://${HOST}` } }));

  it("a page whose access token has run out goes to /auth/resume, and comes back to where it was going", () => {
    const r = page("/content?type=article", `webx_cs=${token(secs() - 5)}`);
    assert.equal(r.status, 307);
    const to = new URL(r.headers.get("location")!);
    assert.equal(to.pathname, "/auth/resume");
    assert.equal(to.searchParams.get("next"), "/content?type=article");
  });

  it("so does one about to run out, and one that is not a token at all", () => {
    assert.equal(new URL(page("/dashboard", `webx_cs=${token(secs() + 10)}`).headers.get("location")!).pathname, "/auth/resume");
    assert.equal(new URL(page("/dashboard", "webx_cs=garbage").headers.get("location")!).pathname, "/auth/resume");
  });

  it("a page with a good token goes on (the page itself checks the session)", () => {
    const r = page("/dashboard", `webx_cs=${token(secs() + 600)}`);
    assert.equal(r.headers.get("location"), null);
    assert.equal(r.headers.get("x-middleware-next"), "1");
  });

  it("an API call is never sent round: its route answers 401 itself", () => {
    const r = middleware(new NextRequest(`https://${HOST}/api/cms/entries`, { headers: { host: HOST, cookie: `webx_cs=${token(secs() - 5)}` } }));
    assert.equal(r.headers.get("location"), null);
  });

  it("the resume page is open without a session, and no session at all still goes to the sign-in page", () => {
    assert.equal(page("/auth/resume?next=/dashboard", "").headers.get("location"), null);
    assert.equal(new URL(page("/dashboard", "").headers.get("location")!).pathname, "/login");
  });

  it("refreshing, switching and logging out do not use up the sign-in attempts", () => {
    for (let i = 0; i < 10; i++) {
      assert.equal(post("/api/auth/refresh").status, 200, `refresh ${i + 1}`);
      assert.equal(post("/api/auth/switch").status, 200, `switch ${i + 1}`);
      assert.equal(post("/api/auth/logout").status, 200, `logout ${i + 1}`);
    }
    assert.equal(post("/api/auth/login").status, 200);
    assert.equal(post("/api/auth/mfa/verify-login").status, 200);
    assert.equal(post("/api/auth/login").status, 429, "the sign-in limit itself is live");
  });
});
