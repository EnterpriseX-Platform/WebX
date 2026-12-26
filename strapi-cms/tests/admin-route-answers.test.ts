// The routes of Strapi's admin panel that no permission keeps to a role, each asked two questions.
//
// A route that has a permission is kept to the people who hold it. A route that has none is one that every account the panel knows can call
// (or anyone, if it has no check at all), so each of them has two answers below, said by whoever read it:
//
//   who     may call it; and
//   names   what the request can name that the engine then acts on: a file, an address on the network, an address to write to, an entry.
//
// An answer that is not "nothing" says what keeps it to the right place, and the route has the policy that does. A route that is in none of
// the answers fails the first test here: it is the first thing an upgrade of Strapi, or a plugin that is installed, shows. The routes are
// those of Strapi's admin package and of every plugin installed, as the engine has them once its own extensions are applied (src/extensions,
// src/utils/admin-routes.ts). tests/plugin-admin-routes.test.ts says what each route of a plugin does with the entries of a workspace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { holdAdminRoutes } from '../src/utils/admin-routes';

const ENGINE = path.join(__dirname, '..');
const MODULES = path.join(ENGINE, 'node_modules');

type Route = { key: string; policies: string[]; auth: unknown };

/** a package's own definition as Strapi loads it, with its route lists copied: what the engine's extension changes is the copy */
function stock(pkg: string): any {
  const was = (global as any).strapi;
  (global as any).strapi = { ee: { features: { isEnabled: () => false, list: () => [] }, isEE: false }, features: { isEnabled: () => false }, config: { get: (_k: string, f: unknown) => f, has: () => false } };
  try {
    const loaded = require(`${pkg}/strapi-server`);
    const make = loaded.default || loaded;
    const plugin = typeof make === 'function' ? make() : make;
    const copy = (c: any) => (c && Array.isArray(c.routes) ? { ...c, routes: c.routes.map((r: any) => ({ ...r, config: r.config ? { ...r.config } : r.config })) } : c);
    const routes = plugin?.routes ?? {};
    if (typeof routes !== 'object' || Array.isArray(routes)) throw new Error(`${pkg}: its routes are not an object of route sets`);
    return { ...plugin, routes: Object.fromEntries(Object.entries<any>(routes).map(([name, container]) => [name, copy(container)])) };
  } finally {
    (global as any).strapi = was;
  }
}
const nameOf = (p: any): string => (typeof p === 'string' ? p : p?.name);
const routesOf = (pkg: any): Route[] =>
  Object.values<any>(pkg.routes)
    .filter((c) => c && !Array.isArray(c) && c.type === 'admin')
    .flatMap((c) => c.routes.map((r: any) => ({ key: `${r.method} ${r.path}`, policies: (r.config?.policies || []).map(nameOf), auth: r.config?.auth })));

/** every route of the admin package and of every plugin installed, as the engine has them: `admin` and the plugins' own names */
function engineRoutes(): Map<string, Route> {
  const all = new Map<string, Route>();
  const add = (label: string, pkg: any) => { for (const r of routesOf(pkg)) all.set(`${label} ${r.key}`, r); };
  add('admin', holdAdminRoutes(stock('@strapi/admin')));
  const names = fs.readdirSync(MODULES).flatMap((entry) => (entry.startsWith('@') ? fs.readdirSync(path.join(MODULES, entry)).map((n) => `${entry}/${n}`) : [entry]));
  for (const name of names.sort()) {
    let pkg: any;
    try { pkg = JSON.parse(fs.readFileSync(path.join(MODULES, name, 'package.json'), 'utf8')); } catch { continue; }
    if (pkg?.strapi?.kind !== 'plugin' || !pkg.exports?.['./strapi-server']) continue;
    const label: string = pkg.strapi.name || name;
    let plugin = stock(name);
    const extension = path.join(ENGINE, 'src', 'extensions', label, 'strapi-server.ts');
    if (fs.existsSync(extension)) { const loaded = require(extension); plugin = (loaded.default || loaded)(plugin); }
    add(label, plugin);
  }
  return all;
}

// ---- the answers --------------------------------------------------------------------------------------------------------------------------

