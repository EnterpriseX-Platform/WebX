// C4 step 8 against a live Strapi (docs/c4-identity-plan.md): when a service account calls on someone's behalf, Strapi believes who
// is acting only from webx-control's signed token, and lets them do what their base role allows. A stand-in for webx-control serves
// the key set and each workspace's mode on CONFORMANCE_CONTROL_PORT (the Strapi under test has WEBX_CONTROL_URL pointing at it and
// WEBX_CONTROL_ENGINE_TOKEN = CONFORMANCE_ENGINE_TOKEN), and the tokens are made here with its key, so forged, expired and odd ones
// can be made too. acme signs in through webx-control ("both") and initech does not ("legacy").
//
// Skipped unless CONFORMANCE_STRAPI_URL, CONFORMANCE_CONTROL_PORT, CONFORMANCE_ENGINE_TOKEN and the scheduler's password are set; CI
// runs it in the e2e-cross-tenant-isolation job. It writes FAQ entries and a custom role prefixed "acting<time>" and removes them.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";

const env = (k: string) => process.env[k] || "";
const URL_ = env("CONFORMANCE_STRAPI_URL").replace(/\/$/, "");
const PORT = Number(env("CONFORMANCE_CONTROL_PORT") || 0);
const ENGINE_TOKEN = env("CONFORMANCE_ENGINE_TOKEN");
const SCHEDULER = env("CONFORMANCE_SCHEDULER_EMAIL") || "scheduler@webx.local";
const SCHEDULER_PASSWORD = env("CONFORMANCE_SCHEDULER_PASSWORD");
const ACME_EDITOR = env("CONFORMANCE_MAIN_EMAIL") || "acme-editor@acme.local";
const INITECH_EDITOR = env("CONFORMANCE_OTHER_EMAIL") || "initech-editor@initech.local";
const configured = Boolean(URL_ && PORT && ENGINE_TOKEN && SCHEDULER_PASSWORD);

const MODES: Record<string, string> = { acme: "both", initech: "legacy" };
const ADMIN = "conformance-control-admin";
/** What the operator's tool kept in the stand-in webx-control, by "<workspace>:<engine>" (C4 step 10). */
const credentials: Record<string, { kind: string; principal: string; secret: string }> = {};
const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" }) as { x: string };
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const { privateKey: OTHER_KEY } = crypto.generateKeyPairSync("ed25519");
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowSecs = () => Math.floor(Date.now() / 1000);

