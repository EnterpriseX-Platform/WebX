// Two editions, one codebase. Everything that exists only for the Enterprise edition lives in folders named `enterprise`,
// and the Community edition is this same code without those folders. That only holds while nothing outside them reaches in:
// the rest of Studio asks for "@edition/<name>", which tsconfig.json resolves to components/enterprise/<name> when that folder
// is there and to components/community/<name> when it is not. This file is the guard. It reads the source and imports nothing
// from either edition, so it passes the same with the `enterprise` folders or without them.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
// not Studio's source: what is installed, what a build writes (.next and any other dot folder), drawings, static files
const SKIP = new Set(["node_modules", "design", "public"]);
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || (e.isDirectory() && e.name.startsWith("."))) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (SOURCE.test(e.name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");
const inEnterprise = (file: string) => rel(file).split("/").includes("enterprise");

/** What a file imports: `from "x"`, `import "x"`, `import("x")` and `require("x")`. */
function imports(src: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\1/g;
  for (let m = re.exec(src); m; m = re.exec(src)) out.push(m[2]);
  return out;
}

const files = walk(ROOT);
const outside = files.filter((f) => !inEnterprise(f));

describe("the edition boundary", () => {
  it("finds Studio's source", () => {
    assert.ok(outside.some((f) => rel(f) === "app/(app)/layout.tsx"), "app/(app)/layout.tsx was not scanned");
    assert.ok(outside.length > 100, "only " + outside.length + " files scanned");
  });

  it("lets nothing outside an `enterprise` folder import from one", () => {
    const bad: string[] = [];
    for (const f of outside) {
      for (const spec of imports(fs.readFileSync(f, "utf8"))) {
        if (/(^|\/)enterprise(\/|$)/.test(spec)) bad.push(rel(f) + " imports " + spec);
      }
    }
    assert.deepEqual(bad, [], "Enterprise code is reached through \"@edition/<name>\", never by its path");
  });

  it("has a Community file for every name asked for through \"@edition/\"", () => {
    const names = new Set<string>();
    for (const f of outside) {
      for (const spec of imports(fs.readFileSync(f, "utf8"))) if (spec.startsWith("@edition/")) names.add(spec.slice("@edition/".length));
    }
    assert.ok(names.has("EditionShell"), "the app layout takes Studio's frame from @edition/EditionShell");
    for (const name of names) {
      const file = [".tsx", ".ts"].map((ext) => path.join(ROOT, "components", "community", name + ext)).find((p) => fs.existsSync(p));
      assert.ok(file, "components/community/" + name + ".ts(x) is missing: without it the Community edition does not build");
      assert.match(fs.readFileSync(file!, "utf8"), /export\s+default|export\s*\{\s*default\b/, rel(file!) + " has no default export");
    }
  });

  it("resolves \"@edition/\" to the Enterprise folder first and the Community folder second", () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, "tsconfig.json"), "utf8"));
    assert.deepEqual(tsconfig.compilerOptions.paths["@edition/*"], ["./components/enterprise/*", "./components/community/*"]);
  });

  it("keeps the Community folder free of anything but Community code", () => {
    const dir = path.join(ROOT, "components", "community");
    for (const f of walk(dir)) {
      for (const spec of imports(fs.readFileSync(f, "utf8"))) {
        assert.ok(!spec.startsWith("@edition/"), rel(f) + " imports " + spec + ": a door cannot lead back to itself");
      }
    }
  });
});
