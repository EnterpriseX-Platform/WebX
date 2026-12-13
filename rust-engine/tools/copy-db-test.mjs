#!/usr/bin/env node
// Decision D3: moving the engine from its SQLite store to Postgres. The real binary imports the snapshot into a SQLite file,
// an editor publishes an entry, leaves another as a draft and uploads an image through the write API, then
// `webx-read-engine copy-db --from <file>` copies the store into an empty Postgres schema. The engine started on Postgres must
// serve the same content, list the same drafts and media, and take the same write token. A second copy is refused.
//
//   WEBX_TEST_DATABASE_URL=postgres://user:password@host/db node tools/copy-db-test.mjs [--port 1392]
//
// Needs snapshot/snapshot.json, the release build and a Postgres; without WEBX_TEST_DATABASE_URL it checks nothing.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deepStrictEqual } from "node:assert";

const PG = process.env.WEBX_TEST_DATABASE_URL;
if (!PG) {
  console.log("engine copy-db: WEBX_TEST_DATABASE_URL is not set, so there is no Postgres to copy into; nothing checked");
  process.exit(0);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const i = process.argv.indexOf("--port");
const PORT = i > 0 ? process.argv[i + 1] : "1392";
const BASE = `http://localhost:${PORT}`;
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-read-engine.exe" : "webx-read-engine");
if (!existsSync(exe)) throw new Error(`no engine binary at ${exe}: cargo build --release first`);

const dir = mkdtempSync(join(tmpdir(), "webx-engine-copy-"));
const file = join(dir, "engine.db");
const uploads = join(dir, "uploads");
const target = `${PG}${PG.includes("?") ? "&" : "?"}schema=engine_copy_${process.pid}_${Date.now()}`;
// the SQLite runs must not be sent to Postgres by a variable the job sets for the other tests
const env = { ...process.env };
delete env.WEBX_ENGINE_DATABASE_URL;

let failures = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`); if (!ok) failures++; };
const sh = (args, extra = {}) => spawnSync(exe, args, { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 });
const call = async (method, path, token, body, raw) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  let json = null; try { json = JSON.parse(await res.text()); } catch {}
  return { status: res.status, json };
};
let engine;
async function up(extra = {}) {
  engine = spawn(exe, ["--port", PORT, "--db", file, "--uploads", uploads], { cwd: root, env: { ...env, ...extra }, stdio: ["ignore", "ignore", "inherit"] });
  engine.done = new Promise((ok) => engine.on("exit", ok));
  for (let n = 0; n < 150; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("engine did not start");
}
const down = async () => { engine.kill("SIGTERM"); await engine.done; };
// a 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let token;
const reads = async () => ({
  published: (await call("GET", "/api/faqs?tenant=acme&locale=th&pagination[pageSize]=100")).json,
  pages: (await call("GET", "/api/pages?tenant=acme&locale=th&pagination[pageSize]=100")).json,
  drafts: (await call("GET", "/write/faqs?locale=th&status=draft&pageSize=100", token)).json,
  media: (await call("GET", "/write/_media", token)).json,
  keys: (await call("GET", "/api/tenants/keys")).json,
});

try {
  check("import into a SQLite file", sh(["import", "--snapshot", "snapshot/snapshot.json", "--db", file]).status === 0);
  const t = sh(["token", "--db", file, "--tenant", "acme", "--label", "copy"]);
  token = t.stdout.trim();
  check("a write token", t.status === 0 && token.length > 20, t.stderr);
  await up();
  const a = await call("POST", "/write/faqs?locale=th", token, { data: { question: "ย้ายไป Postgres", answer: "ได้" } });
  check("an entry is written", a.status === 200, JSON.stringify(a.json));
  check("and published", (await call("POST", `/write/faqs/${a.json.data.documentId}/publish?locale=th`, token)).status === 200);
  check("another stays a draft", (await call("POST", "/write/faqs?locale=th", token, { data: { question: "ร่าง", answer: "ยัง" } })).status === 200);
  check("an image is uploaded", (await call("POST", "/write/_media?name=dot.png", token, null, PNG)).status === 200);
  const before = await reads();
  check("there is something to compare", before.published?.data?.some((r) => r.question === "ย้ายไป Postgres") && before.drafts?.data?.some((r) => r.question === "ร่าง") && before.media?.data?.length === 1 && before.pages?.data?.length > 0, JSON.stringify({ d: before.drafts, m: before.media }).slice(0, 600));
  await down();

  const c = sh(["copy-db", "--from", file], { WEBX_ENGINE_DATABASE_URL: target });
  check("copy-db succeeds", c.status === 0 && /copied \d+ row\(s\)/.test(c.stderr), c.stderr);
  const password = new URL(PG).password;
  check("without the database's password", !password || !c.stderr.includes(`:${password}@`), c.stderr);

  await up({ WEBX_ENGINE_DATABASE_URL: target });
  const after = await reads();
  for (const k of Object.keys(before)) {
    try { deepStrictEqual(after[k], before[k]); check(`after the copy, ${k} reads the same`, true); } catch { check(`after the copy, ${k} reads the same`, false, `\n  before: ${JSON.stringify(before[k]).slice(0, 400)}\n  after:  ${JSON.stringify(after[k]).slice(0, 400)}`); }
  }
  check("the same write token still writes", (await call("POST", "/write/faqs?locale=th", token, { data: { question: "หลังย้าย", answer: "ได้" } })).status === 200);
  await down();

  const again = sh(["copy-db", "--from", file], { WEBX_ENGINE_DATABASE_URL: target });
  check("a copy into a schema that already has the tables is refused", again.status !== 0, again.stderr);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  if (engine && engine.exitCode === null) { try { await down(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nengine copy-db: all checks passed");
process.exit(failures ? 1 : 0);