/** A token as webx-control makes one for an engine (identity.rs issue_token, aud "engine"). */
function token(over: Record<string, unknown> = {}, o: { key?: crypto.KeyObject; kid?: string } = {}): string {
  const t = nowSecs();
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: o.kid ?? KID });
  const c = b64({
    iss: "webx-control", aud: "engine", sub: ACME_EDITOR, uid: "7", sid: "S-acting", tid: "acme", role: "editor", crole: null, sa: false,
    superAdmin: false, mfa: true, amr: [], scope: "full", tenants: [], iat: t, nbf: t, exp: t + 60, jti: crypto.randomUUID(), ...over,
  });
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), o.key ?? KEY).toString("base64url")}`;
}

describe("Strapi believes who is acting only from webx-control's signed token (C4 step 8)", { skip: configured ? false : "CONFORMANCE_STRAPI_URL, CONFORMANCE_CONTROL_PORT, CONFORMANCE_ENGINE_TOKEN and CONFORMANCE_SCHEDULER_PASSWORD required" }, () => {
  let control: http.Server;
  let scheduler = "";
  let editorOwn = "";
  const prefix = `acting${Date.now()}`;
  const made: string[] = [];
  let customRoleId = "";

  /** The content API as the scheduler's account, acting for whoever `headers` names. */
  async function cm(method: string, path: string, headers: Record<string, string>, body?: unknown, as = scheduler) {
    const r = await fetch(`${URL_}/content-manager/collection-types/${path}`, {
      method, headers: { Authorization: `Bearer ${as}`, "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  }
  const acting = (t: string) => ({ "X-WebX-Acting": t });
  const list = async (h: Record<string, string>, as?: string) => cm("GET", `api::faq.faq?page=1&pageSize=200&locale=th`, h, undefined, as);
  const questions = (r: { json: any }) => (r.json?.results ?? []).map((x: any) => x.question as string);
  async function create(h: Record<string, string>, question: string) {
    const r = await cm("POST", `api::faq.faq?locale=th`, h, { question, answer: "a", order: 1, locale: "th" });
    if (r.status === 200 || r.status === 201) made.push(r.json?.data?.documentId);
    return r;
  }
  async function login(email: string, password: string) {
    const r = await fetch(`${URL_}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
    const j: any = await r.json();
    assert.ok(j?.data?.token, `${email} signs in to Strapi`);
    return j.data.token as string;
  }

  before(async () => {
    control = http.createServer((req, res) => {
      const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url === "/.well-known/jwks.json") return send(200, { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: KID, x: JWK.x }] });
      // C4 step 10: the operator's tool keeps a workspace's own engine credential here (webx-control/tools/engine-credentials.mjs)
      const kept = /^\/admin\/engines\/([a-z0-9-]+)\/credential$/.exec(req.url || "");
      if (kept && req.method === "PUT") {
        if (req.headers.authorization !== `Bearer ${ADMIN}`) return send(401, { error: "the admin token" });
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          const body = JSON.parse(raw || "{}");
          credentials[`${kept[1]}:${body.kind}`] = body;
          send(200, { data: [] });
        });
        return;
      }
      const m = /^\/engine\/tenants\/([a-z0-9-]+)\/sign-in$/.exec(req.url || "");
      if (m) {
        if (req.headers.authorization !== `Bearer ${ENGINE_TOKEN}`) return send(401, { error: "the engine credential" });
        return send(200, { data: { tenantKey: m[1], mode: MODES[m[1]] ?? "legacy" } });
      }
      send(404, {});
    });
    await new Promise<void>((ok) => control.listen(PORT, "127.0.0.1", ok));
    scheduler = await login(SCHEDULER, SCHEDULER_PASSWORD);
    if (env("CONFORMANCE_MAIN_PASSWORD")) editorOwn = await login(ACME_EDITOR, env("CONFORMANCE_MAIN_PASSWORD"));
  });

  after(async () => {
    for (const id of made.filter(Boolean)) await cm("DELETE", `api::faq.faq/${id}?locale=th`, {}).catch(() => {});
    // the workspace's service account the step 10 case made
    const svc = await fetch(`${URL_}/admin/users?pageSize=20&_q=svc-acme`, { headers: { Authorization: `Bearer ${scheduler}` } }).then((r) => r.json()).catch(() => null);
    for (const u of (svc as any)?.data?.results ?? []) {
      if (String(u.email).startsWith("svc-acme@")) await fetch(`${URL_}/admin/users/${u.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${scheduler}` } }).catch(() => {});
    }
    if (customRoleId) await cm("DELETE", `api::custom-role.custom-role/${customRoleId}`, {}).catch(() => {});
    await new Promise<void>((ok) => control?.close(() => ok()));
  });

  it("an editor's token: they write in their workspace, which reads it, and another workspace does not", async () => {
    const r = await create(acting(token()), `${prefix} editor`);
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    assert.ok(questions(await list(acting(token()))).includes(`${prefix} editor`), "acme reads it");
    const initech = await list(acting(token({ tid: "initech", sub: INITECH_EDITOR })));
    assert.equal(initech.status, 200);
    assert.ok(!questions(initech).includes(`${prefix} editor`), "initech's people do not");
  });

  it("forged, expired, Studio's own and malformed tokens are refused", async () => {
    const bad: [string, string][] = [
      ["another key under webx-control's key id", token({}, { key: OTHER_KEY })],
      ["an unknown key", token({}, { key: OTHER_KEY, kid: "nope" })],
      ["expired", token({ exp: nowSecs() - 120, nbf: nowSecs() - 180, iat: nowSecs() - 180 })],
      ["Studio's own token, for another audience", token({ aud: "webx-studio" })],
      ["no session and no job", token({ sid: null })],
      ["garbage", "a.b.c"],
    ];
    for (const [what, t] of bad) assert.equal((await list(acting(t))).status, 403, what);
  });

  it("the old headers, when sent too, must say what the token says", async () => {
    const r = await list({ ...acting(token()), "X-WebX-Acting-Tenant": "initech", "X-WebX-Acting-Email": ACME_EDITOR });
    assert.equal(r.status, 403);
  });

  it("a viewer reads and does not write", async () => {
    const v = token({ role: "viewer" });
    assert.equal((await list(acting(v))).status, 200);
    assert.equal((await create(acting(v), `${prefix} viewer`)).status, 403);
  });

  it("an author makes entries and changes only their own, and does not publish", async () => {
    const someoneElse = await create(acting(token({ sub: INITECH_EDITOR })), `${prefix} not the author's`);
    assert.ok(someoneElse.status === 200 || someoneElse.status === 201, JSON.stringify(someoneElse.json));
    const a = token({ role: "author" });
    const own = await create(acting(a), `${prefix} author's own`);
    assert.ok(own.status === 200 || own.status === 201, JSON.stringify(own.json));
    const ownId = own.json.data.documentId;
    assert.equal((await cm("PUT", `api::faq.faq/${ownId}?locale=th`, acting(a), { question: `${prefix} author's own, changed` })).status, 200, "their own");
    assert.equal((await cm("PUT", `api::faq.faq/${someoneElse.json.data.documentId}?locale=th`, acting(a), { question: "taken over" })).status, 403, "someone else's");
    assert.equal((await cm("POST", `api::faq.faq/${ownId}/actions/publish?locale=th`, acting(a), {})).status, 403, "no publishing");
    const seen = questions(await list(acting(a)));
    assert.ok(seen.includes(`${prefix} author's own, changed`), "reads their own");
    assert.ok(!seen.includes(`${prefix} not the author's`), "and not others'");
  });

  it("a custom role, named in the token, narrows the base role", async () => {
    const role = await cm("POST", "api::custom-role.custom-role", {}, { tenantKey: "acme", roleKey: `${prefix}-no-create`.toLowerCase(), name: `${prefix} no create`, permissions: { "api::faq.faq": { view: true, create: false, update: false, delete: false, publish: false } } });
    assert.ok(role.status === 200 || role.status === 201, JSON.stringify(role.json));
    customRoleId = role.json.data.documentId;
    const t = token({ crole: `${prefix}-no-create`.toLowerCase() });
    assert.equal((await create(acting(t), `${prefix} narrowed`)).status, 403);
  });

  it("the old unsigned headers: refused in a workspace that signs in through webx-control, believed in one that does not", async () => {
    assert.equal((await list({ "X-WebX-Acting-Email": ACME_EDITOR, "X-WebX-Acting-Tenant": "acme" })).status, 403, "acme: only the token");
    const initech = await list({ "X-WebX-Acting-Email": INITECH_EDITOR, "X-WebX-Acting-Tenant": "initech" });
    assert.equal(initech.status, 200, "initech: its roster, as before step 8");
    assert.ok(!questions(initech).includes(`${prefix} editor`));
  });

  it("a workspace's own service account (C4 step 10): for its own workspace only, only with a token, rotated with no downtime", async () => {
    const env = {
      WEBX_CONTROL_URL: `http://127.0.0.1:${PORT}`, WEBX_CONTROL_ADMIN_TOKEN: ADMIN,
      STRAPI_URL: URL_, STRAPI_OPERATOR_EMAIL: SCHEDULER, STRAPI_OPERATOR_PASSWORD: SCHEDULER_PASSWORD,
    };
    const tool: any = await import("../../../webx-control/tools/engine-credentials.mjs");
    const quiet = () => {};
    await tool.provision({ tenant: "acme", engine: "strapi", env, log: quiet });
    const first = { ...credentials["acme:strapi"] };
    assert.equal(first.principal, "svc-acme@svc.webx.internal", "the operator's tool kept acme's account in webx-control");
    const svc = await login(first.principal, first.secret);
    // with its own workspace's token it works for the person the token names
    const r = await cm("POST", `api::faq.faq?locale=th`, acting(token()), { question: `${prefix} through acme's own account`, answer: "a", order: 1, locale: "th" }, svc);
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    made.push(r.json?.data?.documentId);
    assert.ok(questions(await list(acting(token()), svc)).includes(`${prefix} through acme's own account`));
    // workspace A's credential with workspace B's token: refused (the leak test)
    assert.equal((await list(acting(token({ tid: "initech", sub: INITECH_EDITOR })), svc)).status, 403, "another workspace's token");
    assert.equal((await cm("POST", `api::faq.faq?locale=th`, acting(token({ tid: "initech", sub: INITECH_EDITOR })), { question: `${prefix} into initech`, answer: "a", order: 1, locale: "th" }, svc)).status, 403);
    // on its own, nothing; nor with the old headers, which are not for it
    assert.equal((await list({}, svc)).status, 403, "a credential alone");
    assert.equal((await list({ "X-WebX-Acting-Email": ACME_EDITOR, "X-WebX-Acting-Tenant": "acme" }, svc)).status, 403, "the old headers");
    // the workspaces' records are the shared account's bookkeeping, not its
    assert.equal((await cm("GET", "api::tenant.tenant?page=1&pageSize=10", acting(token()), undefined, svc)).status, 403, "the workspaces' records");
    // rotated: webx-control has the new password, the session Studio already holds keeps working, the old password is gone
    await tool.rotate({ tenant: "acme", engine: "strapi", env, log: quiet });
    const second = credentials["acme:strapi"];
    assert.notEqual(second.secret, first.secret);
    await login(second.principal, second.secret);
    assert.equal((await list(acting(token()), svc)).status, 200, "no downtime");
    const old = await fetch(`${URL_}/admin/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: first.principal, password: first.secret }) });
    assert.equal(old.ok, false, "the old password no longer signs in");
  });

  it("from an account that is not a service account, the acting headers are ignored: its own session scopes it", async (t) => {
    if (!editorOwn) return t.skip("CONFORMANCE_MAIN_PASSWORD not set");
    const r = await list(acting(token({ tid: "initech", sub: INITECH_EDITOR })), editorOwn);
    assert.equal(r.status, 200);
    assert.ok(questions(r).includes(`${prefix} editor`), "acme's editor still reads acme's rows, whatever the header says");
  });
});
