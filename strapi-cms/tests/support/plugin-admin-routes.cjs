// Lists the admin routes ("METHOD /path") that each Strapi plugin installed in an engine's node_modules registers when it is loaded, as JSON:
//
//   node plugin-admin-routes.cjs <the engine's folder> [licensed]
//
// A plugin is a package that says so in its package.json ("strapi": { "kind": "plugin" }); it is listed under the name it gives itself. A
// plugin with no server part (no `./strapi-server` entry) is listed as null. The engine's edition of Strapi has none of the licensed features;
// `licensed` loads each plugin as an edition that has them would. It is a script of its own so that each way of loading starts from nothing:
// a plugin reads the edition's features once, when it is loaded.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2]);
const licensed = process.argv[3] === 'licensed';
global.strapi = {
  ee: { features: { isEnabled: () => licensed, list: () => [] }, isEE: licensed },
  features: { isEnabled: () => false },
  config: { get: (_key, fallback) => fallback, has: () => false },
};

const modules = path.join(root, 'node_modules');
const packageOf = (name) => {
  try { return JSON.parse(fs.readFileSync(path.join(modules, name, 'package.json'), 'utf8')); } catch { return null; }
};
const names = fs.readdirSync(modules).flatMap((entry) => (entry.startsWith('@') ? fs.readdirSync(path.join(modules, entry)).map((n) => `${entry}/${n}`) : [entry]));

const found = {};
for (const name of names.sort()) {
  const pkg = packageOf(name);
  if (pkg?.strapi?.kind !== 'plugin') continue;
  const label = pkg.strapi.name || name;
  if (!pkg.exports?.['./strapi-server']) { found[label] = null; continue; }
  let plugin = require(require.resolve(`${name}/strapi-server`, { paths: [root] }));
  plugin = plugin?.default ?? plugin;
  if (typeof plugin === 'function') plugin = plugin();
  const containers = plugin?.routes ?? {};
  if (typeof containers !== 'object' || Array.isArray(containers)) throw new Error(`${label}: its routes are not an object of route sets`);
  found[label] = Object.values(containers)
    .filter((set) => set && !Array.isArray(set) && set.type === 'admin')
    .flatMap((set) => set.routes.map((route) => `${route.method} ${route.path}`));
}
process.stdout.write(JSON.stringify(found));
