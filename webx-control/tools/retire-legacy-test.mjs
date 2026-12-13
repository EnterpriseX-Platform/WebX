#!/usr/bin/env node
// C4 step 11: tools/retire-legacy.mjs on the real webx-control binary with a fake Strapi and a fake WordPress. A dry run changes
// nothing; --apply is refused while a workspace is not on "control" or has not soaked, and without --keep; applied, it sets every
// person's Strapi account inactive (never a service account or the kept super admin), deletes the old SSO's shadow passwords,
// takes WordPress people's application passwords and editing role (never a service user's), and writes the retirement in
// webx-control's audit log; purge-mfa waits 30 days from that.
//
//   node tools/retire-legacy-test.mjs [--port 1416]
//
// Needs the release build.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg("port", "1416");
const BASE = `http://localhost:${PORT}`;
const ADMIN = "retire-admin-token", SERVICE = "retire-service-token";
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-control.exe" : "webx-control");
if (!existsSync(exe)) throw new Error(`no binary at ${exe}: cargo build --release first`);
const tool = await import(pathToFileURL(join(root, "tools", "retire-legacy.mjs")).href);

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {};

// ---- a fake Strapi: admin users, the old SSO's shadow passwords, Strapi's MFA enrolments
const strapi = {
  users: [
    { id: 1, email: "scheduler@webx.local", isActive: true },
    { id: 2, email: "root@ops.example", isActive: true },
    { id: 3, email: "acme-editor@acme.local", isActive: true },
    { id: 4, email: "initech-editor@initech.local", isActive: true },
    { id: 5, email: "svc-acme@svc.webx.internal", isActive: true },
    { id: 6, email: "gone@acme.local", isActive: false },
  ],
  "api::sso-credential.sso-credential": [{ documentId: "sso1" }, { documentId: "sso2" }],
  "api::mfa-enrollment.mfa-enrollment": [{ documentId: "mfa1" }],
};
const fakeStrapi = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.method === "POST" && u.pathname === "/admin/login") return json({ data: { token: "op-jwt" } });
    if (req.headers.authorization !== "Bearer op-jwt") return json({ error: "no" }, 401);
    if (u.pathname === "/admin/users" && req.method === "GET") return json({ data: { results: strapi.users, pagination: { page: 1, pageCount: 1 } } });
    const user = /^\/admin\/users\/(\d+)$/.exec(u.pathname);
    if (user && req.method === "PUT") {
      const row = strapi.users.find((x) => x.id === Number(user[1]));
      Object.assign(row, JSON.parse(raw || "{}"));
      return json({ data: row });
    }
    const cm = /^\/content-manager\/collection-types\/([^/]+)(?:\/([^/]+))?$/.exec(u.pathname);
    if (cm && strapi[decodeURIComponent(cm[1])]) {
      const uid = decodeURIComponent(cm[1]);
      if (req.method === "GET") return json({ results: strapi[uid], pagination: { page: 1, pageCount: 1 } });
      if (req.method === "DELETE") { strapi[uid] = strapi[uid].filter((r) => r.documentId !== cm[2]); return json({}); }
    }
    json({ error: "unexpected" }, 404);
  });
});

// ---- a fake WordPress: users, their application passwords and roles
const wp = {
  users: [
    { id: 1, username: "wpadmin", roles: ["administrator"], appPasswords: 1 },
    { id: 2, username: "hooli-editor", roles: ["editor"], appPasswords: 2 },
    { id: 3, username: "svc-hooli", roles: ["editor"], appPasswords: 1 },
    { id: 4, username: "ops-wp", roles: ["administrator"], appPasswords: 1 },
  ],
};
const fakeWp = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    if (req.headers.authorization !== `Basic ${Buffer.from("wpadmin:wp-op-pw").toString("base64")}`) return json({ code: "no" }, 401);
    if (u.pathname === "/wp-json/wp/v2/users" && req.method === "GET") return json(wp.users.map(({ appPasswords, ...x }) => x));
    const pw = /^\/wp-json\/wp\/v2\/users\/(\d+)\/application-passwords$/.exec(u.pathname);
    if (pw && req.method === "DELETE") { wp.users.find((x) => x.id === Number(pw[1])).appPasswords = 0; return json({ deleted: true }); }
    const one = /^\/wp-json\/wp\/v2\/users\/(\d+)$/.exec(u.pathname);
    if (one && req.method === "POST") { const x = wp.users.find((y) => y.id === Number(one[1])); x.roles = JSON.parse(raw).roles; return json(x); }
    json({ code: "unexpected" }, 404);
  });
});

await new Promise((ok) => fakeStrapi.listen(0, "127.0.0.1", ok));
await new Promise((ok) => fakeWp.listen(0, "127.0.0.1", ok));
const env = {
  WEBX_CONTROL_URL: BASE, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE,
  STRAPI_URL: `http://127.0.0.1:${fakeStrapi.address().port}`, STRAPI_OPERATOR_EMAIL: "root@ops.example", STRAPI_OPERATOR_PASSWORD: "x",
  WORDPRESS_URL: `http://127.0.0.1:${fakeWp.address().port}/wp-json`, WORDPRESS_OPERATOR_USER: "wpadmin", WORDPRESS_OPERATOR_APP_PASSWORD: "wp-op-pw",
  WORDPRESS_SCHEDULER_USERNAME: "wpadmin",
};

