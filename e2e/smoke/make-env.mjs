#!/usr/bin/env node
// Writes the .env for a stack that is made to be thrown away (README.md): what .env.production.example sets, and a value made
// now for every variable docker-compose.yml requires (${NAME:?...}) that the example leaves empty. The values are random, are
// written only to the file, and are never printed.
//
//   node e2e/smoke/make-env.mjs                              # .env at the top of the repository; refuses to replace one
//   node e2e/smoke/make-env.mjs --out /tmp/x.env --force --set STRAPI_PORT=14337 --set COMPOSE_PROJECT_NAME=smoke
//
// The file holds only assignments with a value: the comments of the example and the variables it leaves empty are not copied
// (a variable left unset is empty to Compose as well). `--set NAME=value` replaces a value or adds one.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The variables a Compose file requires: ${NAME:?message}. */
export function requiredBy(compose) {
  return [...new Set([...compose.matchAll(/\$\{([A-Za-z0-9_]+):\?/g)].map((m) => m[1]))].sort();
}

/** A value for a required variable: two keys for APP_KEYS (Strapi wants two or more, comma-separated), 32 bytes in base64 for a key that is AES-256's, any other a long random string. */
export function valueFor(name) {
  if (name === "APP_KEYS") return [randomBytes(16), randomBytes(16)].map((b) => b.toString("base64")).join(",");
  if (/_ENCRYPTION_KEY$/.test(name)) return randomBytes(32).toString("base64");
  return randomBytes(24).toString("base64url");
}

/**
 * The text of the .env: every assignment of the example that has a value, a value made now for each required variable that has
 * none (or that the example does not name at all), and what `set` says. Returns { text, made } where `made` names the variables
 * whose value was made now.
 */
export function makeEnv(example, compose, set = {}) {
  const values = new Map();
  for (const line of example.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line);
    if (!m) continue;
    const value = m[2].replace(/\s+#.*$/, "").trim();
    if (value !== "") values.set(m[1], value);
  }
  const made = [];
  for (const name of requiredBy(compose)) {
    if (!values.has(name) && !(name in set)) { values.set(name, valueFor(name)); made.push(name); }
  }
  for (const [name, value] of Object.entries(set)) values.set(name, value);
  const text = "# Made by e2e/smoke/make-env.mjs for a stack that is thrown away. Never reuse these values.\n"
    + [...values].map(([name, value]) => `${name}=${value}`).join("\n") + "\n";
  return { text, made };
}

export function parseArgs(argv) {
  const args = { out: path.join(ROOT, ".env"), force: false, set: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") args.force = true;
    else if (a === "--out") args.out = path.resolve(argv[++i] ?? "");
    else if (a === "--set") {
      const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(argv[++i] ?? "");
      if (!m) throw new Error("--set wants NAME=value");
      args.set[m[1]] = m[2];
    } else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

export function main(argv, log = console.log, err = console.error) {
  let args;
  try { args = parseArgs(argv); } catch (e) { err(String(e.message)); return 2; }
  if (fs.existsSync(args.out) && !args.force) {
    err(`${args.out} exists, and may be somebody's real settings: it is not replaced. Use --out for another file, or --force to replace it.`);
    return 1;
  }
  const example = fs.readFileSync(path.join(ROOT, ".env.production.example"), "utf8");
  const compose = fs.readFileSync(path.join(ROOT, "docker-compose.yml"), "utf8");
  const { text, made } = makeEnv(example, compose, args.set);
  fs.writeFileSync(args.out, text, { mode: 0o600 });
  log(`wrote ${args.out}; values made now for ${made.length} variables: ${made.join(", ")}`);
  return 0;
}

// Run as a command, not imported (the tests import it): the same file as the one this module is, with links and the letter case of a Windows path put aside.
const real = (p) => { let r; try { r = fs.realpathSync.native(p); } catch { r = path.resolve(p); } return process.platform === "win32" ? r.toLowerCase() : r; };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
