#!/usr/bin/env node
// End-to-end test of the engine's write API (track R3), against the real
// binary: import a snapshot into a throwaway database, mint tokens, then
// create / edit / publish / unpublish / delete through /write and check what
// the read API (/api) serves, tenant isolation, and that it all survives a
// restart. Needs snapshot/snapshot.json (tools/export-snapshot.mjs, or any
// snapshot with a "faqs" type) and a release build.
//
//   node tools/write-test.mjs [--port 1391]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const i = process.argv.indexOf("--port");
const PORT = i > 0 ? process.argv[i + 1] : "1391";
const BASE = `http://localhost:${PORT}`;
const exe = join(root, "target", "release", process.platform === "win32" ? "webx-read-engine.exe" : "webx-read-engine");
if (!existsSync(exe)) throw new Error(`no engine binary at ${exe}: cargo build --release first`);

const dir = mkdtempSync(join(tmpdir(), "webx-write-"));
const db = join(dir, "engine.db");
const uploads = join(dir, "uploads");
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : " " + extra}`);
  if (!ok) failures++;
};
const sh = (args) => {
  const r = spawnSync(exe, args, { cwd: root, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

// the real snapshot, with the faqs type's `question` marked unique (what the exporter writes for "unique": true)
const snap = JSON.parse(readFileSync(join(root, "snapshot", "snapshot.json"), "utf8"));
snap.schema.types.faqs.unique = ["question"];
writeFileSync(join(dir, "snapshot.json"), JSON.stringify(snap));
sh(["import", "--snapshot", join(dir, "snapshot.json"), "--db", db]);
const acme = sh(["token", "--db", db, "--tenant", "acme", "--label", "test"]);
const initech = sh(["token", "--db", db, "--tenant", "initech"]);

let engine;
async function up() {
  engine = spawn(exe, ["--port", PORT, "--db", db, "--uploads", uploads], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  engine.done = new Promise((ok) => engine.on("exit", ok));
  for (let n = 0; n < 100; n++) {
    try { if ((await fetch(`${BASE}/_health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("engine did not start");
}
async function down() { engine.kill("SIGTERM"); await engine.done; }

/** A real `w` x `h` RGB PNG (a gradient), made here: the engine reads and resizes it. */
function rgbPng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, sum]); };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = x % 256; raw[i + 1] = y % 256; raw[i + 2] = 128; }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const call = async (method, path, token, body) => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json };
};
const published = async (tenant, locale = "th") => (await call("GET", `/api/faqs?tenant=${tenant}&locale=${locale}&pagination[pageSize]=100`)).json.data;