const dir = mkdtempSync(join(tmpdir(), "webx-retire-"));
const server = spawn(exe, ["--port", PORT, "--db", join(dir, "control.db")], { env: { ...process.env, WEBX_CONTROL_ADMIN_TOKEN: ADMIN, WEBX_CONTROL_SERVICE_TOKEN: SERVICE }, stdio: ["ignore", "ignore", "inherit"] });
const stopped = new Promise((ok) => server.on("exit", ok));
const admin = (method, path, body) => fetch(`${BASE}/admin${path}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

try {
  for (let n = 0; ; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) break; } catch {}
    if (n > 300) throw new Error("webx-control did not start");
    await sleep(100);
  }
  for (const key of ["acme", "initech"]) await admin("PUT", `/tenants/${key}`, { engine: "strapi", publicTemplate: "gov-portal" });
  await admin("PUT", "/tenants/acme/identity", { mode: "control", issuer: "https://idp.example/realms/acme", clientId: "studio" });
  await admin("PUT", "/tenants/initech/identity", { mode: "both", issuer: "https://idp.example/realms/initech", clientId: "studio" });

  const dry = await tool.retire({ env, keep: ["root@ops.example"], log: quiet });
  check("a dry run says what it would do and changes nothing", !dry.applied && dry.strapiDeactivate.join() === "acme-editor@acme.local,initech-editor@initech.local" && dry.shadowCredentials === 2 && dry.wordpressPeople.join() === "hooli-editor,ops-wp" && strapi.users.every((u) => u.id === 6 || u.isActive), JSON.stringify(dry));
  check("and names the workspace that is not on control yet", dry.problems.some((p) => /initech signs in "both"/.test(p)), JSON.stringify(dry.problems));
  const early = await tool.retire({ env, keep: ["root@ops.example"], apply: true, log: quiet });
  check("--apply is refused while a workspace is not on control", early.refused === "soak" && strapi.users.every((u) => u.id === 6 || u.isActive));

  await admin("PUT", "/tenants/initech/identity", { mode: "control", issuer: "https://idp.example/realms/initech", clientId: "studio" });
  const soaking = await tool.retire({ env, keep: ["root@ops.example"], apply: true, log: quiet });
  check("and before the soak (30 days on control)", soaking.refused === "soak" && soaking.problems.every((p) => /less than 30 day/.test(p)), JSON.stringify(soaking.problems));
  const nobody = await tool.retire({ env, keep: [], apply: true, soakDays: 0, log: quiet });
  check("and without naming the emergency super admin to keep", nobody.refused === "keep" && strapi.users.every((u) => u.id === 6 || u.isActive));

  const done = await tool.retire({ env, keep: ["root@ops.example"], keepWp: ["ops-wp"], apply: true, soakDays: 0, log: quiet });
  const active = strapi.users.filter((u) => u.isActive).map((u) => u.email).sort();
  check("applied: every person's Strapi account is inactive, the service accounts and the kept super admin are not", done.applied && JSON.stringify(active) === JSON.stringify(["root@ops.example", "scheduler@webx.local", "svc-acme@svc.webx.internal"]), JSON.stringify(active));
  check("the old SSO's shadow passwords are gone", strapi["api::sso-credential.sso-credential"].length === 0);
  const byName = Object.fromEntries(wp.users.map((u) => [u.username, u]));
  check("WordPress: a person has no application password and edits nothing; the service users and the kept one are as they were",
    byName["hooli-editor"].appPasswords === 0 && byName["hooli-editor"].roles[0] === "subscriber" && byName["svc-hooli"].appPasswords === 1 && byName["svc-hooli"].roles[0] === "editor" && byName["wpadmin"].appPasswords === 1 && byName["ops-wp"].roles[0] === "administrator", JSON.stringify(wp.users));
  const audit = await (await fetch(`${BASE}/internal/audit?filter=${encodeURIComponent("action:eq:legacy_retired")}`, { headers: { authorization: `Bearer ${SERVICE}` } })).json();
  check("the retirement is in webx-control's audit log", audit.data.length === 1 && /strapi=2 shadows=2 wordpress=1/.test(audit.data[0].targetRef), JSON.stringify(audit.data));

  const soon = await tool.purgeMfa({ env, apply: true, log: quiet });
  check("Strapi's old enrolments stay for 30 days", soon.refused === "too_soon" && strapi["api::mfa-enrollment.mfa-enrollment"].length === 1);
  const later = await tool.purgeMfa({ env, apply: true, now: Date.now() + 31 * 86_400_000, log: quiet });
  check("and are deleted after", later.applied && strapi["api::mfa-enrollment.mfa-enrollment"].length === 0);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  server.kill("SIGTERM");
  await stopped;
  fakeStrapi.close();
  fakeWp.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nretiring the old sign-in: all checks passed");
process.exitCode = failures ? 1 : 0;