const WHO = [
  'anyone', 'a signed-in admin', "the account's own", 'whoever holds the permission the controller checks', 'the holder of a transfer token', 'a Super Admin', 'a person, in their workspace',
] as const;
const NAMES = ['nothing', 'a code', "the account's own address", 'the bytes of a new file', 'a file already there', 'a URL', 'an address to write to', 'an entry', 'a layout'] as const;
type Answer = { who: (typeof WHO)[number]; names: (typeof NAMES)[number]; held: string | null; why: string };
const a = (who: Answer['who'], names: Answer['names'], held: string | null, why: string): Answer => ({ who, names, held, why });

const SUPER = 'global::super-admin-only';
const ANSWERS: Record<string, Answer> = {
  // ---- Strapi's admin package: the routes that anyone can call
  'admin GET /init': a('anyone', 'nothing', null, "the project's id, whether an account exists, and the two logos of the panel"),
  'admin GET /project-type': a('anyone', 'nothing', null, "the edition (not a licensed one) and the panel's flags"),
  'admin POST /login': a('anyone', "the account's own address", null, "a person's own credentials; the sign-on rules, the captcha and the rate limit stand in front of it (middlewares/captcha-guard.ts, rate-limit.ts)"),
  'admin POST /access-token': a('anyone', 'a code', null, "renews a session from its own refresh cookie"),
  'admin POST /register-admin': a('anyone', "the account's own address", null, 'makes the first admin of an engine that has none, and is refused once an account exists'),
  'admin GET /registration-info': a('anyone', 'a code', null, 'the name and address an invitation was made for, to whoever holds its code'),
  'admin POST /register': a('anyone', 'a code', null, "an invited person's name and password, on the invitation's own code; the address is the invitation's"),
  'admin POST /forgot-password': a('anyone', "the account's own address", null, "mails a reset link to the address of the account it names, never to one the request supplies; the rate limit stands in front of it"),
  'admin POST /reset-password': a('anyone', 'a code', null, "a new password, on the reset code that was mailed to the account"),
  // ---- the routes of the data transfer: a token of their own, which a Super Admin makes
  'admin GET /transfer/runner/push': a('the holder of a transfer token', 'nothing', null, "the transfer's own websocket; a transfer token is one only a Super Admin makes (the permission on the transfer tokens' routes)"),
  'admin GET /transfer/runner/pull': a('the holder of a transfer token', 'nothing', null, "the transfer's own websocket; a transfer token is one only a Super Admin makes (the permission on the transfer tokens' routes)"),
  // ---- Strapi's admin package: the routes that have only the check that the request is an admin's
  'admin GET /information': a('a signed-in admin', 'nothing', null, "the engine's environment, Strapi's version, its packages, Node's version and the project's id: nothing of a workspace's"),
  'admin GET /telemetry-properties': a('a signed-in admin', 'nothing', null, "the numbers of content types, components and dynamic zones, and whether the engine is hosted on Strapi's cloud"),
  'admin GET /license-trial-time-left': a('a signed-in admin', 'nothing', null, 'when a trial of a licensed edition ends, which the engine has none of'),
  'admin GET /guided-tour-meta': a('a signed-in admin', 'nothing', null, "whether the account is the first Super Admin, and the content model's schemas, for the panel's tour: no row of a workspace is in them"),
  'admin POST /logout': a("the account's own", 'a code', null, "ends the session whose refresh cookie the request carries"),
  'admin GET /permissions': a('a signed-in admin', 'nothing', null, "the permissions the panel knows of, as a list of names"),
  'admin POST /permissions/check': a("the account's own", 'nothing', null, "asks whether the account itself holds the permissions it names: a yes-or-no for them, from its own role"),
  'admin GET /users/me': a("the account's own", 'nothing', null, "the account's own details"),
  'admin PUT /users/me': a("the account's own", "the account's own address", 'global::own-address', "the account's own name, language and password, and its address, which places it in a workspace (utils/custom-role.ts) and is the name of a workspace's service account: the address is not the account's to change here (policies/own-address.ts)"),
  'admin GET /users/me/permissions': a("the account's own", 'nothing', null, "the permissions of the account's own role"),
  'admin GET /users/me/sessions': a("the account's own", 'nothing', null, "the account's own signed-in sessions (device, time of sign-in, last use): the session manager is asked for the caller's own account number and no other"),
  'admin DELETE /users/me/sessions': a("the account's own", 'nothing', null, "signs the account out of its own sessions, all of them or all but the current one: the caller's own account number and no other"),
  'admin DELETE /users/me/sessions/:sessionId': a("the account's own", 'a code', null, "ends one of the account's own sessions, named by its code: the session manager refuses a code whose session is another account's, which answers not found"),
  'admin GET /content-api/permissions': a('a signed-in admin', 'nothing', null, "the actions of the content API, as a list of names, for the form of an API token"),
  'admin GET /content-api/routes': a('a signed-in admin', 'nothing', null, "the routes of the content API, as a list of names, for the form of an API token"),
  'admin GET /homepage/key-statistics': a('a signed-in admin', 'nothing', null, "six counts of the whole engine (files, accounts, webhooks, API tokens, content types, languages): no row of a workspace is in them. Open by decision: the panel's home page shows them to everyone, and Studio does not call this"),
  'admin GET /homepage/layout': a("the account's own", 'nothing', null, "the account's own layout of the panel's home page"),
  'admin PUT /homepage/layout': a("the account's own", 'a layout', null, "the account's own layout of the panel's home page, kept under its own number"),
  'admin GET /ai-usage': a('a signed-in admin', 'nothing', null, "answers 404 in an edition that has no AI feature, which the engine's has not; held to a Super Admin before an edition that has it runs"),
  'admin GET /ai-token': a('a signed-in admin', 'nothing', null, "answers 404 in an edition that has no AI feature, which the engine's has not; held to a Super Admin before an edition that has it runs"),
  'admin GET /ai-feature-config': a('a signed-in admin', 'nothing', null, "answers 404 in an edition that has no AI feature, which the engine's has not; held to a Super Admin before an edition that has it runs"),
  // ---- the content-manager
  'content-manager GET /init': a('a signed-in admin', 'nothing', null, 'the content model, as the panel needs it'),
  'content-manager GET /content-types': a('a signed-in admin', 'nothing', null, 'the content model, as the panel needs it'),
  'content-manager GET /content-types-settings': a('a signed-in admin', 'nothing', null, 'the content model, as the panel needs it'),
  'content-manager GET /content-types/:uid/configuration': a('a signed-in admin', 'nothing', null, "the layout of a content type's form"),
  'content-manager PUT /content-types/:uid/configuration': a('whoever holds the permission the controller checks', 'a layout', null, "the layout of a content type's form, which the controller keeps to the permission to configure the view (a Super Admin holds it): not a policy of the route"),
  'content-manager GET /components': a('a signed-in admin', 'nothing', null, "the content model's components, as the panel needs them"),
  'content-manager POST /uid/generate': a('a signed-in admin', 'nothing', null, "a free value for a field of the kind uid, from the text it is sent; whether a value is free is read from every workspace's rows, and is a yes-or-no"),
  'content-manager POST /uid/check-availability': a('a signed-in admin', 'nothing', null, "whether a value of a uid field is free: a yes-or-no, read from every workspace's rows"),
  'content-manager GET /relations/:model/:targetField': a('a person, in their workspace', 'an entry', 'global::relation-scope', "the entries a relation can link: the workspace's own (utils/relation-routes.ts)"),
  'content-manager GET /relations/:model/:id/:targetField': a('a person, in their workspace', 'an entry', 'global::relation-scope', "the entries a given entry links: the workspace's own (utils/relation-routes.ts)"),
  'content-manager GET /preview/url/:contentType': a('a signed-in admin', 'an entry', null, "answers 404 where the engine has no preview setting, which it has not; where one is set, the engine's own handler builds an address from the id, language and status the request names, and nothing is fetched"),
  'content-manager GET /preview/script': a('anyone', 'nothing', null, "the one script file of the package, the same for everyone (the route has no check of its own; the gate in front of the engine's admin paths asks for the second factor where it is on)"),
  'content-manager GET /homepage/recent-documents': a('a person, in their workspace', 'nothing', null, "the person's recent entries of the types their role can read, through the document service, which the hook narrows (src/index.ts): a workspace-scoped type to the workspace's rows, one of the platform's own types (utils/platform-types.ts) that names a workspace and holds no secret to the workspace's own rows, and any other of them is refused, which answers the whole list 403 for a role that an operator gave a read on one; the Editor and Author roles hold no action on those types, so their lists have none"),
  'content-manager GET /homepage/count-documents': a('a person, in their workspace', 'nothing', null, "the number of entries of each type their role can read, counted by the database itself and not through the document service, so the hook does not narrow it: every workspace's rows together, as numbers only; the Editor and Author roles hold no action on the platform's own types, so those are not counted for them"),
  // ---- the email plugin
  // ---- the i18n plugin
  'i18n GET /locales': a('a signed-in admin', 'nothing', null, "the engine's languages"),
  'i18n POST /content-manager/actions/get-non-localized-fields': a('a person, in their workspace', 'an entry', 'global::relation-scope', "the fields an entry has in common between its languages: the workspace's own entry (utils/relation-routes.ts)"),
  'i18n GET /settings': a('a signed-in admin', 'nothing', null, "the plugin's one setting"),
  'i18n PUT /settings': a('a Super Admin', 'nothing', SUPER, "the plugin's one setting, which is the engine's and not a workspace's (extensions/i18n)"),
  'i18n GET /ai-localization-jobs/collection-types/:contentType/:documentId': a('a signed-in admin', 'an entry', null, "the state of a translation job, which only an edition that has the AI feature has; the engine's answers 404"),
  'i18n GET /ai-localization-jobs/single-types/:contentType': a('a signed-in admin', 'an entry', null, "the state of a translation job, which only an edition that has the AI feature has; the engine's answers 404"),
  // ---- the users-permissions plugin
  'users-permissions GET /permissions': a('a signed-in admin', 'nothing', null, "the actions of the content API, as a list of names"),
  'users-permissions GET /policies': a('a signed-in admin', 'nothing', null, "the policies the engine has, as a list of names"),
  'users-permissions GET /routes': a('a signed-in admin', 'nothing', null, "the routes of the content API, as a list of names"),
  // ---- the upload plugin
  'upload POST /': a('whoever holds the permission the controller checks', 'the bytes of a new file', 'global::upload-scope', "a new file: one a person's own panel session makes belongs to no workspace until its uploader claims it, and one a service account makes for a person on webx-control's token is placed in that person's workspace as it is made (utils/media-ownership.ts, utils/upload-placement.ts); a file already there is a Super Admin's to replace (policies/upload-scope.ts, utils/media-links.ts)"),
  'upload POST /files': a('whoever holds the permission the controller checks', 'the bytes of a new file', null, "one new file, which the controller keeps to the permission to make one (it had the name POST /unstable/upload-file before Strapi 5.68.0): one a person's own panel session makes belongs to no workspace until its uploader claims it, and one a service account makes for a person on webx-control's token is placed in that person's workspace as it is made (utils/media-ownership.ts, utils/upload-placement.ts); the data it carries is the file's information only, so no entry is named (utils/upload-links.ts holds the service against one in any case)"),
  'upload PUT /files/:id': a('a Super Admin', 'a file already there', 'global::upload-scope', "changes the information of a file that is there (name, caption, folder): held (policies/upload-scope.ts, utils/upload-routes.ts); the same change POST / makes when it names a file"),
  'upload POST /files/:id/replace': a('a Super Admin', 'a file already there', 'global::upload-scope', "replaces the bytes of a file that is there: held (policies/upload-scope.ts, utils/upload-routes.ts); the same change POST / makes when it names a file"),
  'upload POST /actions/upload-from-urls': a('a Super Admin', 'a URL', 'global::upload-scope', "fetches up to 20 addresses the request names, from the engine's own network, and makes a file of each (it had the name POST /unstable/stream-from-urls before Strapi 5.68.0); held (policies/upload-scope.ts, utils/upload-routes.ts), and Studio does not call it"),
  'upload GET /ai-metadata-jobs/latest': a('a Super Admin', 'nothing', 'global::upload-scope', "the state of the library-wide job of the AI feature (it had the name GET /actions/generate-ai-metadata/latest before Strapi 5.68.0), which the engine's edition has not"),
  'upload GET /configuration': a('a signed-in admin', 'nothing', null, "the media library's view settings: sort and page size"),
};

