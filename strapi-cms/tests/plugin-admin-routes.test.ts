// The admin routes of every plugin installed in the engine, each said to be one of a few kinds.
//
// The routes of Strapi's admin panel are the routes of its plugins, and a person who is no Super Admin reaches the ones their plugin does not
// keep to a permission. Each is said below to be one of:
//
//   held             reads an entry from the database below the hook that scopes every document to a workspace: the route has a policy that
//                    places the request in its workspace, and the database reads of the types a workspace holds are limited to it
//                    (utils/relation-routes.ts);
//   through the hook reads or writes an entry through the document service, which the hook scopes;
//   media library    has a policy of its own that keeps what is not a workspace's to a Super Admin (utils/upload-routes.ts);
//   a Super Admin's  acts on the whole engine and no permission keeps it to one: a policy does (utils/super-admin-routes.ts);
//   configuration    holds no entry: languages, roles and settings, the content model, mail settings, the numbers a page shows;
//   a job's state    answers what a job is doing, and only where the edition has the feature;
//   a feature that is off  a route of a feature that Strapi keeps off until a future flag is switched on, which the engine does not do
//                    (utils/relation-routes.ts, FLAG_GATED_ROUTES).
//
// A route of a plugin that is in none of the lists fails the first test here, as does a plugin that is in none: the first thing an upgrade of
// Strapi, or a plugin that is installed, shows. The routes the licensed features register in an edition that has them are listed apart: the
// engine's edition has none of them, and each is to be held to a workspace before an edition that has them is run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HELD_ROUTES, I18N_HELD_ROUTES, CONFIG_ROUTES, DOCUMENT_ROUTES, COUNT_ROUTES, FLAG_GATED_ROUTES, LICENSED_ROUTES } from '../src/utils/relation-routes';
import { OPEN_ROUTES, WHEN_ID_ROUTES, SCOPED_ROUTES } from '../src/utils/upload-routes';
import { EMAIL_SUPER_ADMIN_ROUTES, I18N_SUPER_ADMIN_ROUTES, CONTENT_MANAGER_SUPER_ADMIN_ROUTES } from '../src/utils/super-admin-routes';

const ENGINE = path.join(__dirname, '..');
/** what the plugins register in the engine's edition, and in an edition that has the licensed features (see support/plugin-admin-routes.cjs) */
const listed = (licensed: boolean): Record<string, string[] | null> =>
  JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'support', 'plugin-admin-routes.cjs'), ENGINE, ...(licensed ? ['licensed'] : [])], { encoding: 'utf8', maxBuffer: 1 << 24 }));
const edition = listed(false);
const licensedEdition = listed(true);

type Kinds = Record<string, string[]>;
/** every installed plugin by the name it gives itself; null is a plugin that has no server part, and so no route */
const PLUGINS: Record<string, Kinds | null> = {
  'content-manager': {
    held: HELD_ROUTES,
    // the layout of a component's form is the same for every workspace's people: its write is a Super Admin's (policies/super-admin-only.ts)
    "held: a Super Admin's": CONTENT_MANAGER_SUPER_ADMIN_ROUTES,
    'configuration': CONFIG_ROUTES.filter((key) => !CONTENT_MANAGER_SUPER_ADMIN_ROUTES.includes(key)),
    'through the hook': DOCUMENT_ROUTES,
    'a number or a yes-or-no': COUNT_ROUTES,
    'a feature that is off': FLAG_GATED_ROUTES,
  },
  upload: {
    'the media library: makes something, or is its settings': OPEN_ROUTES,
    'the media library: makes a file, or changes the one it names': WHEN_ID_ROUTES,
    "the media library: a Super Admin's": SCOPED_ROUTES,
  },
  i18n: {
    held: I18N_HELD_ROUTES,
    // the plugin's one setting is the engine's and not a workspace's: its write is a Super Admin's (policies/super-admin-only.ts)
    "held: a Super Admin's": I18N_SUPER_ADMIN_ROUTES,
    // the languages of the engine and the plugin's one setting, read; the plugin keeps the writes of the languages to its permissions
    configuration: ['GET /iso-locales', 'GET /locales', 'POST /locales', 'PUT /locales/:id', 'DELETE /locales/:id', 'GET /settings'],
    // the state of a job that translates an entry; it answers only where the edition has the feature
    "a job's state": ['GET /ai-localization-jobs/collection-types/:contentType/:documentId', 'GET /ai-localization-jobs/single-types/:contentType'],
  },
  'content-type-builder': {
    // the content model: every route has the plugin's permission, which a Super Admin holds
    configuration: [
      'GET /reserved-names', 'GET /content-types', 'GET /content-types/:uid', 'POST /content-types', 'PUT /content-types/:uid', 'DELETE /content-types/:uid',
      'GET /components', 'GET /components/:uid', 'POST /components', 'PUT /components/:uid', 'DELETE /components/:uid',
      'PUT /component-categories/:name', 'DELETE /component-categories/:name', 'GET /schema', 'POST /update-schema', 'GET /update-schema-status',
    ],
  },
  email: {
    // sends a message from the engine's own mail account to whoever the request names: a Super Admin's (policies/super-admin-only.ts)
    "held: a Super Admin's": EMAIL_SUPER_ADMIN_ROUTES,
    // sends a test message to one address, or reads and checks the mail settings: the plugin's permission, which a Super Admin holds; no entry
    configuration: ['POST /test', 'GET /settings', 'POST /verify'],
  },
  'users-permissions': {
    // the roles, templates and settings of the people who use the site's API, and the names of the API's own routes and policies
    configuration: [
      'GET /roles/:id', 'GET /roles', 'POST /roles', 'PUT /roles/:role', 'DELETE /roles/:role', 'GET /email-templates', 'PUT /email-templates',
      'GET /advanced', 'PUT /advanced', 'GET /providers', 'PUT /providers', 'GET /permissions', 'GET /policies', 'GET /routes',
    ],
  },
  // a text field for the panel: it has a server part and no route
  ckeditor5: {},
  // the licensed features: no route in the engine's edition (below)
  'content-releases': {},
  'review-workflows': {},
  // deploys to Strapi's own hosting: it has no server part
  'strapi-cloud': null,
};

