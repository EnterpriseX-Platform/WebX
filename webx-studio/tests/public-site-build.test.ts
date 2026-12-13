// lib/publicSiteBuild.ts keeps one build at a time and reports it, whichever copy of the module is asked: `next dev`
// evaluates the module afresh when it compiles another route, and a fresh copy that believed no build was running let
// "Rebuild now" start a second `next build`, which deleted the running one's .next (found in CI's e2e-full-stack). Two
// copies are made here the same way, by loading the module again, against a stand-in public site whose build takes a
// moment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("one build at a time, seen and queued by every copy of the module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "public-site-build-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name: "stand-in-public-site", private: true, scripts: { build: "node -e \"setTimeout(() => {}, 1500)\"" },
  }));
  process.env.PUBLIC_SITE_DIR = dir;
  const path = require.resolve("../lib/publicSiteBuild");
  const first = require(path);
  delete require.cache[path];
  const second = require(path);
  assert.notEqual(first, second, "two copies of the module, as next dev makes");
  try {
    assert.deepEqual(first.forceRebuildNow(), { started: true });
    assert.equal(second.getPublicSiteBuildStatus().building, true, "the other copy sees the running build");
    assert.equal(second.forceRebuildNow().started, false, "and queues another instead of starting a second one now");
    for (let i = 0; i < 300 && second.getPublicSiteBuildStatus().building; i++) await new Promise((r) => setTimeout(r, 100));
    const status = first.getPublicSiteBuildStatus();
    assert.equal(status.building, false, "both builds, the running one and the queued one, have finished");
    assert.equal(status.lastError, null, "neither failed");
    assert.ok(status.lastBuiltAt, "and the copy that started them sees when");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