/** what a request can name that the engine reaches out to or writes to: each of these is held, or is open by decision (and says so in its answer) */
const REACHES = ['the bytes of a new file', 'a file already there', 'a URL', 'an address to write to', "the account's own address"];
const OPEN_BY_DECISION: string[] = [];

const real = engineRoutes();
/** a route with no permission on it: every account the panel knows can call it, or anyone can */
const withoutPermission = [...real.entries()].filter(([, r]) => !r.policies.some((p) => /hasPermissions/.test(p))).map(([key]) => key).sort();

test('every admin route that no permission keeps to a role has its two answers, and an answer is of a route the engine has: one that is in none is the first thing an upgrade of Strapi shows', () => {
  assert.deepEqual(withoutPermission.filter((k) => !(k in ANSWERS)), [], 'a route that nobody has read');
  assert.deepEqual(Object.keys(ANSWERS).filter((k) => !withoutPermission.includes(k)), [], 'an answer of a route that the engine has not, or that a permission now keeps (a misspelt one, or one to take away)');
  assert.ok(withoutPermission.length >= 50, 'the package and the plugins have their routes');
  assert.ok([...real.keys()].filter((k) => k.startsWith('admin ')).length >= 70, "Strapi's admin package has its routes");
});

test('an answer is of the words the file uses, says why, and a route that names a file, an address or an address to write to is held or is open by decision', () => {
  for (const [key, answer] of Object.entries(ANSWERS)) {
    assert.ok(WHO.includes(answer.who), `${key}: who`);
    assert.ok(NAMES.includes(answer.names), `${key}: names`);
    assert.ok(answer.why.length >= 10, `${key}: it says why`);
    if (!REACHES.includes(answer.names)) continue;
    const open = OPEN_BY_DECISION.includes(key);
    // an account's own address, or the bytes of a new file, are the account's own business or the upload service's own hold (both said in the answer): what is not is held
    const own = answer.names === "the account's own address" || answer.names === 'the bytes of a new file';
    if (!own) assert.ok(answer.held !== null || open, `${key}: it names ${answer.names} and nothing holds it`);
    if (open) assert.match(answer.why, /Open by decision/, `${key}: the answer says it is open by decision`);
  }
  assert.deepEqual(Object.keys(ANSWERS).filter((k) => /Open by decision/.test(ANSWERS[k].why)).sort(), [...OPEN_BY_DECISION, 'admin GET /homepage/key-statistics'].sort(), 'the routes that are open by decision are these, and each says so');
  for (const key of OPEN_BY_DECISION) assert.ok(key in ANSWERS);
});