/** what a plugin registers where the edition has the licensed features and the engine's has not, which nobody has read */
const LICENSED: Record<string, string[]> = {
  'content-manager': LICENSED_ROUTES,
  'content-releases': [
    'GET /homepage/upcoming-releases', 'GET /settings', 'PUT /settings', 'GET /mapEntriesToReleases', 'GET /getByDocumentAttached', 'POST /', 'GET /', 'GET /:id', 'PUT /:id',
    'DELETE /:id', 'POST /:id/publish', 'POST /:id/create-from-skipped-entries', 'POST /:releaseId/actions', 'POST /:releaseId/actions/bulk', 'GET /:releaseId/actions',
    'PUT /:releaseId/actions/:actionId', 'DELETE /:releaseId/actions/:actionId',
  ],
  'review-workflows': [
    'POST /workflows', 'PUT /workflows/:id', 'DELETE /workflows/:id', 'GET /workflows', 'GET /workflows/:workflow_id/stages', 'GET /workflows/:workflow_id/stages/:id',
    'PUT /content-manager/(collection|single)-types/:model_uid/:id/stage', 'GET /content-manager/(collection|single)-types/:model_uid/:id/stages',
    'PUT /content-manager/(collection|single)-types/:model_uid/:id/assignee', 'GET /homepage/recently-assigned-documents',
  ],
};

const sorted = (list: string[]) => [...list].sort();

test('every plugin that is installed is one this file has read: a plugin in no list is the first thing an installed package shows', () => {
  assert.deepEqual(Object.keys(edition).sort(), Object.keys(PLUGINS).sort());
  assert.deepEqual(Object.keys(licensedEdition).sort(), Object.keys(PLUGINS).sort());
  for (const name of ['content-manager', 'upload', 'i18n', 'users-permissions']) assert.ok(Array.isArray(edition[name]) && edition[name]!.length > 0, `${name} registers its admin routes`);
});

test('every admin route of every plugin is said to be of one kind, and only one: a route that is in none is the first thing an upgrade of Strapi shows', () => {
  for (const [name, kinds] of Object.entries(PLUGINS)) {
    const real = edition[name];
    if (kinds === null) { assert.equal(real, null, `${name} has no server part`); continue; }
    assert.ok(Array.isArray(real), name);
    const said = Object.values(kinds).flat();
    assert.equal(new Set(said).size, said.length, `${name}: no route is of two kinds`);
    assert.deepEqual(real.filter((key) => !said.includes(key)), [], `${name}: a route of the plugin that nobody has read`);
    assert.deepEqual(said.filter((key) => !real.includes(key)), [], `${name}: a route in a list that the plugin does not have (a misspelt one)`);
  }
});

test('the routes the licensed features register in an edition that has them are the ones listed, and the engine\'s edition has none of them', () => {
  for (const [name, said] of Object.entries(LICENSED)) {
    const real = edition[name] ?? [];
    const licensed = licensedEdition[name] ?? [];
    const extra = licensed.filter((key) => !real.includes(key));
    assert.deepEqual(sorted(extra), sorted(said), `${name}: what the licensed features add`);
    assert.deepEqual(real.filter((key) => said.includes(key)), [], `${name}: none of them is registered in the engine's edition`);
  }
  for (const name of Object.keys(PLUGINS).filter((n) => !(n in LICENSED))) {
    assert.deepEqual(sorted(licensedEdition[name] ?? []), sorted(edition[name] ?? []), `${name}: the licensed features add no route to it`);
  }
  assert.deepEqual(edition['content-releases'], [], 'the releases of entries are a licensed feature');
  assert.deepEqual(edition['review-workflows'], [], 'the review of entries is a licensed feature');
});

test('the routes that read an entry below the hook are the two of the relation picker and the two of the i18n plugin, and each has its plugin\'s extension', () => {
  assert.deepEqual(HELD_ROUTES, ['GET /relations/:model/:targetField', 'GET /relations/:model/:id/:targetField']);
  assert.deepEqual(I18N_HELD_ROUTES, ['POST /content-manager/actions/get-non-localized-fields', 'GET /content-manager/get-fill-from-locale/:model']);
  assert.equal(new Set([...HELD_ROUTES, ...I18N_HELD_ROUTES]).size, 4, 'no route is held by two lists');
  for (const name of ['content-manager', 'i18n', 'upload']) {
    assert.ok(fs.existsSync(path.join(ENGINE, 'src', 'extensions', name, 'strapi-server.ts')), `Strapi reads the extension of ${name} from src/extensions/${name}/strapi-server`);
  }
});

test('every folder of extensions is the folder of a plugin that is installed: Strapi reads one that is not, and no plugin, and says nothing', () => {
  const folders = fs.readdirSync(path.join(ENGINE, 'src', 'extensions'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  assert.ok(folders.length >= 3);
  for (const folder of folders) assert.ok(folder in PLUGINS, `src/extensions/${folder} is no plugin that is installed`);
});