try {
  await up();
  const health = await call("GET", "/_health");
  check("health says writable", health.json.readOnly === false);

  check("no token: 401", (await call("GET", "/write/faqs")).status === 401);
  check("wrong token: 401", (await call("GET", "/write/faqs", "nope")).status === 401);

  const before = (await published("acme")).length;
  const c = await call("POST", "/write/faqs?locale=th", acme, { data: { question: "write-test q", answer: "a", order: 99 } });
  check("create: 200 with a draft", c.status === 200 && c.json.data.status === "draft" && c.json.data.documentId, JSON.stringify(c));
  const id = c.json.data.documentId;
  check("draft is not served by the read API", (await published("acme")).length === before);

  const p = await call("POST", `/write/faqs/${id}/publish?locale=th`, acme);
  check("publish: 200", p.status === 200 && p.json.data.status === "published", JSON.stringify(p));
  const rows = await published("acme");
  const mine = rows.find((r) => r.documentId === id);
  check("published entry is served, others untouched", rows.length === before + 1 && mine?.question === "write-test q" && typeof mine.publishedAt === "string");

  const u = await call("PUT", `/write/faqs/${id}?locale=th`, acme, { data: { question: "edited" } });
  check("edit: status modified", u.status === 200 && u.json.data.status === "modified");
  check("edit is a draft until published", (await published("acme")).find((r) => r.documentId === id).question === "write-test q");
  await call("POST", `/write/faqs/${id}/publish?locale=th`, acme);
  check("published after edit", (await published("acme")).find((r) => r.documentId === id).question === "edited");

  const en = await call("PUT", `/write/faqs/${id}?locale=en`, acme, { data: { question: "english" } });
  check("update creates a missing locale", en.status === 200 && en.json.data.locale === "en");
  const miss = await call("GET", `/write/faqs/${id}?locale=xx`, acme);
  check("unknown locale: 400", miss.status === 400);

  check("other tenant cannot read it", (await call("GET", `/write/faqs/${id}?locale=th`, initech)).status === 404);
  check("other tenant cannot edit it", (await call("PUT", `/write/faqs/${id}?locale=th`, initech, { data: { question: "x" } })).status === 404);
  check("other tenant cannot publish it", (await call("POST", `/write/faqs/${id}/publish?locale=th`, initech)).status === 404);
  check("other tenant cannot delete it", (await call("DELETE", `/write/faqs/${id}?locale=th`, initech)).status === 404);
  check("other tenant list does not show it", !(await call("GET", "/write/faqs?locale=th", initech)).json.data.some((r) => r.documentId === id));
  check("tenant cannot be chosen by query", (await call("GET", `/write/faqs/${id}?locale=th&tenant=acme`, initech)).status === 404);
  check("the other tenant's published content is unchanged", !(await published("initech")).some((r) => r.documentId === id));

  check("unknown type: 404", (await call("GET", "/write/nothing", acme)).status === 404);
  check("unknown document: 404", (await call("GET", "/write/faqs/doesnotexist?locale=th", acme)).status === 404);
  check("body must carry data: 400", (await call("POST", "/write/faqs", acme, { question: "x" })).status === 400);
  check("engine fields cannot be set: 400", (await call("POST", "/write/faqs", acme, { data: { documentId: "x" } })).status === 400);

  // unique fields: a duplicate in the same tenant + locale is refused with Strapi's 400 shape
  const u1 = await call("POST", "/write/faqs?locale=th", acme, { data: { question: "unique-q" } });
  const dup = await call("POST", "/write/faqs?locale=th", acme, { data: { question: "unique-q" } });
  check("unique: duplicate create is 400 ValidationError", dup.status === 400 && dup.json.error.name === "ValidationError" && dup.json.error.message === "This attribute must be unique" && dup.json.error.details.errors[0].path[0] === "question", JSON.stringify(dup));
  const u2 = await call("POST", "/write/faqs?locale=th", acme, { data: { question: "unique-q2" } });
  const upd = await call("PUT", `/write/faqs/${u2.json.data.documentId}?locale=th`, acme, { data: { question: "unique-q" } });
  check("unique: update to a taken value is 400", upd.status === 400 && upd.json.error.details.errors[0].path[0] === "question", JSON.stringify(upd));
  check("unique: saving an entry with its own value is fine", (await call("PUT", `/write/faqs/${u1.json.data.documentId}?locale=th`, acme, { data: { question: "unique-q" } })).status === 200);
  check("unique: same value in another locale is fine", (await call("PUT", `/write/faqs/${u1.json.data.documentId}?locale=en`, acme, { data: { question: "unique-q" } })).status === 200);
  check("unique: same value in another tenant is fine", (await call("POST", "/write/faqs?locale=th", initech, { data: { question: "unique-q" } })).status === 200);
  check("unique: the failed update left the entry alone", (await call("GET", `/write/faqs/${u2.json.data.documentId}?locale=th`, acme)).json.data.question === "unique-q2");
  for (const d of [u1, u2]) await call("DELETE", `/write/faqs/${d.json.data.documentId}`, acme);

  // media (R4)
  // a real 3 x 2 PNG: width and height come from its header
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from([0, 0, 0, 3, 0, 0, 0, 2, 8, 2, 0, 0, 0])]);
  const upRes = await fetch(`${BASE}/write/_media?name=${encodeURIComponent("my logo.png")}`, { method: "POST", headers: { authorization: `Bearer ${acme}`, "content-type": "image/png" }, body: png });
  const upj = await upRes.json();
  check("media upload: 200 with url and mime", upRes.status === 200 && upj.data.mime === "image/png" && upj.data.url.startsWith("/uploads/acme/") && upj.data.name === "my logo.png", JSON.stringify(upj));
  check("media upload: width and height from the header", upj.data.width === 3 && upj.data.height === 2, JSON.stringify(upj));
  const file = await fetch(`${BASE}${upj.data.url}`);
  check("the file is served from /uploads, byte for byte", file.status === 200 && Buffer.from(await file.arrayBuffer()).equals(png));
  const mid = upj.data.documentId;
  check("a small image has no formats (smaller than every one), and shows itself", upj.data.formats === null && upj.data.thumbnailUrl === upj.data.url, JSON.stringify(upj.data));

  // R4: Strapi's formats of a large image: a thumbnail inside 245 x 156, and large, medium and small inside 1000, 750 and 500
  const big = rgbPng(1200, 800);
  const bigRes = await fetch(`${BASE}/write/_media?name=photo.png`, { method: "POST", headers: { authorization: `Bearer ${acme}`, "content-type": "image/png" }, body: big });
  const bigj = (await bigRes.json()).data;
  const fmt = bigj?.formats ?? {};
  const dims = (k) => [fmt[k]?.width, fmt[k]?.height].join("x");
  check("a large image gets Strapi's four formats, each its own size", bigRes.status === 200 && dims("thumbnail") === "234x156" && dims("large") === "1000x667" && dims("medium") === "750x500" && dims("small") === "500x333", JSON.stringify(fmt));
  check("in Strapi's shape", fmt.thumbnail?.name === "thumbnail_photo.png" && fmt.thumbnail?.mime === "image/png" && fmt.thumbnail?.ext === ".png" && fmt.thumbnail?.path === null && typeof fmt.thumbnail?.size === "number" && fmt.thumbnail?.url.startsWith("/uploads/acme/thumbnail_"), JSON.stringify(fmt.thumbnail));
  check("and the library shows the thumbnail", bigj?.thumbnailUrl === fmt.thumbnail?.url);
  let served = true;
  for (const k of ["thumbnail", "large", "medium", "small"]) {
    const r = await fetch(`${BASE}${fmt[k]?.url}`);
    const b = Buffer.from(await r.arrayBuffer());
    served &&= r.status === 200 && b.length === fmt[k].sizeInBytes && b.readUInt32BE(16) === fmt[k].width && b.readUInt32BE(20) === fmt[k].height;
  }
  check("each format is a real PNG of its size, served from /uploads", served);
  check("deleting the image deletes its formats", (await call("DELETE", `/write/_media/${bigj?.documentId}`, acme)).status === 200 && (await fetch(`${BASE}${fmt.thumbnail?.url}`)).status === 404 && (await fetch(`${BASE}${fmt.large?.url}`)).status === 404);
  check("media upload without a token: 401", (await fetch(`${BASE}/write/_media?name=x`, { method: "POST", body: png })).status === 401);
  check("empty upload: 400", (await fetch(`${BASE}/write/_media?name=x`, { method: "POST", headers: { authorization: `Bearer ${acme}` } })).status === 400);
  const mu = await call("PUT", `/write/_media/${mid}`, acme, { caption: "Our logo", tags: "brand" });
  check("media edit", mu.status === 200 && mu.json.data.caption === "Our logo" && mu.json.data.alt === null);
  check("media search finds it", (await call("GET", "/write/_media?search=brand", acme)).json.meta.pagination.total === 1);
  check("media search misses", (await call("GET", "/write/_media?search=zzz", acme)).json.meta.pagination.total === 0);
  check("other tenant: list is empty", (await call("GET", "/write/_media", initech)).json.data.length === 0);
  check("other tenant cannot read, edit or delete it", (await call("GET", `/write/_media/${mid}`, initech)).status === 404 && (await call("PUT", `/write/_media/${mid}`, initech, { caption: "x" })).status === 404 && (await call("DELETE", `/write/_media/${mid}`, initech)).status === 404);
  const evil = await fetch(`${BASE}/write/_media?name=${encodeURIComponent("../../evil.txt")}`, { method: "POST", headers: { authorization: `Bearer ${initech}` }, body: "x" });
  const evilj = await evil.json();
  check("a path in the file name stays inside the tenant folder", evil.status === 200 && evilj.data.url.startsWith("/uploads/initech/") && !evilj.data.url.slice("/uploads/initech/".length).includes("/"), evilj.data?.url);

  // restart: drafts, published rows and tokens persist
  await down();
  await up();
  check("token still valid after restart", (await call("GET", `/write/faqs/${id}?locale=th`, acme)).status === 200);
  check("published entry survived restart", (await published("acme")).find((r) => r.documentId === id)?.question === "edited");
  check("english draft survived restart", (await call("GET", `/write/faqs/${id}?locale=en`, acme)).json.data?.question === "english");

  check("media survived restart", (await call("GET", `/write/_media/${mid}`, acme)).json.data?.caption === "Our logo");
  const md = await call("DELETE", `/write/_media/${mid}`, acme);
  check("media delete: 200, file gone", md.status === 200 && (await fetch(`${BASE}${upj.data.url}`)).status === 404);
  check("deleted media: 404", (await call("GET", `/write/_media/${mid}`, acme)).status === 404);

  const un = await call("POST", `/write/faqs/${id}/unpublish?locale=th`, acme);
  check("unpublish: draft kept", un.status === 200 && un.json.data.status === "draft");
  check("unpublished entry is gone from the read API", !(await published("acme")).some((r) => r.documentId === id));

  const del = await call("DELETE", `/write/faqs/${id}?locale=th`, acme);
  check("delete: 200", del.status === 200);
  const gone = await call("GET", `/write/faqs/${id}?locale=th`, acme);
  check("deleted locale resolves empty while another locale exists", gone.status === 200 && gone.json.data === null);
  await call("DELETE", `/write/faqs/${id}`, acme); // no locale: every locale
  check("deleted everywhere: 404", (await call("GET", `/write/faqs/${id}?locale=th`, acme)).status === 404);
  check("published count is back to the start", (await published("acme")).length === before);
} catch (e) {
  console.error(e);
  failures++;
} finally {
  try { await down(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nwrite API: all checks passed");
process.exit(failures ? 1 : 0);
