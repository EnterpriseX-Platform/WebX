#!/usr/bin/env node
// Who a write is for (R3, docs/c4-identity-plan.md D18; src/acting.rs): with WEBX_CONTROL_URL and WEBX_CONTROL_ENGINE_TOKEN set,
// the engine believes a write only on webx-control's signed engine token, for its write token's own tenant, and holds it to the
// person's base role and custom role. A stand-in webx-control here serves the key set and the custom roles; the tokens are made
// with its key, so forged, expired and odd ones can be made too. Imports the snapshot into a throwaway database, mints write tokens
// for acme and initech, starts the engine, checks, stops. Needs a release build.
//
//   node tools/acting-test.mjs [--port 1394] [--control-port 1395]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import crypto from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1394");
const CONTROL_PORT = Number(arg("control-port", "1395"));
const BASE = `http://localhost:${PORT}`;
const ENGINE_TOKEN = "acting-test-engine-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-read-engine.exe" : "webx-read-engine");
if (!existsSync(exe)) throw new Error(`no engine binary at ${exe}: cargo build --release first`);

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };

// ---- webx-control, standing in: its key set and the workspaces' custom roles
const { privateKey: KEY, publicKey: PUB } = crypto.generateKeyPairSync("ed25519");
const JWK = PUB.export({ format: "jwk" });
const KID = Buffer.from(JWK.x, "base64url").subarray(0, 8).toString("base64url");
const { privateKey: OTHER_KEY } = crypto.generateKeyPairSync("ed25519");
const ROLES = { acme: [{ tenantKey: "acme", roleKey: "no-delete", permissions: { "api::faq.faq": { create: true, update: true, delete: false, publish: true } } }] };
const control = http.createServer((req, res) => {
  const send = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (req.url === "/.well-known/jwks.json") return send(200, { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid: KID, x: JWK.x }] });
  const m = /^\/engine\/tenants\/([a-z0-9-]+)\/custom-roles$/.exec(req.url || "");
  if (m) return req.headers.authorization === `Bearer ${ENGINE_TOKEN}` ? send(200, { data: ROLES[m[1]] ?? [] }) : send(401, {});
  send(404, {});
});

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
function token(over = {}, o = {}) {
  const t = now();
  const h = b64({ alg: "EdDSA", typ: "JWT", kid: o.kid ?? KID });
  const c = b64({ iss: "webx-control", aud: "engine", sub: "ed@acme.example", uid: "u-ed", sid: "S1", tid: "acme", role: "editor", crole: null, sa: false, iat: t, nbf: t, exp: t + 60, jti: crypto.randomUUID(), ...over });
  return `${h}.${c}.${crypto.sign(null, Buffer.from(`${h}.${c}`), o.key ?? KEY).toString("base64url")}`;
}
const author = (over = {}) => token({ sub: "au@acme.example", uid: "u-au", role: "author", ...over });

