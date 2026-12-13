#!/usr/bin/env node
// A sign-in provider for tests only (C4 step 6, docs/c4-identity-plan.md): OpenID Connect discovery, the authorization endpoint,
// the token endpoint and a key set, enough for Studio's lib/oidc.ts (openid-client) to sign someone in with the authorization
// code flow, PKCE and a nonce. It asks nobody anything: /authorize signs in whoever the test said comes next (POST /_next with
// {email}), or the first user, and sends the browser straight back. Never run it anywhere but a test.
//
//   node e2e/support/mock-oidc.mjs --port 9400 [--client webx-studio --secret mock-secret]
//   import { startMockOidc } from "./mock-oidc.mjs"   // { issuer, setNext(email), stop() }
//
// The ID token is RS256, signed with a key made at start: {iss, sub, aud, exp, iat, auth_time, nonce?, email, email_verified, amr}.
// A user's `amr` defaults to ["pwd"]; give one ["pwd", "otp", "mfa"] to say the provider checked a second factor.
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { fileURLToPath } from "node:url";

const b64url = (b) => Buffer.from(b).toString("base64url");

/**
 * @param {{ port?: number, host?: string, clientId?: string, clientSecret?: string, users?: { email: string, sub?: string, emailVerified?: boolean, amr?: string[] }[] }} [opts]
 */
export async function startMockOidc({ port = 0, host = "localhost", clientId = "webx-studio", clientSecret = "mock-secret", users } = {}) {
  const people = new Map(
    (users ?? [{ email: "ann@acme.local" }]).map((u) => [u.email.toLowerCase(), { sub: u.sub ?? "sub-" + u.email.toLowerCase(), emailVerified: u.emailVerified ?? true, amr: u.amr ?? ["pwd"], email: u.email.toLowerCase() }]),
  );
  let next = null;
  const codes = new Map();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = b64url(randomBytes(8));
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  let issuer = "";

  const idToken = (claims) => {
    const h = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const c = b64url(JSON.stringify(claims));
    return `${h}.${c}.${b64url(sign("sha256", Buffer.from(`${h}.${c}`), privateKey))}`;
  };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((ok) => { let s = ""; req.on("data", (d) => (s += d)); req.on("end", () => ok(s)); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, issuer || "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        return send(res, 200, {
          issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"], code_challenge_methods_supported: ["S256"],
          scopes_supported: ["openid", "email", "profile"], grant_types_supported: ["authorization_code"],
        });
      }
      if (req.method === "GET" && url.pathname === "/jwks") return send(res, 200, { keys: [jwk] });
      if (req.method === "POST" && url.pathname === "/_next") {
        const { email } = JSON.parse((await readBody(req)) || "{}");
        if (!people.has(String(email).toLowerCase())) return send(res, 404, { error: "no such user" });
        next = String(email).toLowerCase();
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/_users") {
        const u = JSON.parse((await readBody(req)) || "{}");
        people.set(u.email.toLowerCase(), { sub: u.sub ?? "sub-" + u.email.toLowerCase(), emailVerified: u.emailVerified ?? true, amr: u.amr ?? ["pwd"], email: u.email.toLowerCase() });
        return send(res, 200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/authorize") {
        const p = url.searchParams;
        if (p.get("client_id") !== clientId || p.get("response_type") !== "code") return send(res, 400, { error: "invalid_request" });
        if (p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) return send(res, 400, { error: "pkce required" });
        const redirect = p.get("redirect_uri");
        if (!redirect) return send(res, 400, { error: "redirect_uri required" });
        const who = people.get(next ?? "") ?? people.get(p.get("login_hint")?.toLowerCase() ?? "") ?? [...people.values()][0];
        next = null;
        const code = b64url(randomBytes(24));
        codes.set(code, { who, redirect, challenge: p.get("code_challenge"), nonce: p.get("nonce"), at: Date.now() });
        const back = new URL(redirect);
        back.searchParams.set("code", code);
        if (p.get("state")) back.searchParams.set("state", p.get("state"));
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (req.method === "POST" && url.pathname === "/token") {
        const form = new URLSearchParams(await readBody(req));
        let id = form.get("client_id"), secret = form.get("client_secret");
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "");
        if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
        if (id !== clientId || secret !== clientSecret) return send(res, 401, { error: "invalid_client" });
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (form.get("grant_type") !== "authorization_code" || !grant || Date.now() - grant.at > 60_000) return send(res, 400, { error: "invalid_grant" });
        if (form.get("redirect_uri") !== grant.redirect) return send(res, 400, { error: "invalid_grant", error_description: "redirect_uri" });
        if (b64url(createHash("sha256").update(form.get("code_verifier") ?? "").digest()) !== grant.challenge) return send(res, 400, { error: "invalid_grant", error_description: "pkce" });
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: issuer, sub: grant.who.sub, aud: clientId, iat: now, exp: now + 300, auth_time: now,
          email: grant.who.email, email_verified: grant.who.emailVerified, amr: grant.who.amr, ...(grant.nonce ? { nonce: grant.nonce } : {}),
        };
        return send(res, 200, { access_token: b64url(randomBytes(24)), token_type: "Bearer", expires_in: 300, id_token: idToken(claims), scope: "openid email profile" });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 500, { error: String(e?.message ?? e) });
    }
  });
  await new Promise((ok) => server.listen(port, host, ok));
  issuer = `http://${host}:${server.address().port}`;
  return {
    issuer,
    clientId,
    clientSecret,
    setNext: (email) => { next = email.toLowerCase(); },
    addUser: (u) => people.set(u.email.toLowerCase(), { sub: u.sub ?? "sub-" + u.email.toLowerCase(), emailVerified: u.emailVerified ?? true, amr: u.amr ?? ["pwd"], email: u.email.toLowerCase() }),
    stop: () => new Promise((ok) => server.close(ok)),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
  const users = (arg("users", "ann@acme.local") || "").split(",").filter(Boolean).map((email) => ({ email }));
  const p = await startMockOidc({ port: Number(arg("port", "9400")), clientId: arg("client", "webx-studio"), clientSecret: arg("secret", "mock-secret"), users });
  console.log(`[mock-oidc] ${p.issuer} (client ${p.clientId}); test use only`);
}