test("an answer that says a policy holds a route is true, and a route that has a policy of the engine's is one that says so", () => {
  for (const [key, answer] of Object.entries(ANSWERS)) {
    const route = real.get(key)!;
    const own = route.policies.filter((p) => p.startsWith('global::'));
    if (answer.held) {
      assert.ok(own.includes(answer.held), `${key}: it says ${answer.held} holds it, and the route has ${JSON.stringify(route.policies)}`);
      assert.equal(own.length, 1, `${key}: one policy of the engine's`);
    } else {
      assert.deepEqual(own, [], `${key}: it has a policy of the engine's that its answer does not say`);
    }
    if (answer.who === 'a Super Admin') assert.ok(route.policies.includes(SUPER) || answer.held === 'global::upload-scope', `${key}: a Super Admin's, so held`);
    if (answer.who === 'anyone') assert.equal(route.auth, false, `${key}: anyone, so a route with no check`);
    if (route.auth === false) assert.equal(answer.who, 'anyone', `${key}: a route with no check is one anyone can call`);
  }
});

test('the routes the data transfer has are the two of its own token, and no route with a permission is among the answers', () => {
  const transfer = [...real.entries()].filter(([, r]) => r.auth && typeof r.auth === 'object' && JSON.stringify(r.auth).includes('data-transfer')).map(([k]) => k).sort();
  assert.deepEqual(transfer, ['admin GET /transfer/runner/pull', 'admin GET /transfer/runner/push']);
  for (const key of Object.keys(ANSWERS)) assert.ok(!real.get(key)!.policies.some((p) => /hasPermissions/.test(p)), `${key} has a permission, and needs no answer`);
});