const dir = mkdtempSync(join(tmpdir(), "webx-acting-"));
const db = join(dir, "engine.db");
const sh = (args) => {
  const r = spawnSync(exe, args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
let engine;
try {
  await new Promise((ok) => control.listen(CONTROL_PORT, "127.0.0.1", ok));
  sh(["import", "--snapshot", "snapshot/snapshot.json", "--db", db]);
  const acme = sh(["token", "--db", db, "--tenant", "acme", "--label", "studio"]);
  const initech = sh(["token", "--db", db, "--tenant", "initech"]);
  engine = spawn(exe, ["--port", PORT, "--db", db, "--uploads", join(dir, "uploads")], {
    cwd: root, stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, WEBX_CONTROL_URL: `http://127.0.0.1:${CONTROL_PORT}`, WEBX_CONTROL_ENGINE_TOKEN: ENGINE_TOKEN },
  });
  engine.done = new Promise((ok) => engine.on("exit", ok));
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) break; } catch {}
    if (n > 100) throw new Error("engine did not start");
    await new Promise((r) => setTimeout(r, 100));
  }
  const call = async (method, path, write, acting, body, raw) => {
    const r = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${write}`, ...(acting ? { "X-WebX-Acting": acting } : {}), ...(raw ? { "Content-Type": raw } : body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const faq = (q) => ({ data: { question: q, answer: "a", order: 1 } });

  // the write token alone, and tokens that are not good
  check("the write token alone writes nothing", (await call("POST", "/write/faqs?locale=th", acme, null, faq("alone"))).status === 403);
  check("nor reads", (await call("GET", "/write/faqs?locale=th", acme, null)).status === 403);
  const bad = [
    ["another key under webx-control's key id", token({}, { key: OTHER_KEY })],
    ["an unknown key", token({}, { kid: "nope" })],
    ["expired", token({ exp: now() - 120, nbf: now() - 180 })],
    ["Studio's audience", token({ aud: "webx-studio" })],
    ["no session and no job", token({ sid: null })],
    ["garbage", "a.b.c"],
  ];
  for (const [what, t] of bad) check(`refused: ${what}`, (await call("POST", "/write/faqs?locale=th", acme, t, faq(what))).status === 403);
  check("another workspace's token on this write token: refused", (await call("POST", "/write/faqs?locale=th", acme, token({ tid: "initech" }), faq("x"))).status === 403);
  check("this workspace's token on another's write token: refused", (await call("GET", "/write/faqs?locale=th", initech, token())).status === 403);

  // an editor
  const made = await call("POST", "/write/faqs?locale=th", acme, token(), faq("by the editor"));
  const edId = made.json?.data?.documentId;
  check("an editor writes", made.status === 200 && typeof edId === "string", JSON.stringify(made));
  check("and publishes", (await call("POST", `/write/faqs/${edId}/publish?locale=th`, acme, token())).status === 200);

  // a viewer
  const viewer = token({ sub: "vi@acme.example", uid: "u-vi", role: "viewer" });
  check("a viewer reads", (await call("GET", "/write/faqs?locale=th", acme, viewer)).status === 200);
  check("and writes nothing", (await call("POST", "/write/faqs?locale=th", acme, viewer, faq("viewer"))).status === 403 &&
    (await call("PUT", `/write/faqs/${edId}?locale=th`, acme, viewer, faq("viewer"))).status === 403 &&
    (await call("POST", "/write/_media?name=v.png", acme, viewer, Buffer.from("png"), "image/png")).status === 403);

  // an author
  const own = await call("POST", "/write/faqs?locale=th", acme, author(), faq("by the author"));
  const auId = own.json?.data?.documentId;
  check("an author writes", own.status === 200 && typeof auId === "string", JSON.stringify(own));
  check("changes their own", (await call("PUT", `/write/faqs/${auId}?locale=th`, acme, author(), faq("by the author, changed"))).status === 200);
  check("does not publish it", (await call("POST", `/write/faqs/${auId}/publish?locale=th`, acme, author())).status === 403);
  check("does not change or delete the editor's", (await call("PUT", `/write/faqs/${edId}?locale=th`, acme, author(), faq("taken"))).status === 403 &&
    (await call("DELETE", `/write/faqs/${edId}?locale=th`, acme, author())).status === 403);
  check("another author does not change theirs", (await call("PUT", `/write/faqs/${auId}?locale=th`, acme, author({ uid: "u-other", sub: "other@acme.example" }), faq("x"))).status === 403);
  check("an editor publishes it", (await call("POST", `/write/faqs/${auId}/publish?locale=th`, acme, token())).status === 200);

  // a scheduled release that has fallen due: webx-control makes a job's token (no session, `job` "release:<id>") out to the person who scheduled it,
  // with the role they have then (webx-control/src/release_grants.rs); the engine holds it to that role like any other
  const due = (t = token) => t({ sid: undefined, purpose: "job", job: "release:rel1" });
  const auId2 = (await call("POST", "/write/faqs?locale=th", acme, author(), faq("by the author, for a release"))).json?.data?.documentId;
  check("a due release publishes as the editor who scheduled it", (await call("POST", `/write/faqs/${auId2}/publish?locale=th`, acme, due())).status === 200);
  const auId3 = (await call("POST", "/write/faqs?locale=th", acme, author(), faq("by the author, for another"))).json?.data?.documentId;
  check("and not as an author, whose role does not publish", (await call("POST", `/write/faqs/${auId3}/publish?locale=th`, acme, due(author))).status === 403);
  check("nor in another workspace than its token's", (await call("POST", `/write/faqs/${auId3}/publish?locale=th`, initech, due())).status === 403);
  check("a job's token with no job is neither a session nor a job", (await call("POST", `/write/faqs/${auId3}/publish?locale=th`, acme, token({ sid: undefined, purpose: "job" }))).status === 403);

  // media
  const up = await call("POST", "/write/_media?name=a.png", acme, author(), Buffer.from("not really a png"), "image/png");
  const mediaId = up.json?.data?.documentId ?? up.json?.data?.id;
  check("an author uploads", up.status === 200, JSON.stringify(up));
  check("another author does not change their file", (await call("PUT", `/write/_media/${mediaId}`, acme, author({ uid: "u-other", sub: "other@acme.example" }), { caption: "x" })).status === 403);
  check("they do", (await call("PUT", `/write/_media/${mediaId}`, acme, author(), { caption: "mine" })).status === 200);

  // custom roles, from webx-control
  const narrowed = token({ crole: "no-delete" });
  const n = await call("POST", "/write/faqs?locale=th", acme, narrowed, faq("narrowed"));
  check("a custom role allows what it gives", n.status === 200);
  check("and takes away what it does not", (await call("DELETE", `/write/faqs/${n.json?.data?.documentId}?locale=th`, acme, narrowed)).status === 403);
  check("a custom role webx-control does not have allows nothing", (await call("POST", "/write/faqs?locale=th", acme, token({ crole: "gone" }), faq("gone"))).status === 403);

  // a revoked write token
  sh(["revoke", "--db", db, "--tenant", "acme", "--label", "studio"]);
  check("a revoked write token: 401, whatever comes with it", (await call("GET", "/write/faqs?locale=th", acme, token())).status === 401);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (engine) { engine.kill("SIGTERM"); await engine.done; }
  control.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwho a write is for: all checks passed");
process.exit(failures ? 1 : 0);
