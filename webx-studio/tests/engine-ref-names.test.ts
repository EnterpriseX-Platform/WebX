// Every content type the product names passes the rule that guards what goes into an engine's address (lib/cms/engineRef.ts).
//
// The rule was tried on a short list written by hand when it was made (tests/engine-ref.test.ts). A name it refused would not fail anything
// there: it would make one content type unreadable in every workspace, quietly, as a 400 from the generic content route. So this reads the
// names where they are kept: the content model and Strapi's copy of it, and every string in Studio's own source that is written like a
// content type's name, and asks the rule about each. A type added tomorrow with a name the rule does not take is found here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript";

import { contentTypeUid } from "../lib/cms/engineRef";
import { allSources } from "./helpers/source-scan";

const PRODUCT = path.resolve(__dirname, "..", "..");

/** Each `<api>/<type>/schema.json` of a content model (Strapi's own copy keeps the types one folder further in, under `content-types`):
 * the folders name the type, and the schema names it again. */
function typesOf(apiDir: string, under = ""): { uid: string; from: string }[] {
  const out: { uid: string; from: string }[] = [];
  for (const api of fs.readdirSync(apiDir, { withFileTypes: true })) {
    if (!api.isDirectory()) continue;
    const typesDir = path.join(apiDir, api.name, under);
    if (!fs.existsSync(typesDir)) continue;
    for (const type of fs.readdirSync(typesDir, { withFileTypes: true })) {
      const schema = path.join(typesDir, type.name, "schema.json");
      if (!type.isDirectory() || !fs.existsSync(schema)) continue;
      const info = JSON.parse(fs.readFileSync(schema, "utf8")).info ?? {};
      out.push({ uid: `api::${api.name}.${type.name}`, from: `${api.name}/${type.name} (folders)` });
      if (typeof info.singularName === "string") out.push({ uid: `api::${info.singularName}.${info.singularName}`, from: `${api.name}/${type.name} (singularName)` });
    }
  }
  return out;
}

describe("every content type the product names is a content type by the rule", () => {
  it("the content model's types", () => {
    const found = typesOf(path.join(PRODUCT, "content-model", "api"));
    assert.ok(found.length > 40, "only " + found.length + " names read from the content model");
    for (const { uid, from } of found) assert.equal(contentTypeUid(uid), uid, `${uid} from ${from}`);
  });

  it("the copy of the model Strapi runs, when this checkout has it", () => {
    const dir = path.join(PRODUCT, "strapi-cms", "src", "api");
    if (!fs.existsSync(dir)) return; // an export that carries Studio alone
    const found = typesOf(dir, "content-types");
    assert.ok(found.length > 40, "only " + found.length + " names read from Strapi's copy");
    for (const { uid, from } of found) assert.equal(contentTypeUid(uid), uid, `${uid} from ${from}`);
  });

  it("every `api::name.name` and `wp:name` that Studio's own source writes out", () => {
    // a whole name only: "wp:" and "api::tenant.tenant/" are parts of one, for startsWith and for building an address
    const WHOLE = /^(?:api::|wp:)[A-Za-z0-9_.-]+$/;
    const found = new Map<string, string>();
    for (const { file, sf } of allSources()) {
      (function visit(n: ts.Node) {
        if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && WHOLE.test(n.text) && !found.has(n.text)) found.set(n.text, file);
        ts.forEachChild(n, visit);
      })(sf);
    }
    assert.ok(found.size > 30, "only " + found.size + " names read from the source");
    for (const [uid, file] of found) assert.equal(contentTypeUid(uid), uid, `${uid} in ${file}`);
  });

  it("looks in the places it says it does: a name it knows is among those it read", () => {
    const found = new Set(typesOf(path.join(PRODUCT, "content-model", "api")).map((t) => t.uid));
    for (const known of ["api::tenant.tenant", "api::field-policy.field-policy", "api::page.page"]) assert.ok(found.has(known), known);
  });
});
