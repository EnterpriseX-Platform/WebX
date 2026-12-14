// Studio's words. A word that is asked for by name has to exist, in both languages, and every action the server writes to the audit log has a
// line of its own on the Audit log screen. A key with no word is printed as the key: the Audit log once showed "al.a_security_mfa_require_enable"
// for a row, and the builder's assistant showed "vb.aigen" while it worked. This finds that before a person does. It reads the sources and runs
// nothing; a key that is put together as the code runs (t("aj.st_" + status)) is not looked at here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { DICT } from "../lib/i18n";

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

// Studio's own source: not what is installed, what a build writes, the tests, drawings or static files
const SKIP = new Set(["node_modules", "tests", "design", "public"]);
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || (e.isDirectory() && e.name.startsWith("."))) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}
const files = walk(ROOT);

describe("Studio's words", () => {
  it("has an English and a Thai side for every word", () => {
    const bare = Object.entries(DICT)
      .filter(([, v]) => !v || typeof v.en !== "string" || !v.en.trim() || typeof v.th !== "string" || !v.th.trim())
      .map(([k]) => k);
    assert.deepEqual(bare, [], "words with an empty side: " + bare.join(", "));
  });

  it("has a word for every key a screen asks for by name", () => {
    const missing: string[] = [];
    let asked = 0;
    for (const f of files) {
      read(f).split("\n").forEach((line, i) => {
        // t("a.b"): a key followed by "+" is the start of one built at run time
        for (const m of line.matchAll(/(?<![\w.$])t\(\s*"([A-Za-z0-9_.\-]+\.[A-Za-z0-9_.\-]+)"(?!\s*\+)/g)) {
          asked++;
          if (!(m[1] in DICT)) missing.push(rel(f) + ":" + (i + 1) + " " + m[1]);
        }
      });
    }
    assert.ok(asked > 500, "found only " + asked + " keys asked for by name: the search is not reading Studio's screens");
    assert.deepEqual(missing, [], "keys with no word (they show on screen as the key itself):\n  " + missing.join("\n  "));
  });
});

describe("the Audit log's words", () => {
  // every action name that the server writes: writeAudit("name", ...) and a name chosen between two, and the control plane's own writers
  const written = new Map<string, string>();
  for (const f of files) {
    const src = read(f);
    for (const m of src.matchAll(/writeAudit\(\s*([^,]+),/g)) {
      for (const s of m[1].matchAll(/"([a-z]+(?:_[a-z]+)*)"/g)) written.set(s[1], rel(f));
    }
    for (const m of src.matchAll(/action:\s*"([a-z]+(?:_[a-z]+)*)"\s*,\s*contentType/g)) written.set(m[1], rel(f));
  }
  const control = path.join(ROOT, "..", "webx-control", "src");
  if (fs.existsSync(control)) {
    for (const f of fs.readdirSync(control).filter((x) => x.endsWith(".rs"))) {
      const body = read(path.join(control, f)).split("#[cfg(test)]")[0];
      for (const m of body.matchAll(/audit_(?:event|row)\([^;]{0,400}?\)/gs)) for (const s of m[0].matchAll(/"([a-z]+(?:_[a-z]+)+)"/g)) written.set(s[1], "webx-control/src/" + f);
      for (const m of body.matchAll(/let action\s*=[^;]{0,300};/gs)) for (const s of m[0].matchAll(/"([a-z]+(?:_[a-z]+)+)"/g)) written.set(s[1], "webx-control/src/" + f);
      for (const m of body.matchAll(/\brow\(\s*"([a-z]+(?:_[a-z]+)+)"/g)) written.set(m[1], "webx-control/src/" + f);
    }
  }

  it("finds the actions the server writes", () => {
    assert.ok(written.size >= 30, "found only " + written.size + " audit actions: the search is not reading the server's code");
    assert.ok(written.has("security_mfa_require_enable"), "the search no longer sees an action that is known to be written");
  });

  it("has a line for every one of them, in both languages", () => {
    const missing = [...written].filter(([a]) => !DICT["al.a_" + a]).map(([a, f]) => a + " (" + f + ")");
    assert.deepEqual(missing, [], "actions that the Audit log would show as a raw key (add \"al.a_<action>\" to lib/i18n.ts):\n  " + missing.join("\n  "));
  });
});
