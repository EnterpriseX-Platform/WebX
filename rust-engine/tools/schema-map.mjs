// What the engine has to know about the content types, from content-model/ (the source of the content types, decision D5):
// which attributes are media, relations, components or dynamic zones, which fields there are, and which are required or
// unique. Used by both exports (export-snapshot.mjs, export-tenant.mjs).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const POPULATABLE = new Set(["media", "relation", "component", "dynamiczone"]);

function attrMap(attributes) {
  const out = {};
  for (const [name, a] of Object.entries(attributes || {})) {
    if (!POPULATABLE.has(a.type)) continue;
    out[name] = a.type === "component" ? { type: "component", component: a.component, repeatable: !!a.repeatable }
      : a.type === "relation" ? { type: "relation", target: a.target }
      : { type: a.type };
  }
  return out;
}

/** `model` is the content-model folder: api/<api>/<type>/schema.json, components/<category>/<name>.json. */
export function schemaMap(model) {
  const types = {};
  for (const api of readdirSync(join(model, "api"))) {
    const ctDir = join(model, "api", api);
    if (!existsSync(ctDir)) continue;
    for (const ct of readdirSync(ctDir)) {
      const f = join(ctDir, ct, "schema.json");
      if (!existsSync(f)) continue;
      const s = JSON.parse(readFileSync(f, "utf8"));
      if (s.kind !== "collectionType") continue; // single types: none read by public-site
      types[s.info.pluralName] = {
        uid: `api::${api}.${ct}`,
        i18n: !!s.pluginOptions?.i18n?.localized,
        attrs: attrMap(s.attributes),
        // every attribute (name, type, required, whether it holds several files, an enumeration's values), for the write API's
        // type listing: Studio draws its entry form from it, and an enumeration without its values could only be typed blind
        fields: Object.fromEntries(Object.entries(s.attributes || {}).map(([n, a]) => [n, { type: a.type, ...(a.required ? { required: true } : {}), ...(a.unique ? { unique: true } : {}), ...(a.multiple ? { multiple: true } : {}), ...(Array.isArray(a.enum) ? { enum: a.enum } : {}) }])),
        // fields the write API requires before it publishes (docs/engine-contract.md, section 8)
        required: Object.entries(s.attributes || {}).filter(([, a]) => a.required).map(([n]) => n),
        // fields whose value must be unique per tenant + locale; the write API refuses a duplicate with 400
        unique: Object.entries(s.attributes || {}).filter(([, a]) => a.unique).map(([n]) => n),
      };
    }
  }
  const components = {};
  for (const cat of readdirSync(join(model, "components"))) {
    for (const f of readdirSync(join(model, "components", cat))) {
      if (!f.endsWith(".json")) continue;
      const s = JSON.parse(readFileSync(join(model, "components", cat, f), "utf8"));
      components[`${cat}.${f.replace(/\.json$/, "")}`] = { attrs: attrMap(s.attributes) };
    }
  }
  return { types, components };
}

/** An export's populate query: every populatable attribute, components and dynamic zones with `populate=*` one level
 *  inside. That is the deepest shape public-site asks for; the engine trims it to what a request's `populate` names. */
export function exportPopulate(t, wanted = () => true) {
  const parts = [];
  for (const [name, a] of Object.entries(t.attrs)) {
    if (!wanted(a)) continue;
    if (a.type === "component" || a.type === "dynamiczone") parts.push(`populate[${name}][populate]=*`);
    else parts.push(`populate[${name}]=true`);
  }
  return parts.join("&");
}
